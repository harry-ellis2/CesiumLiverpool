// Photo mode: the window, the framing guides over the map, and taking the
// picture. Loaded by photo.js the first time photo mode opens; open() builds
// everything and close() takes it all away again.

import { isTyping } from '../../core/commands.js';
import { ASPECTS, SIZES, captureFov, fileName, focalFromFov, fovFromFocal, layout, outputSize, screenFov, wrapCredits } from './framing.js';
import { creditItems, drawCredits, gpuLimits, openFrame, saveBlob } from './frame.js';
import { createControls } from './controls.js';
import { LOOKS, createLooks } from './looks.js';

const STRIP = 0.085; // caption strip, share of the picture's shorter side
const PREVIEW_TAPS = 48;
const FINAL_TAPS = 160;

const CSS = `
.photo-guides { position: fixed; pointer-events: none; z-index: 900; overflow: hidden; }
.photo-frame { position: absolute; box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.55); outline: 1px solid rgba(255, 255, 255, 0.35); }
.photo-frame.whole { outline: 0; }
.photo-frame i { position: absolute; background: rgba(255, 255, 255, 0.45); box-shadow: 0 0 1px rgba(0, 0, 0, 0.8); }
.photo-strip {
  position: absolute; box-sizing: border-box; display: flex; align-items: center; gap: 1em; padding: 0 1.5%;
  background: #f7f6f2; color: #24222b; font-family: var(--font); white-space: nowrap; overflow: hidden; z-index: 1;
}
.photo-strip b { font-family: var(--font-head); }
.photo-strip span { opacity: 0.7; font-size: 0.8em; }
.photo-busy {
  position: fixed; inset: 0; z-index: 3000; display: flex; align-items: center; justify-content: center;
  background: rgba(20, 18, 26, 0.72); color: var(--text); font: 14px var(--font);
}
.photo-busy > div { background: var(--bg); border-radius: var(--radius); padding: 16px 20px; text-align: center; min-width: 220px; }
.photo-busy .btn { margin-top: 12px; width: auto; }
.photo-back {
  position: fixed; right: 12px; bottom: 40px; z-index: 950; padding: 6px 12px; border: 0; border-radius: 16px;
  background: rgba(37, 35, 45, 0.8); color: var(--text); font: 12px var(--font); cursor: pointer; transition: opacity 1s 2.5s;
}
.photo-back.faded { opacity: 0.12; }
.photo-back:hover, .photo-back:focus-visible { opacity: 1; transition-delay: 0s; }
body.photo-clean #app-ui, body.photo-clean .cesium-viewer-toolbar, body.photo-clean .cesium-viewer-fullscreenContainer { visibility: hidden; }
body.photo-clean .cesium-viewer-bottom { left: 0 !important; }
.photo-sizes { display: flex; align-items: center; gap: 6px; }
.photo-window input[type='number'], .photo-window input[type='text'] {
  width: 100%; box-sizing: border-box; min-width: 0; padding: 4px 7px; font: inherit; color: var(--text);
  background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px;
}
.photo-window details { border-top: 1px solid var(--bg-3); padding: 4px 0; }
.photo-window summary { cursor: pointer; font-weight: 600; padding: 4px 0; }
`;

const london = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export async function openPhotoMode(ctx, { onClose }) {
  const { Cesium, viewer, scene, settings, ui, render, sketch } = ctx;
  const { el } = ui;
  const { camera, canvas } = scene;
  const get = (k) => settings.get(`photo.${k}`);
  const C = createControls(ctx);
  const looks = createLooks(ctx);
  const style = el('style', { 'data-feature': 'photo', text: CSS });
  document.head.append(style);

  const before = { fov: camera.frustum.fov, collapsed: document.getElementById('app-ui').classList.contains('collapsed') };
  let rolled = false;
  let busy = null; // AbortController while a picture is being taken
  let clean = false;
  let closed = false;
  let place = '';
  let placeEdited = false;
  const offs = [];
  const limits = gpuLimits(scene);
  ui.collapse(true);

  // ---- framing guides over the map ----
  const frame = el('div', { class: 'photo-frame' });
  const strip = el('div', { class: 'photo-strip' });
  const guides = el('div', { class: 'photo-guides', 'aria-hidden': 'true' }, frame, strip);
  document.body.append(guides);

  // An exact size sets the shape itself, so the guides must show that one.
  const ratio = () => (get('size') === 'custom' ? get('width') / get('height') : ASPECTS[get('aspect')]?.ratio ?? null);
  const screen = () => [canvas.clientWidth, canvas.clientHeight];
  const box = () => layout(...screen(), ratio(), get('strip') ? STRIP : 0);
  const wholeRatio = () => ratio() || canvas.clientWidth / canvas.clientHeight;
  const px = (o) => Object.entries(o).map(([k, v]) => `${k}:${v}px`).join(';');

  function drawGuides() {
    const r = canvas.getBoundingClientRect();
    const { picture: p, strip: sh } = box();
    guides.style.cssText = px({ left: r.left, top: r.top, width: r.width, height: r.height });
    frame.style.cssText = px({ left: p.x, top: p.y, width: p.width, height: p.height });
    frame.classList.toggle('whole', p.width >= r.width - 1 && p.height >= r.height - 1);
    frame.replaceChildren();
    if (get('thirds')) {
      for (const t of ['33.333%', '66.667%']) {
        frame.append(el('i', { style: `left:${t};top:0;bottom:0;width:1px` }), el('i', { style: `top:${t};left:0;right:0;height:1px` }));
      }
    }
    strip.style.cssText = px({ left: p.x, top: p.y + p.height, width: p.width, height: sh, 'font-size': sh * 0.32 }) + (sh ? '' : ';display:none');
    strip.replaceChildren(el('b', { text: place || 'Liverpool' }), el('span', { text: dateText() }));
    looks.setPicture(p.width / r.width, p.height / r.height);
    showSize();
  }
  const resize = new ResizeObserver(() => drawGuides());
  resize.observe(canvas);

  // ---- caption ----
  const dateText = () => london.format(Cesium.JulianDate.toDate(viewer.clock.currentTime)).replace(' at ', ', ');

  let places = null;
  /** The landmark nearest to what the camera is pointing at, if there's one close by. */
  async function suggestPlace() {
    places ??= fetch('data/places.json').then((r) => (r.ok ? r.json() : { places: [] })).then((j) => j.places, () => []);
    const list = await places;
    const at = centrePoint();
    if (closed || !at) return;
    const here = Cesium.Cartographic.fromCartesian(at);
    let best = null;
    for (const p of list) {
      const d = new Cesium.EllipsoidGeodesic(here, Cesium.Cartographic.fromDegrees(p.lon, p.lat)).surfaceDistance;
      if (d < 350 && (!best || d < best.d)) best = { d, name: p.name };
    }
    if (placeEdited) return;
    place = best?.name ?? 'Liverpool';
    placeInput.value = place;
    drawGuides();
  }
  const centrePoint = () => sketch.pickAt(new Cesium.Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));

  // ---- window ----
  const win = ui.window('photo', { title: 'Photo mode', width: 300, position: 'right', className: 'photo-window', onClose: () => close() });
  const pct = (v) => `${Math.round(v * 100)}%`;
  const signed = (v) => (v > 0 ? `+${Math.round(v * 100)}` : String(Math.round(v * 100)));
  const opts = (o) => Object.entries(o).map(([value, { label }]) => ({ value, label }));

  const focal = C.slider('Focal length', null, {
    min: 12,
    max: 200,
    step: 1,
    format: (v) => `${v} mm`,
    hint: 'As on a full-frame camera. Longer lenses make distant things look closer together.',
    get: () => Math.round(focalFromFov(captureFov(camera.frustum.fov, ...screen(), box().picture))),
    set: (mm) => {
      camera.frustum.fov = Cesium.Math.clamp(screenFov(fovFromFocal(mm), ...screen(), box().picture), 0.02, 3);
      render.request();
    },
  });
  const roll = C.slider('Roll', null, {
    min: -45,
    max: 45,
    step: 0.5,
    format: (v) => `${v}°`,
    hint: 'Tilt the horizon',
    get: () => Math.round(Cesium.Math.toDegrees(Cesium.Math.negativePiToPi(camera.roll)) * 2) / 2,
    set: (deg) => {
      rolled = true;
      camera.setView({ orientation: { heading: camera.heading, pitch: camera.pitch, roll: Cesium.Math.toRadians(deg) } });
      render.request();
    },
  });

  const num = (key, label) =>
    el('input', { type: 'number', min: 16, max: limits.side, value: get(key), 'aria-label': label, onchange: (e) => settings.set(`photo.${key}`, Math.round(Cesium.Math.clamp(Number(e.target.value) || 1920, 16, limits.side))) });
  const exact = el('div', { class: 'photo-sizes' }, num('width', 'Width in pixels'), '×', num('height', 'Height in pixels'));
  const sizeNote = C.note('');
  const placeInput = el('input', { type: 'text', maxlength: 80, placeholder: 'Place', 'aria-label': 'Place name for the caption', oninput: () => { placeEdited = true; place = placeInput.value; drawGuides(); } });
  const focusNote = C.note('');

  const shape = C.select('Shape', 'photo.aspect', opts(ASPECTS));
  const take = el('button', { type: 'button', class: 'btn', text: '📷 Take photo', onclick: () => capture().catch(() => {}) });
  const group = (title, open, ...rows) => el('details', { open }, el('summary', { text: title }), ...rows);

  win.body.append(
    take,
    C.buttons([
      { label: 'Hide everything', hint: 'Only the picture; press Esc or H to come back', onClick: () => setClean(true) },
      { label: 'Reset looks', onClick: () => { for (const [k, v] of Object.entries(LOOKS)) settings.set(k, v); } },
    ]),
    group('Framing', true,
      shape,
      C.toggle('Rule of thirds grid', 'photo.thirds', 'A guide only: it is not in the photo'),
      focal,
      roll,
    ),
    group('Looks', true,
      C.slider('Exposure', 'photo.exposure', { min: -2, max: 2, step: 0.05, format: (v) => `${v > 0 ? '+' : ''}${v.toFixed(2)} stops` }),
      C.slider('Contrast', 'photo.contrast', { min: -1, max: 1, step: 0.02, format: signed }),
      C.slider('Saturation', 'photo.saturation', { min: 0, max: 2, step: 0.02, format: pct }),
      C.slider('Warmth', 'photo.warmth', { min: -1, max: 1, step: 0.02, format: signed }),
      C.slider('Vignette', 'photo.vignette', { min: 0, max: 1, step: 0.02, format: pct }),
      C.toggle('Black and white', 'photo.bw'),
    ),
    group('Depth of field', false,
      C.toggle('Blur what is out of focus', 'photo.dof', 'Like a camera with its lens wide open'),
      C.slider('Blur', 'photo.aperture', { min: 0.05, max: 1, step: 0.05, format: pct }),
      C.buttons([
        { label: '🎯 Click to focus', hint: 'Click what should be sharp', onClick: clickFocus },
        { label: 'Focus on the centre', onClick: focusCentre },
      ]),
      focusNote,
    ),
    group('Miniature', false,
      C.toggle('Make the city look like a model', 'photo.tilt', 'Tilt-shift: only a band across the picture is sharp. Works best looking down from a height.'),
      C.slider('Blur', 'photo.tiltBlur', { min: 0.05, max: 1, step: 0.05, format: pct }),
      C.slider('Height of the sharp band', 'photo.tiltCentre', { min: 0, max: 1, step: 0.01, format: pct }),
      C.slider('Width of the sharp band', 'photo.tiltWidth', { min: 0, max: 0.8, step: 0.01, format: pct }),
    ),
    group('Photo file', true,
      C.select('Size', 'photo.size', opts(SIZES), 'Larger photos load sharper tiles first, so they take longer'),
      exact,
      C.select('Format', 'photo.format', [{ value: 'png', label: 'PNG (best quality)' }, { value: 'jpeg', label: 'JPEG (smaller file)' }]),
      sizeNote,
      C.toggle('Caption strip', 'photo.strip', 'Place, date and credits along the bottom'),
      placeInput,
      C.note('The date and time are those the light is set to. Credits for the map data are always in the picture.'),
    ),
  );

  function finalSize() {
    const exactSize = get('size') === 'custom';
    const { picture, strip: sh } = box();
    return outputSize(get('size'), {
      ratio: exactSize ? get('width') / get('height') : wholeRatio(),
      screenWidth: picture.width * (scene.pixelRatio || 1),
      screenHeight: (picture.height + sh) * (scene.pixelRatio || 1),
      customWidth: get('width'),
      customHeight: get('height'),
      limits,
    });
  }
  function showSize() {
    exact.style.display = get('size') === 'custom' ? '' : 'none';
    // An exact size has a shape of its own.
    shape.querySelector('select').disabled = get('size') === 'custom';
    placeInput.style.display = get('strip') ? '' : 'none';
    const s = finalSize();
    const mp = (s.width * s.height) / 1e6;
    sizeNote.textContent = `${s.width} × ${s.height} px (${mp.toFixed(mp < 10 ? 1 : 0)} megapixels)${s.scaled ? ', the most this graphics card can draw' : ''}`;
  }

  // ---- focus ----
  function setFocus(position) {
    looks.setFocus(position);
    focusNote.textContent = position ? `In focus: ${Math.round(looks.focusDistance())} m away` : 'Nothing under the centre of the picture to focus on.';
  }
  function focusCentre() {
    setFocus(centrePoint());
  }
  async function clickFocus() {
    if (!get('dof')) settings.set('photo.dof', true);
    const pts = await sketch.draw('photo', { type: 'point', hint: 'Click what should be in focus' });
    if (pts && !closed) setFocus(pts[0].position);
  }

  // ---- clean view ----
  const back = el('button', { type: 'button', class: 'photo-back', text: 'Show controls (Esc)', onclick: () => setClean(false) });
  function setClean(on) {
    if (clean === on) return;
    clean = on;
    document.body.classList.toggle('photo-clean', on);
    if (on) {
      document.body.append(back);
      back.classList.remove('faded');
      requestAnimationFrame(() => back.classList.add('faded'));
    } else back.remove();
  }
  const onKey = (e) => {
    if (busy && e.key === 'Escape') busy.abort();
    else if (clean && (e.key === 'Escape' || (e.code === 'KeyH' && !isTyping(e)))) setClean(false);
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  window.addEventListener('keydown', onKey, true);

  // ---- taking the picture ----
  /** Returns { blob, width, height, name, sharp } and downloads it unless told not to. */
  async function capture({ download = true, timeout = 90 } = {}) {
    if (busy) return null;
    busy = new AbortController();
    const { signal } = busy;
    const status = el('div', { text: 'Getting ready…' });
    const cover = el('div', { class: 'photo-busy', role: 'status' }, el('div', {}, status, el('button', { type: 'button', class: 'btn small', text: 'Cancel', onclick: () => busy?.abort() })));
    document.body.append(cover);
    let s = null;
    try {
      const size = finalSize();
      const exactRatio = size.width / size.height;
      const { picture } = layout(...screen(), get('size') === 'custom' ? exactRatio : ratio(), get('strip') ? STRIP : 0);
      const stripPx = get('strip') ? Math.round(STRIP * Math.min(size.width, size.height)) : 0;
      const fov = captureFov(camera.frustum.fov, ...screen(), picture);
      const out = document.createElement('canvas');
      out.width = size.width;
      out.height = size.height;
      const g = out.getContext('2d');
      if (!g) throw new Error('the browser could not make a picture that big');

      looks.setPicture(1, 1);
      looks.setQuality(FINAL_TAPS);
      s = openFrame(ctx, { width: size.width, height: size.height - stripPx, fov, detail: 2 });
      const sharp = await s.settle({ timeout, signal, onProgress: (n) => (status.textContent = n ? `Loading detail: ${n} tiles to go…` : 'Loading detail…') });
      while (!looks.ready) {
        signal.throwIfAborted();
        s.render();
        await new Promise((r) => setTimeout(r, 10));
      }
      status.textContent = 'Saving…';
      s.render();
      g.drawImage(s.canvas, 0, 0, size.width, size.height - stripPx); // before anything else runs: the buffer doesn't last
      const clipped = s.clipped;
      s.close();
      s = null;
      const credits = creditItems(viewer);
      if (stripPx) drawStrip(g, size, stripPx, credits);
      else drawCredits(g, size.width, size.height, credits, wrapCredits);

      const type = get('format') === 'jpeg' ? 'image/jpeg' : 'image/png';
      const blob = await new Promise((r) => out.toBlob(r, type, 0.93));
      if (!blob) throw new Error('the browser could not save a picture that big');
      signal.throwIfAborted();
      const name = fileName(get('strip') ? place : '', new Date(), get('format') === 'jpeg' ? 'jpg' : 'png');
      if (download) saveBlob(blob, name);
      if (clipped) ui.toast('The browser drew this photo at a lower resolution than you asked for. Try a smaller size.', { kind: 'warn', timeout: 6000 });
      else if (!sharp) ui.toast('Photo saved, but some tiles were still loading, so parts may look soft. Try again in a moment.', { kind: 'warn', timeout: 6000 });
      else if (download) ui.toast(`Photo saved: ${size.width} × ${size.height} px`, { kind: 'success' });
      return { blob, width: size.width, height: size.height, name, sharp, clipped, credits };
    } catch (err) {
      if (err?.name === 'AbortError') return null;
      console.warn('[photo] could not take the picture', err);
      ui.toast(`Couldn’t take the photo: ${err.message}`, { kind: 'error', timeout: 6000 });
      throw err;
    } finally {
      s?.close();
      cover.remove();
      busy = null;
      if (!closed) {
        looks.setQuality(PREVIEW_TAPS);
        drawGuides();
      }
    }
  }

  function drawStrip(g, { width, height }, h, credits) {
    const y = height - h;
    const pad = Math.round(h * 0.28);
    const font = (px, weight = 400) => `${weight} ${Math.round(px)}px "Inter", "Segoe UI", system-ui, sans-serif`;
    g.fillStyle = '#f7f6f2';
    g.fillRect(0, y, width, h);
    g.textBaseline = 'middle';
    g.textAlign = 'right';
    g.fillStyle = '#5c5966';
    // Shrink the credits until they fit in their half: they must all be there.
    let size = h * 0.17;
    let lines;
    do {
      g.font = font(size);
      lines = wrapCredits(credits, width * 0.5 - pad, (t) => g.measureText(t).width);
      size *= 0.93;
    } while (lines.length * size * 1.45 > h * 0.86 && size > 5);
    const step = (size / 0.93) * 1.35;
    lines.forEach((line, i) => g.fillText(line, width - pad, y + h / 2 + (i - (lines.length - 1) / 2) * step));
    g.textAlign = 'left';
    g.fillStyle = '#24222b';
    const room = width * 0.5 - pad * 1.5;
    g.font = font(h * 0.32, 700);
    g.fillText(place || 'Liverpool', pad, y + h * 0.38, room);
    g.font = font(h * 0.2);
    g.fillStyle = '#5c5966';
    g.fillText(dateText(), pad, y + h * 0.71, room);
  }

  // ---- keeping things in step ----
  for (const k of Object.keys(LOOKS)) offs.push(settings.onChange(k, () => looks.sync()));
  offs.push(settings.onChange('photo.dof', (on) => on && focusCentre()));
  for (const k of ['aspect', 'thirds', 'strip', 'size', 'width', 'height']) {
    offs.push(settings.onChange(`photo.${k}`, () => {
      drawGuides();
      focal.sync();
    }));
  }
  offs.push(ctx.events.on('env:time', () => drawGuides()));
  offs.push(
    camera.moveEnd.addEventListener(() => {
      if (busy) return;
      roll.sync();
      focal.sync();
      if (get('dof')) focusNote.textContent = `In focus: ${Math.round(looks.focusDistance())} m away`;
      if (get('strip')) suggestPlace();
    }),
  );
  offs.push(settings.onChange('photo.strip', (on) => on && suggestPlace()));

  function close() {
    if (closed) return;
    closed = true;
    busy?.abort();
    setClean(false);
    for (const off of offs) off();
    C.off();
    window.removeEventListener('keydown', onKey, true);
    resize.disconnect();
    looks.remove();
    guides.remove();
    style.remove();
    if (ctx.tool.active === 'photo') ctx.tool.release('photo');
    camera.frustum.fov = before.fov;
    if (rolled) camera.setView({ orientation: { heading: camera.heading, pitch: camera.pitch, roll: 0 } });
    if (!before.collapsed) ui.collapse(false);
    win.close();
    render.request();
    onClose?.();
  }

  looks.sync();
  drawGuides();
  if (get('dof')) focusCentre();
  if (get('strip')) suggestPlace();

  return { close, capture, setClean, setFocus, focusCentre, looks, finalSize, layout: box, setPlace: (t) => { placeEdited = true; place = t; placeInput.value = t; drawGuides(); } };
}
