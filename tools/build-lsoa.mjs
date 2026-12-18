// Build data/lsoa_imd.geojson: LSOA boundaries for Liverpool + the Wirral with
// their Index of Multiple Deprivation (IMD 2019) scores, for the datasets feature.
//
//   node tools/build-lsoa.mjs [path/to/city-data-framework]
//
// Input (from the city-data-framework repo, default ../city-data-framework):
//   data/lsoa/LSOA_Dec_2021_*.geojson   834 LSOA (2021) boundaries, EPSG:27700
//   data/lsoa/LSOA Data.csv             504 rows of IMD 2019 data keyed by LSOA 2011 code
//
// Steps: join the CSV onto the boundaries (by code, falling back to name, since
// the CSV uses 2011 codes and the boundaries 2021 codes), drop polygons without
// data, drop exactly collinear points (Douglas-Peucker at 0 m, see TOLERANCE_M),
// reproject to WGS84 with proj4 (OSGB36 transverse Mercator + the OSTN-less
// 7-parameter Helmert, accurate to a few metres), round to 6 decimals (~0.1 m)
// and write compact properties.
//
// Needs the proj4 devDependency (npm install).

import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import proj4 from 'proj4';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.resolve(process.argv[2] || path.join(ROOT, '..', 'city-data-framework'));
const LSOA_DIR = path.join(SRC, 'data', 'lsoa');
const OUT = path.join(ROOT, 'data', 'lsoa_imd.geojson');
// 0: the source is already generalised with shared borders. Simplifying each
// ring on its own (it was 5 m) moved neighbours' common edges apart, leaving
// overlapping slivers (one neighbour's colour on the other's side) and gaps.
const TOLERANCE_M = 0;

proj4.defs(
  'EPSG:27700',
  '+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy ' +
    '+towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +units=m +no_defs',
);
const toWgs84 = proj4('EPSG:27700', 'EPSG:4326');

// ---- CSV ----
// The file has no quoted fields (checked), so a plain split is enough.
function readCsv(file) {
  const lines = readFileSync(file, 'utf8').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
  const header = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(header.map((h, i) => [h, cells[i]]));
  });
}

const num = (v) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const round = (v, dp) => (v === null ? null : Math.round(v * 10 ** dp) / 10 ** dp);

// Output property name -> CSV column. Scores keep 2-3 dp; deciles are 1 (most deprived) .. 10.
const FIELDS = {
  imd: ['IMDScore', 2],
  rank: ['IMDRank', 0],
  dec: ['IMDDecile', 0],
  inc: ['IncScore', 3],
  incD: ['IncDec', 0],
  emp: ['EmpScore', 3],
  empD: ['EmpDec', 0],
  edu: ['EduScore', 2],
  eduD: ['EduDec', 0],
  hea: ['HDDScore', 3],
  heaD: ['HDDDec', 0],
  cri: ['CriScore', 3],
  criD: ['CriDec', 0],
  bhs: ['BHSScore', 2],
  bhsD: ['BHSDec', 0],
  env: ['EnvScore', 2],
  envD: ['EnvDec', 0],
  idcD: ['IDCDec', 0],
  idoD: ['IDODec', 0],
  pop: ['TotPop', 0],
};

// ---- geometry helpers ----
function perpDist2(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const x = a[0] + t * dx - p[0];
  const y = a[1] + t * dy - p[1];
  return x * x + y * y;
}

/** Douglas-Peucker on an open polyline (iterative, keeps both ends). */
function simplifyLine(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  const tol2 = tol * tol;
  while (stack.length) {
    const [s, e] = stack.pop();
    let max = 0;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = perpDist2(pts[i], pts[s], pts[e]);
      if (d > max) {
        max = d;
        idx = i;
      }
    }
    if (idx > 0 && max > tol2) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

function ringArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] - ring[i][0]) * (ring[j][1] + ring[i][1]);
  return a / 2;
}

/**
 * Simplify a closed ring. The ring is split at its first point and the point
 * farthest from it, so Douglas-Peucker never collapses it to a line. Returns
 * null when the ring degenerates (fewer than 3 distinct points or tiny area).
 */
function simplifyRing(ring, tol) {
  const open = ring.slice(0, -1);
  if (open.length < 3) return null;
  let far = 1;
  let farD = 0;
  for (let i = 1; i < open.length; i++) {
    const d = (open[i][0] - open[0][0]) ** 2 + (open[i][1] - open[0][1]) ** 2;
    if (d > farD) {
      farD = d;
      far = i;
    }
  }
  const a = simplifyLine(open.slice(0, far + 1), tol);
  const b = simplifyLine([...open.slice(far), open[0]], tol);
  const out = [...a, ...b.slice(1)]; // closed: b ends with open[0]
  if (out.length < 4 || Math.abs(ringArea(out)) < tol * tol) return null;
  return out;
}

const toLonLat = ([x, y]) => {
  const [lon, lat] = toWgs84.forward([x, y]);
  return [round(lon, 6), round(lat, 6)];
};

function processGeometry(geom) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
  const out = [];
  for (const poly of polys) {
    const outer = simplifyRing(poly[0], TOLERANCE_M);
    if (!outer) continue; // slivers left by the "clipped" coastline
    const holes = poly.slice(1).map((r) => simplifyRing(r, TOLERANCE_M)).filter(Boolean);
    out.push([outer, ...holes].map((r) => r.map(toLonLat)));
  }
  if (!out.length) return null;
  return out.length === 1 ? { type: 'Polygon', coordinates: out[0] } : { type: 'MultiPolygon', coordinates: out };
}

// ---- main ----
const geoFile = readdirSync(LSOA_DIR).find((f) => /^LSOA_Dec_2021.*\.geojson$/i.test(f));
if (!geoFile) throw new Error(`No LSOA_Dec_2021_*.geojson in ${LSOA_DIR}`);
const boundaries = JSON.parse(readFileSync(path.join(LSOA_DIR, geoFile), 'utf8'));
const rows = readCsv(path.join(LSOA_DIR, 'LSOA Data.csv'));

const byCode = new Map(rows.map((r) => [r.lsoa11cd, r]));
const byName = new Map(rows.map((r) => [r.lsoa11nm, r]));
const used = new Set();
const stats = { code: 0, name: 0, msoa: 0, degenerate: 0 };
const features = [];
const pending = []; // 2021 LSOAs in the CSV's districts with no direct match

function addFeature(f, srcRows, approx) {
  const geometry = processGeometry(f.geometry);
  if (!geometry) {
    stats.degenerate++;
    return;
  }
  const { LSOA21CD: code, LSOA21NM: name } = f.properties;
  const props = { code, name, lad: srcRows[0].LADnm };
  if (srcRows.length === 1) {
    for (const [key, [col, dp]] of Object.entries(FIELDS)) props[key] = round(num(srcRows[0][col]), dp);
  } else {
    // Several 2011 LSOAs merged into this one: population-weighted means
    // (deciles rounded, rank taken from the mean score's nearest source).
    const w = srcRows.map((r) => num(r.TotPop) || 1);
    const W = w.reduce((a, b) => a + b, 0);
    for (const [key, [col, dp]] of Object.entries(FIELDS)) {
      const mean = srcRows.reduce((a, r, i) => a + (num(r[col]) ?? 0) * w[i], 0) / W;
      props[key] = key === 'pop' ? Math.round(mean * srcRows.length) : round(mean, dp);
    }
    props.rank = null;
  }
  if (approx) props.from = srcRows.map((r) => r.lsoa11nm).join(', '); // 2011 source LSOAs
  features.push({ type: 'Feature', properties: props, geometry });
}

for (const f of boundaries.features) {
  const { LSOA21CD: code, LSOA21NM: name } = f.properties;
  let row = byCode.get(code);
  if (row) stats.code++;
  else if ((row = byName.get(name))) stats.name++;
  if (row) {
    used.add(row.lsoa11cd);
    addFeature(f, [row], false);
  } else if (/^(Liverpool|Wirral) /.test(name)) {
    pending.push(f);
  } // else: outside Liverpool / Wirral (Sefton, Knowsley, ...)
}

// 2021 LSOAs that were split or merged from 2011 ones get new codes and letters
// but stay in the same MSOA ("Liverpool 060A" -> "Liverpool 060F" + "060G").
// Without the ONS lookup table, inherit the data of the unmatched 2011 rows in
// the same MSOA (flagged with `from` so the UI can say it is approximate).
const msoa = (n) => n.replace(/[A-Z]$/, '');
const leftovers = rows.filter((r) => !used.has(r.lsoa11cd));
for (const f of pending) {
  const src = leftovers.filter((r) => msoa(r.lsoa11nm) === msoa(f.properties.LSOA21NM));
  if (!src.length) continue;
  src.forEach((r) => used.add(r.lsoa11cd));
  stats.msoa++;
  addFeature(f, src, true);
}

writeFileSync(OUT, JSON.stringify({ type: 'FeatureCollection', features }));

const joined = stats.code + stats.name + stats.msoa;
console.log(`Boundaries: ${boundaries.features.length} LSOA (2021); CSV rows: ${rows.length} (2011 codes)`);
console.log(
  `Joined ${joined} polygons: ${stats.code} by code, ${stats.name} by name, ${stats.msoa} approximated from split/merged 2011 LSOAs in the same MSOA; ` +
    `${pending.length - stats.msoa} Liverpool/Wirral polygons left without data; ${stats.degenerate} dropped as degenerate`,
);
console.log(`Direct join rate: ${(((stats.code + stats.name) / rows.length) * 100).toFixed(1)}% of CSV rows; CSV rows used: ${used.size}/${rows.length}`);
const missing = rows.filter((r) => !used.has(r.lsoa11cd)).map((r) => `${r.lsoa11cd} ${r.lsoa11nm}`);
if (missing.length) console.log(`CSV rows with no 2021 polygon: ${missing.join('; ')}`);
console.log(`Wrote ${path.relative(ROOT, OUT)}: ${features.length} features, ${(statSync(OUT).size / 1024).toFixed(0)} KB`);
