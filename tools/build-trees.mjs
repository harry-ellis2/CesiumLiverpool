// Builds data/trees.json + data/trees.bin.gz for js/features/trees.js: where the
// model trees go, how tall and wide they are, and the ground / canopy grids the
// tileset shader uses to hide the scanned (photogrammetry) trees.
//
//   node tools/build-trees.mjs                 (TILES_DIR defaults to Z:\DataFromSkyline\Cesium)
//   node tools/build-trees.mjs --refetch       (ignore the cached Overpass responses)
//
// How
//   1. The 3D tiles at about GE_MAX m geometric error (~2.5 m triangles) are
//      rasterised onto a FINE (2.5 m) grid on the same tangent-plane frame as
//      data/flood_dem.json, keeping the highest surface (canopy, roofs) and the
//      lowest surface of every grid point.
//   2. Ground (25 m cells): a low percentile of each cell's lowest surface
//      without buildings, then morphological openings of growing size where a
//      cell is still well above its neighbourhood (cells fully under canopy,
//      such as woods, would otherwise read the canopy as ground).
//   3. Canopy height model (CHM) = highest surface - ground, with OSM building
//      footprints (plus a 2.5 m margin) and water removed. Trees are the local
//      maxima of the smoothed CHM (window grows with height) that are rough
//      rather than planar (unmapped roofs are planar); the crown radius comes
//      from where the CHM falls to half the peak height.
//   4. OpenStreetMap (Overpass): natural=tree points and tree_row lines snap to
//      a detection nearby (keeping the scan's height and width) or are added;
//      wood / forest / park / cemetery areas steer species and size.
//   5. Canopy that no tree covers yet is filled with extra trees (scattering
//      that follows the real canopy, never open lawns or pitches).
//
// Output (data/trees.bin.gz, gzip of the sections below, offsets in trees.json)
//   trees  N x 12 bytes: x u16, y u16 (quantised over the grid extent),
//          z i16 (ground, ellipsoid height in dm), h u8 (height, 0.25 m),
//          r u8 (crown radius, 0.1 m), species u8, flags u8. Sorted by 250 m block.
//   ground nx x ny i16 ellipsoid height in dm, each row delta-encoded (25 m cells).
//   mask   two bit planes of (nx*5) x (ny*5) bits, 5 m cells, row-major, rows padded to bytes:
//          plane 0: scanned tree canopy (where the shader may remove green fragments);
//          plane 1: canopy with no building within ~7.5 m (where it may flatten the mesh).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TILES_DIR = process.env.TILES_DIR || 'Z:\\DataFromSkyline\\Cesium';
const SETS = ['NE_Liverpool', 'NW_Liverpool', 'SE_Liverpool', 'SW_Liverpool'];
const CACHE = process.env.TREES_CACHE || path.join(os.tmpdir(), 'cesium-liverpool-trees');
const REFETCH = process.argv.includes('--refetch');
const OUT_JSON = path.join(ROOT, 'data', 'trees.json');
const OUT_BIN = path.join(ROOT, 'data', 'trees.bin.gz');

const GE_MAX = 8; // use the first content tile at or below this geometric error (m)
const FINE = 2.5; // m, CHM grid
const MASK_CELL = 5; // m, shader canopy mask
const MIN_TREE_H = 3.5; // m above ground
const CANOPY_H = 2.5; // m: CHM above this counts as canopy
const SPECIES = ['broadleaf', 'street', 'conifer', 'oak'];
const F_OSM = 1, F_CHM = 2, F_FILL = 4, F_ROW = 8;

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s]`, ...a);

// ---- frame: same as data/flood_dem.json ----
const dem = JSON.parse(await readFile(path.join(ROOT, 'data', 'flood_dem.json'), 'utf8'));
const demBin = await readFile(path.join(ROOT, 'data', 'flood_dem.bin'));
const demV = new Int16Array(demBin.buffer, demBin.byteOffset, demBin.length / 2);
const { nx: NX, ny: NY, cell: CELL, x0: X0, y0: Y0 } = dem;
const ORIGIN = dem.origin;
const SUBN = CELL / FINE; // 10
const FX = NX * SUBN, FY = NY * SUBN;
const MSUB = CELL / MASK_CELL; // 5
const MX = NX * MSUB, MY = NY * MSUB;

const A = 6378137, E2 = 6.69437999014e-3, rad = (d) => (d * Math.PI) / 180;
function toEcef(lonDeg, latDeg, h) {
  const lon = rad(lonDeg), lat = rad(latDeg);
  const N = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
  return [(N + h) * Math.cos(lat) * Math.cos(lon), (N + h) * Math.cos(lat) * Math.sin(lon), (N * (1 - E2) + h) * Math.sin(lat)];
}
const O = toEcef(ORIGIN.lon, ORIGIN.lat, 0);
const lr = rad(ORIGIN.lon), pr = rad(ORIGIN.lat);
const EV = [-Math.sin(lr), Math.cos(lr), 0];
const NV = [-Math.sin(pr) * Math.cos(lr), -Math.sin(pr) * Math.sin(lr), Math.cos(pr)];
const UV = [Math.cos(pr) * Math.cos(lr), Math.cos(pr) * Math.sin(lr), Math.sin(pr)];
const INV2N = dem.curvature.inv2N, INV2M = dem.curvature.inv2M;
function localOf(x, y, z) {
  const dx = x - O[0], dy = y - O[1], dz = z - O[2];
  const e = dx * EV[0] + dy * EV[1] + dz * EV[2];
  const n = dx * NV[0] + dy * NV[1] + dz * NV[2];
  const u = dx * UV[0] + dy * UV[1] + dz * UV[2];
  return [e, n, u + e * e * INV2N + n * n * INV2M];
}
const lonLatToLocal = (lon, lat) => localOf(...toEcef(lon, lat, 0));
// fine-grid coordinates (cell centres at integers)
const toFine = (lon, lat) => {
  const [e, n] = lonLatToLocal(lon, lat);
  return [(e - X0) / FINE - 0.5, (n - Y0) / FINE - 0.5];
};
log(`grid ${NX} x ${NY} @ ${CELL} m, fine ${FX} x ${FY} @ ${FINE} m, mask ${MX} x ${MY} @ ${MASK_CELL} m`);

// ---- deterministic random ----
let seed = 1234567;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

// ---- Overpass with cache + fallback endpoints ----
const ENDPOINTS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
async function overpass(name, query, attempts = 6) {
  await mkdir(CACHE, { recursive: true });
  const file = path.join(CACHE, `${name}.json`);
  if (!REFETCH && existsSync(file)) return JSON.parse(await readFile(file, 'utf8'));
  for (let attempt = 0; attempt < attempts; attempt++) {
    const url = ENDPOINTS[attempt % ENDPOINTS.length];
    try {
      log(`overpass ${name} <- ${url}`);
      const r = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), headers: { 'User-Agent': 'CesiumLiverpool-build-trees/1.0' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      const j = JSON.parse(text);
      if (j.remark && /error|timed out/i.test(j.remark)) throw new Error(j.remark);
      await writeFile(file, text);
      return j;
    } catch (err) {
      log(`  failed: ${err.message}`);
      await new Promise((res) => setTimeout(res, Math.min(30000, 5000 * (attempt + 1))));
    }
  }
  throw new Error(`Overpass query ${name} failed`);
}
const BBOX = [53.3203, -3.0967, 53.4831, -2.8137]; // s, w, n, e: union of the four tilesets
const bb = (b) => b.join(',');
const veg = await overpass(
  'vegetation',
  `[out:json][timeout:300];
(
  node["natural"="tree"](${bb(BBOX)});
  way["natural"="tree_row"](${bb(BBOX)});
  way["natural"="wood"](${bb(BBOX)}); relation["natural"="wood"](${bb(BBOX)});
  way["landuse"="forest"](${bb(BBOX)}); relation["landuse"="forest"](${bb(BBOX)});
  way["leisure"~"^(park|garden|nature_reserve|golf_course)$"](${bb(BBOX)}); relation["leisure"~"^(park|nature_reserve)$"](${bb(BBOX)});
  way["landuse"="cemetery"](${bb(BBOX)}); way["amenity"="grave_yard"](${bb(BBOX)});
);
out geom;`,
);
const buildings = [];
// buildings in chunks; a chunk that keeps failing (Overpass 502 / timeouts in the
// dense city centre) is split into four
async function fetchBuildings(b, name, depth = 0) {
  const q = `[out:json][timeout:300];
(way["building"](${bb(b)}); way["man_made"~"^(bridge|pier|tower|chimney|silo|storage_tank|crane|gasometer|works)$"](${bb(b)}); way["bridge"="yes"](${bb(b)}););
out skel geom qt;`;
  try {
    const res = await overpass(name, q, depth < 2 ? 2 : depth < 3 ? 8 : 16);
    for (const el of res.elements) if (el.geometry) buildings.push(el.geometry);
  } catch (err) {
    if (depth >= 3) throw err;
    const [s, w, n, e] = b, ms = (s + n) / 2, me = (w + e) / 2;
    const parts = [[s, w, ms, me], [s, me, ms, e], [ms, w, n, me], [ms, me, n, e]];
    for (let k = 0; k < 4; k++) await fetchBuildings(parts[k].map((v) => +v.toFixed(5)), `${name}_${k}`, depth + 1);
  }
}
{
  const [s, w, n, e] = BBOX;
  const K = 3;
  for (let i = 0; i < K; i++) {
    for (let j = 0; j < K; j++) {
      const b = [s + ((n - s) * i) / K, w + ((e - w) * j) / K, s + ((n - s) * (i + 1)) / K, w + ((e - w) * (j + 1)) / K].map((v) => +v.toFixed(5));
      await fetchBuildings(b, `buildings_${i}_${j}`);
    }
  }
}
log(`OSM: ${veg.elements.length} vegetation elements, ${buildings.length} building / structure outlines`);

// ---- 1. rasterise the tiles ----
const roots = [];
for (const s of SETS) {
  const file = path.join(TILES_DIR, s, 'tileset.json');
  roots.push({ name: s, node: JSON.parse(await readFile(file, 'utf8')).root, dir: path.dirname(file) });
}
async function collect(node, dir, out) {
  if (node.content?.uri?.endsWith('.json')) {
    const file = path.join(dir, node.content.uri);
    return collect(JSON.parse(await readFile(file, 'utf8')).root, path.dirname(file), out);
  }
  if (node.content?.uri && (node.geometricError <= GE_MAX || !node.children?.length)) {
    out.push(path.join(dir, node.content.uri));
    return;
  }
  await Promise.all((node.children || []).map((c) => collect(c, dir, out)));
}
const RASTER = path.join(CACHE, `raster_ge${GE_MAX}_${FX}x${FY}.bin`);
const useRasterCache = !process.argv.includes('--reraster') && existsSync(RASTER);
const files = [];
if (!useRasterCache) for (const r of roots) {
  const list = [];
  await collect(r.node, r.dir, list);
  log(`  ${r.name}: ${list.length} tiles`);
  files.push(...list);
}

const hi = new Float32Array(FX * FY).fill(-Infinity); // highest surface
const lo = new Float32Array(FX * FY).fill(Infinity); // lowest surface
let triCount = 0;
function binTile(buf) {
  if (buf.toString('ascii', 0, 4) !== 'b3dm') throw new Error('not a b3dm');
  const ftJson = buf.readUInt32LE(12), ftBin = buf.readUInt32LE(16), btJson = buf.readUInt32LE(20), btBin = buf.readUInt32LE(24);
  const ft = JSON.parse(buf.toString('utf8', 28, 28 + ftJson).trim() || '{}');
  const rtc = ft.RTC_CENTER || [0, 0, 0];
  const g = 28 + ftJson + ftBin + btJson + btBin;
  const jsonLen = buf.readUInt32LE(g + 12);
  const gltf = JSON.parse(buf.toString('utf8', g + 20, g + 20 + jsonLen));
  const binStart = g + 20 + jsonLen + 8;
  for (const mesh of gltf.meshes || []) {
    for (const prim of mesh.primitives) {
      if ((prim.mode ?? 4) !== 4 || prim.attributes.POSITION === undefined) continue;
      const acc = gltf.accessors[prim.attributes.POSITION];
      const bv = gltf.bufferViews[acc.bufferView];
      const off = binStart + (bv.byteOffset || 0) + (acc.byteOffset || 0);
      const stride = bv.byteStride || 12;
      const L = new Float64Array(acc.count * 3);
      for (let v = 0; v < acc.count; v++) {
        const o = off + v * stride;
        const [e, n, h] = localOf(buf.readFloatLE(o) + rtc[0], -buf.readFloatLE(o + 8) + rtc[1], buf.readFloatLE(o + 4) + rtc[2]);
        L[v * 3] = (e - X0) / FINE - 0.5;
        L[v * 3 + 1] = (n - Y0) / FINE - 0.5;
        L[v * 3 + 2] = h;
      }
      let idx;
      if (prim.indices !== undefined) {
        const ia = gltf.accessors[prim.indices];
        const ibv = gltf.bufferViews[ia.bufferView];
        const ioff = buf.byteOffset + binStart + (ibv.byteOffset || 0) + (ia.byteOffset || 0);
        const Ctor = ia.componentType === 5125 ? Uint32Array : ia.componentType === 5121 ? Uint8Array : Uint16Array;
        idx = new Ctor(buf.buffer.slice(ioff, ioff + ia.count * Ctor.BYTES_PER_ELEMENT));
      } else idx = Uint32Array.from({ length: acc.count }, (_, k) => k);
      for (let t = 0; t + 2 < idx.length; t += 3) {
        const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
        const ax = L[a], ay = L[a + 1], bx = L[b], by = L[b + 1], cx = L[c], cy = L[c + 1];
        const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(d) < 1e-9) continue;
        const i0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx))), i1 = Math.min(FX - 1, Math.floor(Math.max(ax, bx, cx)));
        const j0 = Math.max(0, Math.ceil(Math.min(ay, by, cy))), j1 = Math.min(FY - 1, Math.floor(Math.max(ay, by, cy)));
        triCount++;
        for (let j = j0; j <= j1; j++) {
          for (let i = i0; i <= i1; i++) {
            const w0 = ((by - cy) * (i - cx) + (cx - bx) * (j - cy)) / d;
            const w1 = ((cy - ay) * (i - cx) + (ax - cx) * (j - cy)) / d;
            const w2 = 1 - w0 - w1;
            if (w0 < -1e-9 || w1 < -1e-9 || w2 < -1e-9) continue;
            const h = w0 * L[a + 2] + w1 * L[b + 2] + w2 * L[c + 2];
            const k = j * FX + i;
            if (h < lo[k]) lo[k] = h;
            if (h > hi[k]) hi[k] = h;
          }
        }
      }
    }
  }
}
if (useRasterCache) {
  // hi + lo surfaces from an earlier run (delete it or pass --reraster after the tiles change)
  const buf = await readFile(RASTER);
  new Uint8Array(hi.buffer).set(buf.subarray(0, hi.byteLength));
  new Uint8Array(lo.buffer).set(buf.subarray(hi.byteLength, hi.byteLength * 2));
  log(`surfaces from cache ${RASTER}`);
} else {
  let done = 0, next = 0, skipped = 0;
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++];
      // network drives drop reads now and then: retry before giving up on a tile
      for (let attempt = 0; ; attempt++) {
        let buf;
        try {
          buf = await readFile(f);
        } catch (err) {
          if (attempt < 6) {
            await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
            continue;
          }
          console.warn(`  skipped ${f}: ${err.message}`);
          skipped++;
          break;
        }
        try {
          binTile(buf);
        } catch (err) {
          console.warn(`  skipped ${f}: ${err.message}`);
          skipped++;
        }
        break;
      }
      if (++done % 250 === 0) log(`  ${done} / ${files.length} tiles, ${(triCount / 1e6).toFixed(1)} M triangles`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  log(`rasterised ${files.length} tiles, ${(triCount / 1e6).toFixed(1)} M triangles`);
  if (skipped > files.length * 0.01) throw new Error(`${skipped} of ${files.length} tiles could not be read; not writing anything (is ${TILES_DIR} reachable?)`);
  await mkdir(CACHE, { recursive: true });
  await writeFile(RASTER, Buffer.concat([Buffer.from(hi.buffer), Buffer.from(lo.buffer)]));
}

// ---- polygon scanline fill (even-odd over a set of segments) ----
// segs: flat array [x0,y0,x1,y1,...] in grid coordinates (cell centres at integers)
function fillSegments(segs, W, H, cb) {
  let ymin = Infinity, ymax = -Infinity;
  for (let s = 0; s < segs.length; s += 4) {
    ymin = Math.min(ymin, segs[s + 1], segs[s + 3]);
    ymax = Math.max(ymax, segs[s + 1], segs[s + 3]);
  }
  const j0 = Math.max(0, Math.ceil(ymin)), j1 = Math.min(H - 1, Math.floor(ymax));
  const xs = [];
  for (let j = j0; j <= j1; j++) {
    xs.length = 0;
    for (let s = 0; s < segs.length; s += 4) {
      const ya = segs[s + 1], yb = segs[s + 3];
      if (ya <= j === yb <= j) continue;
      xs.push(segs[s] + ((j - ya) / (yb - ya)) * (segs[s + 2] - segs[s]));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil(xs[k])), i1 = Math.min(W - 1, Math.floor(xs[k + 1]));
      for (let i = i0; i <= i1; i++) cb(i, j);
    }
  }
}
// ring(s) of {lat, lon} -> segments in a grid of `size` m cells
function segmentsOf(rings, size) {
  const segs = [];
  for (const ring of rings) {
    let prev = null;
    for (const p of ring) {
      const [e, n] = lonLatToLocal(p.lon, p.lat);
      const q = [(e - X0) / size - 0.5, (n - Y0) / size - 0.5];
      if (prev) segs.push(prev[0], prev[1], q[0], q[1]);
      prev = q;
    }
  }
  return segs;
}

// ---- buildings (fine grid) ----
const bld = new Uint8Array(FX * FY);
for (const ring of buildings) {
  if (ring.length < 4) continue;
  const closed = ring[0].lat === ring[ring.length - 1].lat && ring[0].lon === ring[ring.length - 1].lon;
  if (!closed) continue; // open man_made lines (piers drawn as lines)
  fillSegments(segmentsOf([ring], FINE), FX, FY, (i, j) => (bld[j * FX + i] = 1));
}
// 1-cell margin: facades lean, outlines are approximate
const bldD = new Uint8Array(FX * FY);
for (let j = 1; j < FY - 1; j++) {
  for (let i = 1; i < FX - 1; i++) {
    const k = j * FX + i;
    if (bld[k] || bld[k - 1] || bld[k + 1] || bld[k - FX] || bld[k + FX]) bldD[k] = 1;
  }
}
log('buildings rasterised');

// ---- inland water (fine grid) from data/water.geojson: lakes and docks the flood DEM
// does not flag. Photogrammetry of water is bumpy, so without this the lakes grow trees.
const wat = new Uint8Array(FX * FY);
{
  const wpath = path.join(ROOT, 'data', 'water.geojson');
  let nw = 0;
  if (existsSync(wpath)) {
    for (const f of JSON.parse(await readFile(wpath, 'utf8')).features || []) {
      const g = f.geometry;
      if (!g) continue;
      const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
      for (const poly of polys) {
        const rings = poly.map((r) => r.map(([lon, lat]) => ({ lon, lat })));
        fillSegments(segmentsOf(rings, FINE), FX, FY, (i, j) => (wat[j * FX + i] = 1));
        nw++;
      }
    }
  }
  log(`water: ${nw} polygons`);
}

// ---- vegetation areas (25 m cells): 1 wood/forest, 2 park/garden/reserve, 3 cemetery ----
const area = new Uint8Array(NX * NY);
const areaLeaf = new Uint8Array(NX * NY); // 1 broadleaved, 2 needleleaved, 3 mixed
const osmTrees = [];
const osmRows = [];
for (const el of veg.elements) {
  const t = el.tags || {};
  if (el.type === 'node' && t.natural === 'tree') {
    osmTrees.push({ lon: el.lon, lat: el.lat, tags: t });
    continue;
  }
  if (el.type === 'way' && t.natural === 'tree_row') {
    if (el.geometry) osmRows.push({ geom: el.geometry, tags: t });
    continue;
  }
  const kind = t.natural === 'wood' || t.landuse === 'forest' ? 1 : t.landuse === 'cemetery' || t.amenity === 'grave_yard' ? 3 : 2;
  const leaf = t.leaf_type === 'broadleaved' ? 1 : t.leaf_type === 'needleleaved' ? 2 : t.leaf_type === 'mixed' ? 3 : 0;
  const rings = el.type === 'way' ? [el.geometry || []] : (el.members || []).filter((m) => m.geometry).map((m) => m.geometry);
  if (!rings.length) continue;
  fillSegments(segmentsOf(rings, CELL), NX, NY, (i, j) => {
    const k = j * NX + i;
    if (!area[k] || kind === 1) area[k] = kind; // wood wins
    if (leaf) areaLeaf[k] = leaf;
  });
}
log(`areas rasterised; ${osmTrees.length} OSM trees, ${osmRows.length} tree rows`);

// ---- 2. ground (25 m cells) ----
const water = new Uint8Array(NX * NY);
for (let k = 0; k < NX * NY; k++) water[k] = demV[k] !== -32768 && demV[k] & 3 ? 1 : 0;
const G0 = new Float32Array(NX * NY).fill(NaN);
{
  const tmp = [];
  for (let cj = 0; cj < NY; cj++) {
    for (let ci = 0; ci < NX; ci++) {
      tmp.length = 0;
      for (let sj = 0; sj < SUBN; sj++) {
        const row = (cj * SUBN + sj) * FX + ci * SUBN;
        for (let si = 0; si < SUBN; si++) {
          const k = row + si;
          if (lo[k] !== Infinity && !bldD[k]) tmp.push(lo[k]);
        }
      }
      if (tmp.length >= 6) {
        tmp.sort((a, b) => a - b);
        G0[cj * NX + ci] = tmp[Math.floor(tmp.length * 0.1)];
      }
    }
  }
}
function morph(src, r, fn, init) {
  // separable min / max filter over a (2r+1)^2 window, NaN ignored
  const a = new Float32Array(NX * NY), b = new Float32Array(NX * NY);
  for (let j = 0; j < NY; j++) {
    for (let i = 0; i < NX; i++) {
      let v = init;
      for (let d = -r; d <= r; d++) {
        const ii = i + d;
        if (ii < 0 || ii >= NX) continue;
        const s = src[j * NX + ii];
        if (s === s) v = fn(v, s);
      }
      a[j * NX + i] = v === init ? NaN : v;
    }
  }
  for (let j = 0; j < NY; j++) {
    for (let i = 0; i < NX; i++) {
      let v = init;
      for (let d = -r; d <= r; d++) {
        const jj = j + d;
        if (jj < 0 || jj >= NY) continue;
        const s = a[jj * NX + i];
        if (s === s) v = fn(v, s);
      }
      b[j * NX + i] = v === init ? NaN : v;
    }
  }
  return b;
}
const opening = (src, r) => morph(morph(src, r, Math.min, Infinity), r, Math.max, -Infinity);
const open1 = opening(G0, 1), open2 = opening(G0, 2), open4 = opening(G0, 4);
const ground = new Float32Array(NX * NY).fill(NaN);
{
  let lowered = 0;
  for (let k = 0; k < NX * NY; k++) {
    const g0 = G0[k];
    if (g0 !== g0) continue;
    if (water[k]) {
      ground[k] = g0;
      continue;
    }
    // nearby woods / parks may need the larger openings
    const big = area[k] === 1 || area[k] === 2;
    const cands = [g0, open1[k], open2[k], big ? open4[k] : open2[k]];
    let g = g0;
    for (let c = 0; c < 3; c++) {
      g = cands[c];
      const nextC = cands[c + 1];
      if (!(nextC === nextC) || g - nextC < 1.5) break;
      g = nextC;
    }
    if (g < g0 - 0.01) lowered++;
    ground[k] = g;
  }
  // fill holes from neighbours
  for (let pass = 0; pass < 60; pass++) {
    let missing = 0;
    const src = ground.slice();
    for (let j = 0; j < NY; j++) {
      for (let i = 0; i < NX; i++) {
        const k = j * NX + i;
        if (src[k] === src[k]) continue;
        let s = 0, n = 0;
        for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const ii = i + di, jj = j + dj;
          if (ii < 0 || jj < 0 || ii >= NX || jj >= NY) continue;
          const v = src[jj * NX + ii];
          if (v === v) (s += v), n++;
        }
        if (n) ground[k] = s / n;
        else missing++;
      }
    }
    if (!missing) break;
  }
  for (let k = 0; k < NX * NY; k++) if (ground[k] !== ground[k]) ground[k] = 50;
  log(`ground: ${lowered} cells lowered below their 10th percentile (canopy-covered)`);
}
function groundAt(fx, fy) {
  // fine-grid coords -> bilinear ground
  const gx = ((fx + 0.5) * FINE) / CELL - 0.5, gy = ((fy + 0.5) * FINE) / CELL - 0.5;
  const i = Math.max(0, Math.min(NX - 2, Math.floor(gx))), j = Math.max(0, Math.min(NY - 2, Math.floor(gy)));
  const u = Math.max(0, Math.min(1, gx - i)), v = Math.max(0, Math.min(1, gy - j));
  const k = j * NX + i;
  return (ground[k] * (1 - u) + ground[k + 1] * u) * (1 - v) + (ground[k + NX] * (1 - u) + ground[k + NX + 1] * u) * v;
}

// ---- 3. canopy height model ----
const chm = new Float32Array(FX * FY);
for (let j = 0; j < FY; j++) {
  const cj = Math.floor(j / SUBN);
  for (let i = 0; i < FX; i++) {
    const k = j * FX + i;
    if (hi[k] === -Infinity || bldD[k] || wat[k] || water[cj * NX + Math.floor(i / SUBN)]) continue;
    const h = hi[k] - groundAt(i, j);
    chm[k] = h > 0 ? Math.min(h, 60) : 0;
  }
}
const chmS = new Float32Array(FX * FY); // 1-2-1 smoothed
for (let j = 1; j < FY - 1; j++) {
  for (let i = 1; i < FX - 1; i++) {
    const k = j * FX + i;
    if (chm[k] <= 0) continue;
    chmS[k] =
      (4 * chm[k] + 2 * (chm[k - 1] + chm[k + 1] + chm[k - FX] + chm[k + FX]) + chm[k - FX - 1] + chm[k - FX + 1] + chm[k + FX - 1] + chm[k + FX + 1]) / 16;
  }
}
// roughness: mean |laplacian| of the highest surface over a 5 x 5 window (roofs are planar)
function roughness(i, j) {
  let s = 0, n = 0;
  for (let dj = -2; dj <= 2; dj++) {
    for (let di = -2; di <= 2; di++) {
      const ii = i + di, jj = j + dj;
      if (ii < 1 || jj < 1 || ii >= FX - 1 || jj >= FY - 1) continue;
      const k = jj * FX + ii;
      const z = hi[k], a = hi[k - 1], b = hi[k + 1], c = hi[k - FX], d = hi[k + FX];
      if (![z, a, b, c, d].every(Number.isFinite)) continue;
      s += Math.abs(4 * z - a - b - c - d);
      n++;
    }
  }
  return n ? s / n : 0;
}
let ROUGH_MIN = 0.3;
// calibrate: roughness of tall points inside building outlines vs inside woods
{
  const rb = [], rw = [];
  for (let n = 0; n < 400000 && (rb.length < 4000 || rw.length < 4000); n++) {
    const i = 2 + Math.floor(rnd() * (FX - 4)), j = 2 + Math.floor(rnd() * (FY - 4));
    const k = j * FX + i;
    if (hi[k] === -Infinity) continue;
    const h = hi[k] - groundAt(i, j);
    if (h < 4) continue;
    if (bld[k] && rb.length < 4000) rb.push(roughness(i, j));
    else if (!bldD[k] && area[Math.floor(j / SUBN) * NX + Math.floor(i / SUBN)] === 1 && rw.length < 4000) rw.push(roughness(i, j));
  }
  rb.sort((a, b) => a - b);
  rw.sort((a, b) => a - b);
  const q = (arr, p) => (arr.length ? arr[Math.floor(arr.length * p)].toFixed(2) : '-');
  log(`roughness roofs p25/p50/p75/p90 ${q(rb, 0.25)}/${q(rb, 0.5)}/${q(rb, 0.75)}/${q(rb, 0.9)}; woods ${q(rw, 0.1)}/${q(rw, 0.25)}/${q(rw, 0.5)}/${q(rw, 0.75)} (n ${rb.length}, ${rw.length})`);
  ROUGH_MIN = Math.max(0.15, Math.min(+q(rb, 0.6), +q(rw, 0.15)));
  log(`roughness threshold ${ROUGH_MIN.toFixed(2)}`);
}

// ---- spatial hash of trees ----
const trees = [];
const BUCKET = 10; // m
const buckets = new Map();
const bkey = (x, y) => `${Math.floor(x / BUCKET)},${Math.floor(y / BUCKET)}`;
function addTree(t) {
  trees.push(t);
  const k = bkey(t.x, t.y);
  if (!buckets.has(k)) buckets.set(k, []);
  buckets.get(k).push(t);
  return t;
}
function near(x, y, r) {
  const out = [];
  const b = Math.ceil(r / BUCKET);
  const bx = Math.floor(x / BUCKET), by = Math.floor(y / BUCKET);
  for (let dy = -b; dy <= b; dy++) {
    for (let dx = -b; dx <= b; dx++) {
      const list = buckets.get(`${bx + dx},${by + dy}`);
      if (!list) continue;
      for (const t of list) if ((t.x - x) ** 2 + (t.y - y) ** 2 <= r * r) out.push(t);
    }
  }
  return out;
}
const fineToLocal = (i, j) => [X0 + (i + 0.5) * FINE, Y0 + (j + 0.5) * FINE];
const localToFine = (x, y) => [Math.round((x - X0) / FINE - 0.5), Math.round((y - Y0) / FINE - 0.5)];

// ---- detection: local maxima of the smoothed CHM ----
{
  let cand = 0, flat = 0;
  for (let j = 4; j < FY - 4; j++) {
    for (let i = 4; i < FX - 4; i++) {
      const k = j * FX + i;
      const h = chmS[k];
      if (h < MIN_TREE_H) continue;
      const r = h < 7 ? 2 : h < 14 ? 3 : 4;
      let isMax = true;
      for (let dj = -r; dj <= r && isMax; dj++) {
        for (let di = -r; di <= r; di++) {
          if (!di && !dj) continue;
          if (di * di + dj * dj > r * r + 1) continue;
          const v = chmS[k + dj * FX + di];
          if (v > h || (v === h && (dj < 0 || (dj === 0 && di < 0)))) {
            isMax = false;
            break;
          }
        }
      }
      if (!isMax) continue;
      cand++;
      if (roughness(i, j) < ROUGH_MIN) {
        flat++;
        continue;
      }
      // crown radius: mean distance (8 directions) to where the CHM drops below half the peak
      let sum = 0;
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const step = Math.hypot(di, dj) * FINE;
        let d = 0;
        for (let s = 1; s <= 6; s++) {
          const v = chmS[k + dj * s * FX + di * s];
          if (v < h * 0.5) break;
          d = s * step;
        }
        sum += d + step * 0.5;
      }
      const [x, y] = fineToLocal(i, j);
      addTree({ x, y, h: chm[k] > h ? (chm[k] + h) / 2 : h, r: Math.max(1.5, Math.min(12, sum / 8)), flags: F_CHM, fi: i, fj: j });
    }
  }
  log(`detected ${trees.length} trees (${cand} CHM maxima, ${flat} rejected as planar)`);
}

// ---- OSM trees + rows ----
function osmPoint(lon, lat, tags, flag, snap) {
  const [x, y] = lonLatToLocal(lon, lat);
  const [fi, fj] = localToFine(x, y);
  if (fi < 2 || fj < 2 || fi >= FX - 2 || fj >= FY - 2) return;
  if (hi[fj * FX + fi] === -Infinity) return; // outside the tiles
  const cands = near(x, y, snap).filter((t) => !(t.flags & F_OSM));
  cands.sort((a, b) => (a.x - x) ** 2 + (a.y - y) ** 2 - ((b.x - x) ** 2 + (b.y - y) ** 2));
  let t = cands[0];
  if (t) {
    // keep the scanned height / width, use the mapped position
    t.x = x;
    t.y = y;
    t.flags |= flag;
  } else {
    if (bld[fj * FX + fi]) return; // mapped inside a building outline: skip
    let hmax = 0;
    for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) hmax = Math.max(hmax, chm[(fj + dj) * FX + fi + di] || 0);
    const h = hmax > MIN_TREE_H ? hmax : 6 + rnd() * 3;
    t = addTree({ x, y, h, r: Math.max(2, Math.min(7, h * 0.35)), flags: flag, fi, fj });
  }
  t.tags = tags;
}
for (const o of osmTrees) osmPoint(o.lon, o.lat, o.tags, F_OSM, 5);
let rowTrees = 0;
for (const row of osmRows) {
  const pts = row.geom.map((p) => ({ ...p, xy: lonLatToLocal(p.lon, p.lat) }));
  let carry = 0;
  const spacing = 8;
  for (let s = 1; s < pts.length; s++) {
    const [ax, ay] = pts[s - 1].xy, [bx, by] = pts[s].xy;
    const len = Math.hypot(bx - ax, by - ay);
    for (let d = carry; d <= len; d += spacing) {
      const f = d / len;
      const x = ax + (bx - ax) * f, y = ay + (by - ay) * f;
      // back to lon/lat is not needed: osmPoint takes lon/lat, so interpolate those
      const lon = pts[s - 1].lon + (pts[s].lon - pts[s - 1].lon) * f, lat = pts[s - 1].lat + (pts[s].lat - pts[s - 1].lat) * f;
      if (!near(x, y, 4).some((t) => t.flags & (F_OSM | F_ROW))) {
        osmPoint(lon, lat, row.tags, F_ROW, 4);
        rowTrees++;
      }
      carry = d + spacing - len;
    }
  }
}
log(`after OSM: ${trees.length} trees (${rowTrees} tree-row positions)`);

// ---- 5. fill uncovered canopy ----
{
  // Only fill sizeable gaps: a point counts as covered when it is inside the
  // (generously grown) crown of any tree, and fill trees are given broad crowns,
  // so a stretch of canopy gets a few big trees rather than many small ones.
  const covered = (x, y) => near(x, y, 20).some((t) => (t.x - x) ** 2 + (t.y - y) ** 2 <= (t.r * 1.3 + 2) ** 2);
  let added = 0;
  // visit canopy points on a 5 m lattice in random order
  const pts = [];
  for (let j = 2; j < FY - 2; j += 2) {
    for (let i = 2; i < FX - 2; i += 2) {
      const k = j * FX + i;
      if (chmS[k] >= MIN_TREE_H + 3) pts.push(k);
    }
  }
  for (let n = pts.length - 1; n > 0; n--) {
    const m = Math.floor(rnd() * (n + 1));
    [pts[n], pts[m]] = [pts[m], pts[n]];
  }
  for (const k of pts) {
    const i = k % FX, j = (k / FX) | 0;
    const [x, y] = fineToLocal(i, j);
    if (covered(x, y)) continue;
    if (roughness(i, j) < ROUGH_MIN) continue;
    const h = chmS[k];
    addTree({ x: x + (rnd() - 0.5) * FINE, y: y + (rnd() - 0.5) * FINE, h, r: Math.max(3.5, Math.min(7, h * 0.4)), flags: F_FILL, fi: i, fj: j });
    added++;
  }
  log(`filled uncovered canopy with ${added} trees; total ${trees.length}`);
}

// mapped trees that fall in water (the polygons are a little generous at the banks)
{
  let n = 0;
  for (let q = trees.length - 1; q >= 0; q--) {
    const t = trees[q];
    const i = Math.floor((t.x - X0) / FINE), j = Math.floor((t.y - Y0) / FINE);
    if (i >= 0 && j >= 0 && i < FX && j < FY && wat[j * FX + i]) (trees.splice(q, 1), n++);
  }
  if (n) log(`dropped ${n} trees standing in water; total ${trees.length}`);
}

// ---- species, ground under each tree ----
const CONIFER_GENUS = /^(pinus|picea|abies|larix|taxus|cedrus|pseudotsuga|thuja|cupressus|chamaecyparis|sequoia|sequoiadendron|tsuga|juniperus|araucaria|metasequoia)/i;
const CONIFER_WORDS = /pine|spruce|fir|larch|yew|cedar|cypress|redwood|sequoia|juniper|hemlock|monkey puzzle/i;
const OAK = /quercus|oak|fagus|beech|aesculus|chestnut|castanea/i;
const STREET = /tilia|lime|platanus|plane|sorbus|prunus|cherry|acer|maple|carpinus|betula|birch/i;
for (const t of trees) {
  const ci = Math.floor((t.x - X0) / CELL), cj = Math.floor((t.y - Y0) / CELL);
  const a = area[cj * NX + ci] || 0;
  const leaf = areaLeaf[cj * NX + ci] || 0;
  const tg = t.tags || {};
  const name = `${tg.genus || ''} ${tg.species || ''} ${tg['species:en'] || ''} ${tg.taxon || ''}`;
  let sp;
  if (tg.leaf_type === 'needleleaved' || CONIFER_GENUS.test(tg.genus || tg.species || '') || CONIFER_WORDS.test(name)) sp = 2;
  else if (OAK.test(name)) sp = 3;
  else if (STREET.test(name)) sp = 1;
  else if (tg.leaf_type === 'broadleaved') sp = a ? 0 : 1;
  else if (leaf === 2) sp = rnd() < 0.85 ? 2 : 0;
  else if (leaf === 3) sp = rnd() < 0.4 ? 2 : 0;
  else if (a === 3) sp = rnd() < 0.15 ? 2 : t.h > 13 && rnd() < 0.4 ? 3 : 0; // cemeteries: some yews / conifers
  else if (a) sp = rnd() < 0.05 ? 2 : t.h > 15 && t.r > 5 && rnd() < 0.45 ? 3 : 0;
  // streets / gardens: a mix (most garden trees are not lime- or plane-like street trees)
  else if (t.h > 16 && t.r > 6 && rnd() < 0.3) sp = 3;
  else {
    const u = rnd();
    sp = u < 0.07 ? 2 : u < 0.52 ? 0 : 1;
  }
  t.sp = sp;
  // ground: low percentile of the lowest surface within 6 m (pavement next to a street
  // tree), unless that is far from the coarse ground (then trust the coarse grid)
  const [fi, fj] = localToFine(t.x, t.y);
  const vals = [];
  for (let dj = -2; dj <= 2; dj++) {
    for (let di = -2; di <= 2; di++) {
      const k = (fj + dj) * FX + fi + di;
      if (k >= 0 && k < FX * FY && lo[k] !== Infinity && !bldD[k]) vals.push(lo[k]);
    }
  }
  const g = groundAt(fi, fj);
  vals.sort((p, q) => p - q);
  const local = vals.length ? vals[Math.floor(vals.length * 0.15)] : Infinity;
  t.z = Math.abs(local - g) < 1.5 ? local : g;
  t.h = Math.max(3, Math.min(40, t.h));
}

// ---- mask (5 m): canopy + crowns, minus buildings and water ----
const mask = new Uint8Array(MX * MY);
const R = SUBN / MSUB; // fine cells per mask cell (2)
for (let mj = 0; mj < MY; mj++) {
  for (let mi = 0; mi < MX; mi++) {
    let any = false;
    for (let sj = 0; sj < R && !any; sj++) {
      for (let si = 0; si < R; si++) {
        if (chm[(mj * R + sj) * FX + mi * R + si] >= CANOPY_H) {
          any = true;
          break;
        }
      }
    }
    if (any) mask[mj * MX + mi] = 1;
  }
}
for (const t of trees) {
  const rr = Math.ceil((t.r + 1) / MASK_CELL);
  const ci = Math.floor((t.x - X0) / MASK_CELL), cj = Math.floor((t.y - Y0) / MASK_CELL);
  for (let dj = -rr; dj <= rr; dj++) {
    for (let di = -rr; di <= rr; di++) {
      const i = ci + di, j = cj + dj;
      if (i < 0 || j < 0 || i >= MX || j >= MY) continue;
      const cx = X0 + (i + 0.5) * MASK_CELL, cy = Y0 + (j + 0.5) * MASK_CELL;
      if ((cx - t.x) ** 2 + (cy - t.y) ** 2 <= (t.r + 1.5) ** 2) mask[j * MX + i] = 1;
    }
  }
}
// dilate once, then remove building interiors (not the margin: tree texture is
// often smeared onto the facade next to a crown) and water
const maskD = new Uint8Array(MX * MY);
for (let j = 1; j < MY - 1; j++) {
  for (let i = 1; i < MX - 1; i++) {
    const k = j * MX + i;
    if (mask[k] || mask[k - 1] || mask[k + 1] || mask[k - MX] || mask[k + MX]) maskD[k] = 1;
  }
}
let maskOn = 0;
for (let j = 0; j < MY; j++) {
  for (let i = 0; i < MX; i++) {
    const k = j * MX + i;
    if (!maskD[k]) continue;
    let b = 0;
    let w = 0;
    for (let sj = 0; sj < R; sj++) for (let si = 0; si < R; si++) (b += bld[(j * R + sj) * FX + i * R + si]), (w += wat[(j * R + sj) * FX + i * R + si]);
    if (b === R * R || w === R * R || water[Math.floor(j / MSUB) * NX + Math.floor(i / MSUB)]) maskD[k] = 0;
    else maskOn++;
  }
}
// level 2 where no building (with its margin) lies within NEAR_BLD m
const NEAR_BLD = 2; // fine cells either side of the mask cell's own (5 + 2 x 2.5 m)
for (let j = 0; j < MY; j++) {
  for (let i = 0; i < MX; i++) {
    const k = j * MX + i;
    if (!maskD[k]) continue;
    let near = false;
    for (let fj = j * R - NEAR_BLD; fj < (j + 1) * R + NEAR_BLD && !near; fj++) {
      for (let fi = i * R - NEAR_BLD; fi < (i + 1) * R + NEAR_BLD; fi++) {
        if (fi < 0 || fj < 0 || fi >= FX || fj >= FY) continue;
        if (bldD[fj * FX + fi]) {
          near = true;
          break;
        }
      }
    }
    if (!near) maskD[k] = 2;
  }
}
log(`mask: ${maskOn} of ${MX * MY} cells (${((maskOn / (MX * MY)) * 100).toFixed(1)} %)`);

// ---- encode ----
const W = NX * CELL, H = NY * CELL;
const BLOCK = 250;
trees.sort((a, b) => {
  const ka = Math.floor((a.y - Y0) / BLOCK) * 1000 + Math.floor((a.x - X0) / BLOCK);
  const kb = Math.floor((b.y - Y0) / BLOCK) * 1000 + Math.floor((b.x - X0) / BLOCK);
  return ka - kb || a.y - b.y || a.x - b.x;
});
const treeBuf = Buffer.alloc(trees.length * 12);
const counts = [0, 0, 0, 0];
const flagCounts = { osm: 0, chm: 0, fill: 0, row: 0 };
for (let n = 0; n < trees.length; n++) {
  const t = trees[n];
  const o = n * 12;
  treeBuf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(((t.x - X0) / W) * 65535))), o);
  treeBuf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(((t.y - Y0) / H) * 65535))), o + 2);
  treeBuf.writeInt16LE(Math.round(t.z * 10), o + 4);
  treeBuf.writeUInt8(Math.min(255, Math.round(t.h * 4)), o + 6);
  treeBuf.writeUInt8(Math.min(255, Math.round(t.r * 10)), o + 7);
  treeBuf.writeUInt8(t.sp, o + 8);
  treeBuf.writeUInt8(t.flags, o + 9);
  // bytes 10-11: reserved (0)
  counts[t.sp]++;
  if (t.flags & F_OSM) flagCounts.osm++;
  if (t.flags & F_CHM) flagCounts.chm++;
  if (t.flags & F_FILL) flagCounts.fill++;
  if (t.flags & F_ROW) flagCounts.row++;
}
const groundBuf = Buffer.alloc(NX * NY * 2);
for (let j = 0; j < NY; j++) {
  let prev = 0;
  for (let i = 0; i < NX; i++) {
    const v = Math.round(ground[j * NX + i] * 10);
    groundBuf.writeInt16LE(v - prev, (j * NX + i) * 2);
    prev = v;
  }
}
const rowBytes = Math.ceil(MX / 8);
// two bit planes: plane 0 = canopy, plane 1 = canopy away from buildings
const maskBuf = Buffer.alloc(rowBytes * MY * 2);
for (let j = 0; j < MY; j++) {
  for (let i = 0; i < MX; i++) {
    const v = maskD[j * MX + i];
    if (v) maskBuf[j * rowBytes + (i >> 3)] |= 1 << (i & 7);
    if (v === 2) maskBuf[(MY + j) * rowBytes + (i >> 3)] |= 1 << (i & 7);
  }
}

const raw = Buffer.concat([treeBuf, groundBuf, maskBuf]);
const gz = zlib.gzipSync(raw, { level: 9 });
await writeFile(OUT_BIN, gz);
const meta = {
  comment:
    'Tree positions and the scanned-tree removal grids for js/features/trees.js, built by tools/build-trees.mjs from the 3D tiles (canopy height model) and OpenStreetMap (natural=tree, tree_row, wood, forest, parks). Frame = data/flood_dem.json (east/north tangent plane at origin; heights are WGS84 ellipsoid heights h = up + e^2*inv2N + n^2*inv2M). See the header of tools/build-trees.mjs for the binary layout of trees.bin.gz.',
  origin: ORIGIN,
  curvature: dem.curvature,
  extent: { x0: X0, y0: Y0, width: W, height: H },
  species: SPECIES,
  flags: { osm: F_OSM, chm: F_CHM, fill: F_FILL, row: F_ROW },
  trees: { offset: 0, count: trees.length, stride: 12, block: BLOCK },
  ground: { offset: treeBuf.length, nx: NX, ny: NY, cell: CELL, x0: X0, y0: Y0, encoding: 'int16 dm, row delta' },
  mask: { offset: treeBuf.length + groundBuf.length, nx: MX, ny: MY, cell: MASK_CELL, x0: X0, y0: Y0, rowBytes, planes: 2 },
  stats: { species: Object.fromEntries(SPECIES.map((s, i) => [s, counts[i]])), sources: flagCounts, maskCells: maskOn, roughnessThreshold: +ROUGH_MIN.toFixed(3), tiles: files.length, triangles: triCount },
  built: new Date().toISOString().slice(0, 10),
};
await writeFile(OUT_JSON, JSON.stringify(meta, null, 1));
log(`wrote ${path.relative(ROOT, OUT_BIN)} (${(gz.length / 1024).toFixed(0)} KB, raw ${(raw.length / 1024).toFixed(0)} KB) and ${path.relative(ROOT, OUT_JSON)}`);
log(`species ${JSON.stringify(meta.stats.species)} sources ${JSON.stringify(flagCounts)}`);
