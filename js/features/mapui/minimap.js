// The overview map: water and main roads drawn once into two bitmaps (one for
// the whole-city view, one sharper for zooming in), then copied behind the
// camera marker. After the first draw a redraw is one drawImage() and a few
// lines, and it only happens when the camera, the zoom or the size changes.

import { fetchJson } from '../../core/geo.js';
import { EXTENT, ASPECT, makeView } from './projection.js';

const MAX_ZOOM = 12;
const LAND = '#2c2a36';
const WATER = '#31597f';
const ROAD = { motorway: ['#f2a65a', 2], trunk: ['#d9b36a', 1.5], primary: ['#b9b5c9', 1.1], secondary: ['#7d7990', 0.8] };

const bases = new Map(); // bitmap width -> canvas
let sources = null;

function loadSources() {
  sources ??= Promise.all([fetchJson('data/water.geojson'), fetchJson('data/roads_major.geojson')]).catch((err) => {
    sources = null; // try again next time the map is opened
    throw err;
  });
  return sources;
}

function drawBase([water, roads], width, line) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = Math.round(width / ASPECT);
  const g = canvas.getContext('2d');
  const view = makeView({ w: canvas.width, h: canvas.height });
  g.fillStyle = LAND;
  g.fillRect(0, 0, canvas.width, canvas.height);
  const trace = (coords) => coords.forEach(([lon, lat], i) => g[i ? 'lineTo' : 'moveTo'](...view.toPx(lon, lat)));

  g.fillStyle = WATER;
  for (const f of water.features) {
    const { type, coordinates } = f.geometry;
    for (const poly of type === 'MultiPolygon' ? coordinates : [coordinates]) {
      g.beginPath(); // one fill per polygon: overlapping ones would cancel out under even-odd
      for (const ring of poly) trace(ring);
      g.fill('evenodd');
    }
  }

  g.lineCap = g.lineJoin = 'round';
  for (const kind of ['secondary', 'primary', 'trunk', 'motorway']) {
    const [color, w] = ROAD[kind];
    g.strokeStyle = color;
    g.lineWidth = w * line;
    g.beginPath();
    for (const f of roads.features) if (String(f.properties.k).startsWith(kind)) trace(f.geometry.coordinates);
    g.stroke();
  }
  return canvas;
}

/**
 * onMove(lon, lat, fly): the user clicked a place (fly = true) or is dragging
 * across the map; onZoom(zoom) and onResize(w, h) when those change.
 */
export function createMinimap({ el, w, h, zoom, onMove, onZoom, onResize }) {
  const canvas = el('canvas', { 'aria-label': 'Overview map. Click to move the view there.', role: 'img' });
  const msg = el('div', { class: 'mapui-mini-msg', text: 'Drawing the map…' });
  const button = (text, label, fn) => el('button', { type: 'button', title: label, 'aria-label': label, text, onclick: fn });
  const grip = el('div', { class: 'mapui-mini-grip', title: 'Drag to resize' });
  const root = el(
    'div',
    { class: 'mapui-box mapui-mini' },
    canvas,
    msg,
    el('div', { class: 'mapui-mini-zoom' }, button('+', 'Zoom the overview in', () => setZoom(zoom * 1.6)), button('−', 'Zoom the overview out', () => setZoom(zoom / 1.6))),
    grip,
  );
  let data = null;
  let cam = null; // { lon, lat, heading, fov, target: [lon, lat] | null }
  let view = null;
  let frozen = null; // map centre, held still while dragging
  let raf = 0;
  let dead = false;

  function base() {
    const width = zoom > 2.2 ? 2600 : 900;
    if (!bases.has(width)) bases.set(width, drawBase(data, width, width > 1000 ? 2.6 : 1.9));
    return bases.get(width);
  }

  function size() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    root.style.width = `${w}px`;
    root.style.height = `${h}px`;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }

  function draw() {
    raf = 0;
    if (dead || !data || !cam) return;
    const g = canvas.getContext('2d');
    g.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
    view = makeView({ w, h, zoom, centre: frozen ?? cam.target ?? [cam.lon, cam.lat] });
    g.fillStyle = LAND;
    g.fillRect(0, 0, w, h);
    const [x0, y0] = view.toPx(EXTENT.west, EXTENT.north);
    const [x1, y1] = view.toPx(EXTENT.east, EXTENT.south);
    g.drawImage(base(), x0, y0, x1 - x0, y1 - y0);

    // the part of the ground in view: a cone from the camera past the point being looked at
    const at = view.toPx(cam.lon, cam.lat);
    const to = cam.target && view.toPx(...cam.target);
    const reach = to ? Math.hypot(to[0] - at[0], to[1] - at[1]) : 40;
    const len = Math.max(16, Math.min(reach * 1.5, w));
    const a0 = cam.heading - Math.PI / 2;
    g.beginPath();
    g.moveTo(...at);
    g.arc(...at, len, a0 - cam.fov / 2, a0 + cam.fov / 2);
    g.closePath();
    const fade = g.createRadialGradient(...at, 0, ...at, len);
    fade.addColorStop(0, 'rgba(15, 229, 128, 0.55)');
    fade.addColorStop(1, 'rgba(15, 229, 128, 0.06)');
    g.fillStyle = fade;
    g.fill();
    if (to) {
      g.strokeStyle = '#fff';
      g.lineWidth = 1.5;
      g.beginPath();
      g.arc(...to, 3.5, 0, Math.PI * 2);
      g.stroke();
    }
    // the camera itself, kept at the edge if it is off the map
    const x = Math.max(7, Math.min(w - 7, at[0]));
    const y = Math.max(7, Math.min(h - 7, at[1]));
    g.save();
    g.translate(x, y);
    g.rotate(cam.heading);
    g.beginPath();
    g.moveTo(0, -7);
    g.lineTo(5, 5.5);
    g.lineTo(0, 2.8);
    g.lineTo(-5, 5.5);
    g.closePath();
    g.fillStyle = '#0fe580';
    g.strokeStyle = '#17151d';
    g.lineWidth = 1.5;
    g.stroke();
    g.fill();
    g.restore();
  }
  const redraw = () => (raf ||= requestAnimationFrame(draw));

  function setZoom(z) {
    const next = Math.max(1, Math.min(MAX_ZOOM, z));
    if (next === zoom) return;
    zoom = next;
    onZoom(zoom);
    redraw();
  }

  const at = (e) => {
    const r = canvas.getBoundingClientRect();
    return view.toLonLat(e.clientX - r.left, e.clientY - r.top);
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button || !view) return;
    e.preventDefault();
    capture(canvas, e.pointerId);
    frozen = view.centre;
    let dragged = false;
    const move = (m) => {
      if (!dragged && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 4) return;
      dragged = true;
      onMove(...at(m), false);
    };
    const end = (m) => {
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', end);
      canvas.removeEventListener('pointercancel', end);
      if (m.type === 'pointerup' && !dragged) onMove(...at(m), true);
      frozen = null;
      redraw();
    };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      setZoom(zoom * Math.exp(-Math.sign(e.deltaY) * 0.22));
    },
    { passive: false },
  );

  // The map sits at the bottom right, so it grows up and to the left.
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const r = root.getBoundingClientRect();
    const from = { w, h };
    capture(grip, e.pointerId);
    const move = (m) => {
      w = Math.round(Math.max(140, Math.min(520, from.w + e.clientX - m.clientX)));
      h = Math.round(Math.max(110, Math.min(420, from.h + e.clientY - m.clientY)));
      root.style.left = `${r.right - w}px`;
      root.style.top = `${r.bottom - h}px`;
      size();
      draw();
    };
    const end = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', end);
      grip.removeEventListener('pointercancel', end);
      onResize(w, h);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  });

  size();
  loadSources().then(
    (d) => {
      if (dead) return;
      data = d;
      msg.remove();
      redraw();
    },
    (err) => {
      console.warn('[mapui] overview map data failed to load', err);
      msg.textContent = 'The overview map could not be loaded.';
    },
  );

  return {
    root,
    setCamera(c) {
      cam = c;
      redraw();
    },
    get view() {
      return view;
    },
    destroy() {
      dead = true;
      cancelAnimationFrame(raf);
      root.remove();
      bases.clear(); // about 25 MB of bitmaps; the browser's cache makes reopening quick
      sources = null;
    },
  };
}

function capture(node, pointerId) {
  try {
    node.setPointerCapture(pointerId);
  } catch {
    /* synthetic or already-released pointer */
  }
}
