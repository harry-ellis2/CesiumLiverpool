// Notes: the data behind annotations. Checking, measuring, moving, packing into
// a link and converting to and from a layer. Pure.
//
// A note is { id, type, title, text, color, at, coords, radius?, height? }
//   pin     coords [lon, lat], height = ellipsoid metres of the spot clicked
//   line    coords [[lon, lat], ...]
//   area    coords [[lon, lat], ...]          (not closed)
//   circle  coords [lon, lat] of the centre, radius in metres
//   sketch  coords [[[lon, lat], ...], ...]   one list per pen stroke
//
// Notes also arrive from links and files written by other people, so everything
// passes through cleanNote() first.

import { inflateRaw } from './zip.js';

export const NOTE_TYPES = { pin: 'Note', line: 'Line', area: 'Area', circle: 'Circle', sketch: 'Sketch' };
export const NOTE_COLORS = ['#f2a600', '#338ced', '#e76624', '#00a888', '#e24d8b', '#9887ef', '#ffffff'];
/** Longest #notes= value worth making: chat and mail programs cut off links beyond a few thousand characters. */
export const MAX_LINK = 4000;
const MAX = { notes: 2000, points: 20000, title: 120, text: 5000 };

let serial = 0;
export const newId = () => `${Date.now().toString(36)}-${(serial++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** An untrusted note -> a valid one with a fresh id, or null. */
export function cleanNote(n) {
  if (!n || typeof n !== 'object' || !Object.hasOwn(NOTE_TYPES, n.type)) return null;
  const pt = (c) => (Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90 ? [c[0], c[1]] : null);
  const list = (cs, min) => {
    if (!Array.isArray(cs) || cs.length > MAX.points) return null;
    const out = cs.map(pt);
    return out.length >= min && out.every(Boolean) ? out : null;
  };
  let coords;
  if (n.type === 'pin' || n.type === 'circle') coords = pt(n.coords);
  else if (n.type === 'sketch') {
    if (!Array.isArray(n.coords) || !n.coords.length || n.coords.length > 1000) return null;
    coords = n.coords.map((s) => list(s, 2));
    if (!coords.every(Boolean) || coords.reduce((a, s) => a + s.length, 0) > MAX.points) return null;
  } else coords = list(n.coords, n.type === 'area' ? 3 : 2);
  if (!coords) return null;
  const out = {
    id: newId(),
    type: n.type,
    title: String(n.title ?? '').slice(0, MAX.title),
    text: String(n.text ?? '').slice(0, MAX.text),
    color: /^#[0-9a-f]{6}$/i.test(n.color) ? n.color.toLowerCase() : NOTE_COLORS[0],
    at: Number.isFinite(n.at) ? n.at : 0,
    coords,
  };
  if (n.type === 'circle') {
    if (!(n.radius > 0 && n.radius < 1e6)) return null;
    out.radius = n.radius;
  }
  if (n.type === 'pin' && Number.isFinite(n.height) && Math.abs(n.height) < 20000) out.height = n.height;
  return out;
}

// ---------------------------------------------------------------------------
// Geometry, in metres on a plane around the shape: fine at city scale
// ---------------------------------------------------------------------------

const RAD = Math.PI / 180;
const metres = (lat) => {
  const p = lat * RAD;
  return [111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p) + 0.118 * Math.cos(5 * p), 111132.92 - 559.82 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p)];
};
const strokes = (n) => (n.type === 'sketch' ? n.coords : n.type === 'pin' || n.type === 'circle' ? [[n.coords]] : [n.coords]);

/** Middle of the note's box. */
export function centreOf(n) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of strokes(n)) for (const [x, y] of s) (b[0] = Math.min(b[0], x)), (b[1] = Math.min(b[1], y)), (b[2] = Math.max(b[2], x)), (b[3] = Math.max(b[3], y));
  return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
}

export function moveNote(n, [lon, lat]) {
  const [cx, cy] = centreOf(n);
  const k = metres(cy)[0] / metres(lat)[0]; // keep its width in metres when it moves north or south
  const go = ([x, y]) => [lon + (x - cx) * k, lat + (y - cy)];
  const coords = n.type === 'sketch' ? n.coords.map((s) => s.map(go)) : n.type === 'pin' || n.type === 'circle' ? [lon, lat] : n.coords.map(go);
  return { ...n, coords };
}

/** { length } of a line or sketch, { area, perimeter } of an area or circle, in metres; {} for a pin. */
export function measureNote(n) {
  if (n.type === 'pin') return {};
  if (n.type === 'circle') return { area: Math.PI * n.radius ** 2, perimeter: 2 * Math.PI * n.radius };
  const [mx, my] = metres(centreOf(n)[1]);
  const len = (s) => s.reduce((a, p, i) => (i ? a + Math.hypot((p[0] - s[i - 1][0]) * mx, (p[1] - s[i - 1][1]) * my) : 0), 0);
  if (n.type !== 'area') return { length: strokes(n).reduce((a, s) => a + len(s), 0) };
  const r = [...n.coords, n.coords[0]], [ox, oy] = r[0];
  let a = 0;
  for (let i = 1; i < r.length; i++) a += (r[i - 1][0] - ox) * (r[i][1] - oy) - (r[i][0] - ox) * (r[i - 1][1] - oy);
  return { area: Math.abs(a / 2) * mx * my, perimeter: len(r) };
}

/** A closed ring of [lon, lat] around a centre. */
export function circleRing([lon, lat], radius, n = 72) {
  const [mx, my] = metres(lat);
  return Array.from({ length: n + 1 }, (_, i) => {
    const a = ((i % n) / n) * 2 * Math.PI;
    return [lon + (Math.cos(a) * radius) / mx, lat + (Math.sin(a) * radius) / my];
  });
}

/** Drop the points of a pen stroke that are within `tol` metres of the line without them (Douglas-Peucker). */
export function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const [mx, my] = metres(pts[0][1]);
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const todo = [[0, pts.length - 1]];
  while (todo.length) {
    const [a, b] = todo.pop();
    const ax = pts[a][0] * mx, ay = pts[a][1] * my, dx = pts[b][0] * mx - ax, dy = pts[b][1] * my - ay, d2 = dx * dx + dy * dy;
    let worst = tol, at = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[i][0] * mx - ax, py = pts[i][1] * my - ay;
      const t = d2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / d2)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > worst) (worst = d), (at = i);
    }
    if (at > 0) {
      keep[at] = 1;
      todo.push([a, at], [at, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

const TYPE_IDS = Object.keys(NOTE_TYPES);
const b64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/** Coordinates as steps in millionths of a degree (about 10 cm), which compress well. */
const pack = (s) => {
  let x = 0, y = 0;
  return s.flatMap(([lon, lat]) => {
    const a = Math.round(lon * 1e6), b = Math.round(lat * 1e6);
    const d = [a - x, b - y];
    (x = a), (y = b);
    return d;
  });
};
const unpack = (d) => {
  const out = [];
  let x = 0, y = 0;
  for (let i = 0; i + 1 < d.length; i += 2) out.push([(x += d[i]) / 1e6, (y += d[i + 1]) / 1e6]);
  return out;
};

/** Notes -> the text after #notes= (URL-safe; not encrypted: anyone with the link can read it). */
export async function encodeNotes(notes) {
  const list = notes.map((n) => {
    const size = n.type === 'circle' ? +n.radius.toFixed(1) : n.type === 'pin' && Number.isFinite(n.height) ? +n.height.toFixed(1) : 0;
    return [TYPE_IDS.indexOf(n.type), n.title, n.text, n.color.slice(1), size, ...strokes(n).map(pack)];
  });
  const raw = new TextEncoder().encode(JSON.stringify([1, list]));
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return b64(new Uint8Array(await new Response(stream).arrayBuffer()));
}

/** The reverse. Returns only valid notes; throws if the text is damaged or unpacks to something huge. */
export async function decodeNotes(text) {
  let data;
  try {
    const raw = await inflateRaw(unb64(text), 2e6);
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new Error('The notes in this link are damaged. It may have been cut short when it was copied.');
  }
  if (!Array.isArray(data) || data[0] !== 1 || !Array.isArray(data[1])) throw new Error('The notes in this link were made by a different version of the viewer.');
  return data[1]
    .slice(0, MAX.notes)
    .map((r) => {
      if (!Array.isArray(r) || !r.slice(5).every((s) => Array.isArray(s) && s.every(Number.isFinite))) return null;
      const type = TYPE_IDS[r[0]], lines = r.slice(5).map(unpack);
      const coords = type === 'sketch' ? lines : type === 'pin' || type === 'circle' ? lines[0]?.[0] : lines[0];
      return cleanNote({ type, title: r[1], text: r[2], color: `#${r[3]}`, coords, radius: r[4], height: type === 'pin' && r[4] !== 0 ? r[4] : undefined });
    })
    .filter(Boolean);
}

/** A location hash with `notes` set to `value` ('' removes it), other parameters untouched. */
export function setHashNotes(hash, value) {
  const rest = hash.replace(/^#/, '').split('&').filter((kv) => kv && !kv.startsWith('notes='));
  if (value) rest.push(`notes=${value}`);
  return rest.length ? `#${rest.join('&')}` : '';
}
export const getHashNotes = (hash) => /(?:^#?|&)notes=([\w-]+)/.exec(hash)?.[1] || null;

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

export function noteGeometry(n) {
  if (n.type === 'pin') return { type: 'Point', coordinates: n.coords };
  if (n.type === 'line') return { type: 'LineString', coordinates: n.coords };
  if (n.type === 'sketch') return n.coords.length === 1 ? { type: 'LineString', coordinates: n.coords[0] } : { type: 'MultiLineString', coordinates: n.coords };
  return { type: 'Polygon', coordinates: [n.type === 'circle' ? circleRing(n.coords, n.radius) : [...n.coords, n.coords[0]]] };
}

const COLS = [['title', 'text'], ['text', 'text'], ['note_type', 'text'], ['colour', 'text'], ['created', 'text'], ['radius_m', 'number'], ['height_m', 'number'], ['centre_lon', 'number'], ['centre_lat', 'number']];

/** Notes as a layer, ready for export.js. */
export function notesToLayer(notes) {
  return {
    columns: COLS.map(([name, type]) => ({ name, type })),
    geoms: notes.map(noteGeometry),
    rows: notes.map((n) => [n.title, n.text, n.type, n.color, n.at ? new Date(n.at).toISOString() : null, n.radius ?? null, n.height ?? null, ...(n.type === 'circle' ? n.coords : [null, null])]),
  };
}

/** Notes from a GeoJSON file this viewer exported. */
export function notesFromGeoJson(fc) {
  return (Array.isArray(fc?.features) ? fc.features : [])
    .slice(0, MAX.notes)
    .map((f) => {
      const p = f?.properties || {}, c = f?.geometry?.coordinates;
      const type = p.note_type;
      let coords = c;
      if (type === 'circle') coords = [p.centre_lon, p.centre_lat];
      else if (type === 'area') coords = Array.isArray(c?.[0]) ? c[0].slice(0, -1) : null;
      else if (type === 'sketch' && f.geometry?.type === 'LineString') coords = [c];
      return cleanNote({ type, title: p.title, text: p.text, color: p.colour, at: Date.parse(p.created), coords, radius: p.radius_m, height: p.height_m });
    })
    .filter(Boolean);
}
