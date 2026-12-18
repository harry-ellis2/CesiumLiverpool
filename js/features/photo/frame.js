// Draw the scene at an exact pixel size, off the normal render loop. Used by
// photo mode for stills and by the camera path editor for video, so it has no
// UI of its own.
//
//   const s = openFrame(ctx, { width: 3840, height: 2160, fov });
//   await s.settle({ timeout, signal, onProgress });   // wait for sharp tiles
//   s.render(); g.drawImage(s.canvas, 0, 0);           // same task: the buffer is cleared afterwards
//   s.close();                                         // puts everything back
//
// While a frame is open Cesium's own loop is stopped and the canvas is stretched
// to the window by CSS, so the user sees a (slow) preview. Only one can be open.

let open = null;

/** The largest picture this GPU can draw: { side, area } in pixels. */
export function gpuLimits(scene) {
  const gl = scene.context?._gl;
  const q = (name, fallback) => {
    const v = gl?.getParameter?.(gl[name]);
    return v?.length ? Math.min(...v) : Number(v) || fallback;
  };
  const side = Math.min(q('MAX_TEXTURE_SIZE', 8192), q('MAX_RENDERBUFFER_SIZE', 8192), q('MAX_VIEWPORT_DIMS', 8192), 16384);
  // Several full-size buffers are needed at once (colour, depth, post-processing),
  // and browsers refuse very large canvases, so the area has a limit too.
  return { side, area: 64e6 };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export function openFrame(ctx, { width, height, fov, detail = 1 }) {
  if (open) throw new Error('another picture is being taken');
  const { viewer, scene } = ctx;
  const { canvas, camera } = scene;
  const frustum = camera.frustum;
  const before = {
    width: canvas.width,
    height: canvas.height,
    pixelRatio: scene.pixelRatio,
    fov: frustum.fov,
    aspectRatio: frustum.aspectRatio,
    loop: viewer.useDefaultRenderLoop,
  };
  viewer.useDefaultRenderLoop = false;
  canvas.width = width;
  canvas.height = height;
  frustum.aspectRatio = width / height;
  if (fov) frustum.fov = fov;
  scene.pixelRatio = 1; // tile detail is judged against real pixels

  // Ask for every tile in view at once, not the middle first or only when still.
  const tiles = ctx.tilesets.map((ts) => {
    const b = { ts, cacheBytes: ts.cacheBytes, cullRequestsWhileMoving: ts.cullRequestsWhileMoving, foveatedTimeDelay: ts.foveatedTimeDelay, dynamicScreenSpaceError: ts.dynamicScreenSpaceError };
    ts.cullRequestsWhileMoving = false;
    ts.foveatedTimeDelay = 0;
    if (detail > 1) ts.cacheBytes *= detail;
    return b;
  });

  const session = {
    canvas,
    width: scene.drawingBufferWidth,
    height: scene.drawingBufferHeight,
    /** True when the browser gave us a smaller drawing buffer than asked for. */
    get clipped() {
      return scene.drawingBufferWidth !== width || scene.drawingBufferHeight !== height;
    },
    render() {
      scene.requestRender();
      viewer.render();
    },
    loaded: () => scene.globe.tilesLoaded && ctx.tilesets.every((ts) => !ts.show || ts.tilesLoaded),
    pending() {
      let n = 0;
      for (const ts of ctx.tilesets) {
        const s = ts.statistics ?? ts._statistics;
        if (s) n += (s.numberOfPendingRequests || 0) + (s.numberOfTilesProcessing || 0);
      }
      return n;
    },
    /**
     * Keep drawing until every tile in view has arrived (true), or the timeout
     * (seconds) passes (false). Throws an AbortError if the signal fires.
     */
    async settle({ timeout = 60, signal, onProgress, quiet = 3 } = {}) {
      const end = performance.now() + timeout * 1000;
      let good = 0;
      for (;;) {
        signal?.throwIfAborted();
        session.render();
        // One loaded frame can be followed by requests for the next level down.
        good = session.loaded() ? good + 1 : 0;
        if (good >= quiet) return true;
        if (performance.now() > end) return false;
        onProgress?.(session.pending());
        await pause(good ? 0 : 12);
      }
    },
    close() {
      if (open !== session) return;
      open = null;
      if (viewer.isDestroyed()) return;
      for (const { ts, ...b } of tiles) if (!ts.isDestroyed()) Object.assign(ts, b);
      canvas.width = before.width;
      canvas.height = before.height;
      frustum.fov = before.fov;
      frustum.aspectRatio = before.aspectRatio;
      scene.pixelRatio = before.pixelRatio;
      viewer.useDefaultRenderLoop = before.loop;
      ctx.render.request();
    },
  };
  open = session;
  return session;
}

export const frameOpen = () => !!open;

/**
 * Who to credit for what's on screen, as plain text: OpenStreetMap and Cesium
 * always, plus whatever the current imagery asks for.
 */
export function creditItems(viewer) {
  const items = new Set(['© OpenStreetMap contributors']);
  const add = (html) => {
    const box = document.createElement('template'); // inert: nothing in it loads or runs
    box.innerHTML = String(html || '');
    for (const img of box.content.querySelectorAll('img')) img.replaceWith(img.alt || img.title || '');
    const text = box.content.textContent.replace(/\s+/g, ' ').trim();
    if (text && text.length < 160 && !/^(data attribution|upgrade for commercial)/i.test(text)) items.add(text);
  };
  const display = viewer.creditDisplay;
  const now = display?._currentFrameCredits;
  for (const list of [now?.screenCredits?.values, now?.lightboxCredits?.values]) for (const c of list || []) add((c?.credit ?? c)?.html);
  for (const c of display?._staticCredits || []) add(c?.html);
  items.add('CesiumJS and Cesium ion');
  return [...items];
}

const FONT = '"Inter", "Segoe UI", system-ui, sans-serif';

/**
 * Draw the credits along the bottom of a picture. Small, but always legible,
 * and there's no option to leave them out.
 */
export function drawCredits(g, width, height, items, wrap) {
  const size = Math.max(9, Math.round(Math.min(width, height) * 0.013));
  g.save();
  g.font = `${size}px ${FONT}`;
  g.textAlign = 'right';
  g.textBaseline = 'alphabetic';
  const lines = wrap(items, width * 0.94, (t) => g.measureText(t).width);
  const step = size * 1.35;
  g.shadowColor = 'rgba(0, 0, 0, 0.9)';
  g.shadowBlur = size * 0.4;
  g.fillStyle = 'rgba(255, 255, 255, 0.92)';
  lines.forEach((line, i) => g.fillText(line, width - size, height - size * 0.8 - (lines.length - 1 - i) * step));
  g.restore();
}

/** Offer a Blob as a download. */
export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
