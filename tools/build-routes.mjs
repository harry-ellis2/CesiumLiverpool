// Builds data/routes.bin.gz, the street graph behind the route planner
// (js/features/routing.js): every street and path of Liverpool, Wirral and
// their surroundings as a network, with who may use each bit and how it climbs.
//
//   node tools/build-routes.mjs              OpenStreetMap through the Overpass API (one ~65 MB
//                                            download, cached in the OS temp folder)
//   node tools/build-routes.mjs --refresh    download it again
//   node tools/build-routes.mjs --export     use resources/Roads_(Lines).geojson instead (offline)
//
// Why not the export by default: "Roads (Lines)" lost about a quarter of the
// ways in OpenStreetMap, among them nearly every roundabout (closed rings
// became polygons) and whole stretches of main road, so streets that meet at a
// roundabout aren't joined in it. It also has no access, foot, bicycle,
// maxspeed or tunnel tags. The same steps run on either source; the report
// printed at the end shows the difference.
//
// Steps:
//   1. tags -> who may use it (js/features/routing/profiles.js)
//   2. split ways where they share a node, at their ends and at barriers
//   3. height of each node from the city surface model; nodes on bridges and in
//      tunnels are interpolated between the ends, because the model only has
//      the ground (or river) above or below them
//   4. join edges that only meet each other, simplify shapes to 0.5 m
//   5. drop whatever can't be reached from the rest by any way of travelling
//   6. write the columns described in js/features/routing/format.js

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createTerrain, decodeSurface } from '../js/core/terrain.js';
import { CLASS, CLASSES, EDGE, NO_HEIGHT, SCALE, encodeGraph, decodeGraph } from '../js/features/routing/format.js';
import { costs, nodeFlags, tagsToEdge } from '../js/features/routing/profiles.js';
import { buildNetwork, distance, mainAreas } from '../js/features/routing/graph.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'routes.bin.gz');
const BBOX = '53.2532,-3.2287,53.5199,-2.7430'; // the extent of the Roads (Lines) export
const USE_EXPORT = process.argv.includes('--export');
const REFRESH = process.argv.includes('--refresh');
const SIMPLIFY_M = 0.5;

// The Mersey Ferry runs between Pier Head and Seacombe only: Woodside is shut
// for rebuilding (merseyferries.co.uk, December 2026). OpenStreetMap still has
// the old triangle, so use just this stretch of its way.
const FERRY_WAY = 23749763;
const FERRY_NODES = [934850111, 257292121, 5499905434, 472475218, 934850112, 934850113];

const QUERIES = {
  osm: `[out:json][timeout:280][maxsize:1073741824];(way[highway](${BBOX});way(${FERRY_WAY});)->.w;.w out body;node(w.w)->.n;node.n[barrier];out body;.n out skel qt;`,
  signals: `[out:json][timeout:90];node[highway=traffic_signals](${BBOX});out body;`,
};

async function overpass(name) {
  const file = path.join(tmpdir(), `cesium-liverpool-routes-${name}.json`);
  if (REFRESH || !existsSync(file)) {
    const hosts = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
    let wait = 15000, text = null;
    for (let i = 0; i < 12 && !text; i++) {
      const url = hosts[i % 3 === 1 ? 1 : 0];
      console.log(`Fetching ${name} from ${new URL(url).host}...`);
      try {
        const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: QUERIES[name] }), headers: { 'User-Agent': 'osm-route-builder/1.0' }, signal: AbortSignal.timeout(400000) });
        const body = await res.text();
        if (!res.ok || !body.startsWith('{')) throw new Error(`HTTP ${res.status}`);
        const json = JSON.parse(body);
        if (json.remark || !json.elements.length) throw new Error(json.remark || 'empty answer');
        text = body;
      } catch (err) {
        console.warn(`  ${err.message}; trying again in ${Math.round(wait / 1000)} s`);
        await new Promise((r) => setTimeout(r, wait)); // the public servers are often full: be patient
        wait = Math.min(wait * 1.6, 120000);
      }
    }
    if (!text) throw new Error(`could not download ${name}`);
    writeFileSync(file, text);
  }
  return JSON.parse(readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// Read: ways = [{ tags, keys: [node key], pts: [[lon, lat]] }]
// ---------------------------------------------------------------------------
const ways = [];
const nodeTags = new Map();
let source, ferryPts = null;

if (USE_EXPORT) {
  const src = JSON.parse(readFileSync(path.join(ROOT, 'resources', 'Roads_(Lines).geojson'), 'utf8'));
  const key = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
  for (const f of src.features) {
    const p = f.properties;
    const tags = {};
    for (const k of ['highway', 'surface', 'oneway', 'bridge', 'layer', 'name', 'lanes']) if (p[k] !== null && p[k] !== undefined) tags[k] = p[k];
    for (const pts of f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates) ways.push({ tags, pts, keys: pts.map(key) });
  }
  source = 'OpenStreetMap contributors (ODbL), Roads (Lines) export of 2025';
} else {
  const osm = await overpass('osm');
  const at = new Map();
  for (const n of osm.elements) {
    if (n.type !== 'node') continue;
    if (n.lon !== undefined) at.set(n.id, [n.lon, n.lat]);
    if (n.tags) nodeTags.set(n.id, n.tags);
  }
  for (const w of osm.elements) {
    if (w.type === 'way' && w.tags.highway) ways.push({ tags: w.tags, keys: w.nodes, pts: w.nodes.map((n) => at.get(n)) });
  }
  if (FERRY_NODES.every((n) => at.has(n))) ferryPts = FERRY_NODES.map((n) => at.get(n));
  for (const n of (await overpass('signals')).elements) nodeTags.set(n.id, { ...nodeTags.get(n.id), ...n.tags });
  source = `OpenStreetMap contributors (ODbL), ${osm.osm3s.timestamp_osm_base.slice(0, 10)}`;
}
console.log(`${ways.length} ways`);

// ---------------------------------------------------------------------------
// Split into edges
// ---------------------------------------------------------------------------
const lengthOf = (pts) => pts.reduce((s, p, i) => (i ? s + distance(...pts[i - 1], ...p) : 0), 0);

const kept = [];
const uses = new Map(); // node key -> how many times ways pass through or end there
for (const w of ways) {
  const len = lengthOf(w.pts);
  const edge = w.pts.length > 1 && tagsToEdge(w.tags, len);
  if (!edge) continue;
  kept.push({ ...w, edge, name: edge.cls === 'ferry' ? w.tags.name : w.tags.name || w.tags.ref || '' });
  w.keys.forEach((k, i) => uses.set(k, (uses.get(k) || 0) + (i === 0 || i === w.keys.length - 1 ? 2 : 1)));
}

const nodes = []; // { lon, lat, flags, h }
const nodeOf = new Map();
function node(key, p) {
  let i = nodeOf.get(key);
  if (i === undefined) {
    i = nodes.length;
    nodeOf.set(key, i);
    nodes.push({ lon: Math.round(p[0] * SCALE), lat: Math.round(p[1] * SCALE), flags: nodeTags.has(key) ? nodeFlags(nodeTags.get(key)) : 0 });
  }
  return i;
}
const names = [''];
const nameIndex = new Map([['', 0]]);
const nameId = (n) => {
  if (!nameIndex.has(n)) (nameIndex.set(n, names.length), names.push(n));
  return nameIndex.get(n);
};

let edges = []; // { a, b, pts (with both ends), cls, flags, speed, name }
for (const w of kept) {
  let from = 0;
  for (let i = 1; i < w.pts.length; i++) {
    const k = w.keys[i];
    const stop = i === w.pts.length - 1 || uses.get(k) > 1 || (nodeTags.has(k) && nodeFlags(nodeTags.get(k)));
    if (!stop) continue;
    edges.push({ a: node(w.keys[from], w.pts[from]), b: node(k, w.pts[i]), pts: w.pts.slice(from, i + 1), cls: CLASS[w.edge.cls], flags: w.edge.flags, speed: w.edge.speed, name: nameId(w.name) });
    from = i;
  }
}

if (ferryPts) {
  // The way stops in the river: land at the nearest walkable node of each terminal.
  const walkable = new Set(edges.filter((e) => e.flags & EDGE.FOOT).flatMap((e) => [e.a, e.b]));
  const nearest = (p) => {
    let best = -1, d = 150;
    for (const i of walkable) {
      const q = distance(nodes[i].lon / SCALE, nodes[i].lat / SCALE, ...p);
      if (q < d) (d = q), (best = i);
    }
    return { best, d };
  };
  const A = nearest(ferryPts[0]), B = nearest(ferryPts.at(-1));
  if (A.best >= 0 && B.best >= 0) {
    const end = (i) => [nodes[i].lon / SCALE, nodes[i].lat / SCALE];
    edges.push({
      a: A.best, b: B.best, pts: [end(A.best), ...ferryPts, end(B.best)], cls: CLASS.ferry,
      flags: EDGE.FOOT | EDGE.BIKE_F | EDGE.BIKE_B | EDGE.TIMED | EDGE.TOLL, speed: 0, name: nameId('Mersey Ferry'),
    });
    console.log(`ferry: Pier Head (${A.d.toFixed(0)} m from the landing stage) to Seacombe (${B.d.toFixed(0)} m)`);
  } else console.warn('ferry: a terminal has no path near it; left out');
}
console.log(`${edges.length} edges, ${nodes.length} nodes after splitting`);

// ---------------------------------------------------------------------------
// Join edges that only meet each other
// ---------------------------------------------------------------------------
const flip = (f) =>
  (f & ~(EDGE.CAR_F | EDGE.CAR_B | (3 * EDGE.BIKE_F) | (3 * EDGE.BIKE_B))) |
  (f & EDGE.CAR_F ? EDGE.CAR_B : 0) | (f & EDGE.CAR_B ? EDGE.CAR_F : 0) | (((f >> 3) & 3) << 5) | (((f >> 5) & 3) << 3);
{
  const at = nodes.map(() => []);
  edges.forEach((e, i) => (at[e.a].push(i), at[e.b].push(i)));
  let joined = 0;
  for (let n = 0; n < nodes.length; n++) {
    if (at[n].length !== 2 || nodes[n].flags) continue;
    const [i, j] = at[n];
    if (i === j) continue; // a ring
    const p = edges[i];
    let q = edges[j];
    const first = p.b === n ? p : { ...p, a: p.b, b: p.a, pts: [...p.pts].reverse(), flags: flip(p.flags) };
    if (q.a !== n) q = { ...q, a: q.b, b: q.a, pts: [...q.pts].reverse(), flags: flip(q.flags) };
    if (first.cls !== q.cls || first.flags !== q.flags || first.speed !== q.speed || first.name !== q.name) continue;
    edges[i] = { ...first, b: q.b, pts: [...first.pts, ...q.pts.slice(1)] };
    edges[j] = null;
    at[q.b][at[q.b].indexOf(j)] = i;
    at[n] = [];
    joined++;
  }
  edges = edges.filter(Boolean);
  console.log(`${joined} joins -> ${edges.length} edges`);
}

// ---------------------------------------------------------------------------
// Heights
// ---------------------------------------------------------------------------
const meta = JSON.parse(readFileSync(path.join(ROOT, 'data', 'surface.json'), 'utf8'));
const terrain = createTerrain(decodeSurface(meta, zlib.gunzipSync(readFileSync(path.join(ROOT, 'data', 'surface.bin.gz')))));
// Where the model has no tiles the ground grid is padding, not a measurement.
const odn = (lon, lat) => (terrain.contains(lon, lat) ? terrain.odn(terrain.ground(lon, lat)) : NaN);

const aloft = (e) => e.flags & (EDGE.BRIDGE | EDGE.TUNNEL) || e.cls === CLASS.ferry;
{
  const at = nodes.map(() => []);
  for (const e of edges) {
    e.len = lengthOf(e.pts);
    at[e.a].push(e);
    at[e.b].push(e);
  }
  const floating = [];
  nodes.forEach((n, i) => {
    n.h = odn(n.lon / SCALE, n.lat / SCALE);
    if (at[i].length && at[i].every(aloft) && at[i].some((e) => e.a !== e.b) && at[i].length > 1) floating.push(i);
  });
  // Each floating node settles at the distance-weighted mean of its neighbours.
  for (let r = 0; r < 200; r++) {
    for (const i of floating) {
      let s = 0, w = 0;
      for (const e of at[i]) {
        const o = nodes[e.a === i ? e.b : e.a];
        if (e.a === e.b || !Number.isFinite(o.h)) continue;
        const k = 1 / Math.max(1, e.len);
        s += o.h * k;
        w += k;
      }
      if (w) nodes[i].h = s / w;
    }
  }
  console.log(`${floating.length} nodes on bridges or in tunnels interpolated; ${nodes.filter((n) => !Number.isFinite(n.h)).length} outside the city model`);
}
/** Decimetres climbed and lost again on the way from a to b, ignoring wobbles under 1 m. */
function dipOf(e) {
  const ha = nodes[e.a].h, hb = nodes[e.b].h;
  if (aloft(e) || !Number.isFinite(ha) || !Number.isFinite(hb) || e.len < 50) return 0;
  let up = 0, ref = ha, hi = ha;
  let run = 0, next = 25;
  const see = (h) => {
    if (h > hi) hi = h;
    if (hi - h > 1) (up += hi - ref), (ref = hi = h); // over the top
    else if (h < ref) ref = hi = h;
  };
  for (let i = 1; i < e.pts.length; i++) {
    const d = distance(...e.pts[i - 1], ...e.pts[i]);
    while (run + d >= next && next < e.len - 10) {
      const t = (next - run) / d;
      const h = odn(e.pts[i - 1][0] + (e.pts[i][0] - e.pts[i - 1][0]) * t, e.pts[i - 1][1] + (e.pts[i][1] - e.pts[i - 1][1]) * t);
      if (Number.isFinite(h)) see(h);
      next += 25;
    }
    run += d;
  }
  see(hb);
  up += hi - ref;
  return Math.max(0, Math.round((up - Math.max(0, hb - ha)) * 10));
}

// ---------------------------------------------------------------------------
// Simplify, sort, drop the unreachable, write
// ---------------------------------------------------------------------------
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const kx = 66515, ky = 111295; // metres per degree here
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    const ax = pts[i][0] * kx, ay = pts[i][1] * ky, dx = pts[j][0] * kx - ax, dy = pts[j][1] * ky - ay, l2 = dx * dx + dy * dy;
    let far = -1, worst = tol;
    for (let k = i + 1; k < j; k++) {
      const px = pts[k][0] * kx - ax, py = pts[k][1] * ky - ay;
      const t = l2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / l2)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > worst) (worst = d), (far = k);
    }
    if (far > 0) (keep[far] = 1), stack.push([i, far], [far, j]);
  }
  return pts.filter((_, i) => keep[i]);
}

/** Z-order key, so that nodes near each other in the city are near each other in the file. */
function morton(x, y) {
  let k = 0;
  for (let b = 15; b >= 0; b--) k = k * 4 + (((x >> b) & 1) << 1 | ((y >> b) & 1));
  return k;
}

function assemble(list) {
  const used = [...new Set(list.flatMap((e) => [e.a, e.b]))];
  let minLon = Infinity, minLat = Infinity;
  for (const i of used) (minLon = Math.min(minLon, nodes[i].lon)), (minLat = Math.min(minLat, nodes[i].lat));
  const keys = new Map(used.map((i) => [i, morton((nodes[i].lon - minLon) >> 4, (nodes[i].lat - minLat) >> 4)]));
  used.sort((p, q) => keys.get(p) - keys.get(q) || p - q);
  const id = new Map(used.map((n, i) => [n, i]));
  const E = list
    .map((e) => (id.get(e.a) <= id.get(e.b) ? e : { ...e, a: e.b, b: e.a, pts: [...e.pts].reverse(), flags: flip(e.flags) }))
    .sort((p, q) => id.get(p.a) - id.get(q.a) || id.get(p.b) - id.get(q.b));
  const shapes = E.map((e) => simplify(e.pts, SIMPLIFY_M).slice(1, -1));
  const shapeStart = new Int32Array(E.length + 1);
  shapes.forEach((s, i) => (shapeStart[i + 1] = shapeStart[i] + s.length));
  const usedNames = [''], remap = new Map([[0, 0]]);
  for (const e of E) if (!remap.has(e.name)) (remap.set(e.name, usedNames.length), usedNames.push(names[e.name]));
  return {
    header: { source, built: new Date().toISOString().slice(0, 10), classes: CLASSES, names: usedNames },
    lon: Int32Array.from(used, (i) => nodes[i].lon),
    lat: Int32Array.from(used, (i) => nodes[i].lat),
    h: Int16Array.from(used, (i) => (Number.isFinite(nodes[i].h) ? Math.round(nodes[i].h * 10) : NO_HEIGHT)),
    nflags: Uint8Array.from(used, (i) => nodes[i].flags),
    a: Int32Array.from(E, (e) => id.get(e.a)),
    b: Int32Array.from(E, (e) => id.get(e.b)),
    cls: Uint8Array.from(E, (e) => e.cls),
    flags: Uint16Array.from(E, (e) => e.flags),
    speed: Uint8Array.from(E, (e) => e.speed),
    name: Int32Array.from(E, (e) => remap.get(e.name)),
    dip: Int32Array.from(E, (e) => (e.dip ??= dipOf(e))),
    shapeStart,
    shape: Int32Array.from(shapes.flat().flatMap((p) => [Math.round(p[0] * SCALE), Math.round(p[1] * SCALE)])),
    list: E,
  };
}

const all = assemble(edges);
const net = buildNetwork(all);
const keep = new Uint8Array(all.a.length);
const report = [];
for (const mode of ['walk', 'cycle', 'drive']) {
  const P = costs(net, mode, 'fast', { ferry: true });
  const area = mainAreas(net, P);
  const km = new Float64Array(256);
  let usable = 0;
  for (let e = 0; e < keep.length; e++) {
    if (P.cost[e * 2] === Infinity && P.cost[e * 2 + 1] === Infinity) continue;
    usable += net.len[e] / 1000;
    const k = area.nodes[net.a[e]];
    if (!k || k !== area.nodes[net.b[e]]) continue;
    km[k] += net.len[e] / 1000;
    keep[e] = 1;
  }
  const total = km.reduce((a, b) => a + b);
  report.push(`${mode}: ${usable.toFixed(0)} km usable, ${((total / usable) * 100).toFixed(1)}% joined up: ${area.sizes.map((_, i) => `${km[i + 1].toFixed(0)} km`).join(' + ')}`);
}

const G = assemble(all.list.filter((_, i) => keep[i]));
delete G.list;
const raw = encodeGraph(G);
const gz = zlib.gzipSync(raw, { level: 9 });
const back = decodeGraph(zlib.gunzipSync(gz)); // read it back before trusting it
for (const k of ['lon', 'lat', 'h', 'a', 'b', 'flags', 'shape']) if (back[k].some((v, i) => v !== G[k][i])) throw new Error(`round trip failed in ${k}`);

const out = USE_EXPORT ? path.join(tmpdir(), 'routes-from-export.bin.gz') : OUT;
writeFileSync(out, gz);
console.log(report.join('\n'));
console.log(`${G.lon.length} nodes, ${G.a.length} edges, ${G.shape.length / 2} shape points, ${G.header.names.length} names`);
console.log(`blocks: ${back.header.blocks.map(([id, n]) => `${id} ${(n / 1024).toFixed(0)}k`).join(', ')}`);
console.log(`${path.relative(ROOT, out)}: ${(statSync(out).size / 1e6).toFixed(2)} MB (${(raw.length / 1e6).toFixed(1)} MB unpacked)`);
if (USE_EXPORT) console.log('Written to the temp folder for comparison; copy it over data/routes.bin.gz to use it.');
