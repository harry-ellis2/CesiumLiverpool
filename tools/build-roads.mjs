// Builds data/roads_major.geojson, the road graph used by the traffic feature,
// from the 43 MB OpenStreetMap export in resources/Roads_(Lines).geojson.
//
//   node tools/build-roads.mjs
//
// What it does:
//   1. keeps motorway / trunk / primary / secondary (+ their *_link roads)
//      inside the Liverpool + Wirral tiles area, plus tertiary roads in the
//      city centres (Liverpool and Birkenhead);
//   2. splits ways into graph edges at every junction (a vertex shared by two
//      or more ways, or a way end), so vehicles can turn onto connected roads;
//   3. merges chains of identical edges through 2-way nodes, simplifies them
//      (Douglas-Peucker, ~1 m) and drops tiny disconnected fragments;
//   4. writes compact GeoJSON: one LineString per edge, coordinates rounded to
//      5 decimals (~1 m) and short property keys:
//        a, b  start / end node id (edges sharing an id are connected there)
//        k     highway class ('primary', 'trunk_link', ...)
//        n     road name (omitted when unknown)
//        o     1 = one-way in the direction the line is drawn
//        l     lane count, when tagged
//        t     1 = tunnel (OSM layer < 0, e.g. the Mersey tunnels)
//        br    1 = bridge
//
// The source has no maxspeed or ref tags, so the viewer uses class defaults.

import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'resources', 'Roads_(Lines).geojson');
const OUT = path.join(ROOT, 'data', 'roads_major.geojson');

/** Liverpool + Wirral 3D tiles area (same as js/core/geo.js BOUNDS). */
const BOUNDS = { west: -3.2, south: 53.3, east: -2.8, north: 53.5 };
/** Areas where tertiary roads are kept too (dense city-centre grids). */
const TERTIARY_AREAS = [
  { west: -3.02, south: 53.385, east: -2.945, north: 53.425 }, // Liverpool centre
  { west: -3.04, south: 53.38, east: -3.0, north: 53.4 }, // Birkenhead centre
];
const MAJOR = new Set(['motorway', 'trunk', 'primary', 'secondary', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link']);
const TERTIARY = new Set(['tertiary', 'tertiary_link']);

const SIMPLIFY_M = 1.0; // Douglas-Peucker tolerance in metres
const MIN_COMPONENT_M = 400; // drop isolated fragments shorter than this
const DECIMALS = 5;
const HEIGHT_STEP = 40; // m between baked height samples
const TARGET_ERROR = 4; // m, geometric error of the tiles used for heights

// ---- geometry helpers (local equirectangular metres, fine at city scale) ----
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LON = 111320 * Math.cos((53.4 * Math.PI) / 180);
const dist = (p, q) => Math.hypot((p[0] - q[0]) * M_PER_DEG_LON, (p[1] - q[1]) * M_PER_DEG_LAT);
const inBox = (p, b) => p[0] >= b.west && p[0] <= b.east && p[1] >= b.south && p[1] <= b.north;
const key = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;

function segDist(p, a, b) {
  const ax = a[0] * M_PER_DEG_LON, ay = a[1] * M_PER_DEG_LAT;
  const dx = b[0] * M_PER_DEG_LON - ax, dy = b[1] * M_PER_DEG_LAT - ay;
  const px = p[0] * M_PER_DEG_LON - ax, py = p[1] * M_PER_DEG_LAT - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
  return Math.hypot(px - t * dx, py - t * dy);
}

function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    let maxD = 0, idx = -1;
    for (let k = i + 1; k < j; k++) {
      const d = segDist(pts[k], pts[i], pts[j]);
      if (d > maxD) (maxD = d), (idx = k);
    }
    if (maxD > tol) {
      keep[idx] = 1;
      stack.push([i, idx], [idx, j]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

const lengthOf = (pts) => pts.reduce((s, p, i) => (i ? s + dist(pts[i - 1], p) : 0), 0);

// ---- 1. read + filter ----
console.log('Reading', SRC);
const src = JSON.parse(readFileSync(SRC, 'utf8'));
const ways = []; // { pts, attrs }
for (const f of src.features) {
  const p = f.properties || {};
  const hw = p.highway;
  if (!MAJOR.has(hw) && !TERTIARY.has(hw)) continue;
  const lines = f.geometry?.type === 'LineString' ? [f.geometry.coordinates] : f.geometry?.type === 'MultiLineString' ? f.geometry.coordinates : [];
  const layer = Number(p.layer) || 0;
  const lanes = parseInt(p.lanes, 10);
  const ow = String(p.oneway ?? '').toLowerCase();
  for (const line of lines) {
    const closed = line.length > 3 && key(line[0]) === key(line[line.length - 1]);
    let oneway = ow === 'yes' || ow === '1' || ow === 'true' || ow === '-1';
    // OSM implies one-way on motorways; closed rings with no tag are roundabouts.
    if (!p.oneway && (hw === 'motorway' || hw === 'motorway_link' || closed)) oneway = true;
    const pts = ow === '-1' ? [...line].reverse() : line;
    const attrs = {
      k: hw,
      n: p.name || p['name:en'] || null,
      o: oneway ? 1 : 0,
      l: Number.isFinite(lanes) && lanes > 0 ? lanes : 0,
      t: layer < 0 ? 1 : 0,
      br: p.bridge && p.bridge !== 'no' ? 1 : 0,
    };
    // Clip: split the line wherever it leaves the allowed area.
    const allowed = (q) => inBox(q, BOUNDS) && (!TERTIARY.has(hw) || TERTIARY_AREAS.some((b) => inBox(q, b)));
    let run = [];
    for (const q of pts) {
      if (allowed(q)) run.push(q);
      else {
        if (run.length > 1) ways.push({ pts: run, attrs });
        run = [];
      }
    }
    if (run.length > 1) ways.push({ pts: run, attrs });
  }
}
console.log(`${ways.length} way pieces kept`);

// ---- 2. junction nodes + split into edges ----
const useCount = new Map();
for (const w of ways) {
  const seen = new Set();
  w.pts.forEach((q, i) => {
    const k = key(q);
    // Ends always count as nodes; interior vertices count once per way.
    const inc = i === 0 || i === w.pts.length - 1 ? 2 : 1;
    if (seen.has(k) && inc === 1) return;
    seen.add(k);
    useCount.set(k, (useCount.get(k) || 0) + inc);
  });
}
const nodeIds = new Map();
const nodeId = (k) => {
  if (!nodeIds.has(k)) nodeIds.set(k, nodeIds.size);
  return nodeIds.get(k);
};

let edges = []; // { pts, a, b, attrs }
for (const w of ways) {
  let start = 0;
  for (let i = 1; i < w.pts.length; i++) {
    const isNode = i === w.pts.length - 1 || useCount.get(key(w.pts[i])) >= 2;
    if (!isNode) continue;
    const pts = w.pts.slice(start, i + 1);
    if (lengthOf(pts) > 0.5) edges.push({ pts, a: nodeId(key(pts[0])), b: nodeId(key(pts[pts.length - 1])), attrs: w.attrs });
    start = i;
  }
}
console.log(`${edges.length} edges before merging`);

// ---- 3a. merge chains through nodes with exactly two edges ----
const sameAttrs = (x, y) => x.k === y.k && x.n === y.n && x.o === y.o && x.l === y.l && x.t === y.t && x.br === y.br;
function incidence() {
  const inc = new Map();
  edges.forEach((e, i) => {
    if (!e) return;
    for (const n of [e.a, e.b]) {
      if (!inc.has(n)) inc.set(n, []);
      inc.get(n).push(i);
    }
  });
  return inc;
}
{
  const inc = incidence();
  for (const [n, list] of inc) {
    if (list.length !== 2) continue;
    let [i, j] = list;
    if (i === j || !edges[i] || !edges[j]) continue;
    let e1 = edges[i], e2 = edges[j];
    if (!sameAttrs(e1.attrs, e2.attrs) || e1.a === e1.b || e2.a === e2.b) continue;
    // Orient so e1 ends at n and e2 starts at n.
    const rev = (e) => ({ pts: [...e.pts].reverse(), a: e.b, b: e.a, attrs: e.attrs });
    if (e1.b !== n) {
      if (e1.attrs.o) [i, j, e1, e2] = [j, i, e2, e1];
      else e1 = rev(e1);
    }
    if (e1.b !== n) continue; // one-way pair pointing away from each other
    if (e2.a !== n) {
      if (e2.attrs.o) continue; // one-way edges in opposite directions
      e2 = rev(e2);
    }
    if (e1.a === e2.b) continue; // would create a loop; keep as is
    const merged = { pts: [...e1.pts, ...e2.pts.slice(1)], a: e1.a, b: e2.b, attrs: e1.attrs };
    edges[i] = merged;
    edges[j] = null;
    // Point the far node of e2 at the merged edge.
    const far = inc.get(e2.b);
    far[far.indexOf(j)] = i;
    inc.set(n, []);
  }
  edges = edges.filter(Boolean);
}
console.log(`${edges.length} edges after merging`);

// ---- 3b. drop small disconnected components ----
{
  const parent = new Map();
  const find = (x) => {
    while (parent.has(x) && parent.get(x) !== x) x = parent.get(x);
    return x;
  };
  for (const e of edges) {
    if (!parent.has(e.a)) parent.set(e.a, e.a);
    if (!parent.has(e.b)) parent.set(e.b, e.b);
    const ra = find(e.a), rb = find(e.b);
    if (ra !== rb) parent.set(ra, rb);
  }
  const compLen = new Map();
  for (const e of edges) {
    e.len = lengthOf(e.pts);
    const r = find(e.a);
    compLen.set(r, (compLen.get(r) || 0) + e.len);
  }
  const before = edges.length;
  edges = edges.filter((e) => compLen.get(find(e.a)) >= MIN_COMPONENT_M);
  console.log(`dropped ${before - edges.length} edges in fragments < ${MIN_COMPONENT_M} m`);
}

// ---- 4. renumber nodes, simplify ----
const renum = new Map();
const rn = (n) => {
  if (!renum.has(n)) renum.set(n, renum.size);
  return renum.get(n);
};
const round = (v) => +v.toFixed(DECIMALS);
let totalKm = 0;
for (const e of edges) {
  totalKm += e.len / 1000;
  e.coords = simplify(e.pts, SIMPLIFY_M).map((q) => [round(q[0]), round(q[1])]);
}

// ---- 5. road-surface heights baked from the 3D tiles ----
// Sampling the photogrammetry in the browser (scene.sampleHeightMostDetailed)
// forces the most detailed tiles to download and costs seconds per batch on
// weak GPUs, so heights are baked here instead: each edge gets `h`, heights in
// decimetres above the WGS84 ellipsoid at n+1 evenly spaced points
// (n = ceil(length / HEIGHT_STEP)), smoothed and joined at shared nodes.
if (!process.argv.includes('--no-heights')) {
  try {
    await bakeHeights(edges);
  } catch (err) {
    console.warn(`Heights skipped (${err.message}). The viewer then puts traffic on the globe.`);
  }
}

// ---- 6. write ----
const features = edges.map((e) => {
  const props = { a: rn(e.a), b: rn(e.b), k: e.attrs.k };
  if (e.attrs.n) props.n = e.attrs.n;
  if (e.attrs.o) props.o = 1;
  if (e.attrs.l) props.l = e.attrs.l;
  if (e.attrs.t) props.t = 1;
  if (e.attrs.br) props.br = 1;
  if (e.h) props.h = e.h;
  return { type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: e.coords } };
});

mkdirSync(path.dirname(OUT), { recursive: true });
// One feature per line keeps the file diff-friendly without pretty-print bloat.
const body = features.map((f) => JSON.stringify(f)).join(',\n');
writeFileSync(
  OUT,
  `{"type":"FeatureCollection","source":"OpenStreetMap contributors (ODbL), via resources/Roads_(Lines).geojson; built by tools/build-roads.mjs","heightStep":${HEIGHT_STEP},"nodes":${renum.size},"features":[\n${body}\n]}\n`,
);
const kb = (statSync(OUT).size / 1024).toFixed(0);
console.log(`Wrote ${OUT}: ${features.length} edges, ${renum.size} nodes, ${totalKm.toFixed(0)} km of road, ${kb} KB`);

// ===========================================================================
// Height baking
// ===========================================================================

/** Bake `e.h` for every edge from the Skyline 3D Tiles export in TILES_DIR. */
async function bakeHeights(edges) {
  const TILES_DIR = process.env.TILES_DIR || 'Z:\\DataFromSkyline\\Cesium';
  const SETS = ['NE_Liverpool', 'SE_Liverpool', 'NW_Liverpool', 'SW_Liverpool'];
  console.log(`Baking heights from ${TILES_DIR} (tiles with geometric error <= ${TARGET_ERROR} m)...`);
  const roots = [];
  for (const s of SETS) {
    const file = path.join(TILES_DIR, s, 'tileset.json');
    roots.push({ node: JSON.parse(await readFile(file, 'utf8')).root, dir: path.dirname(file) });
  }

  // Sample points: sample j of an edge sits at fraction j/n along the simplified line.
  const points = []; // { lon, lat, hits: [] }
  for (const e of edges) {
    if (e.attrs.t) continue; // tunnels are never drawn
    const len = lengthOf(e.coords);
    const n = Math.max(1, Math.ceil(len / HEIGHT_STEP));
    e.samples = [];
    for (let j = 0; j <= n; j++) {
      const [lon, lat] = pointAt(e.coords, (len * j) / n);
      const p = { lon, lat, hits: [] };
      e.samples.push(p);
      points.push(p);
    }
  }

  // Assign each point to the content tile that covers it at the target detail.
  const byTile = new Map(); // b3dm path -> points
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
    // Depth-first: the first content tile at the target detail whose region
    // contains the point. Sibling regions overlap, so dead ends backtrack; if
    // nothing that fine exists the deepest coarser tile is used.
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
    // The four tilesets overlap at their edges: prefer whichever has fine tiles here.
    let fallback = null;
    for (const root of roots) {
      const found = await search(root.node, root.dir);
      if (found?.fine) return found.file;
      fallback ??= found?.file;
    }
    return fallback;
  }
  let located = 0;
  for (const p of points) {
    const tile = await locate(p);
    if (tile) {
      if (!byTile.has(tile)) byTile.set(tile, []);
      byTile.get(tile).push(p);
    }
    if (++located % 5000 === 0) console.log(`  located ${located}/${points.length} samples`);
  }
  console.log(`  ${points.length} samples in ${byTile.size} tiles`);

  // Ray-cast every sample against its tile's mesh, a few tiles at a time.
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
      if (++done % 100 === 0) console.log(`  ray-cast ${done}/${byTile.size} tiles`);
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));

  // One hit per sample, smoothed along each edge.
  let baked = 0;
  for (const e of edges) {
    if (!e.samples) continue;
    const step = lengthOf(e.coords) / (e.samples.length - 1);
    const s = e.samples.map((_, j) => j * step);
    const h = e.samples.map((p) => {
      if (!p.hits.length) return NaN;
      // Bridges: the deck is the top surface. Elsewhere take the lowest surface,
      // which skips flyovers and overhanging trees above the road.
      return e.attrs.br ? Math.max(...p.hits) : Math.min(...p.hits);
    });
    if (smooth(h, s)) {
      e.hm = h;
      baked++;
    }
    delete e.samples;
  }
  // Join edges at shared nodes: blend each end to the average over ~40 m,
  // so vehicles don't step at junctions where samples disagree a little.
  const nodeH = new Map();
  for (const e of edges) {
    if (!e.hm) continue;
    for (const [node, idx] of [[e.a, 0], [e.b, e.hm.length - 1]]) {
      if (!nodeH.has(node)) nodeH.set(node, []);
      nodeH.get(node).push(e.hm[idx]);
    }
  }
  for (const e of edges) {
    if (!e.hm) continue;
    const step = lengthOf(e.coords) / (e.hm.length - 1);
    for (const [node, idx] of [[e.a, 0], [e.b, e.hm.length - 1]]) {
      const list = nodeH.get(node);
      const delta = list.reduce((a, b) => a + b, 0) / list.length - e.hm[idx];
      for (let j = 0; j < e.hm.length; j++) {
        const d = Math.abs(j - idx) * step;
        if (d < 40) e.hm[j] += delta * (1 - d / 40);
      }
    }
    e.h = e.hm.map((v) => Math.round(v * 10));
  }
  console.log(`  heights for ${baked}/${edges.length} edges`);
}

/** Point at distance d along a lon/lat polyline. */
function pointAt(coords, d) {
  for (let i = 1; i < coords.length; i++) {
    const seg = dist(coords[i - 1], coords[i]);
    if (d <= seg || i === coords.length - 1) {
      const t = seg > 0 ? Math.min(1, d / seg) : 0;
      return [coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t, coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t];
    }
    d -= seg;
  }
  return coords[coords.length - 1];
}

/** Fill gaps, median-filter spikes and limit the gradient (in place). False if no data. */
function smooth(h, s) {
  const n = h.length;
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(h[i])) continue;
    if (last < 0) for (let j = 0; j < i; j++) h[j] = h[i];
    else for (let j = last + 1; j < i; j++) h[j] = h[last] + ((h[i] - h[last]) * (s[j] - s[last])) / (s[i] - s[last]);
    last = i;
  }
  if (last < 0) return false;
  for (let j = last + 1; j < n; j++) h[j] = h[last];
  if (n >= 5) {
    const src = [...h];
    for (let i = 0; i < n; i++) {
      const win = src.slice(Math.max(0, i - 2), Math.min(n, i + 3)).sort((a, b) => a - b);
      h[i] = win[win.length >> 1];
    }
  }
  // Roads are rarely steeper than ~10 %: pull remaining bumps down to that slope.
  for (let i = 1; i < n; i++) h[i] = Math.min(h[i], h[i - 1] + 0.1 * (s[i] - s[i - 1]));
  for (let i = n - 2; i >= 0; i--) h[i] = Math.min(h[i], h[i + 1] + 0.1 * (s[i + 1] - s[i]));
  return true;
}

/** WGS84 geodetic -> ECEF. */
function toEcef(lonDeg, latDeg, h) {
  // Literals rather than module constants: this runs during the top-level await above.
  const WGS84_A = 6378137;
  const WGS84_E2 = 6.69437999014e-3;
  const lon = (lonDeg * Math.PI) / 180;
  const lat = (latDeg * Math.PI) / 180;
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * Math.sin(lat) ** 2);
  return [(N + h) * Math.cos(lat) * Math.cos(lon), (N + h) * Math.cos(lat) * Math.sin(lon), (N * (1 - WGS84_E2) + h) * Math.sin(lat)];
}

/**
 * Parse a b3dm (uncompressed glTF with RTC_CENTER, Y-up) and record, for each
 * sample point, the height of every triangle vertically above or below it.
 */
function castTile(buf, pts) {
  if (buf.toString('ascii', 0, 4) !== 'b3dm') throw new Error('not a b3dm');
  const ftJson = buf.readUInt32LE(12);
  const ftBin = buf.readUInt32LE(16);
  const btJson = buf.readUInt32LE(20);
  const btBin = buf.readUInt32LE(24);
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

  // Local east/north/up frame at the first sample point.
  const O = toEcef(pts[0].lon, pts[0].lat, 0);
  const lr = (pts[0].lon * Math.PI) / 180;
  const pr = (pts[0].lat * Math.PI) / 180;
  const E = [-Math.sin(lr), Math.cos(lr), 0];
  const N = [-Math.sin(pr) * Math.cos(lr), -Math.sin(pr) * Math.sin(lr), Math.cos(pr)];
  const U = [Math.cos(pr) * Math.cos(lr), Math.cos(pr) * Math.sin(lr), Math.sin(pr)];
  const local = (x, y, z) => {
    const dx = x - O[0], dy = y - O[1], dz = z - O[2];
    return [dx * E[0] + dy * E[1] + dz * E[2], dx * N[0] + dy * N[1] + dz * N[2], dx * U[0] + dy * U[1] + dz * U[2]];
  };

  // Sample points in the local frame, on a 2D grid.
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
      // glTF Y-up -> ECEF Z-up: (x, y, z) -> (x, -z, y), then add RTC_CENTER.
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
        if (Math.abs(d) < 1e-9) continue; // vertical or degenerate triangle
        const e0 = Math.floor(Math.min(L[a], L[b], L[c]) / CELLM), e1 = Math.floor(Math.max(L[a], L[b], L[c]) / CELLM);
        const n0 = Math.floor(Math.min(L[a + 1], L[b + 1], L[c + 1]) / CELLM), n1 = Math.floor(Math.max(L[a + 1], L[b + 1], L[c + 1]) / CELLM);
        for (let ge = e0; ge <= e1; ge++) {
          for (let gn = n0; gn <= n1; gn++) {
            const cell = grid.get(`${ge},${gn}`);
            if (!cell) continue;
            for (const q of cell) {
              // Barycentric coordinates in the horizontal plane.
              const w0 = ((L[b + 1] - L[c + 1]) * (q.e - L[c]) + (L[c] - L[b]) * (q.n - L[c + 1])) / d;
              const w1 = ((L[c + 1] - L[a + 1]) * (q.e - L[c]) + (L[a] - L[c]) * (q.n - L[c + 1])) / d;
              const w2 = 1 - w0 - w1;
              if (w0 < 0 || w1 < 0 || w2 < 0) continue;
              q.p.hits.push(w0 * L[a + 2] + w1 * L[b + 2] + w2 * L[c + 2] - q.u); // metres above the ellipsoid
            }
          }
        }
      }
    }
  }
}

