// Builds data/flood_dem.bin + data/flood_dem.json, the coarse ground-height
// grid used by the flood feature (js/features/flood.js), straight from the
// Skyline 3D Tiles export on disk.
//
//   node tools/build-flood.mjs            (TILES_DIR defaults to Z:\DataFromSkyline\Cesium)
//
// Grid
//   Cells of CELL metres on the tangent plane (east/north/up) at ORIGIN, the
//   centre of the four Liverpool / Wirral tilesets. The viewer's flood shader
//   reconstructs every pixel's position in the same frame, so the grid can be
//   sampled directly as a texture. Heights are WGS84 ellipsoid heights
//   approximated from the local frame as  h = up + east^2/2N + north^2/2M
//   (N, M = radii of curvature at ORIGIN); the shader uses the same formula,
//   so both agree to a few centimetres across the 19 km grid.
//
// Ground, not rooftops
//   The tiles at about GEOMETRIC_ERROR m detail are rasterised onto a 5 m
//   sub-grid (each sub-point keeps its lowest surface: ground under bridges,
//   roof where a building stands), and each 25 m cell keeps the 20th
//   percentile of its 25 sub-points. Streets, yards and quays between
//   buildings make up the low end, so roofs are ignored wherever at least a
//   fifth of a cell is open ground, while single low outliers (mesh holes,
//   quay-edge drops) are skipped. A cell almost entirely covered by roofs stays
//   high (it acts as a wall, roughly how a building behaves in a flood).
//   Single-cell gaps are filled from their neighbours.
//
// Water flags
//   data/water.geojson is rasterised into the grid: bit 0 = tidal water (the
//   Mersey: the flood fill starts from these cells), bit 1 = still water
//   (docks, lakes; excluded from the flooded-land statistics).
//
// Output encoding (little-endian Int16, row-major, row 0 = southernmost)
//   v = round(height_m * 10) * 4 + flags     (-32768 = no data)
//   height = (v >> 2) / 10, flags = v & 3

import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TILES_DIR = process.env.TILES_DIR || 'Z:\\DataFromSkyline\\Cesium';
const SETS = ['NE_Liverpool', 'NW_Liverpool', 'SE_Liverpool', 'SW_Liverpool'];
const OUT_BIN = path.join(ROOT, 'data', 'flood_dem.bin');
const OUT_JSON = path.join(ROOT, 'data', 'flood_dem.json');
const WATER = path.join(ROOT, 'data', 'water.geojson');

const CELL = 25; // m
const GEOMETRIC_ERROR = 13; // use the first content tile at or below this error (m)
const SUB = 5; // m, sub-grid the meshes are rasterised onto (CELL / SUB points per side)
const PERCENTILE = 0.2; // of the cell's sub-points: ground wherever >= 20 % of the cell is open
const MIN_SUBPOINTS = 5;
const FLAT_RANGE = 0.25; // m: a cell whose sub-points all lie within this is a water surface...
const FLAT_MAX_HEIGHT = 57; // ...if it is also below this ellipsoid height (~5.2 m ODN)
const NODATA = -32768;

// ---- geodesy ----
const A = 6378137;
const E2 = 6.69437999014e-3;
const rad = (d) => (d * Math.PI) / 180;

function toEcef(lonDeg, latDeg, h) {
  const lon = rad(lonDeg), lat = rad(latDeg);
  const N = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
  return [(N + h) * Math.cos(lat) * Math.cos(lon), (N + h) * Math.cos(lat) * Math.sin(lon), (N * (1 - E2) + h) * Math.sin(lat)];
}

// ---- tilesets ----
const roots = [];
for (const s of SETS) {
  const file = path.join(TILES_DIR, s, 'tileset.json');
  roots.push({ name: s, node: JSON.parse(await readFile(file, 'utf8')).root, dir: path.dirname(file) });
}
let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
for (const r of roots) {
  const [w, s, e, n] = r.node.boundingVolume.region.map((v) => (v * 180) / Math.PI);
  west = Math.min(west, w), south = Math.min(south, s), east = Math.max(east, e), north = Math.max(north, n);
}
const ORIGIN = { lon: +((west + east) / 2).toFixed(4), lat: +((south + north) / 2).toFixed(4), height: 0 };

// Local east/north/up frame at ORIGIN.
const O = toEcef(ORIGIN.lon, ORIGIN.lat, 0);
const lr = rad(ORIGIN.lon), pr = rad(ORIGIN.lat);
const EV = [-Math.sin(lr), Math.cos(lr), 0];
const NV = [-Math.sin(pr) * Math.cos(lr), -Math.sin(pr) * Math.sin(lr), Math.cos(pr)];
const UV = [Math.cos(pr) * Math.cos(lr), Math.cos(pr) * Math.sin(lr), Math.sin(pr)];
const RN = A / Math.sqrt(1 - E2 * Math.sin(pr) ** 2); // prime vertical radius
const RM = (A * (1 - E2)) / (1 - E2 * Math.sin(pr) ** 2) ** 1.5; // meridian radius
const INV2N = 1 / (2 * RN), INV2M = 1 / (2 * RM);

function localOf(x, y, z) {
  const dx = x - O[0], dy = y - O[1], dz = z - O[2];
  const e = dx * EV[0] + dy * EV[1] + dz * EV[2];
  const n = dx * NV[0] + dy * NV[1] + dz * NV[2];
  const u = dx * UV[0] + dy * UV[1] + dz * UV[2];
  return [e, n, u + e * e * INV2N + n * n * INV2M];
}
const lonLatToLocal = (lon, lat) => localOf(...toEcef(lon, lat, 0));

// Grid extent: the corners and edge midpoints of the union region.
let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
for (const lon of [west, (west + east) / 2, east]) {
  for (const lat of [south, (south + north) / 2, north]) {
    const [e, n] = lonLatToLocal(lon, lat);
    x0 = Math.min(x0, e), y0 = Math.min(y0, n), x1 = Math.max(x1, e), y1 = Math.max(y1, n);
  }
}
x0 = Math.floor(x0 / CELL) * CELL;
y0 = Math.floor(y0 / CELL) * CELL;
let NX = Math.ceil((x1 - x0) / CELL);
NX = Math.ceil(NX / 4) * 4; // rows a multiple of 4 bytes for the viewer's mask texture
const NY = Math.ceil((y1 - y0) / CELL);
const NCELL = NX * NY;
console.log(`Grid ${NX} x ${NY} cells of ${CELL} m around ${ORIGIN.lon}, ${ORIGIN.lat} (${((NX * CELL) / 1000).toFixed(1)} x ${((NY * CELL) / 1000).toFixed(1)} km)`);

// ---- collect content tiles at the target detail ----
async function collect(node, dir, out) {
  if (node.content?.uri?.endsWith('.json')) {
    const file = path.join(dir, node.content.uri);
    return collect(JSON.parse(await readFile(file, 'utf8')).root, path.dirname(file), out);
  }
  if (node.content?.uri && (node.geometricError <= GEOMETRIC_ERROR || !node.children?.length)) {
    out.push(path.join(dir, node.content.uri));
    return;
  }
  await Promise.all((node.children || []).map((c) => collect(c, dir, out)));
}
const files = [];
for (const r of roots) {
  const list = [];
  await collect(r.node, r.dir, list);
  console.log(`  ${r.name}: ${list.length} tiles`);
  files.push(...list);
}

// ---- rasterise the meshes onto a SUB m sub-grid ----
// Each sub-grid point keeps the LOWEST surface found above or below it (ground
// under bridges / overhangs, roof where a building stands), sampled by area
// rather than by vertex, so flat plazas with few vertices count as much as
// detailed facades.
const SUBN = CELL / SUB; // sub-points per cell side
const SX = NX * SUBN, SY = NY * SUBN;
const sub = new Float32Array(SX * SY).fill(Infinity);

function binTile(buf) {
  if (buf.toString('ascii', 0, 4) !== 'b3dm') throw new Error('not a b3dm');
  const ftJson = buf.readUInt32LE(12), ftBin = buf.readUInt32LE(16), btJson = buf.readUInt32LE(20), btBin = buf.readUInt32LE(24);
  const ft = JSON.parse(buf.toString('utf8', 28, 28 + ftJson).trim() || '{}');
  const rtc = ft.RTC_CENTER || [0, 0, 0];
  const g = 28 + ftJson + ftBin + btJson + btBin;
  const jsonLen = buf.readUInt32LE(g + 12);
  const gltf = JSON.parse(buf.toString('utf8', g + 20, g + 20 + jsonLen));
  const binStart = g + 20 + jsonLen + 8;
  let tris = 0;
  for (const mesh of gltf.meshes || []) {
    for (const prim of mesh.primitives) {
      if ((prim.mode ?? 4) !== 4 || prim.attributes.POSITION === undefined) continue;
      const acc = gltf.accessors[prim.attributes.POSITION];
      const bv = gltf.bufferViews[acc.bufferView];
      const off = binStart + (bv.byteOffset || 0) + (acc.byteOffset || 0);
      const stride = bv.byteStride || 12;
      // Vertices in sub-grid units (x, y) + ellipsoid height.
      const L = new Float64Array(acc.count * 3);
      for (let v = 0; v < acc.count; v++) {
        const o = off + v * stride;
        // glTF Y-up -> ECEF Z-up: (x, y, z) -> (x, -z, y), then RTC_CENTER.
        const [e, n, h] = localOf(buf.readFloatLE(o) + rtc[0], -buf.readFloatLE(o + 8) + rtc[1], buf.readFloatLE(o + 4) + rtc[2]);
        L[v * 3] = (e - x0) / SUB - 0.5; // sub-point centres at integer coordinates
        L[v * 3 + 1] = (n - y0) / SUB - 0.5;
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
        if (Math.abs(d) < 1e-9) continue; // vertical or degenerate
        const i0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx))), i1 = Math.min(SX - 1, Math.floor(Math.max(ax, bx, cx)));
        const j0 = Math.max(0, Math.ceil(Math.min(ay, by, cy))), j1 = Math.min(SY - 1, Math.floor(Math.max(ay, by, cy)));
        tris++;
        for (let j = j0; j <= j1; j++) {
          for (let i = i0; i <= i1; i++) {
            const w0 = ((by - cy) * (i - cx) + (cx - bx) * (j - cy)) / d;
            const w1 = ((cy - ay) * (i - cx) + (ax - cx) * (j - cy)) / d;
            const w2 = 1 - w0 - w1;
            if (w0 < -1e-9 || w1 < -1e-9 || w2 < -1e-9) continue;
            const h = w0 * L[a + 2] + w1 * L[b + 2] + w2 * L[c + 2];
            const k = j * SX + i;
            if (h < sub[k]) sub[k] = h;
          }
        }
      }
    }
  }
  return tris;
}

const t0 = Date.now();
let done = 0, triangles = 0, bytes = 0;
const queue = [...files];
async function worker() {
  while (queue.length) {
    const file = queue.pop();
    try {
      const buf = await readFile(file);
      bytes += buf.length;
      triangles += binTile(buf);
    } catch (err) {
      console.warn(`  ${file}: ${err.message}`);
    }
    if (++done % 100 === 0) console.log(`  ${done}/${files.length} tiles, ${(bytes / 1e9).toFixed(2)} GB, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
console.log(`  ${triangles.toLocaleString()} triangles rasterised in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

// ---- per-cell ground height: a low percentile of the cell's sub-points ----
const height = new Float32Array(NCELL).fill(NaN);
const flat = new Uint8Array(NCELL); // looks like a still water surface
let valid = 0;
const vals = new Float32Array(SUBN * SUBN);
for (let j = 0; j < NY; j++) {
  for (let i = 0; i < NX; i++) {
    let m = 0;
    for (let sj = 0; sj < SUBN; sj++) {
      const row = (j * SUBN + sj) * SX + i * SUBN;
      for (let si = 0; si < SUBN; si++) {
        const v = sub[row + si];
        if (v !== Infinity) vals[m++] = v;
      }
    }
    if (m < MIN_SUBPOINTS) continue;
    const sorted = vals.subarray(0, m).sort();
    const c = j * NX + i;
    height[c] = sorted[Math.floor(m * PERCENTILE)];
    // Docks missing from water.geojson (e.g. the Birkenhead docks): water is
    // the only surface that is dead flat over a whole cell this close to sea level.
    if (m === SUBN * SUBN && sorted[m - 1] - sorted[0] < FLAT_RANGE && height[c] < FLAT_MAX_HEIGHT) flat[c] = 1;
    valid++;
  }
}
// Fill single-cell holes surrounded by data (median of the valid 8-neighbours).
let filled = 0;
const src = height.slice();
for (let j = 1; j < NY - 1; j++) {
  for (let i = 1; i < NX - 1; i++) {
    const c = j * NX + i;
    if (!Number.isNaN(src[c])) continue;
    const nb = [];
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) if (di || dj) {
      const v = src[c + dj * NX + di];
      if (!Number.isNaN(v)) nb.push(v);
    }
    if (nb.length >= 6) {
      nb.sort((a, b) => a - b);
      height[c] = nb[nb.length >> 1];
      filled++;
    }
  }
}

// ---- water flags ----
const flags = new Uint8Array(NCELL);
const water = JSON.parse(await readFile(WATER, 'utf8'));
let fromPolygon = 0;
for (const f of water.features) {
  const bit = f.properties.tidal ? 1 : 2;
  const rings = (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates).flat();
  const local = rings.map((r) => r.map(([lon, lat]) => lonLatToLocal(lon, lat)));
  // Even-odd scanline fill of cell centres.
  let ymin = Infinity, ymax = -Infinity;
  for (const r of local) for (const p of r) (ymin = Math.min(ymin, p[1])), (ymax = Math.max(ymax, p[1]));
  const j0 = Math.max(0, Math.floor((ymin - y0) / CELL)), j1 = Math.min(NY - 1, Math.ceil((ymax - y0) / CELL));
  for (let j = j0; j <= j1; j++) {
    const yc = y0 + (j + 0.5) * CELL;
    const xs = [];
    for (const r of local) {
      for (let a = 0, b = r.length - 1; a < r.length; b = a++) {
        const [xa, ya] = r[a], [xb, yb] = r[b];
        if (ya > yc !== yb > yc) xs.push(xa + ((yc - ya) * (xb - xa)) / (yb - ya));
      }
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil((xs[k] - x0) / CELL - 0.5));
      const i1 = Math.min(NX - 1, Math.floor((xs[k + 1] - x0) / CELL - 0.5));
      for (let i = i0; i <= i1; i++) {
        const c = j * NX + i;
        flags[c] |= bit;
        // Water the tiles have no mesh for (photogrammetry often leaves holes
        // on open water): use the polygon's water level, so the flood fill can
        // travel along the whole estuary and the docks can be overtopped.
        if (Number.isNaN(height[c]) && Number.isFinite(f.properties.h)) {
          height[c] = f.properties.h;
          fromPolygon++;
        }
      }
    }
  }
}

// Flat water surfaces not in water.geojson -> still water, grown over the
// partly-wet cells along their edges (same level within 0.3 m).
let flatCells = 0;
for (let c = 0; c < NCELL; c++) if (flat[c] && !flags[c]) (flags[c] |= 2), flatCells++;
for (let pass = 0; pass < 2; pass++) {
  const prev = flags.slice();
  for (let j = 1; j < NY - 1; j++) {
    for (let i = 1; i < NX - 1; i++) {
      const c = j * NX + i;
      if (prev[c] || Number.isNaN(height[c])) continue;
      for (const d of [c - 1, c + 1, c - NX, c + NX]) {
        if (prev[d] & 2 && flat[d] && Math.abs(height[c] - height[d]) < 0.3) {
          flags[c] |= 2;
          flatCells++;
          break;
        }
      }
    }
  }
}
console.log(`  ${flatCells} cells of unmapped still water (flat surfaces)`);

// ---- write ----
const out = new Int16Array(NCELL);
let tidal = 0, still = 0;
for (let c = 0; c < NCELL; c++) {
  if (flags[c] & 1) tidal++;
  else if (flags[c] & 2) still++;
  out[c] = Number.isNaN(height[c]) ? NODATA : Math.round(height[c] * 10) * 4 + (flags[c] & 3);
}
await mkdir(path.dirname(OUT_BIN), { recursive: true });
await writeFile(OUT_BIN, Buffer.from(out.buffer));
const header = {
  comment:
    'Ground-height grid for js/features/flood.js, built by tools/build-flood.mjs from the Liverpool / Wirral 3D tiles. ' +
    'Cells are on the east/north tangent plane at origin (metres). flood_dem.bin: Int16 little-endian, row-major, row 0 = south; ' +
    'v = round(h*10)*4 + flags, h = WGS84 ellipsoid height (m), 20th percentile of the lowest mesh surface on a 5 m sub-grid; flags bit0 = tidal water, bit1 = still water; -32768 = no data.',
  origin: ORIGIN,
  cell: CELL,
  nx: NX,
  ny: NY,
  x0,
  y0,
  nodata: NODATA,
  curvature: { inv2N: INV2N, inv2M: INV2M },
  stats: { validCells: valid + filled + fromPolygon, holesFilled: filled, tidalCells: tidal, stillWaterCells: still, triangles },
  built: new Date().toISOString().slice(0, 10),
};
await writeFile(OUT_JSON, JSON.stringify(header, null, 1) + '\n');
console.log(`Wrote ${OUT_BIN} (${((await stat(OUT_BIN)).size / 1024).toFixed(0)} KB): ${valid} cells with data, ${filled} holes filled, ${tidal} tidal, ${still} still water`);
