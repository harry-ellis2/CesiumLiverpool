// Builds the data for the solar feature (js/features/solar.js) from the
// MetaLiverpool dashboard's /solar page data (124 homes in Liverpool L8):
//
//   node tools/build-solar.mjs
//
// Inputs (read with `git show`, so the build is reproducible from a commit):
//   DASHBOARD_REPO  default ../metaliverpool-dashboard
//   DASHBOARD_REF   default origin/deploy/ds-server
//     src/assets/solar/properties.json   homes, roof model, ranks
//     src/assets/solar/readings.csv      monthly metered generation + anomaly classes
//     src/assets/solar/weather.json      ERA5 monthly normals and weather-year scenarios
//   TILES_DIR       default Z:\DataFromSkyline\Cesium (the Skyline 3D Tiles export)
//
// Outputs:
//   data/solar_homes.json      homes (flattened as in the dashboard's lib/solar/load.ts),
//                              each with `h`: roof height (m above the ellipsoid) baked
//                              from the 3D tiles, plus monthly radiation normals and the
//                              weather-year scenarios
//   data/solar_readings.json   one compact row per home-month:
//                              [home index, month index, actual kWh, expected kWh
//                               (weather-adjusted), expected kWh (typical year), class
//                               (weather), class (typical)]; classes index CLASSES below
//
// The maths follows the dashboard: rankYield ranks the yield it shows (ties
// share a rank); monthlyYield spreads yield_used_kwh_per_kwp over the year by
// the whole-roof monthly kWh shape; the "typical year" expected value is the
// typical kWh scaled by the median actual/typical over a home's valid months
// (>= 3), classified with the handover thresholds (lib/solar/anomaly.ts).

import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = process.env.DASHBOARD_REPO || path.resolve(ROOT, '..', 'metaliverpool-dashboard');
const REF = process.env.DASHBOARD_REF || 'origin/deploy/ds-server';
const TILES_DIR = process.env.TILES_DIR || 'Z:\\DataFromSkyline\\Cesium';
const TARGET_ERROR = 4; // m, geometric error of the tiles used for heights

const CLASSES = ['normal', 'watch', 'alert_low', 'alert_high', 'alert_zero', 'part_month', 'uncalibrated'];
const DIRECTION_GROUPS = ['South (SSE–SSW)', 'East of south (SE, ENE)', 'West of south (SW, WSW)', 'No suitable face'];

const show = (p) => execFileSync('git', ['-C', REPO, 'show', `${REF}:${p}`], { encoding: 'utf8', maxBuffer: 64 << 20 });

// ---- anomaly classification (dashboard lib/solar/anomaly.ts) ----
const LOW_ALERT = 0.5;
const HIGH_ALERT = 2;
const WATCH_LOW = 0.65;
const WATCH_HIGH = 1.35;
function classify({ daysReported, daysInMonth, isZero, actualKwh, expectedKwh }) {
  if (daysReported !== null && daysReported < daysInMonth - 1) return 'part_month';
  if (isZero) return 'alert_zero';
  if (expectedKwh === null || expectedKwh <= 0 || actualKwh === null) return 'uncalibrated';
  const ratio = actualKwh / expectedKwh;
  if (ratio < LOW_ALERT) return 'alert_low';
  if (ratio > HIGH_ALERT) return 'alert_high';
  if (ratio < WATCH_LOW || ratio > WATCH_HIGH) return 'watch';
  return 'normal';
}

const num = (s) => (s === '' || s === undefined ? null : Number(s));
const r1 = (v) => (v === null || v === undefined ? null : Math.round(v * 10) / 10);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// ---- homes ----
const records = JSON.parse(show('src/assets/solar/properties.json'));
const rankOf = (y) => 1 + records.filter((o) => o.yield_used_kwh_per_kwp > y).length;
const homes = records.map((r) => {
  const total = r.whole_roof.monthly_kwh.reduce((s, v) => s + v, 0);
  const bf = r.best_face;
  return {
    code: r.code,
    address: r.address,
    postcode: r.postcode,
    lat: r.lat,
    lon: r.lon,
    h: null,
    roofType: r.roof_type,
    roofArea: r.roof_area_m2,
    annualKwh: r.whole_roof.kwh_yr,
    roofPanels: r.whole_roof.panels,
    roofKwp: r.whole_roof.kwp,
    yield: r.yield_used_kwh_per_kwp,
    monthlyYield: r.whole_roof.monthly_kwh.map((v) => r1(total > 0 ? (r.yield_used_kwh_per_kwp * v) / total : 0)),
    pctOfIdeal: bf.pct_of_ideal_panel,
    face: bf.suitable && bf.direction ? { dir: bf.direction, pitch: bf.pitch_deg ?? 0 } : null,
    dirGroup: Math.max(0, DIRECTION_GROUPS.indexOf(bf.direction_group)),
    rankEnergy: r.rank_whole_roof_energy,
    rankYield: rankOf(r.yield_used_kwh_per_kwp),
    impliedKwp: r1(r.validation.implied_installed_kwp),
    readingCount: r.validation.readings,
  };
});
const index = new Map(homes.map((h, i) => [h.code, i]));

// ---- readings ----
const [header, ...lines] = show('src/assets/solar/readings.csv').trim().split(/\r?\n/);
const cols = header.split(',');
const rows = lines.map((line) => {
  const cells = line.split(',');
  return Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? '']));
});
const ratios = new Map();
for (const r of rows) {
  const actual = num(r.actual_kwh);
  const typical = num(r.typical_year_kwh);
  if (r.status !== 'valid' || actual === null || !typical) continue;
  if (!ratios.has(r.code)) ratios.set(r.code, []);
  ratios.get(r.code).push(actual / typical);
}
const typicalScale = new Map([...ratios].filter(([, v]) => v.length >= 3).map(([code, v]) => [code, median(v)]));
const months = [...new Set(rows.map((r) => r.month))].sort();
const readings = [];
let skipped = 0;
for (const r of rows) {
  const hi = index.get(r.code);
  if (hi === undefined) {
    skipped++;
    continue;
  }
  const actualKwh = num(r.actual_kwh);
  const scaleT = typicalScale.get(r.code);
  const expT = scaleT === undefined ? null : Number(r.typical_year_kwh) * scaleT;
  const clsT = classify({
    daysReported: num(r.days_reported),
    daysInMonth: Number(r.days_in_month),
    isZero: r.status === 'zero',
    actualKwh,
    expectedKwh: expT,
  });
  const clsW = CLASSES.indexOf(r.anomaly);
  if (clsW < 0) throw new Error(`Unknown anomaly class ${r.anomaly}`);
  readings.push([hi, months.indexOf(r.month), r1(actualKwh), r1(num(r.expected_kwh)), r1(expT), clsW, CLASSES.indexOf(clsT)]);
}

// ---- weather ----
const w = JSON.parse(show('src/assets/solar/weather.json'));
const headline = ['typical', 'sunniest', 'dullest'].filter((k) => k in w.scenarios);
const years = Object.keys(w.scenarios).filter((k) => k.startsWith('year_')).sort().reverse();
const scenarios = [...headline, ...years].map((key) => ({
  key,
  label: key.startsWith('year_') ? key.slice(5) : w.scenarios[key].label,
  factors: w.scenarios[key].factors,
}));

// ---- roof heights from the 3D tiles ----
try {
  await bakeRoofHeights(homes);
} catch (err) {
  console.warn(`Roof heights not baked (${err.message}); the viewer samples them at runtime.`);
}

const homesOut = {
  source: 'MetaLiverpool dashboard /solar (demo handover). Generation data: Plus Dane. Weather: ERA5 via Open-Meteo (CC BY 4.0).',
  directionGroups: DIRECTION_GROUPS,
  normalMjM2: Object.values(w.normal_mj_m2_by_month),
  normalPeriod: w.normal_period,
  scenarios,
  homes,
};
const readingsOut = { classes: CLASSES, months, cols: ['home', 'month', 'actual', 'expWeather', 'expTypical', 'clsWeather', 'clsTypical'], rows: readings };
const homesJson = JSON.stringify(homesOut);
const readingsJson = JSON.stringify(readingsOut).replace(/\],\[/g, '],\n[');
await writeFile(path.join(ROOT, 'data', 'solar_homes.json'), homesJson);
await writeFile(path.join(ROOT, 'data', 'solar_readings.json'), readingsJson);
console.log(
  `Wrote ${homes.length} homes (${(homesJson.length / 1024).toFixed(1)} KB, ${homes.filter((h) => h.h !== null).length} with roof heights), ` +
    `${readings.length} readings (${(readingsJson.length / 1024).toFixed(1)} KB)${skipped ? `, skipped ${skipped} rows for unknown homes` : ''}.`,
);

// ===========================================================================
// Height baking (adapted from tools/build-roads.mjs)
// ===========================================================================

/** Roof height for each home: the highest surface within ~2 m of its point. */
async function bakeRoofHeights(list) {
  const SETS = ['NE_Liverpool', 'SE_Liverpool', 'NW_Liverpool', 'SW_Liverpool'];
  console.log(`Baking roof heights from ${TILES_DIR}...`);
  const roots = [];
  for (const s of SETS) {
    const file = path.join(TILES_DIR, s, 'tileset.json');
    roots.push({ node: JSON.parse(await readFile(file, 'utf8')).root, dir: path.dirname(file) });
  }
  const M_LAT = 111320;
  const M_LON = 111320 * Math.cos((53.39 * Math.PI) / 180);
  const OFFS = [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]];
  const points = [];
  for (const home of list) {
    home._samples = OFFS.map(([e, n]) => ({ lon: home.lon + e / M_LON, lat: home.lat + n / M_LAT, hits: [] }));
    points.push(...home._samples);
  }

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
  for (const p of points) {
    const tile = await locate(p);
    if (!tile) continue;
    if (!byTile.has(tile)) byTile.set(tile, []);
    byTile.get(tile).push(p);
  }
  console.log(`  ${points.length} samples in ${byTile.size} tiles`);
  for (const [file, pts] of byTile) {
    try {
      castTile(await readFile(file), pts);
    } catch (err) {
      console.warn(`  ${file}: ${err.message}`);
    }
  }
  for (const home of list) {
    const hits = home._samples.flatMap((p) => p.hits).filter((v) => v > 30 && v < 160);
    home.h = hits.length ? Math.round(Math.max(...hits) * 10) / 10 : null;
    delete home._samples;
  }
}

/** WGS84 geodetic -> ECEF. */
function toEcef(lonDeg, latDeg, h) {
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
