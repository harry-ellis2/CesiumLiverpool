// Turns a camera path into a video file. Two ways:
//
//   live    plays the path once in real time and lets the browser's
//           MediaRecorder film the canvas. Quick, but it stutters if the
//           computer can't keep up, and tiles may still be loading.
//   smooth  steps through the path a frame at a time, waits for the tiles at
//           each, and encodes with WebCodecs. Slow, but every frame is there.
//
// Each frame is copied to a 2D canvas so that the map credits can be written on
// it. Support (checked at run time, see videoSupport):
//   live    Chrome, Edge and Firefox (WebM); Safari 14.1+ (MP4, or WebM from 18.4)
//   smooth  Chrome and Edge 94+, Firefox 130+ on desktop, Safari 16.4+

import { captureFov, frameRect, wrapCredits } from '../photo/framing.js';
import { creditItems, drawCredits, gpuLimits, openFrame } from '../photo/frame.js';
import { hourAt } from './path.js';
import { createWebm } from './webm.js';

export const VIDEO_SIZES = {
  '720p': { label: '1280 × 720', width: 1280, height: 720 },
  '1080p': { label: '1920 × 1080 (Full HD)', width: 1920, height: 1080 },
  '1440p': { label: '2560 × 1440', width: 2560, height: 1440 },
  '4k': { label: '3840 × 2160 (4K)', width: 3840, height: 2160 },
  square: { label: '1080 × 1080 (square)', width: 1080, height: 1080 },
  tall: { label: '1080 × 1920 (upright)', width: 1080, height: 1920 },
};

const LIVE_TYPES = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
const CODECS = [
  { codec: 'vp09.00.51.08', id: 'V_VP9' }, // level 5.1: enough for 4K
  { codec: 'vp8', id: 'V_VP8' },
];

function liveType() {
  if (typeof MediaRecorder === 'undefined' || !HTMLCanvasElement.prototype.captureStream) return null;
  return LIVE_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? null;
}

/** What this browser can do: { live, smooth }. */
export const videoSupport = () => ({ live: !!liveType(), smooth: typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined' });

const bitrate = (w, h, fps, perPixel) => Math.round(Math.min(120e6, w * h * fps * perPixel));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function pickCodec(width, height, fps) {
  for (const c of CODECS) {
    const config = { codec: c.codec, width, height, framerate: fps, bitrate: bitrate(width, height, fps, 0.16), latencyMode: 'quality' };
    const ok = await VideoEncoder.isConfigSupported(config).then((r) => r.supported, () => false);
    if (ok) return { id: c.id, config };
  }
  throw new Error('this browser can’t encode a video of that size');
}

/**
 * Record `path` (compiled as `track`). Options: width, height, fps, mode,
 * signal, light (see light.js), setPose(pose), onProgress({ share, text }),
 * frameTimeout (s to wait for tiles per frame, smooth mode).
 * Resolves to { blob, ext, seconds, frames, soft } where soft counts the frames
 * whose tiles didn't arrive in time; throws an AbortError when cancelled.
 */
export async function recordPath(ctx, path, track, { width, height, fps, mode, signal, light, setPose, onProgress, frameTimeout = 20 }) {
  const { scene, viewer } = ctx;
  const { side, area } = gpuLimits(scene);
  if (Math.max(width, height) > side || width * height > area) throw new Error('this graphics card can’t draw a video of that size');
  const smooth = mode === 'smooth';
  const codec = smooth ? await pickCodec(width, height, fps) : null;
  const type = smooth ? null : liveType();
  if (!smooth && !type) throw new Error('this browser can’t record video');

  const out = document.createElement('canvas');
  out.width = width;
  out.height = height;
  const g = out.getContext('2d', { alpha: false });
  const w = scene.canvas.clientWidth;
  const h = scene.canvas.clientHeight;
  const fov = captureFov(scene.camera.frustum.fov, w, h, frameRect(w, h, width / height));

  // Credits change with the imagery in view, but not from frame to frame. They
  // are drawn on a layer of their own: text with a shadow is slow.
  const layer = document.createElement('canvas');
  layer.width = width;
  layer.height = height;
  let layerText = '';
  function updateCredits() {
    const items = creditItems(viewer);
    const text = items.join('|');
    if (text === layerText) return;
    layerText = text;
    const lg = layer.getContext('2d');
    lg.clearRect(0, 0, width, height);
    drawCredits(lg, width, height, items, wrapCredits);
  }

  let hour = null;
  function pose(time, everyFrame) {
    setPose(track.at(time));
    const now = hourAt(path, time, track.duration);
    // Live, the hour moves in steps of about a minute: many features react to it.
    if (now !== null && (hour === null || Math.abs(now - hour) >= (everyFrame ? 0.002 : 0.02))) {
      hour = Math.round(now * 1000) / 1000;
      light.use({ hour });
    }
  }

  const s = openFrame(ctx, { width, height, fov, detail: 1.5 });
  // Only valid in the same task as s.render(): the WebGL buffer is cleared afterwards.
  const copy = () => {
    g.drawImage(s.canvas, 0, 0, width, height);
    g.drawImage(layer, 0, 0);
  };

  async function live() {
    const stream = out.captureStream(fps);
    const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: bitrate(width, height, fps, 0.13) });
    const parts = [];
    let failed = null;
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    rec.onerror = (e) => (failed = e.error ?? new Error('the recording failed'));
    const stopped = new Promise((r) => (rec.onstop = r));
    s.render();
    copy();
    rec.start(1000);
    const start = performance.now();
    let frames = 0;
    let credited = 0;
    try {
      for (;;) {
        // Browsers stop drawing hidden tabs, which would leave a gap in the film.
        await new Promise((r) => (document.hidden ? r() : requestAnimationFrame(r)));
        signal?.throwIfAborted();
        if (failed) throw failed;
        if (document.hidden) throw new Error('the tab was hidden, which stops a live recording');
        const time = (performance.now() - start) / 1000;
        pose(Math.min(time, track.duration - 1e-4), false);
        s.render();
        copy();
        frames++;
        if (time > credited + 1) {
          credited = time;
          updateCredits();
        }
        onProgress({ share: Math.min(1, time / track.duration), text: `Recording, ${Math.max(0, Math.ceil(track.duration - time))} s to go` });
        if (time >= track.duration) break;
      }
    } finally {
      if (rec.state !== 'inactive') {
        rec.stop();
        await stopped;
      }
      for (const t of stream.getTracks()) t.stop();
    }
    return { blob: new Blob(parts, { type: type.split(';')[0] }), ext: type.includes('mp4') ? 'mp4' : 'webm', seconds: track.duration, frames, soft: 0 };
  }

  async function frameByFrame() {
    const webm = createWebm({ width, height, codec: codec.id, fps });
    let failed = null;
    const encoder = new VideoEncoder({
      output(chunk) {
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        webm.add(bytes, chunk.timestamp / 1000, chunk.type === 'key');
      },
      error: (e) => (failed = e),
    });
    const count = Math.max(1, Math.round(track.duration * fps));
    const began = performance.now();
    let soft = 0;
    try {
      encoder.configure(codec.config);
      for (let i = 0; i < count; i++) {
        pose(i / fps, true);
        if (!(await s.settle({ timeout: frameTimeout, signal, quiet: 2 }))) soft++;
        copy();
        const frame = new VideoFrame(out, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
        encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
        frame.close();
        while (encoder.encodeQueueSize > 4 && !failed) {
          signal?.throwIfAborted();
          await wait(5);
        }
        if (failed) throw failed;
        if (i % fps === 0) updateCredits();
        const left = (((performance.now() - began) / (i + 1)) * (count - i - 1)) / 1000;
        const eta = left < 90 ? `${Math.ceil(left)} s` : `${Math.round(left / 60)} min`;
        onProgress({ share: (i + 1) / count, text: `Frame ${i + 1} of ${count}${i > 5 ? `, about ${eta} to go` : ''}` });
      }
      await encoder.flush();
      if (failed) throw failed;
    } finally {
      if (encoder.state !== 'closed') encoder.close();
    }
    return { blob: new Blob(webm.finish(), { type: 'video/webm' }), ext: 'webm', seconds: count / fps, frames: count, soft };
  }

  try {
    pose(0, true);
    onProgress({ share: 0, text: 'Loading the first view…' });
    await s.settle({ timeout: 60, signal });
    if (s.clipped) throw new Error('the browser could not draw a video of that size');
    updateCredits();
    return await (smooth ? frameByFrame() : live());
  } finally {
    s.close();
  }
}
