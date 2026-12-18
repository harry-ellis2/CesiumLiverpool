// Builds data/buildings.bin.gz + data/buildings.json for the building explorer
// (js/features/buildings.js): every OpenStreetMap building outline over the 3D
// city, with its name, use, recorded build date, recorded height and floors.
// Heights are not baked in: the explorer estimates them from the city surface
// model (js/core/terrain.js) when it loads, so they follow that model.
//
//   node tools/build-buildings.mjs             Overpass API, nine areas (cached in the OS temp folder)
//   node tools/build-buildings.mjs --refresh   download them again
//
// Layout: js/features/buildings/format.js. Outlines are on the local frame of
// data/surface.json, simplified to 0.25 m, stored to 0.2 m.
// Data: (c) OpenStreetMap contributors, ODbL.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { makeFrame, createTerrain, decodeSurface } from '../js/core/terrain.js';
import { encodeBuildings, decodeBuildings } from '../js/features/buildings/format.js';
import { USES, useOf, dateOf, heightTag, levelsTag, nameOf } from '../js/features/buildings/tags.js';
import { simplifyRing, createIndex } from '../js/features/buildings/geom.js';
import { estimate } from '../js/features/buildings/height.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(tmpdir(), 'cesium-liverpool-buildings');
const REFRESH = process.argv.includes('--refresh');
const BBOX = [53.3203, -3.0967, 53.4831, -2.8137]; // s, w, n, e: the four tilesets (as tools/build-trees.mjs)
const QUANTUM = 0.2;
const SIMPLIFY = 0.25;
const log = (...a) => console.log(...a);

// ---- Overpass: cached, patient, two public servers, nothing identifying sent ----
const HOSTS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function overpass(name, query, attempts) {
  mkdirSync(CACHE, { recursive: true });
  const file = path.join(CACHE, `${name}.json`);
  if (!REFRESH && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  let wait = 10000;
  for (let i = 0; i < attempts; i++) {
    const url = HOSTS[i % 4 === 3 ? 1 : 0]; // the second server only now and then
    log(`${name} <- ${new URL(url).host}`);
    try {
      const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), headers: { 'User-Agent': 'osm-building-builder/1.0' }, signal: AbortSignal.timeout(400000) });
      const body = await res.text();
      if (!res.ok || !body.startsWith('{')) throw new Error(`HTTP ${res.status}`);
      const json = JSON.parse(body);
      if (json.remark && /error|timed out|runtime/i.test(json.remark)) throw new Error(json.remark);
      writeFileSync(file, body);
      await sleep(3000); // a pause between areas, to share the server
      return json;
    } catch (err) {
      log(`  ${err.message}; again in ${Math.round(wait / 1000)} s`);
      await sleep(wait); // the public servers are often busy: be patient
      wait = Math.min(wait * 1.6, 300000); // "at capacity": back off further each time
    }
  }
  throw new Error(`could not download ${name}`);
}
const bb = (b) => b.join(',');
const query = (b) => `[out:json][timeout:300];
way["building"]["building"!="no"](${bb(b)});out body geom qt;
relation["building"]["type"="multipolygon"](${bb(b)});out body geom qt;`;

const elements = new Map(); // 'w123' / 'r456' -> element
async function fetchArea(b, name, depth = 0) {
  try {
    // a big area that fails once is split rather than retried: the busy server
    // turns heavy queries away, but answers small ones
    const res = await overpass(name, query(b), depth < 3 ? 2 : 16);
    for (const el of res.elements) elements.set(el.type[0] + el.id, el);
    return res.osm3s?.timestamp_osm_base;
  } catch (err) {
    if (depth >= 3) throw err;
    // a busy area (the city centre) that keeps failing: ask for its quarters
    const [s, w, n, e] = b, ms = (s + n) / 2, me = (w + e) / 2;
    let stamp;
    for (const [k, part] of [[s, w, ms, me], [s, me, ms, e], [ms, w, n, me], [ms, me, n, e]].entries()) {
      stamp = await fetchArea(part.map((v) => +v.toFixed(5)), `${name}_${k}`, depth + 1);
    }
    return stamp;
  }
}
let stamp = '';
{
  const [s, w, n, e] = BBOX, K = 3;
  for (let i = 0; i < K; i++) {
    for (let j = 0; j < K; j++) {
      const b = [s + ((n - s) * i) / K, w + ((e - w) * j) / K, s + ((n - s) * (i + 1)) / K, w + ((e - w) * (j + 1)) / K].map((v) => +v.toFixed(5));
      stamp = (await fetchArea(b, `buildings_${i}_${j}`)) || stamp;
    }
  }
}
log(`${elements.size} OSM elements, data of ${stamp}`);

// ---- outlines ----
const surface = JSON.parse(readFileSync(path.join(ROOT, 'data', 'surface.json'), 'utf8'));
const frame = makeFrame(surface.origin, surface.curvature);
const X0 = surface.x0, Y0 = surface.y0;
const X1 = X0 + surface.above.nx * surface.above.cell, Y1 = Y0 + surface.above.ny * surface.above.cell;
const key = (p) => `${p.lat},${p.lon}`;

/** Join a relation's member ways into closed rings ([{lat, lon}], closed). */
function joinRings(ways) {
  const open = ways.filter((g) => g.length >= 2).map((g) => g.slice());
  const rings = [];
  while (open.length) {
    let cur = open.pop();
    for (let guard = 0; key(cur[0]) !== key(cur.at(-1)) && guard < 1000; guard++) {
      const end = key(cur.at(-1));
      const i = open.findIndex((g) => key(g[0]) === end || key(g.at(-1)) === end);
      if (i < 0) break;
      const next = open.splice(i, 1)[0];
      cur = cur.concat((key(next[0]) === end ? next : next.reverse()).slice(1));
    }
    if (cur.length >= 4 && key(cur[0]) === key(cur.at(-1))) rings.push(cur);
  }
  return rings;
}

function toLocal(ring) {
  const pts = ring.slice(0, -1).map((p) => frame.toLocal(p.lon, p.lat));
  // drop repeated points, then straighten
  const clean = pts.filter((p, i) => i === 0 || Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) > 0.05);
  return simplifyRing(clean, SIMPLIFY);
}

const relationWays = new Set();
for (const el of elements.values()) {
  if (el.type === 'relation') for (const m of el.members || []) if (m.type === 'way' && m.role === 'outer') relationWays.add(m.ref);
}
const out = [];
let skipped = 0;
for (const el of elements.values()) {
  let rings;
  if (el.type === 'way') {
    const g = el.geometry;
    if (!g || g.length < 4 || key(g[0]) !== key(g.at(-1))) {
      skipped++;
      continue;
    }
    // an outer way of a building relation that also carries building=*: the relation describes it
    if (relationWays.has(el.id) && Object.keys(el.tags).length <= 2) continue;
    rings = [toLocal(g)];
  } else {
    const outer = joinRings((el.members || []).filter((m) => m.type === 'way' && m.role !== 'inner' && m.geometry).map((m) => m.geometry));
    const inner = joinRings((el.members || []).filter((m) => m.type === 'way' && m.role === 'inner' && m.geometry).map((m) => m.geometry));
    if (!outer.length) {
      skipped++;
      continue;
    }
    rings = [...outer, ...inner].map(toLocal);
  }
  rings = rings.filter((r) => r.length >= 3);
  if (!rings.length) continue;
  let sx = 0, sy = 0;
  for (const [x, y] of rings[0]) {
    sx += x;
    sy += y;
  }
  const cx = sx / rings[0].length, cy = sy / rings[0].length;
  if (cx < X0 || cy < Y0 || cx >= X1 || cy >= Y1) continue; // only where the 3D city is
  const t = el.tags || {};
  const { use, label } = useOf(t);
  out.push({ id: el.id, relation: el.type === 'relation', rings, cx, cy, use, label, name: nameOf(t), date: dateOf(t), height: heightTag(t.height), levels: levelsTag(t['building:levels']) });
}
log(`${out.length} buildings kept, ${skipped} unclosed or empty`);

// Order: by 500 m square, then by id inside it. Neighbours were mostly mapped
// together, so both the id and the first-vertex deltas stay small.
const SQ = 500;
const sq = (b) => Math.floor((b.cy - Y0) / SQ) * 1000 + Math.floor((b.cx - X0) / SQ);
out.sort((a, b) => sq(a) - sq(b) || a.id - b.id);

const { bytes, columns, strings } = encodeBuildings(out, QUANTUM);
const gz = zlib.gzipSync(bytes, { level: 9 });
const nRings = out.reduce((s, b) => s + b.rings.length, 0);
const nVerts = out.reduce((s, b) => s + b.rings.reduce((t, r) => t + r.length, 0), 0);
const count = (f) => out.filter(f).length;
const stats = {
  named: count((b) => b.name),
  use: count((b) => b.use !== 0),
  date: count((b) => b.date),
  height: count((b) => b.height > 0),
  levels: count((b) => b.levels > 0),
  byUse: Object.fromEntries(USES.map((u, i) => [u.id, count((b) => b.use === i)])),
};
const meta = {
  comment: 'Building outlines and attributes for js/features/buildings.js, built by tools/build-buildings.mjs from OpenStreetMap (layout: js/features/buildings/format.js). Coordinates are metres on the frame of data/surface.json.',
  source: 'OpenStreetMap contributors (ODbL)',
  osmDate: (stamp || '').slice(0, 10),
  built: new Date().toISOString().slice(0, 10),
  origin: surface.origin,
  curvature: surface.curvature,
  quantum: QUANTUM,
  count: out.length,
  rings: nRings,
  vertices: nVerts,
  columns,
  uses: USES.map((u) => u.id),
  stats,
  strings,
};

// ---- check the round trip before writing ----
const back = decodeBuildings(meta, zlib.gunzipSync(gz));
for (const b of [0, Math.floor(out.length / 2), out.length - 1]) {
  const v0 = back.vertStart[back.ringStart[b]];
  const [x, y] = out[b].rings[0][0];
  if (back.id[b] !== out[b].id || Math.abs(back.xy[v0 * 2] - x) > QUANTUM || Math.abs(back.xy[v0 * 2 + 1] - y) > QUANTUM) throw new Error(`round trip failed at ${b}`);
}

writeFileSync(path.join(ROOT, 'data', 'buildings.bin.gz'), gz);
writeFileSync(path.join(ROOT, 'data', 'buildings.json'), JSON.stringify(meta));
log(`data/buildings.bin.gz ${(gz.length / 1e6).toFixed(2)} MB (${(bytes.length / 1e6).toFixed(2)} MB raw), data/buildings.json ${(JSON.stringify(meta).length / 1e3).toFixed(0)} kB`);
log('columns (raw bytes):', Object.fromEntries(Object.entries(columns).map(([k, v]) => [k, v[1]])));
log(stats);

// ---- a few known buildings, as a check on the heights the explorer will show ----
const raw = zlib.gunzipSync(readFileSync(path.join(ROOT, 'data', 'surface.bin.gz')));
const t = createTerrain(decodeSurface(surface, new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)));
const index = createIndex(back);
for (const [name, lon, lat] of [
  ['Royal Liver Building', -2.99586, 53.40584],
  ['Liverpool Cathedral', -2.97326, 53.39746],
  ['St Johns Beacon', -2.98202, 53.40626],
  ['West Tower', -2.99652, 53.40998],
]) {
  const b = index.at(...frame.toLocal(lon, lat), 5);
  if (b < 0) {
    log(`${name}: no outline found`);
    continue;
  }
  const e = estimate(back, b, t);
  log(`${name}: ${strings.names[back.name[b]] || '(no name)'} ${back.relation[b] ? 'r' : 'w'}${back.id[b]}, top ${e.top.toFixed(1)} m, roof ${e.roof.toFixed(1)} m, ${e.cells} cells, date "${strings.dates[back.date[b]]}"`);
}
