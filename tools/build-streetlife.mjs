// Builds data/streetlife.json, the placement data for the Street life feature
// (js/features/streetlife.js): street lamps, benches, pedestrian walkways,
// moored boats, ferry berths and shipping routes.
//
//   node tools/build-streetlife.mjs [--no-heights] [--fresh]
//
// Sources (all OpenStreetMap contributors, ODbL, from the resources/ exports):
//   resources/Roads_(Lines).geojson        roads + footways (lamps, walkways)
//   resources/Points_of_Interest.geojson   amenity=bench / post_box
//   resources/Sea_Ports_(Points).geojson   ferry terminals
//   data/water.geojson                     docks and the Mersey (tools/build-water.mjs)
//
// Heights are baked from the Skyline 3D Tiles export (TILES_DIR, default
// Z:\DataFromSkyline\Cesium) the same way tools/build-roads.mjs bakes road
// heights: every sample point is ray-cast vertically against the mesh of the
// tile that covers it at ~4 m geometric error. The hits also filter
// placements: a lamp or bench with something solid above it (a building, a
// bridge, a tree canopy) is dropped, and a boat is only moored where the
// scan shows open water.
//
// Output (compact JSON; positions are integers relative to ORIGIN):
//   origin     [lon, lat]; x/y are decimetres east/north of it (local equirectangular)
//   props      { lamp: [x, y, h, hd, kind, ...], bench: [...], postbox: [...] }
//              flat arrays, 5 numbers per item, delta-encoded (each value
//              minus the previous item's), sorted by 250 m cell; h in dm above
//              the ellipsoid, hd heading in degrees (lamps: direction the arm
//              points; benches: direction the seat faces), kind = lamp size class
//   walks      [{ a: area, p: [x, y, h, x, y, h, ...] }] pedestrian ways, samples ~4 m apart
//   riverH     water height (m) of the Mersey polygon in data/water.geojson
//   moorings   [{ d: dockId, h: dock water height (cm), x, y, hd, k: kind }]
//   berths     { pierhead | seacombe | woodside | iom | twelvequays: { x, y, hd } } (hd = shore-parallel)
//   routes     { channel: [[x, y], ...] } shipping channel, south -> north

import { readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RES = path.join(ROOT, 'resources');
const OUT = path.join(ROOT, 'data', 'streetlife.json');
const TILES_DIR = process.env.TILES_DIR || 'Z:\\DataFromSkyline\\Cesium';
const TARGET_ERROR = 4; // m, geometric error of the tiles used for heights

/** Union of the four tilesets' areas. */
const BOUNDS = { west: -3.0967, south: 53.3203, east: -2.8137, north: 53.4831 };
const ORIGIN = [-3.0, 53.4];
const MX = 111320 * Math.cos((53.4 * Math.PI) / 180);
const MY = 111320;
const toXY = ([lon, lat]) => [(lon - ORIGIN[0]) * MX, (lat - ORIGIN[1]) * MY];
const toLL = ([x, y]) => [ORIGIN[0] + x / MX, ORIGIN[1] + y / MY];
const inBounds = ([lon, lat]) => lon > BOUNDS.west && lon < BOUNDS.east && lat > BOUNDS.south && lat < BOUNDS.north;

/** Busy pedestrian areas (west, south, east, north) where walkers are generated. */
const WALK_AREAS = {
  pierhead: [-2.9995, 53.4028, -2.9925, 53.4068],
  albertdock: [-2.9965, 53.3975, -2.9880, 53.4032],
  liverpoolone: [-2.9915, 53.4010, -2.9810, 53.4065],
  boldstreet: [-2.9850, 53.4010, -2.9740, 53.4075],
  limestreet: [-2.9820, 53.4060, -2.9740, 53.4100],
};
const WALK_TYPES = new Set(['pedestrian', 'footway', 'living_street', 'path', 'steps']);

/** Lamp classes: spacing (m), half carriageway width per lane (m), size class. */
const LAMP_ROADS = {
  trunk: { gap: 34, both: true, kind: 0 },
  primary: { gap: 32, both: true, kind: 0 },
  secondary: { gap: 32, both: true, kind: 0 },
  trunk_link: { gap: 34, both: false, kind: 0 },
  primary_link: { gap: 32, both: false, kind: 0 },
  secondary_link: { gap: 32, both: false, kind: 0 },
  tertiary: { gap: 36, both: false, kind: 1 },
  tertiary_link: { gap: 36, both: false, kind: 1 },
  unclassified: { gap: 42, both: false, kind: 1 },
  residential: { gap: 42, both: false, kind: 1 },
  living_street: { gap: 30, both: false, kind: 2 },
  pedestrian: { gap: 26, both: false, kind: 2 },
};
const MIN_LAMP_GAP = 14; // m, drop lamps closer than this to another (junctions)

const lengthOf = (pts) => pts.reduce((a, p, i) => (i ? a + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);
/** Point and unit direction at distance d along a local-metre polyline. */
function along(pts, d) {
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1];
    const seg = Math.hypot(dx, dy);
    if (d <= seg || i === pts.length - 1) {
      const t = seg > 0 ? Math.min(1, d / seg) : 0;
      return { p: [pts[i - 1][0] + dx * t, pts[i - 1][1] + dy * t], dir: seg > 0 ? [dx / seg, dy / seg] : [1, 0] };
    }
    d -= seg;
  }
  return { p: pts[pts.length - 1], dir: [1, 0] };
}
const bearing = ([dx, dy]) => ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;

function inRing(ring, [x, y]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inPoly(rings, p) {
  if (!inRing(rings[0], p)) return false;
  for (let k = 1; k < rings.length; k++) if (inRing(rings[k], p)) return false;
  return true;
}
/** Distance (m) from p to the nearest polygon edge. */
function edgeDist(rings, p) {
  let best = Infinity;
  for (const r of rings) {
    for (let i = 1; i < r.length; i++) {
      const [ax, ay] = r[i - 1], [bx, by] = r[i];
      const dx = bx - ax, dy = by - ay;
      const t = Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / (dx * dx + dy * dy || 1)));
      best = Math.min(best, Math.hypot(p[0] - ax - dx * t, p[1] - ay - dy * t));
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Inputs
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const water = readJson(path.join(ROOT, 'data', 'water.geojson')).features.map((f) => {
  const rings = f.geometry.coordinates.map((r) => r.map(toXY));
  const xs = rings[0].map((p) => p[0]), ys = rings[0].map((p) => p[1]);
  return { ...f.properties, rings, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
});
const estuary = water.find((w) => w.id === 'estuary');
const inWater = (p) => water.some((w) => p[0] >= w.box[0] && p[0] <= w.box[2] && p[1] >= w.box[1] && p[1] <= w.box[3] && inPoly(w.rings, p));

console.log('Reading roads...');
const roads = readJson(path.join(RES, 'Roads_(Lines).geojson')).features.filter((f) => f.geometry?.type === 'LineString');
const pois = readJson(path.join(RES, 'Points_of_Interest.geojson')).features;
const ports = readJson(path.join(RES, 'Sea_Ports_(Points).geojson')).features;

// All points to ray-cast: { lon, lat, hits: [] }
const samples = [];
const sample = (xy) => {
  const [lon, lat] = toLL(xy);
  const s = { lon, lat, hits: [] };
  samples.push(s);
  return s;
};

// ---------------------------------------------------------------------------
// 1. Lamps along roads (kerb side, arm over the carriageway).
const lampCands = [];
for (const f of roads) {
  const p = f.properties;
  const cls = LAMP_ROADS[p.highway];
  if (!cls) continue;
  if (Number(p.layer) < 0) continue; // tunnels / underpasses
  const ll = f.geometry.coordinates;
  if (!ll.some(inBounds)) continue;
  const pts = ll.map(toXY);
  const len = lengthOf(pts);
  if (len < 15) continue;
  const oneway = p.oneway === 'yes' || p.oneway === '1';
  const lanes = Number(p.lanes) || (p.highway === 'trunk' ? (oneway ? 2 : 4) : oneway ? 1 : 2);
  const widthM = Number.parseFloat(p.width) || lanes * 3.3 + (oneway ? 0.5 : 0);
  const offset = widthM / 2 + (cls.kind === 2 ? -1.5 : 1.1); // kerb + a little pavement (pedestrian streets: inside)
  const both = cls.both && !oneway && lanes >= 2;
  // Deterministic phase so lamps on adjoining ways don't all start at a junction.
  let i = 0;
  for (let d = (p.osm_id % 7) + cls.gap * 0.5; d < len - 4; d += cls.gap, i++) {
    const { p: c, dir } = along(pts, d);
    const left = [-dir[1], dir[0]];
    // UK: drive on the left, so the near-side kerb is on the left. One-way
    // carriageways get lamps on their left; two-way roads alternate or both.
    const sides = both ? [i % 2 ? 1 : -1, i % 2 ? -1 : 1].slice(0, i % 3 === 2 ? 1 : 2) : oneway ? [1] : [i % 2 ? 1 : -1];
    for (const side of sides) {
      const pos = [c[0] + left[0] * offset * side, c[1] + left[1] * offset * side];
      const arm = [-left[0] * side, -left[1] * side]; // towards the road centre
      lampCands.push({ pos, hd: bearing(arm), kind: cls.kind, bridge: p.bridge && p.bridge !== 'no', s: null });
    }
  }
}
// Thin out lamps that are too close to each other.
{
  const grid = new Map();
  const key = (x, y) => `${Math.floor(x / MIN_LAMP_GAP)},${Math.floor(y / MIN_LAMP_GAP)}`;
  const kept = [];
  lampCands.sort((a, b) => a.kind - b.kind); // main-road lamps win
  for (const l of lampCands) {
    const gx = Math.floor(l.pos[0] / MIN_LAMP_GAP), gy = Math.floor(l.pos[1] / MIN_LAMP_GAP);
    let close = false;
    for (let dx = -1; dx <= 1 && !close; dx++)
      for (let dy = -1; dy <= 1 && !close; dy++)
        for (const o of grid.get(`${gx + dx},${gy + dy}`) || []) if (Math.hypot(o.pos[0] - l.pos[0], o.pos[1] - l.pos[1]) < MIN_LAMP_GAP) close = true;
    if (close || inWater(l.pos) || !inBounds(toLL(l.pos))) continue;
    const k = key(...l.pos);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(l);
    kept.push(l);
  }
  lampCands.length = 0;
  lampCands.push(...kept);
}
for (const l of lampCands) l.s = sample(l.pos);
console.log(`  ${lampCands.length} lamp candidates`);

// ---------------------------------------------------------------------------
// 2. Benches and post boxes (OSM points).
const benchCands = [];
const postCands = [];
for (const f of pois) {
  const a = f.properties.amenity;
  if (a !== 'bench' && a !== 'post_box') continue;
  const ll = f.geometry?.coordinates;
  if (!ll || !inBounds(ll)) continue;
  const pos = toXY(ll);
  (a === 'bench' ? benchCands : postCands).push({ pos, s: sample(pos), hd: 0 });
}
// Benches face the nearest footway / road (or a random way if none is near).
{
  const grid = new Map();
  for (const f of roads) {
    if (!WALK_TYPES.has(f.properties.highway) && !LAMP_ROADS[f.properties.highway]) continue;
    const pts = f.geometry.coordinates.map(toXY);
    for (let i = 1; i < pts.length; i++) {
      const k = `${Math.floor(pts[i][0] / 50)},${Math.floor(pts[i][1] / 50)}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push([pts[i - 1], pts[i]]);
    }
  }
  for (const b of [...benchCands, ...postCands]) {
    let best = Infinity, bp = null;
    const gx = Math.floor(b.pos[0] / 50), gy = Math.floor(b.pos[1] / 50);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (const [a, c] of grid.get(`${gx + dx},${gy + dy}`) || []) {
          const vx = c[0] - a[0], vy = c[1] - a[1];
          const t = Math.max(0, Math.min(1, ((b.pos[0] - a[0]) * vx + (b.pos[1] - a[1]) * vy) / (vx * vx + vy * vy || 1)));
          const q = [a[0] + vx * t, a[1] + vy * t];
          const d = Math.hypot(q[0] - b.pos[0], q[1] - b.pos[1]);
          if (d < best && d > 0.3) (best = d), (bp = q);
        }
    b.hd = bp ? bearing([bp[0] - b.pos[0], bp[1] - b.pos[1]]) : Math.abs(Math.round(b.pos[0] * 7 + b.pos[1] * 13)) % 360;
  }
}
console.log(`  ${benchCands.length} benches, ${postCands.length} post boxes`);

// ---------------------------------------------------------------------------
// 3. Pedestrian walkways in the busy areas, sampled every ~4 m.
const walks = [];
for (const f of roads) {
  const hw = f.properties.highway;
  if (!WALK_TYPES.has(hw) && hw !== 'pedestrian') continue;
  if (Number(f.properties.layer) < 0) continue;
  const ll = f.geometry.coordinates;
  for (const [area, [w, s, e, n]] of Object.entries(WALK_AREAS)) {
    // Clip to the area: keep runs of consecutive vertices inside it.
    let run = [];
    const flush = () => {
      if (run.length >= 2) {
        const pts = run.map(toXY);
        const len = lengthOf(pts);
        if (len >= 12) {
          const n = Math.max(1, Math.round(len / 4));
          const out = [];
          for (let j = 0; j <= n; j++) {
            const { p } = along(pts, (len * j) / n);
            out.push({ p, s: sample(p) });
          }
          walks.push({ area, hw, pts: out });
        }
      }
      run = [];
    };
    for (const p of ll) {
      if (p[0] >= w && p[0] <= e && p[1] >= s && p[1] <= n) run.push(p);
      else flush();
    }
    flush();
  }
}
console.log(`  ${walks.length} walkway pieces`);

// ---------------------------------------------------------------------------
// 4. Moorings along the walls of the docks.
const MOOR_DOCKS = {
  'Royal Albert Dock': { kinds: ['narrow', 'narrow', 'motor', 'row', 'yacht'], gap: 4 },
  'Salthouse Dock': { kinds: ['narrow', 'narrow', 'narrow', 'motor', 'row'], gap: 3 },
  'Canning Dock': { kinds: ['narrow', 'motor', 'yacht', 'row'], gap: 4 },
  'Wapping Dock': { kinds: ['narrow', 'narrow', 'motor'], gap: 4 },
  "Duke's Dock": { kinds: ['narrow', 'motor'], gap: 4 },
  "Queen's Dock": { kinds: ['motor', 'yacht', 'rib'], gap: 6 },
  'Coburg Dock': { kinds: ['yacht', 'yacht', 'motor', 'motor', 'rib'], gap: 3 },
  'Brunswick Dock': { kinds: ['yacht', 'yacht', 'yacht', 'motor', 'motor'], gap: 3 },
  "Prince's Dock": { kinds: ['narrow', 'motor', 'yacht'], gap: 6 },
};
const BOAT_LEN = { narrow: 18, motor: 9, yacht: 11, row: 4.2, rib: 6.5 };
const BOAT_BEAM = { narrow: 2.1, motor: 3, yacht: 3.6, row: 1.6, rib: 2.6 };
const moorCands = [];
for (const w of water) {
  const cfg = MOOR_DOCKS[w.name];
  if (!cfg) continue;
  let seed = w.name.length * 977;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const ring = w.rings[0];
  for (let i = 1; i < ring.length; i++) {
    const a = ring[i - 1], b = ring[i];
    const seg = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (seg < 8) continue;
    const dir = [(b[0] - a[0]) / seg, (b[1] - a[1]) / seg];
    let d = 3 + rnd() * 6;
    while (d < seg - 3) {
      const kind = cfg.kinds[Math.floor(rnd() * cfg.kinds.length)];
      const L = BOAT_LEN[kind];
      const off = BOAT_BEAM[kind] / 2 + 1.2;
      const c = [a[0] + dir[0] * (d + L / 2), a[1] + dir[1] * (d + L / 2)];
      // Inward normal: whichever side is inside the polygon.
      let nrm = [-dir[1], dir[0]];
      if (!inPoly(w.rings, [c[0] + nrm[0] * off, c[1] + nrm[1] * off])) nrm = [dir[1], -dir[0]];
      const pos = [c[0] + nrm[0] * off, c[1] + nrm[1] * off];
      const bow = [pos[0] + dir[0] * L * 0.5, pos[1] + dir[1] * L * 0.5];
      const stern = [pos[0] - dir[0] * L * 0.5, pos[1] - dir[1] * L * 0.5];
      if (d + L < seg && [pos, bow, stern].every((p) => inPoly(w.rings, p) && edgeDist(w.rings, p) > BOAT_BEAM[kind] / 2 + 0.4)) {
        // Boats point either way along the wall.
        const flip = rnd() < 0.5;
        moorCands.push({ dock: w.id, h: w.h, kind, pos, hd: bearing(flip ? [-dir[0], -dir[1]] : dir), L, chk: [pos, bow, stern].map(sample) });
      }
      d += L + cfg.gap * (0.6 + rnd() * 1.4) + (rnd() < 0.25 ? 10 + rnd() * 25 : 0);
    }
  }
}
console.log(`  ${moorCands.length} mooring candidates`);

// ---------------------------------------------------------------------------
// 5. Ferry berths: march from each terminal out into the river until the scan
//    shows open water (past the floating landing stage), then half a beam more.
const TERMINALS = {
  pierhead: { name: 'Mersey Ferries', margin: 8 },
  seacombe: { name: 'Seacombe Ferry Terminal', margin: 8 },
  woodside: { name: null, near: [-3.00796, 53.39587], margin: 8 },
  iom: { name: 'Isle of Man Ferry Terminal', margin: 14 },
  // The nearest polygon edge to Twelve Quays is an inner dock wall: give the river direction.
  twelvequays: { name: '12 Quays Terminal', margin: 16, out: 78 },
};
const berthCands = {};
for (const [id, t] of Object.entries(TERMINALS)) {
  const f = ports.find((p) => (t.name ? p.properties.name === t.name : Math.hypot(p.geometry.coordinates[0] - t.near[0], p.geometry.coordinates[1] - t.near[1]) < 1e-4));
  if (!f) {
    console.warn(`  terminal ${id} not found`);
    continue;
  }
  const term = toXY(f.geometry.coordinates);
  // Nearest point of the estuary edge.
  let best = Infinity, shore = null;
  const r = estuary.rings[0];
  for (let i = 1; i < r.length; i++) {
    const [ax, ay] = r[i - 1], [bx, by] = r[i];
    const dx = bx - ax, dy = by - ay;
    const tt = Math.max(0, Math.min(1, ((term[0] - ax) * dx + (term[1] - ay) * dy) / (dx * dx + dy * dy || 1)));
    const q = [ax + dx * tt, ay + dy * tt];
    const d = Math.hypot(q[0] - term[0], q[1] - term[1]);
    if (d < best) (best = d), (shore = { q, seg: [dx, dy] });
  }
  let sl = Math.hypot(...shore.seg);
  let out = [-shore.seg[1] / sl, shore.seg[0] / sl];
  if (!inPoly(estuary.rings, [shore.q[0] + out[0] * 30, shore.q[1] + out[1] * 30])) out = [-out[0], -out[1]];
  if (t.out !== undefined) {
    // Explicit river direction: march from the terminal itself.
    const a = (t.out * Math.PI) / 180;
    out = [Math.sin(a), Math.cos(a)];
    shore.q = term;
    shore.seg = [out[1], -out[0]];
    sl = 1;
  }
  const line = [];
  for (let d = -20; d <= 260; d += 4) line.push({ d, s: sample([shore.q[0] + out[0] * d, shore.q[1] + out[1] * d]) });
  berthCands[id] = { shore: shore.q, out, line, margin: t.margin, along: [shore.seg[0] / sl, shore.seg[1] / sl] };
}

// ---------------------------------------------------------------------------
// 6. Shipping channel (south -> north), checked against the estuary polygon.
const CHANNEL_LL = [
  [-2.925, 53.336],
  [-2.955, 53.351],
  [-2.982, 53.366],
  [-2.997, 53.380],
  [-3.004, 53.392],
  [-3.0075, 53.4035],
  [-3.010, 53.414],
  [-3.018, 53.428],
  [-3.030, 53.442],
  [-3.045, 53.456],
  [-3.060, 53.468],
];
const channel = CHANNEL_LL.map(toXY);
channel.forEach((p, i) => {
  const ok = inPoly(estuary.rings, p);
  const d = edgeDist(estuary.rings, p);
  if (!ok || d < 150) console.warn(`  channel point ${i} ${CHANNEL_LL[i]}: ${ok ? `only ${d.toFixed(0)} m from the shore` : 'NOT in the river'}`);
});

// ---------------------------------------------------------------------------
// Heights
if (!process.argv.includes('--no-heights')) {
  // Hits are cached (in the OS temp folder) so re-runs that only change placement rules are quick.
  const CACHE = path.join(tmpdir(), 'cesium-liverpool-streetlife-hits.json');
  const key = (s) => `${s.lon.toFixed(7)},${s.lat.toFixed(7)}`;
  const cache = existsSync(CACHE) && !process.argv.includes('--fresh') ? JSON.parse(readFileSync(CACHE, 'utf8')) : {};
  const todo = samples.filter((s) => !(key(s) in cache));
  for (const s of samples) if (key(s) in cache) s.hits = cache[key(s)];
  console.log(`Ray-casting ${todo.length} samples (${samples.length - todo.length} cached) against ${TILES_DIR}...`);
  if (todo.length) {
    await castAll(todo);
    for (const s of todo) cache[key(s)] = s.hits.map((v) => Math.round(v * 100) / 100);
    writeFileSync(CACHE, JSON.stringify(cache));
  }
}
const ground = (s, bridge) => {
  if (!s.hits.length) return null;
  return bridge ? Math.max(...s.hits) : Math.min(...s.hits);
};
const clearAbove = (s, h, clearance) => s.hits.every((v) => v <= h + 0.6 || v >= h + clearance);
const solidAbove = (s, h, upTo) => s.hits.some((v) => v > h + 0.6 && v < h + upTo);

// Lamps: drop where something solid is above the lamp (buildings, bridges, trees).
const lamps = [];
for (const l of lampCands) {
  const h = ground(l.s, l.bridge);
  if (h === null) continue;
  if (!l.bridge && solidAbove(l.s, h, 9)) continue;
  lamps.push({ ...l, h });
}
const benches = benchCands.map((b) => ({ ...b, h: ground(b.s) })).filter((b) => b.h !== null && !solidAbove(b.s, b.h, 2.2));
const postboxes = postCands.map((b) => ({ ...b, h: ground(b.s) })).filter((b) => b.h !== null && !solidAbove(b.s, b.h, 1.8));
console.log(`  kept ${lamps.length} lamps, ${benches.length} benches, ${postboxes.length} post boxes`);

// Walkways: drop samples with no hit; split there.
const walksOut = [];
for (const w of walks) {
  let cur = [];
  const flush = () => {
    if (cur.length >= 3) walksOut.push({ a: w.area, p: cur.flatMap((q) => [Math.round(q.p[0] * 10), Math.round(q.p[1] * 10), Math.round(q.h * 10)]) });
    cur = [];
  };
  for (const q of w.pts) {
    const h = ground(q.s);
    if (h === null) flush();
    else cur.push({ p: q.p, h });
  }
  flush();
}
// Smooth walkway heights a little (median of 3) to remove scan spikes.
for (const w of walksOut) {
  const n = w.p.length / 3;
  const hs = Array.from({ length: n }, (_, i) => w.p[i * 3 + 2]);
  for (let i = 1; i < n - 1; i++) w.p[i * 3 + 2] = [hs[i - 1], hs[i], hs[i + 1]].sort((a, b) => a - b)[1];
}

// Moorings: open water at the centre, bow and stern (no pontoon / scanned boat).
const moorings = [];
for (const m of moorCands) {
  const ok = m.chk.every((s) => {
    if (!s.hits.length) return true; // no data: trust the polygon
    const lo = Math.min(...s.hits), hi = Math.max(...s.hits);
    return Math.abs(lo - m.h) < 1.5 && hi < m.h + 1.0;
  });
  if (ok) moorings.push({ d: m.dock, h: Math.round(m.h * 100), x: Math.round(m.pos[0] * 10), y: Math.round(m.pos[1] * 10), hd: Math.round(m.hd), k: m.kind });
}
console.log(`  kept ${moorings.length} moorings`);

// Berths.
const berths = {};
for (const [id, b] of Object.entries(berthCands)) {
  const riverH = estuary.h;
  const isWater = (s) => !s.hits.length || (Math.min(...s.hits) < riverH + 1.5 && Math.max(...s.hits) < riverH + 1.2);
  let at = null;
  for (let i = 0; i + 4 < b.line.length; i++) {
    if (b.line[i].d < 0) continue;
    if (b.line.slice(i, i + 5).every((q) => isWater(q.s))) {
      at = b.line[i].d;
      break;
    }
  }
  if (at === null) at = 40;
  const d = at + b.margin;
  const p = [b.shore[0] + b.out[0] * d, b.shore[1] + b.out[1] * d];
  berths[id] = { x: Math.round(p[0] * 10), y: Math.round(p[1] * 10), hd: Math.round(bearing(b.along)), out: Math.round(bearing(b.out)) };
  console.log(`  berth ${id}: ${d.toFixed(0)} m off the shore line, ${toLL(p).map((v) => v.toFixed(5))}`);
}

// ---------------------------------------------------------------------------
// Write. Props are sorted by 250 m cell, then delta-encoded.
function packProps(list, kindOf = () => 0) {
  const cell = (it) => Math.floor(it.pos[0] / 250) * 10000 + Math.floor(it.pos[1] / 250);
  list.sort((a, b) => cell(a) - cell(b));
  const out = [];
  let prev = [0, 0, 0, 0, 0];
  for (const it of list) {
    const v = [Math.round(it.pos[0] * 10), Math.round(it.pos[1] * 10), Math.round(it.h * 10), Math.round(it.hd) % 360, kindOf(it)];
    out.push(...v.map((x, i) => x - prev[i]));
    prev = v;
  }
  return out;
}
const result = {
  source: 'OpenStreetMap contributors (ODbL) via resources/*.geojson; heights from the Liverpool 3D tiles; built by tools/build-streetlife.mjs',
  origin: ORIGIN,
  riverH: estuary.h,
  props: {
    lamp: packProps(lamps, (l) => l.kind),
    bench: packProps(benches),
    postbox: packProps(postboxes),
  },
  walks: walksOut,
  moorings,
  berths,
  routes: { channel: channel.map((p) => [Math.round(p[0] * 10), Math.round(p[1] * 10)]) },
};
writeFileSync(OUT, JSON.stringify(result));
console.log(`Wrote ${OUT} (${(statSync(OUT).size / 1024).toFixed(0)} KB)`);

// ===========================================================================
// Ray-casting against the 3D tiles (same approach as tools/build-roads.mjs).
async function castAll(points) {
  const SETS = ['NE_Liverpool', 'SE_Liverpool', 'NW_Liverpool', 'SW_Liverpool'];
  const roots = [];
  for (const s of SETS) {
    const file = path.join(TILES_DIR, s, 'tileset.json');
    try {
      roots.push({ node: JSON.parse(await readFile(file, 'utf8')).root, dir: path.dirname(file) });
    } catch {
      console.warn(`  no tileset at ${file}`);
    }
  }
  if (!roots.length) throw new Error('no tilesets found');
  const jsonCache = new Map();
  const loadJson = (file) => {
    if (!jsonCache.has(file)) jsonCache.set(file, readFile(file, 'utf8').then((t) => JSON.parse(t).root));
    return jsonCache.get(file);
  };
  async function locate(p) {
    const lon = (p.lon * Math.PI) / 180;
    const lat = (p.lat * Math.PI) / 180;
    const inside = (n) => {
      const r = n.boundingVolume?.region;
      return r && lon >= r[0] && lon <= r[2] && lat >= r[1] && lat <= r[3];
    };
    async function search(node, dir) {
      if (node.content?.uri?.endsWith('.json')) {
        const file = path.join(dir, node.content.uri);
        return inside(node) ? search(await loadJson(file), path.dirname(file)) : null;
      }
      if (!inside(node)) return null;
      const own = node.content?.uri ? path.join(dir, node.content.uri) : null;
      if (own && node.geometricError <= TARGET_ERROR) return { file: own, fine: true };
      let coarse = null;
      for (const child of node.children || []) {
        const found = await search(child, dir);
        if (found?.fine) return found;
        coarse ??= found;
      }
      return coarse ?? (own && { file: own, fine: false });
    }
    let fallback = null;
    for (const root of roots) {
      const found = await search(root.node, root.dir);
      if (found?.fine) return found.file;
      fallback ??= found?.file;
    }
    return fallback;
  }
  const byTile = new Map();
  let n = 0;
  for (const p of points) {
    const tile = await locate(p);
    if (tile) {
      if (!byTile.has(tile)) byTile.set(tile, []);
      byTile.get(tile).push(p);
    }
    if (++n % 10000 === 0) console.log(`  located ${n}/${points.length}`);
  }
  console.log(`  ${points.length} samples in ${byTile.size} tiles`);
  const queue = [...byTile.entries()];
  let done = 0;
  async function worker() {
    while (queue.length) {
      const [file, pts] = queue.pop();
      try {
        castTile(await readFile(file), pts);
      } catch (err) {
        console.warn(`  ${file}: ${err.message}`);
      }
      if (++done % 200 === 0) console.log(`  ray-cast ${done}/${byTile.size} tiles`);
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
}

function toEcef(lonDeg, latDeg, h) {
  const A = 6378137, E2 = 6.69437999014e-3;
  const lon = (lonDeg * Math.PI) / 180, lat = (latDeg * Math.PI) / 180;
  const N = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
  return [(N + h) * Math.cos(lat) * Math.cos(lon), (N + h) * Math.cos(lat) * Math.sin(lon), (N * (1 - E2) + h) * Math.sin(lat)];
}

/** Record, for each point, the height of every triangle of a b3dm vertically above or below it. */
function castTile(buf, pts) {
  if (buf.toString('ascii', 0, 4) !== 'b3dm') throw new Error('not a b3dm');
  const ftJson = buf.readUInt32LE(12), ftBin = buf.readUInt32LE(16), btJson = buf.readUInt32LE(20), btBin = buf.readUInt32LE(24);
  const ft = JSON.parse(buf.toString('utf8', 28, 28 + ftJson).trim() || '{}');
  const rtc = ft.RTC_CENTER || [0, 0, 0];
  const g = 28 + ftJson + ftBin + btJson + btBin;
  const jsonLen = buf.readUInt32LE(g + 12);
  const gltf = JSON.parse(buf.toString('utf8', g + 20, g + 20 + jsonLen));
  const binStart = g + 20 + jsonLen + 8;
  const accessor = (i, Ctor, comps) => {
    const acc = gltf.accessors[i];
    const bv = gltf.bufferViews[acc.bufferView];
    const off = buf.byteOffset + binStart + (bv.byteOffset || 0) + (acc.byteOffset || 0);
    const stride = bv.byteStride ? bv.byteStride / Ctor.BYTES_PER_ELEMENT : comps;
    const n = (acc.count - 1) * stride + comps;
    return { arr: new Ctor(buf.buffer.slice(off, off + n * Ctor.BYTES_PER_ELEMENT)), stride, count: acc.count };
  };
  const O = toEcef(pts[0].lon, pts[0].lat, 0);
  const lr = (pts[0].lon * Math.PI) / 180, pr = (pts[0].lat * Math.PI) / 180;
  const E = [-Math.sin(lr), Math.cos(lr), 0];
  const N = [-Math.sin(pr) * Math.cos(lr), -Math.sin(pr) * Math.sin(lr), Math.cos(pr)];
  const U = [Math.cos(pr) * Math.cos(lr), Math.cos(pr) * Math.sin(lr), Math.sin(pr)];
  const local = (x, y, z) => {
    const dx = x - O[0], dy = y - O[1], dz = z - O[2];
    return [dx * E[0] + dy * E[1] + dz * E[2], dx * N[0] + dy * N[1] + dz * N[2], dx * U[0] + dy * U[1] + dz * U[2]];
  };
  const CELLM = 4;
  const grid = new Map();
  for (const p of pts) {
    const [e, n, u] = local(...toEcef(p.lon, p.lat, 0));
    const k = `${Math.floor(e / CELLM)},${Math.floor(n / CELLM)}`;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push({ p, e, n, u });
  }
  for (const mesh of gltf.meshes || []) {
    for (const prim of mesh.primitives) {
      if ((prim.mode ?? 4) !== 4 || prim.attributes.POSITION === undefined) continue;
      const pos = accessor(prim.attributes.POSITION, Float32Array, 3);
      const L = new Float64Array(pos.count * 3);
      for (let v = 0; v < pos.count; v++) {
        const o = v * pos.stride;
        L.set(local(pos.arr[o] + rtc[0], -pos.arr[o + 2] + rtc[1], pos.arr[o + 1] + rtc[2]), v * 3);
      }
      let idx;
      if (prim.indices !== undefined) {
        const ct = gltf.accessors[prim.indices].componentType;
        idx = accessor(prim.indices, ct === 5125 ? Uint32Array : ct === 5121 ? Uint8Array : Uint16Array, 1).arr;
      } else idx = Uint32Array.from({ length: pos.count }, (_, k) => k);
      for (let t = 0; t + 2 < idx.length; t += 3) {
        const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
        const d = (L[b + 1] - L[c + 1]) * (L[a] - L[c]) + (L[c] - L[b]) * (L[a + 1] - L[c + 1]);
        if (Math.abs(d) < 1e-9) continue;
        const e0 = Math.floor(Math.min(L[a], L[b], L[c]) / CELLM), e1 = Math.floor(Math.max(L[a], L[b], L[c]) / CELLM);
        const n0 = Math.floor(Math.min(L[a + 1], L[b + 1], L[c + 1]) / CELLM), n1 = Math.floor(Math.max(L[a + 1], L[b + 1], L[c + 1]) / CELLM);
        for (let ge = e0; ge <= e1; ge++) {
          for (let gn = n0; gn <= n1; gn++) {
            const cell = grid.get(`${ge},${gn}`);
            if (!cell) continue;
            for (const q of cell) {
              const w0 = ((L[b + 1] - L[c + 1]) * (q.e - L[c]) + (L[c] - L[b]) * (q.n - L[c + 1])) / d;
              const w1 = ((L[c + 1] - L[a + 1]) * (q.e - L[c]) + (L[a] - L[c]) * (q.n - L[c + 1])) / d;
              const w2 = 1 - w0 - w1;
              if (w0 < 0 || w1 < 0 || w2 < 0) continue;
              q.p.hits.push(w0 * L[a + 2] + w1 * L[b + 2] + w2 * L[c + 2] - q.u);
            }
          }
        }
      }
    }
  }
}
