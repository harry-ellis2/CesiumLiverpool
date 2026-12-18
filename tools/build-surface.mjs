// Builds data/surface.bin.gz + data/surface.json: a 5 m model of the whole city
// (ground height, height of whatever stands on it, and what that is), used by
// js/core/terrain.js for elevation profiles, viewsheds, sun hours, routing
// gradients and so on.
//
//   node --max-old-space-size=4096 tools/build-surface.mjs
//
// It needs two things that tools/build-trees.mjs leaves in its cache folder
// (TREES_CACHE, default %TEMP%/cesium-liverpool-trees): the 2.5 m raster of the
// 3D tiles (raster_*.bin) and the OSM building outlines (buildings_*.json). Run
// build-trees.mjs first if they're missing. The 25 m ground grid comes from
// data/trees.bin.gz, which build-trees.mjs writes too.
//
// Layout of surface.bin.gz (gzip; offsets in surface.json). Same frame as
// data/flood_dem.json: east/north tangent plane at `origin`, row 0 = south,
// heights are WGS84 ellipsoid heights.
//   ground  Int16 LE, 25 m cells, decimetres, each row delta-coded
//   above   Uint8, 5 m cells: height above ground, v < 200: v / 4 m (0-50 m),
//           200-254: 50 + (v - 200) * 2 m (50-158 m), 255 = outside the tiles.
//           Each row is delta-coded (mod 256), which makes gzip far smaller.
//   kind    Uint8, 5 m cells: 0 open ground, 1 building, 2 tree canopy, 3 water

import { readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { makeFrame, encodeAbove } from '../js/core/terrain.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = process.env.TREES_CACHE || path.join(tmpdir(), 'cesium-liverpool-trees');
const FINE = 2.5;
const CELL = 5;
const log = (...a) => console.log(...a);

const trees = JSON.parse(await readFile(path.join(ROOT, 'data', 'trees.json'), 'utf8'));
const treesBin = zlib.gunzipSync(await readFile(path.join(ROOT, 'data', 'trees.bin.gz')));
const { x0: X0, y0: Y0, width: W, height: H } = trees.extent;
const FX = W / FINE, FY = H / FINE;
const NX = W / CELL, NY = H / CELL;
const frame = makeFrame(trees.origin, trees.curvature);

// ---- ground (25 m), already cleaned of buildings and canopy by build-trees ----
const g = trees.ground;
const ground = new Float32Array(g.nx * g.ny);
for (let j = 0; j < g.ny; j++) {
  let prev = 0;
  for (let i = 0; i < g.nx; i++) {
    prev += treesBin.readInt16LE(g.offset + (j * g.nx + i) * 2);
    ground[j * g.nx + i] = prev / 10;
  }
}
const groundAt = (x, y) => {
  const gx = (x - X0) / g.cell - 0.5, gy = (y - Y0) / g.cell - 0.5;
  const i = Math.max(0, Math.min(g.nx - 2, Math.floor(gx))), j = Math.max(0, Math.min(g.ny - 2, Math.floor(gy)));
  const u = Math.max(0, Math.min(1, gx - i)), v = Math.max(0, Math.min(1, gy - j));
  const k = j * g.nx + i;
  return (ground[k] * (1 - u) + ground[k + 1] * u) * (1 - v) + (ground[k + g.nx] * (1 - u) + ground[k + g.nx + 1] * u) * v;
};

// ---- highest surface, 2.5 m ----
const rasterName = existsSync(CACHE) && (await readdir(CACHE)).find((f) => f.startsWith('raster_') && f.endsWith(`_${FX}x${FY}.bin`));
if (!rasterName) throw new Error(`No ${FX}x${FY} raster in ${CACHE}. Run tools/build-trees.mjs first.`);
const rbuf = await readFile(path.join(CACHE, rasterName));
const hi = new Float32Array(FX * FY);
new Uint8Array(hi.buffer).set(rbuf.subarray(0, hi.byteLength));
log(`raster ${rasterName}`);

// ---- polygon fill on the 2.5 m grid ----
function fillRings(rings, cb) {
  const segs = [];
  for (const ring of rings) {
    let prev = null;
    for (const [lon, lat] of ring) {
      const [x, y] = frame.toLocal(lon, lat);
      const q = [(x - X0) / FINE - 0.5, (y - Y0) / FINE - 0.5];
      if (prev) segs.push(prev[0], prev[1], q[0], q[1]);
      prev = q;
    }
  }
  let lo = Infinity, hiY = -Infinity;
  for (let s = 0; s < segs.length; s += 4) {
    lo = Math.min(lo, segs[s + 1], segs[s + 3]);
    hiY = Math.max(hiY, segs[s + 1], segs[s + 3]);
  }
  const xs = [];
  for (let j = Math.max(0, Math.ceil(lo)); j <= Math.min(FY - 1, Math.floor(hiY)); j++) {
    xs.length = 0;
    for (let s = 0; s < segs.length; s += 4) {
      const ya = segs[s + 1], yb = segs[s + 3];
      if (ya <= j === yb <= j) continue;
      xs.push(segs[s] + ((j - ya) / (yb - ya)) * (segs[s + 2] - segs[s]));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let i = Math.max(0, Math.ceil(xs[k])); i <= Math.min(FX - 1, Math.floor(xs[k + 1])); i++) cb(j * FX + i);
    }
  }
}

const BLD = 1, WAT = 2;
const cover = new Uint8Array(FX * FY);
let nb = 0;
const seen = new Set();
for (const f of (await readdir(CACHE)).filter((n) => /^buildings_.*\.json$/.test(n))) {
  for (const el of JSON.parse(await readFile(path.join(CACHE, f), 'utf8')).elements || []) {
    const ring = el.geometry;
    if (!ring || ring.length < 4 || seen.has(el.id)) continue;
    seen.add(el.id);
    if (ring[0].lat !== ring.at(-1).lat || ring[0].lon !== ring.at(-1).lon) continue;
    fillRings([ring.map((p) => [p.lon, p.lat])], (k) => (cover[k] |= BLD));
    nb++;
  }
}
for (const f of JSON.parse(await readFile(path.join(ROOT, 'data', 'water.geojson'), 'utf8')).features) {
  const geo = f.geometry;
  const polys = geo?.type === 'Polygon' ? [geo.coordinates] : geo?.type === 'MultiPolygon' ? geo.coordinates : [];
  for (const rings of polys) fillRings(rings, (k) => (cover[k] |= WAT));
}
log(`${nb} building outlines`);

// ---- 5 m cells ----
const R = CELL / FINE;
const above = new Uint8Array(NX * NY);
const kind = new Uint8Array(NX * NY);
const stats = { open: 0, building: 0, canopy: 0, water: 0, nodata: 0 };
const hs = [];
for (let j = 0; j < NY; j++) {
  for (let i = 0; i < NX; i++) {
    const x = X0 + (i + 0.5) * CELL, y = Y0 + (j + 0.5) * CELL;
    hs.length = 0;
    let b = 0, w = 0;
    for (let sj = 0; sj < R; sj++) {
      for (let si = 0; si < R; si++) {
        const k = (j * R + sj) * FX + i * R + si;
        if (hi[k] !== -Infinity) hs.push(hi[k]);
        if (cover[k] & BLD) b++;
        if (cover[k] & WAT) w++;
      }
    }
    const k = j * NX + i;
    if (!hs.length) {
      above[k] = 255;
      kind[k] = w >= 2 ? 3 : 0;
      stats.nodata++;
      continue;
    }
    // Second-highest of the four samples: keeps roofs at roof height without
    // letting one sample on a wall or mast fatten every outline by a cell.
    hs.sort((p, q) => q - p);
    const h = hs[Math.min(1, hs.length - 1)] - groundAt(x, y);
    const water = w >= 2 && b < 2;
    above[k] = water ? 0 : encodeAbove(h);
    kind[k] = water ? 3 : b >= 2 ? 1 : h >= 2.5 ? 2 : 0;
    stats[['open', 'building', 'canopy', 'water'][kind[k]]]++;
  }
}
log(stats);

// ---- encode ----
const gBuf = Buffer.alloc(g.nx * g.ny * 2);
for (let j = 0; j < g.ny; j++) {
  let prev = 0;
  for (let i = 0; i < g.nx; i++) {
    const v = Math.round(ground[j * g.nx + i] * 10);
    gBuf.writeInt16LE(v - prev, (j * g.nx + i) * 2);
    prev = v;
  }
}
const aBuf = Buffer.alloc(NX * NY);
for (let j = 0; j < NY; j++) {
  let prev = 0;
  for (let i = 0; i < NX; i++) {
    const v = above[j * NX + i];
    aBuf[j * NX + i] = (v - prev) & 255;
    prev = v;
  }
}
const raw = Buffer.concat([gBuf, aBuf, Buffer.from(kind.buffer)]);
const gz = zlib.gzipSync(raw, { level: 9 });
await writeFile(path.join(ROOT, 'data', 'surface.bin.gz'), gz);
await writeFile(
  path.join(ROOT, 'data', 'surface.json'),
  JSON.stringify(
    {
      comment: 'City surface model for js/core/terrain.js, built by tools/build-surface.mjs (see its header for the layout) from the 3D tiles and OpenStreetMap outlines.',
      origin: trees.origin,
      curvature: trees.curvature,
      x0: X0,
      y0: Y0,
      ground: { offset: 0, nx: g.nx, ny: g.ny, cell: g.cell },
      above: { offset: gBuf.length, nx: NX, ny: NY, cell: CELL },
      kind: { offset: gBuf.length + aBuf.length, nx: NX, ny: NY, cell: CELL, values: ['open', 'building', 'canopy', 'water'] },
      stats,
      built: new Date().toISOString().slice(0, 10),
    },
    null,
    1,
  ),
);
log(`data/surface.bin.gz ${(gz.length / 1e6).toFixed(1)} MB`);
