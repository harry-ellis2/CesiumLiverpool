// The camera path editor: collect views as keyframes, set how long each leg
// takes, preview the smooth move between them and record it as a video.
// Loaded by tours.js when it is opened.
//
// Renders every frame only while previewing. Closing it removes the line in
// the scene and gives back the time of day; the path being edited is kept in
// localStorage, with the saved ones.

import { EASES, clock, compile, exportPath, hourAt, importPath, normalisePath, suggestDuration } from './path.js';
import { createCamera } from './camera.js';
import { VIDEO_SIZES, recordPath, videoSupport } from './record.js';
import { createControls } from '../photo/controls.js';
import { saveBlob } from '../photo/frame.js';

const STORE = 'cesiumLiverpool.tours.paths'; // { name: path }
const DRAFT = 'cesiumLiverpool.tours.draft';
const EMPTY = { name: 'My path', keyframes: [], loop: false, loopDuration: 4, hours: null };

const CSS = `
.tours-editor input[type='number'], .tours-editor input[type='text'], .tours-editor input[type='time'] {
  box-sizing: border-box; min-width: 0; padding: 4px 6px; font: inherit; color: var(--text);
  background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px; color-scheme: dark;
}
.tours-keys { list-style: none; margin: 6px 0; padding: 0; max-height: 270px; overflow-y: auto; }
.tours-key { display: flex; align-items: center; gap: 2px; padding: 3px 4px; border-radius: 6px; background: var(--bg-2); }
.tours-key b { flex: 1; padding-left: 4px; white-space: nowrap; }
.tours-key button { border: 0; background: none; color: var(--text); font: inherit; cursor: pointer; padding: 3px 5px; border-radius: 5px; }
.tours-key button:hover, .tours-key button:focus-visible { background: var(--bg-3); }
.tours-key button:disabled { opacity: 0.25; cursor: default; }
.tours-leg { display: flex; align-items: center; gap: 6px; padding: 3px 4px 3px 18px; color: var(--muted); font-size: 12px; }
.tours-leg input { width: 58px; }
.tours-leg select { flex: 1; min-width: 0; }
.tours-line { display: flex; align-items: center; gap: 6px; }
.tours-line input[type='text'], .tours-line select, .tours-line input[type='range'] { flex: 1; min-width: 0; }
.tours-line .btn { width: auto; }
.tours-editor .window-body > .btn-group, .tours-editor details > .btn { margin: 6px 0; }
.tours-editor details { border-top: 1px solid var(--bg-3); padding: 4px 0; }
.tours-editor summary { cursor: pointer; font-weight: 600; padding: 4px 0; }
.tours-rec { position: fixed; inset: 0; z-index: 3000; display: flex; align-items: flex-end; justify-content: center; padding-bottom: 48px; }
.tours-rec > div { background: var(--bg); color: var(--text); font: 13px var(--font); border-radius: var(--radius); padding: 14px 18px; min-width: 280px; box-shadow: 0 6px 30px rgba(0, 0, 0, 0.5); }
.tours-rec progress { width: 100%; margin: 8px 0; }
`;

const MODE_NOTES = {
  live: 'Films the path as it plays, so it can only be as smooth as your screen. Keep this tab in front while it records.',
  smooth: 'Waits for sharp tiles at every frame, so it takes far longer than the video lasts. Cars, birds and water keep their own speed meanwhile, so they look fast: turn them off first if that matters.',
};

export function openEditor(ctx, { light, onClose }) {
  const { Cesium, scene, settings, ui, render } = ctx;
  const { el } = ui;
  const cam = createCamera(ctx);
  const C = createControls(ctx);

  let path = structuredClone(EMPTY);
  let track = null; // the path, compiled
  let time = 0;
  let playing = false;
  let last = 0;
  let hourSet = 0;
  let removeTick = null;
  let stopListening = null;
  let recording = null; // AbortController
  let closed = false;

  // ---- storage ----
  const read = (key) => {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null');
    } catch {
      return null;
    }
  };
  const write = (key, value) => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  };
  const keepDraft = () => write(DRAFT, path.keyframes.length ? path : null);
  try {
    path = normalisePath(read(DRAFT));
  } catch {
    /* no draft */
  }

  const style = el('style', { 'data-feature': 'tours-editor', text: CSS });
  document.head.append(style);

  // ---- the path in the scene ----
  const lines = scene.primitives.add(new Cesium.PolylineCollection());
  const points = scene.primitives.add(new Cesium.PointPrimitiveCollection());
  const labels = scene.primitives.add(new Cesium.LabelCollection());
  const colour = Cesium.Color.fromCssColorString('#ffb13b');
  const showPath = (on) => (lines.show = points.show = labels.show = on);

  function drawPath() {
    lines.removeAll();
    points.removeAll();
    labels.removeAll();
    if (track?.legs) {
      const n = Math.min(1500, track.legs * 40);
      const positions = [];
      for (let i = 0; i <= n; i++) {
        const p = track.at(path.loop && i === n ? 0 : (track.duration * i) / n); // a loop ends where it starts
        positions.push(Cesium.Cartesian3.fromDegrees(p.lon, p.lat, p.height));
      }
      lines.add({ positions, width: 3, material: Cesium.Material.fromType('Color', { color: colour }) });
    }
    path.keyframes.forEach((k, i) => {
      const position = Cesium.Cartesian3.fromDegrees(k.lon, k.lat, k.height);
      // Nothing for a keyframe the camera is standing in: it would fill the view.
      const distanceDisplayCondition = new Cesium.DistanceDisplayCondition(15, 60000);
      points.add({ position, pixelSize: 11, color: colour, outlineColor: Cesium.Color.BLACK, outlineWidth: 1.5, distanceDisplayCondition });
      labels.add({
        position,
        text: String(i + 1),
        font: '600 15px Inter, sans-serif',
        fillColor: Cesium.Color.WHITE,
        outlineColor: Cesium.Color.BLACK,
        outlineWidth: 4,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: new Cesium.Cartesian2(0, -17),
        horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
        distanceDisplayCondition,
      });
    });
    render.request();
  }

  // ---- changing the path ----
  /** Call after any change: recompile, redraw, remember. */
  function changed({ list = true } = {}) {
    if (path.keyframes.length < 2) stop();
    track = path.keyframes.length ? compile(path) : null;
    time = Math.min(time, track?.duration ?? 0);
    keepDraft();
    drawPath();
    if (list) drawList();
    sync();
  }

  function add() {
    if (recording) return;
    stop();
    const pose = cam.pose();
    const keys = path.keyframes;
    const prev = keys[keys.length - 1];
    if (prev) prev.duration = suggestDuration(prev, pose);
    keys.push({ ...pose, duration: 4, ease: 'steady' });
    if (path.loop) path.loopDuration = suggestDuration(pose, keys[0]);
    changed();
    listEl.scrollTop = listEl.scrollHeight;
  }
  function replace(i) {
    Object.assign(path.keyframes[i], cam.pose());
    changed();
  }
  function move(i, by) {
    const k = path.keyframes;
    [k[i], k[i + by]] = [k[i + by], k[i]];
    changed();
  }
  function remove(i) {
    path.keyframes.splice(i, 1);
    changed();
  }
  function goTo(i) {
    stop();
    time = track.starts[i] ?? 0;
    cam.takeOver();
    cam.set(path.keyframes[i]);
    sync();
  }
  function suggestAll() {
    const k = path.keyframes;
    for (let i = 0; i + 1 < k.length; i++) k[i].duration = suggestDuration(k[i], k[i + 1]);
    if (k.length > 1) path.loopDuration = suggestDuration(k[k.length - 1], k[0]);
    changed();
  }
  function setPath(p) {
    stop();
    light.giveBack();
    path = p;
    time = 0;
    changed();
    nameInput.value = path.name;
  }

  // ---- preview ----
  function show(t, now = true) {
    time = t;
    cam.set(track.at(time));
    const hour = hourAt(path, time, track.duration);
    const clockNow = performance.now();
    if (hour !== null && (now || clockNow - hourSet > 200)) {
      hourSet = clockNow;
      light.use({ hour: Math.round(hour * 100) / 100 });
    }
  }
  function tick() {
    const now = performance.now();
    const dt = Math.min(0.4, (now - last) / 1000); // no leap after a stall
    last = now;
    const t = time + dt;
    if (t >= track.duration && !path.loop) {
      show(track.duration);
      stop();
      return;
    }
    show(t % track.duration, false);
    syncTime();
  }
  function play() {
    if (playing || recording || !track?.legs) return;
    if (time >= track.duration - 0.01) time = 0;
    playing = true;
    cam.takeOver();
    showPath(false); // the camera would fly along inside the line
    last = performance.now();
    removeTick = scene.preUpdate.addEventListener(tick);
    stopListening = cam.onUser(stop);
    render.setAnimating('tours-path', true);
    sync();
  }
  function stop() {
    if (!playing) return;
    playing = false;
    removeTick();
    stopListening();
    render.setAnimating('tours-path', false);
    showPath(true);
    render.request();
    sync();
  }

  // ---- recording ----
  /** Returns the recording (see recordPath), or null if it was cancelled or failed. */
  async function record({ download = true, ...options } = {}) {
    if (recording || !track?.legs) return null;
    stop();
    const size = VIDEO_SIZES[settings.get('tours.videoSize')] ?? VIDEO_SIZES['1080p'];
    const job = { width: size.width, height: size.height, fps: settings.get('tours.videoFps'), mode: settings.get('tours.videoMode'), ...options };
    const start = cam.pose();
    const hadLight = light.borrowed;
    recording = new AbortController();
    const cancel = () => recording?.abort();
    const text = el('div', { text: 'Getting ready…' });
    const bar = el('progress', { max: 1, value: 0 });
    // Covers the page, so the camera and the panel can't be touched meanwhile.
    const cover = el('div', { class: 'tours-rec' }, el('div', { role: 'status' }, text, bar, el('button', { type: 'button', class: 'btn small', text: 'Cancel (Esc)', onclick: cancel })));
    const onKey = (e) => {
      if (e.key === 'Escape') cancel();
      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Tab') e.stopImmediatePropagation();
    };
    document.body.append(cover);
    window.addEventListener('keydown', onKey, true);
    cam.takeOver();
    showPath(false);
    try {
      const r = await recordPath(ctx, path, track, {
        ...job,
        signal: recording.signal,
        light,
        setPose: cam.set,
        onProgress: (p) => {
          bar.value = p.share;
          text.textContent = p.text;
        },
      });
      const slug = path.name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
      const name = `${slug || 'camera-path'}.${r.ext}`;
      if (download) saveBlob(r.blob, name);
      const mb = (r.blob.size / 1e6).toFixed(1);
      const rate = r.frames / r.seconds;
      if (r.soft) ui.toast(`Video saved (${mb} MB). In ${r.soft} of ${r.frames} frames some tiles had not arrived in time.`, { kind: 'warn', timeout: 8000 });
      else if (job.mode === 'live' && rate < job.fps * 0.7) ui.toast(`Video saved (${mb} MB), but this computer only managed ${Math.round(rate)} frames a second. Try “Frame by frame” for a smooth one.`, { kind: 'warn', timeout: 8000 });
      else ui.toast(`Video saved: ${clock(r.seconds)}, ${mb} MB`, { kind: 'success' });
      return { ...r, name };
    } catch (err) {
      if (err?.name !== 'AbortError') {
        console.warn('[tours] recording failed', err);
        ui.toast(`The video could not be made: ${err.message}`, { kind: 'error', timeout: 8000 });
      }
      return null;
    } finally {
      recording = null;
      window.removeEventListener('keydown', onKey, true);
      cover.remove();
      if (!hadLight || closed) light.giveBack();
      cam.set(start);
      if (!closed) {
        showPath(true);
        sync();
      }
    }
  }

  // ---- window ----
  const win = ui.window('tours-editor', { title: 'Camera path', width: 330, position: 'right', className: 'tours-editor', onClose: () => close() });
  const btn = (label, hint, onclick, cls = 'btn small') => el('button', { type: 'button', class: cls, text: label, title: hint, onclick });
  const icon = (label, hint, onclick, disabled) => el('button', { type: 'button', text: label, title: hint, 'aria-label': hint, disabled, onclick });
  const line = (...items) => el('div', { class: 'row tours-line' }, ...items);

  const listEl = el('ol', { class: 'tours-keys' });
  const total = el('div', { class: 'note' });
  const playBtn = btn('▶ Preview', 'Play the camera move', () => (playing ? stop() : play()));
  const at = el('span');
  const scrub = el('input', {
    type: 'range', min: 0, max: 1, step: 0.001, value: 0, 'aria-label': 'Position along the path',
    oninput: () => {
      if (!track) return;
      const t = Number(scrub.value) * track.duration;
      stop();
      cam.takeOver();
      show(t);
      syncTime();
    },
  });

  const check = (label, onchange) => {
    const input = el('input', { type: 'checkbox', onchange: () => onchange(input.checked) });
    return { input, row: el('div', { class: 'row' }, el('label', { class: 'toggle' }, input, el('span', { class: 'switch' }), el('span', { class: 'label', text: label }))) };
  };
  const loop = check('Loop back to the start', (on) => {
    path.loop = on;
    if (on && path.keyframes.length > 1) path.loopDuration = suggestDuration(path.keyframes.at(-1), path.keyframes[0]);
    changed();
  });
  const hours = check('Change the time of day along the way', (on) => {
    path.hours = on ? { from: 17, to: 22 } : null;
    if (!on) light.giveBack();
    changed();
  });
  const hourInput = (key, label) =>
    el('input', {
      type: 'time', 'aria-label': label,
      onchange: (e) => {
        const [h, m] = e.target.value.split(':').map(Number);
        if (!path.hours || !Number.isFinite(h)) return;
        path.hours[key] = h + m / 60;
        changed({ list: false });
      },
    });
  const from = hourInput('from', 'Time at the start');
  const to = hourInput('to', 'Time at the end');
  const hourRow = line('From', from, 'to', to);
  const asTime = (h) => {
    const m = Math.round(h * 60) % 1440;
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  };

  // ---- saving and opening ----
  const nameInput = el('input', { type: 'text', maxlength: 80, 'aria-label': 'Name of the path', oninput: () => { path.name = nameInput.value; keepDraft(); } });
  const savedSelect = el('select', { 'aria-label': 'Saved paths' });
  const savedRow = line(savedSelect, btn('Open', 'Open this path in place of the one being edited', () => load(savedSelect.value)), btn('Delete', 'Delete this saved path', () => forget(savedSelect.value)));
  const fileInput = el('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: async () => {
    const f = fileInput.files[0];
    fileInput.value = '';
    if (!f) return;
    try {
      if (f.size > 2e6) throw new Error('the file is too big for a camera path');
      setPath(importPath(await f.text()));
      ui.toast(`Opened “${path.name}”`, { kind: 'success' });
    } catch (err) {
      ui.toast(`Couldn’t open ${f.name}: ${err.message}`, { kind: 'error', timeout: 6000 });
    }
  } });
  const saved = () => {
    const all = read(STORE);
    return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
  };
  function listSaved(select) {
    const names = Object.keys(saved()).sort((a, b) => a.localeCompare(b));
    savedSelect.replaceChildren(...names.map((n) => el('option', { value: n, text: n })));
    if (select) savedSelect.value = select;
    savedRow.style.display = names.length ? '' : 'none';
  }
  function save() {
    if (!path.keyframes.length) return;
    path.name = nameInput.value.trim() || 'My path';
    nameInput.value = path.name;
    const others = Object.entries(saved()).filter(([n]) => n !== path.name);
    if (write(STORE, Object.fromEntries([...others, [path.name, path]]))) ui.toast(`Saved “${path.name}” in this browser`, { kind: 'success' });
    else ui.toast('There is no room left in this browser’s storage. Export the path to a file instead.', { kind: 'error' });
    listSaved(path.name);
  }
  function load(name) {
    try {
      setPath(normalisePath(saved()[name]));
    } catch (err) {
      ui.toast(`Couldn’t open that path: ${err.message}`, { kind: 'error' });
    }
  }
  function forget(name) {
    write(STORE, Object.fromEntries(Object.entries(saved()).filter(([n]) => n !== name)));
    listSaved();
  }
  function exportFile() {
    if (path.keyframes.length) saveBlob(new Blob([exportPath(path)], { type: 'application/json' }), 'camera-path.json');
  }

  // ---- video ----
  const can = videoSupport();
  if (!can[settings.get('tours.videoMode')] && (can.live || can.smooth)) settings.set('tours.videoMode', can.live ? 'live' : 'smooth');
  const recBtn = btn('⏺ Record video', 'Make a video file of this camera move', () => record(), 'btn');
  const modeNote = C.note(MODE_NOTES[settings.get('tours.videoMode')]);
  const offMode = settings.onChange('tours.videoMode', (m) => (modeNote.textContent = MODE_NOTES[m] ?? ''));
  const modes = [can.live && { value: 'live', label: 'Live (quick)' }, can.smooth && { value: 'smooth', label: 'Frame by frame (slow, smooth)' }].filter(Boolean);
  const video = modes.length
    ? [
        C.select('Size', 'tours.videoSize', Object.entries(VIDEO_SIZES).map(([value, { label }]) => ({ value, label }))),
        C.select('Frames a second', 'tours.videoFps', [24, 30, 60].map((v) => ({ value: v, label: String(v) }))),
        C.select('How', 'tours.videoMode', modes),
        modeNote,
        recBtn,
        can.smooth ? null : C.note('“Frame by frame” needs Chrome or Edge 94, Firefox 130 on a computer, Safari 16.4, or newer.'),
        C.note('Map credits are written on the video.'),
      ]
    : [C.note('This browser can’t record video. Chrome, Edge, Firefox and recent versions of Safari can.')];

  win.body.append(
    btn('+ Add this view', 'Add the current camera view to the path', add, 'btn'),
    listEl,
    line(playBtn, scrub, at),
    total,
    loop.row,
    hours.row,
    hourRow,
    el('div', { class: 'btn-group' }, btn('Suggest times', 'Set every leg to a comfortable length for its distance', suggestAll), btn('Start again', 'Remove every view', () => setPath(structuredClone(EMPTY)))),
    el('details', {}, el('summary', { text: 'Save and open' }),
      line(nameInput, btn('Save', 'Save in this browser', save)),
      savedRow,
      el('div', { class: 'btn-group' }, btn('Export file', 'Download the path as JSON', exportFile), btn('Import file', 'Open a path from a JSON file', () => fileInput.click())),
      fileInput),
    el('details', { open: true }, el('summary', { text: 'Video' }), ...video.filter(Boolean)),
  );

  function drawList() {
    const keys = path.keyframes;
    const seconds = (value, label, set) => {
      const input = el('input', { type: 'number', min: 0.5, max: 600, step: 0.5, value, 'aria-label': label });
      input.addEventListener('change', () => {
        const v = Cesium.Math.clamp(Number(input.value) || 4, 0.5, 600);
        input.value = v;
        set(v);
        changed({ list: false });
      });
      return input;
    };
    const easing = (k, i) => {
      const s = el('select', { 'aria-label': `How leg ${i + 1} starts and stops` }, Object.entries(EASES).map(([value, { label }]) => el('option', { value, text: label })));
      s.value = k.ease;
      s.addEventListener('change', () => {
        k.ease = s.value;
        changed({ list: false });
      });
      return s;
    };
    listEl.replaceChildren(
      ...keys.flatMap((k, i) => {
        const end = i === keys.length - 1;
        const row = el('li', { class: 'tours-key' },
          el('b', { text: `View ${i + 1}` }),
          icon('👁', `Go to view ${i + 1}`, () => goTo(i)),
          icon('⟳', `Replace view ${i + 1} with the current camera`, () => replace(i)),
          icon('↑', `Move view ${i + 1} up`, () => move(i, -1), i === 0),
          icon('↓', `Move view ${i + 1} down`, () => move(i, 1), end),
          icon('✕', `Remove view ${i + 1}`, () => remove(i)));
        if (end && (!path.loop || keys.length < 2)) return [row];
        const leg = end
          ? seconds(path.loopDuration, 'Seconds back to the start', (v) => (path.loopDuration = v))
          : seconds(k.duration, `Seconds from view ${i + 1} to view ${i + 2}`, (v) => (k.duration = v));
        return [row, el('li', { class: 'tours-leg' }, end ? '↺' : '↓', leg, 's', easing(k, i))];
      }),
    );
  }
  function syncTime() {
    scrub.value = track?.duration ? time / track.duration : 0;
    at.textContent = clock(time);
  }
  function sync() {
    if (closed) return;
    const n = path.keyframes.length;
    playBtn.textContent = playing ? '⏸ Pause' : '▶ Preview';
    playBtn.disabled = scrub.disabled = recBtn.disabled = !track?.legs;
    total.textContent = n === 0 ? 'Move the camera to where the shot starts and add that view.' : n === 1 ? 'Now move the camera and add another view.' : `${n} views, ${clock(track.duration)} long`;
    loop.input.checked = path.loop;
    hours.input.checked = !!path.hours;
    hourRow.style.display = path.hours ? '' : 'none';
    if (path.hours) {
      from.value = asTime(path.hours.from);
      to.value = asTime(path.hours.to);
    }
    syncTime();
  }

  function close() {
    if (closed) return;
    stop();
    closed = true;
    recording?.abort();
    offMode();
    C.off();
    light.giveBack();
    for (const p of [lines, points, labels]) scene.primitives.remove(p);
    style.remove();
    win.close();
    render.request();
    onClose?.();
  }

  nameInput.value = path.name;
  listSaved();
  changed();

  return {
    add, play, stop, record, close, setPath, goTo, save, load,
    support: can,
    cancel: () => recording?.abort(),
    seek: (t) => track && show(Math.min(t, track.duration)),
    get path() { return path; },
    get duration() { return track?.duration ?? 0; },
    get time() { return time; },
    get playing() { return playing; },
    get recording() { return !!recording; },
  };
}
