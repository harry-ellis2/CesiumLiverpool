// The planner's data: scenes of objects, edits, undo, sums and file formats.
// No Cesium and no DOM, so it's all covered by tests/planner.test.mjs.
//
// Objects are never changed in place: every edit makes new ones. That keeps undo
// cheap (a history step is an array of mostly shared objects) and lets the
// renderer see what changed by comparing references. Kinds:
//   building { ring, storeys, floorH, use, shops, upper, colour, roof, pitch, podium }
//   site     { ring, surface }            cleared ground
//   prop     { asset, scale, colour, group }   a placed model
// and all have { id, type, name, lon, lat, h, raise, rot }: h = ellipsoid height
// of the ground under it, raise = metres above that, rot = bearing of local +x.

import { ASSETS } from './assets.js';
import { area, asRectangle, buildingHeight, buildingParts, centroid, cleanRing, contains, deltaEN, offsetLonLat, perimeter, roofOptions, selfIntersects, storeyUse, toEN, wrapDeg } from './shapes.js';

export const USES = { residential: 'Homes', office: 'Offices', retail: 'Shops', mixed: 'Mixed use' };
export const USE_COLOUR = { residential: '#d9c9ae', office: '#b9c6d3', retail: '#d8b7a0', mixed: '#cfcabf' };
export const SURFACES = { grass: ['Grass', '#6f8f4e'], paving: ['Paving', '#b5b1a8'], earth: ['Bare earth', '#8d7558'] };
export const LIMITS = { objects: 3000, schemes: 40, corners: 200, storeys: 120 };

/** Default figures behind the homes and jobs estimates (see the note in panel.js). */
export const ASSUMPTIONS = { netGross: 0.8, homeSize: 65, officeJob: 12, shopJob: 17.5 };

let serial = 0;
export const newId = (p = 'o') => `${p}${Date.now().toString(36)}${(serial++).toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;

const num = (v, lo, hi, or) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : or);
const text = (v, or, max = 80) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : or);
const hex = (v, or) => (/^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : or);

/** A clean copy of an object from a file or storage, or null if it can't be used. */
export function sanitiseObject(o) {
  if (!o || typeof o !== 'object') return null;
  const lon = num(o.lon, -180, 180, null), lat = num(o.lat, -89, 89, null), h = num(o.h, -500, 9000, null);
  if (lon === null || lat === null || h === null) return null;
  const base = { id: text(o.id, newId(), 40), type: o.type, name: text(o.name, ''), lon, lat, h, raise: num(o.raise, -50, 1000, 0), rot: wrapDeg(num(o.rot, -1e6, 1e6, 0)) };
  if (o.type === 'prop') {
    if (!Object.hasOwn(ASSETS, o.asset)) return null;
    const out = { ...base, asset: o.asset, scale: num(o.scale, 0.1, 10, 1) };
    if (ASSETS[o.asset].paint) out.colour = hex(o.colour, ASSETS[o.asset].paint);
    if (text(o.group)) out.group = text(o.group, '', 40);
    return out;
  }
  if (!Array.isArray(o.ring) || o.ring.length > LIMITS.corners) return null;
  if (!o.ring.every((p) => Array.isArray(p) && num(p[0], -5000, 5000, null) !== null && num(p[1], -5000, 5000, null) !== null)) return null;
  const ring = cleanRing(o.ring);
  if (ring.length < 3 || area(ring) < 0.5 || selfIntersects(ring)) return null;
  if (o.type === 'site') return { ...base, ring, surface: Object.hasOwn(SURFACES, o.surface) ? o.surface : 'grass' };
  if (o.type !== 'building') return null;
  const use = Object.hasOwn(USES, o.use) ? o.use : 'residential';
  const storeys = Math.round(num(o.storeys, 1, LIMITS.storeys, 4));
  const b = {
    ...base,
    ring,
    storeys,
    floorH: num(o.floorH, 2, 12, 3.1),
    use,
    shops: Math.round(num(o.shops, 0, storeys, 1)),
    upper: o.upper === 'office' ? 'office' : 'residential',
    colour: hex(o.colour, USE_COLOUR[use]),
    roof: ['flat', 'hip', 'gable'].includes(o.roof) ? o.roof : 'flat',
    pitch: num(o.pitch, 5, 70, 35),
  };
  const p = o.podium;
  b.podium = p && typeof p === 'object' ? { storeys: Math.round(num(p.storeys, 1, storeys, 2)), setback: num(p.setback, 0.5, 200, 6) } : null;
  return b;
}

// ---------------------------------------------------------------------------
// Heights: everything sits on the ground model
// ---------------------------------------------------------------------------

/** Ground under an object: { mean, min, max }, or null outside the model. */
export function groundUnder(o, terrain) {
  if (!terrain) return null;
  const pts = [[0, 0], ...(o.ring || [])];
  if (o.ring) o.ring.forEach((p, i) => pts.push([(p[0] + o.ring[(i + 1) % o.ring.length][0]) / 2, (p[1] + o.ring[(i + 1) % o.ring.length][1]) / 2]));
  let sum = 0, n = 0, min = Infinity, max = -Infinity;
  for (const p of pts) {
    const g = terrain.ground(...offsetLonLat(o.lon, o.lat, ...toEN(p, o.rot)));
    if (!Number.isFinite(g)) continue;
    sum += g;
    n++;
    min = Math.min(min, g);
    max = Math.max(max, g);
  }
  return n ? { mean: sum / n, min, max } : null;
}

/**
 * Ground height for a new footprint. The ground model is a 25 m grid, so it can
 * be a metre out; corners clicked on the ground correct it. Clicks more than 3 m
 * away from it landed on a roof, a tree or a car and are ignored.
 */
export function baseHeight(o, terrain, clicks = []) {
  const g = groundUnder(o, terrain);
  if (!g) {
    const hs = clicks.map((c) => c.height).filter(Number.isFinite);
    return hs.length ? Math.min(...hs) : 55;
  }
  const off = clicks.map((c) => c.height - terrain.ground(c.lon, c.lat)).filter((d) => Math.abs(d) < 3).sort((a, b) => a - b);
  return g.mean + (off.length ? off[Math.floor(off.length / 2)] : 0);
}

/** `next` follows the ground from where `prev` stood: keeps any offset it had. */
function reground(prev, next, terrain) {
  const a = groundUnder(prev, terrain), b = groundUnder(next, terrain);
  return a && b ? { ...next, h: prev.h + b.mean - a.mean } : next;
}

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

export const centreOf = (objs) => [objs.reduce((s, o) => s + o.lon, 0) / objs.length, objs.reduce((s, o) => s + o.lat, 0) / objs.length];

export function moveObjects(objs, east, north, terrain) {
  return objs.map((o) => {
    const [lon, lat] = offsetLonLat(o.lon, o.lat, east, north);
    return reground(o, { ...o, lon, lat }, terrain);
  });
}
/** Turn clockwise by `deg` about `centre`, as one group. */
export function rotateObjects(objs, deg, centre, terrain) {
  return objs.map((o) => {
    const [e, n] = deltaEN(centre, [o.lon, o.lat]);
    const a = (-deg * Math.PI) / 180;
    const [lon, lat] = offsetLonLat(...centre, e * Math.cos(a) - n * Math.sin(a), e * Math.sin(a) + n * Math.cos(a));
    return reground(o, { ...o, lon, lat, rot: wrapDeg(o.rot + deg) }, terrain);
  });
}
/** Grow or shrink about `centre`. Buildings change footprint, not storeys. */
export function scaleObjects(objs, k, centre, terrain) {
  return objs.map((o) => {
    const [e, n] = deltaEN(centre, [o.lon, o.lat]);
    const [lon, lat] = offsetLonLat(...centre, e * k, n * k);
    const next = { ...o, lon, lat };
    if (o.ring) next.ring = o.ring.map(([x, y]) => [x * k, y * k]);
    else next.scale = Math.min(10, Math.max(0.1, o.scale * k));
    return reground(o, next, terrain);
  });
}
export const raiseObjects = (objs, dz) => objs.map((o) => ({ ...o, raise: Math.min(1000, Math.max(-50, o.raise + dz)) }));

/** Copies beside the originals, with new ids (and new row groups). */
export function duplicateObjects(objs, terrain) {
  const groups = new Map();
  const size = Math.max(...objs.map((o) => (o.ring ? Math.sqrt(area(o.ring)) + 4 : 3)));
  return moveObjects(objs, size, 0, terrain).map((o) => {
    const c = { ...o, id: newId() };
    if (o.group) {
      if (!groups.has(o.group)) groups.set(o.group, newId('g'));
      c.group = groups.get(o.group);
    }
    return c;
  });
}

/** Replace a footprint, moving the origin back to its middle. Null if the shape is no good. */
export function withRing(o, points, terrain) {
  const ring = cleanRing(points);
  if (ring.length < 3 || area(ring) < 1 || selfIntersects(ring)) return null;
  const c = centroid(ring);
  const [lon, lat] = offsetLonLat(o.lon, o.lat, ...toEN(c, o.rot));
  const next = { ...o, lon, lat, ring: ring.map(([x, y]) => [x - c[0], y - c[1]]) };
  if (next.roof && !roofOptions(next.ring).includes(next.roof)) next.roof = 'flat';
  return reground(o, next, terrain);
}

/** Set the total wall height exactly: the nearest whole number of storeys, with the floor height adjusted to fit. */
export function withHeight(b, metres) {
  const storeys = Math.min(LIMITS.storeys, Math.max(1, Math.round(metres / b.floorH)));
  return { ...b, storeys, floorH: Math.min(12, Math.max(2, metres / storeys)) };
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

/** Undo history of immutable states. Edits with the same `key` in quick succession are one step. */
export class History {
  constructor(state, { limit = 100, mergeMs = 900 } = {}) {
    this.state = state;
    this.limit = limit;
    this.mergeMs = mergeMs;
    this.past = [];
    this.future = [];
    this.lastKey = null;
    this.lastAt = 0;
  }
  push(state, key = null, now = Date.now()) {
    if (state === this.state) return;
    const merge = key && key === this.lastKey && now - this.lastAt < this.mergeMs && this.past.length;
    if (!merge) {
      this.past.push(this.state);
      if (this.past.length > this.limit) this.past.shift();
    }
    this.future = [];
    this.state = state;
    this.lastKey = key;
    this.lastAt = now;
  }
  undo() {
    if (!this.past.length) return false;
    this.future.push(this.state);
    this.state = this.past.pop();
    this.lastKey = null;
    return true;
  }
  redo() {
    if (!this.future.length) return false;
    this.past.push(this.state);
    this.state = this.future.pop();
    this.lastKey = null;
    return true;
  }
}

// ---------------------------------------------------------------------------
// Figures
// ---------------------------------------------------------------------------

/** Floor area by use (m² gross): storeys × the footprint of each storey. Roof space isn't counted. */
export function floorAreas(b) {
  const out = { residential: 0, office: 0, retail: 0 };
  for (const part of buildingParts(b)) {
    const a = area(part.ring);
    for (let s = part.from; s < part.to; s++) out[storeyUse(b, s)] += a;
  }
  return out;
}

/** Homes and jobs that floor area could hold. An estimate: it depends entirely on the assumptions. */
export function estimate(areas, a = ASSUMPTIONS) {
  const net = a.netGross;
  return {
    homes: Math.floor((areas.residential * net) / a.homeSize),
    jobs: Math.round((areas.office * net) / a.officeJob + (areas.retail * net) / a.shopJob),
  };
}

export function buildingFigures(b, assumptions = ASSUMPTIONS) {
  const areas = floorAreas(b);
  const gfa = areas.residential + areas.office + areas.retail;
  return { footprint: area(b.ring), perimeter: perimeter(b.ring), gfa, areas, height: buildingHeight(b), ...estimate(areas, assumptions) };
}

/** What stands on a cleared site today, from the 5 m surface model: built area (m²) and volume (m³). */
export function clearedBuildings(site, terrain) {
  if (!terrain) return null;
  const c = terrain.cell;
  const r = Math.max(...site.ring.map(([x, y]) => Math.hypot(x, y)));
  const [cx, cy] = terrain.frame.toLocal(site.lon, site.lat);
  const local = site.ring.map((p) => {
    const [x, y] = terrain.frame.toLocal(...offsetLonLat(site.lon, site.lat, ...toEN(p, site.rot)));
    return [x, y];
  });
  let built = 0, volume = 0;
  const snap = (v, o) => o + (Math.floor((v - o) / c) + 0.5) * c;
  for (let y = snap(cy - r, terrain.bounds.y0); y <= cy + r; y += c) {
    for (let x = snap(cx - r, terrain.bounds.x0); x <= cx + r; x += c) {
      if (!contains(local, [x, y]) || terrain.kindXY(x, y) !== 1) continue;
      built += c * c;
      volume += c * c * terrain.aboveXY(x, y);
    }
  }
  return { built, volume };
}

export function schemeFigures(objects, assumptions = ASSUMPTIONS, terrain = null) {
  const f = { buildings: 0, footprint: 0, gfa: 0, areas: { residential: 0, office: 0, retail: 0 }, homes: 0, jobs: 0, tallest: 0, storeys: 0, site: 0, cleared: 0, trees: 0, props: 0 };
  for (const o of objects) {
    if (o.type === 'building') {
      const b = buildingFigures(o, assumptions);
      f.buildings++;
      f.footprint += b.footprint;
      f.gfa += b.gfa;
      for (const k of Object.keys(f.areas)) f.areas[k] += b.areas[k];
      f.homes += b.homes;
      f.jobs += b.jobs;
      f.tallest = Math.max(f.tallest, b.height);
      f.storeys = Math.max(f.storeys, o.storeys);
    } else if (o.type === 'site') {
      f.site += area(o.ring);
      f.cleared += clearedBuildings(o, terrain)?.built || 0;
    } else if (ASSETS[o.asset].tree) f.trees++;
    else f.props++;
  }
  f.plotRatio = f.site > 0 ? f.gfa / f.site : null;
  return f;
}

// ---------------------------------------------------------------------------
// Schemes and files
// ---------------------------------------------------------------------------

export const FORMAT = 'metaliverpool-planner';

export function newScheme(name, objects = []) {
  const t = new Date().toISOString();
  return { id: newId('s'), name, created: t, modified: t, objects };
}
/** A free name: "Option A", "Option A (2)", ... */
export function freeName(name, schemes) {
  const taken = new Set(schemes.map((s) => s.name));
  if (!taken.has(name)) return name;
  const stem = name.replace(/ \(\d+\)$/, '');
  for (let i = 2; ; i++) if (!taken.has(`${stem} (${i})`)) return `${stem} (${i})`;
}
export function sanitiseScheme(s) {
  if (!s || typeof s !== 'object' || !Array.isArray(s.objects)) return null;
  const ids = new Set();
  const objects = [];
  let dropped = Math.max(0, s.objects.length - LIMITS.objects);
  for (const raw of s.objects.slice(0, LIMITS.objects)) {
    const o = sanitiseObject(raw);
    if (!o) {
      dropped++;
      continue;
    }
    if (ids.has(o.id)) o.id = newId();
    ids.add(o.id);
    objects.push(o);
  }
  const date = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : new Date().toISOString());
  return { scheme: { id: text(s.id, newId('s'), 40), name: text(s.name, 'Untitled', 60), created: date(s.created), modified: date(s.modified), objects }, dropped };
}

/** Schemes -> text to store or download. Lengths are rounded to millimetres and positions to about a centimetre. */
export function serialise(schemes, extra = {}) {
  const round = (k, v) => (typeof v === 'number' && !Number.isInteger(v) ? +v.toFixed(k === 'lon' || k === 'lat' ? 7 : 3) : v);
  return JSON.stringify({ format: FORMAT, version: 1, ...extra, schemes }, round);
}
/** Text -> { schemes, active, dropped }. Throws with a readable message if it isn't a planner file. */
export function deserialise(str) {
  let d;
  try {
    d = JSON.parse(str);
  } catch {
    throw new Error('That isn’t a JSON file.');
  }
  if (d?.format !== FORMAT || !Array.isArray(d.schemes)) throw new Error('That isn’t a planner file.');
  if (d.version > 1) throw new Error('That file is from a newer version of the planner.');
  const got = d.schemes.slice(0, LIMITS.schemes).map(sanitiseScheme).filter(Boolean);
  const schemes = got.map((g) => g.scheme);
  return { schemes, active: schemes.some((s) => s.id === d.active) ? d.active : schemes[0]?.id ?? null, dropped: got.reduce((n, g) => n + g.dropped, 0) };
}

/** Footprints as polygons and placed objects as points, WGS84. */
export function toGeoJson(scheme, assumptions = ASSUMPTIONS, odn = (h) => h - 51.8) {
  const r = (v, d = 2) => +v.toFixed(d);
  const features = scheme.objects.map((o) => {
    const props = { id: o.id, type: o.type, name: o.name || undefined, ground_m_aod: r(odn(o.h + o.raise)) };
    if (o.type === 'prop') {
      const a = ASSETS[o.asset];
      return { type: 'Feature', properties: { ...props, object: a.label, category: a.group, scale: r(o.scale), bearing: r(o.rot, 1) }, geometry: { type: 'Point', coordinates: [r(o.lon, 7), r(o.lat, 7)] } };
    }
    const ring = o.ring.map((p) => offsetLonLat(o.lon, o.lat, ...toEN(p, o.rot)).map((v) => r(v, 7)));
    if (o.type === 'site') Object.assign(props, { surface: o.surface, area_m2: r(area(o.ring), 1) });
    else {
      const f = buildingFigures(o, assumptions);
      Object.assign(props, { use: o.use, storeys: o.storeys, height_m: r(f.height), roof: o.roof, footprint_m2: r(f.footprint, 1), gross_floor_area_m2: r(f.gfa, 1), homes_estimate: f.homes, jobs_estimate: f.jobs });
    }
    return { type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [[...ring, ring[0]]] } };
  });
  return { type: 'FeatureCollection', name: scheme.name, features };
}

export { asRectangle };
