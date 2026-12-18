// Builds data/census.json for js/features/census.js: Census 2021 counts for every
// Lower layer Super Output Area (LSOA) in Liverpool and Wirral, plus the two
// districts and England to compare with, and median house prices.
//
//   node tools/build-census.mjs              (downloads are cached in the temp folder)
//   node tools/build-census.mjs --refetch    (ignore the cache)
//   node tools/build-census.mjs --no-prices  (skip Land Registry)
//
// Sources (all keyless, all Open Government Licence v3.0)
//   Nomis API            Census 2021 topic summaries (ONS). Which tables, and which
//                        categories: js/features/census/indicators.js. The category
//                        names are read from the API and every indicator is checked
//                        against them, so a wrong code stops the build.
//   data/lsoa_imd.geojson   boundaries (tools/build-lsoa.mjs). Its codes are
//                        2021 ones, the same as the census, so nothing is split or
//                        merged here. (Its `from` property is about the IMD, which
//                        uses 2011 areas.) 12 areas on the west of Wirral are
//                        missing from it: their outlines come from findthatpostcode.uk
//                        (ONS boundaries, clipped to the coast) and go in `extra`.
//   ../city-data-framework/data/lsoa/LSOA Data.csv   IMD 2019 for those 12 (optional).
//   HM Land Registry Price Paid Data, with postcodes.io to turn postcodes into areas.
//   House of Commons Library MSOA names: an everyday name for each group of areas
//                        ("Liverpool 061" is ...). Open Parliament Licence.
//   data/surface.*       ground height under each area, so raised areas sit on the hills.
//
// Output: see the `layout` line in the file. One number per area for every
// category, so any group of areas can be added up.
//
// ONS changes small counts slightly to protect people's privacy, so areas don't
// add up exactly to the district totals; the build allows 0.1%.

import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, createWriteStream, createReadStream, renameSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TABLES, INDICATORS } from '../js/features/census/indicators.js';
import { medianFromSingleYears, medianFromBands, AGE_BANDS, median, contains, bbox } from '../js/features/census/stats.js';
import { createTerrain, decodeSurface } from '../js/core/terrain.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'census.json');
const CACHE = path.join(os.tmpdir(), 'cesium-census-cache');
const REFETCH = process.argv.includes('--refetch');
const PRICES = !process.argv.includes('--no-prices');
const API = 'https://www.nomisweb.co.uk/api/v01/dataset';
const PPD = 'http://prod1.publicdata.landregistry.gov.uk.s3-website-eu-west-1.amazonaws.com';
const LADS = [['E08000012', 'Liverpool'], ['E08000015', 'Wirral']];
const ENGLAND = 'E92000001';
const MIN_SALES = 5;

mkdirSync(CACHE, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cached(name, get) {
  const file = path.join(CACHE, name);
  if (!REFETCH && existsSync(file)) return readFileSync(file, 'utf8');
  const text = await get();
  writeFileSync(file, text);
  return text;
}
async function getText(url, init) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, init);
    if (res.ok) return res.text();
    if (i >= 4 || (res.status < 500 && res.status !== 429)) throw new Error(`${url}: HTTP ${res.status}`);
    await sleep(2000 * 2 ** i);
  }
}
/** Split a CSV line with optional double quotes. */
const csvCells = (line) => [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1] ?? m[2]).replace(/""/g, '"'));

const problems = [];
const check = (ok, text) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${text}`);
  if (!ok) problems.push(text);
};

// ---- areas ----
const geo = JSON.parse(readFileSync(path.join(ROOT, 'data', 'lsoa_imd.geojson'), 'utf8')).features;
const geoCodes = new Set(geo.map((f) => f.properties.code));

/** One Nomis table as code -> { category: count }. `extra` is added to the query. */
async function table(nomis, dim, cats) {
  const geography = [...LADS.map(([c]) => c), ENGLAND, ...LADS.map(([c]) => `${c}TYPE151`)].join(','); // TYPE151 = 2021 LSOAs
  const out = new Map(), names = new Map();
  // 25,000 cells a call without a key: ask for a few categories at a time
  for (let i = 0; i < cats.length; i += 40) {
    const part = cats.slice(i, i + 40);
    const url = `${API}/${nomis}.data.csv?geography=${geography}&${dim.toLowerCase()}=${part.join(',')}&measures=20100&select=geography_code,geography_name,${dim.toLowerCase()},obs_value`;
    const text = await cached(`${nomis}-${part[0]}-${part.length}-${part[part.length - 1]}.csv`, () => getText(url));
    const rows = text.trim().split(/\r?\n/).slice(1).map(csvCells);
    if (rows.length >= 25000) throw new Error(`${nomis}: hit the 25,000 cell limit`);
    for (const [code, name, cat, value] of rows) {
      if (!out.has(code)) out.set(code, {});
      out.get(code)[cat] = Number(value);
      names.set(code, name);
    }
  }
  return { data: out, names };
}
async function categories(nomis, dim) {
  const j = JSON.parse(await cached(`${nomis}-codes.json`, () => getText(`${API}/${nomis}/${dim}.def.sdmx.json`)));
  return new Map(j.structure.codelists.codelist[0].code.map((c) => [c.value, c.description.value.replace(/\s+/g, ' ').trim()]));
}

console.log('Census tables');
const density = await table('NM_2026_1', 'CELL', [0]);
const lsoas = [...density.data.keys()].filter((c) => c.startsWith('E01'));
const missing = lsoas.filter((c) => !geoCodes.has(c));
const unknown = [...geoCodes].filter((c) => !density.data.has(c));
console.log(`  ${lsoas.length} census LSOAs; ${geo.length} in lsoa_imd.geojson, ${missing.length} without an outline there`);
check(unknown.length === 0, `every code in lsoa_imd.geojson is a Census 2021 LSOA${unknown.length ? `: not ${unknown}` : ''}`);
check(geo.every((f) => density.names.get(f.properties.code) === f.properties.name), 'area names agree');

const codes = [...geo.map((f) => f.properties.code), ...missing];
const rowCodes = [...codes, ...LADS.map(([c]) => c), 'ALL', ENGLAND]; // ALL = the two districts together

const tables = {}, counts = {};
for (const [id, spec] of Object.entries(TABLES)) {
  const names = await categories(spec.nomis, spec.dim);
  const keep = [...spec.cats, ...(spec.extra || [])];
  const { data } = await table(spec.nomis, spec.dim, [0, ...keep]);
  data.set('ALL', Object.fromEntries([0, ...keep].map((c) => [c, LADS.reduce((a, [l]) => a + data.get(l)[c], 0)])));
  for (const c of keep) if (!names.has(c)) throw new Error(`${id}: category ${c} does not exist`);
  for (const code of rowCodes) {
    const row = data.get(code);
    if (!row || keep.some((c) => !Number.isFinite(row[c]))) throw new Error(`${id}: no figures for ${code}`);
    const sum = spec.cats.reduce((a, c) => a + row[c], 0);
    if (sum !== row[0]) throw new Error(`${id} ${code}: categories add up to ${sum}, the table says ${row[0]}`);
  }
  tables[id] = { nomis: spec.nomis, universe: spec.universe, cats: keep.map((c) => [c, names.get(c)]), total: spec.cats.length };
  counts[id] = keep.map((c) => rowCodes.map((code) => data.get(code)[c]));
  process.stdout.write(`  ${id}`);
}
console.log('\nChecks');
for (const d of INDICATORS.filter((i) => i.table)) {
  const names = new Map(tables[d.table].cats);
  const bad = d.num.filter((c) => !d.check.test(names.get(c) || ''));
  if (bad.length) check(false, `${d.id}: ${bad.map((c) => `${c} is "${names.get(c)}"`)}`);
}
check(true, `${INDICATORS.filter((i) => i.table).length} indicators match the official category names; every table adds up to its total`);

// Median age. Single years of age are only published down to MSOAs, so the
// districts and England get the exact figure and each LSOA an estimate from its
// five-year age bands. The same estimate for the districts must match the exact one.
const ages = await table('NM_2027_1', 'C2021_AGE_102', Array.from({ length: 101 }, (_, i) => i + 1)); // 1 = under 1 ... 101 = 100 and over
const singles = (code) => Array.from({ length: 101 }, (_, i) => ages.data.get(code)[i + 1]);
const exactAge = (c) => medianFromSingleYears(c === 'ALL' ? singles(LADS[0][0]).map((v, i) => v + singles(LADS[1][0])[i]) : singles(c));
const bandedAge = (row) => Math.floor(medianFromBands(counts.TS007A.map((col) => col[row]), AGE_BANDS));
const medianAge = rowCodes.map((c, row) => (c.startsWith('E01') ? bandedAge(row) : exactAge(c)));
rowCodes.forEach((c, row) => c.startsWith('E01') || check(Math.abs(bandedAge(row) - medianAge[row]) <= 1, `median age from five-year bands for ${c}: ${bandedAge(row)}, exact ${medianAge[row]}`));
if (!medianAge.every(Number.isFinite)) throw new Error('an area has no median age');

// Land area (km²) = residents / density
const residents = rowCodes.map((_, i) => counts.TS001[0][i] + counts.TS001[1][i]);
const area = rowCodes.map((c, i) => (c === 'ALL' ? NaN : residents[i] / density.data.get(c)[0]));
area[rowCodes.indexOf('ALL')] = LADS.reduce((a, [c]) => a + area[rowCodes.indexOf(c)], 0);

if (!area.every((v) => v > 0)) throw new Error('an area has no density');

// ---- published figures (ONS, "How life has changed" and First results, Census 2021) ----
const at = (c) => rowCodes.indexOf(c);
const share = (id, c) => {
  const d = INDICATORS.find((i) => i.id === id), t = tables[d.table], k = counts[d.table];
  return (100 * d.num.reduce((a, n) => a + k[t.cats.findIndex(([x]) => x === n)][at(c)], 0)) / k.slice(0, t.total).reduce((a, col) => a + col[at(c)], 0);
};
const L = 'E08000012', W = 'E08000015';
const near = (what, got, want, dp = 1) => check(Number(got.toFixed(dp)) === want, `${what}: ${got.toFixed(dp)} (published ${want})`);
for (const [c, name, want] of [[L, 'Liverpool', 486100], [W, 'Wirral', 320200]]) {
  check(Math.round(residents[at(c)] / 100) * 100 === want, `${name} residents: ${residents[at(c)].toLocaleString('en-GB')} (published ${want.toLocaleString('en-GB')})`);
}
near('Liverpool median age', medianAge[at(L)], 35, 0);
near('Wirral median age', medianAge[at(W)], 44, 0);
near('England median age', medianAge[at(ENGLAND)], 40, 0);
near('Liverpool social rented %', share('socialRent', L), 26.4);
near('Liverpool private rented %', share('privateRent', L), 26.1);
near('Wirral no religion %', share('relNone', W), 37.3);
near('Wirral Christian %', share('relChristian', W), 55.0);
for (const [c, name] of LADS) {
  const mine = codes.filter((x) => density.names.get(x).startsWith(`${name} `));
  const sum = mine.reduce((a, x) => a + residents[at(x)], 0);
  check(Math.abs(sum / residents[at(c)] - 1) < 0.001, `${name}: ${mine.length} areas add up to ${sum.toLocaleString('en-GB')}, ${sum - residents[at(c)]} from the district total`);
}

// ---- outlines and IMD for the areas lsoa_imd.geojson lacks ----
/** Drop points closer than `tol` metres to the line through their neighbours (Douglas-Peucker). */
function simplify(ring, tol) {
  const kx = 111320 * Math.cos((53.4 * Math.PI) / 180), ky = 111320;
  const p = ring.map(([x, y]) => [x * kx, y * ky]);
  const keep = new Uint8Array(p.length);
  const split = (a, b) => {
    const dx = p[b][0] - p[a][0], dy = p[b][1] - p[a][1], l2 = dx * dx + dy * dy;
    let far = -1, max = tol * tol;
    for (let i = a + 1; i < b; i++) {
      const t = l2 ? Math.max(0, Math.min(1, ((p[i][0] - p[a][0]) * dx + (p[i][1] - p[a][1]) * dy) / l2)) : 0;
      const d = (p[a][0] + t * dx - p[i][0]) ** 2 + (p[a][1] + t * dy - p[i][1]) ** 2;
      if (d > max) (max = d), (far = i);
    }
    if (far > 0) (keep[far] = 1), split(a, far), split(far, b);
  };
  let half = 1;
  for (let i = 1; i < p.length - 1; i++) if (Math.hypot(p[i][0] - p[0][0], p[i][1] - p[0][1]) > Math.hypot(p[half][0] - p[0][0], p[half][1] - p[0][1])) half = i;
  keep[0] = keep[half] = keep[p.length - 1] = 1;
  split(0, half);
  split(half, p.length - 1);
  const out = ring.filter((_, i) => keep[i]).map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]);
  let a = 0;
  for (let i = 1; i < out.length; i++) a += (out[i - 1][0] * out[i][1] - out[i][0] * out[i - 1][1]) * kx * ky;
  return out.length > 3 && Math.abs(a / 2) > 60 ? out : null; // not a sliver
}

const IMD = { imd: 'IMDScore', rank: 'IMDRank', dec: 'IMDDecile', inc: 'IncScore', incD: 'IncDec', emp: 'EmpScore', empD: 'EmpDec', edu: 'EduScore', eduD: 'EduDec', hea: 'HDDScore', heaD: 'HDDDec', cri: 'CriScore', criD: 'CriDec', bhs: 'BHSScore', bhsD: 'BHSDec', env: 'EnvScore', envD: 'EnvDec', idcD: 'IDCDec', idoD: 'IDODec' };
let imdRows = new Map();
const imdFile = path.join(ROOT, '..', 'city-data-framework', 'data', 'lsoa', 'LSOA Data.csv');
if (existsSync(imdFile)) {
  const [head, ...lines] = readFileSync(imdFile, 'utf8').replace(/^﻿/, '').trim().split(/\r?\n/).map((l) => l.split(','));
  imdRows = new Map(lines.map((l) => Object.fromEntries(head.map((h, i) => [h, l[i]]))).map((r) => [r.lsoa11cd, r]));
} else console.log('  (no city-data-framework next to this repo: the extra areas get no IMD figures)');

const extra = [];
for (const code of missing) {
  const j = JSON.parse(await cached(`${code}.geojson`, () => getText(`https://findthatpostcode.uk/areas/${code}.geojson`)));
  const g = j.features[0].geometry;
  const polys = (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).map((rings) => rings.map((r) => simplify(r, 5))).filter((p) => p[0]).map((p) => p.filter(Boolean));
  if (!polys.length) throw new Error(`${code}: no outline`);
  const r = imdRows.get(code);
  const name = density.names.get(code);
  const properties = { code, name, lad: name.split(' ')[0] };
  if (r) for (const [k, col] of Object.entries(IMD)) properties[k] = Number(r[col]);
  extra.push({ type: 'Feature', properties, geometry: { type: 'MultiPolygon', coordinates: polys } });
}
const features = [...geo, ...extra];
const polysOf = (f) => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates);
console.log(`Outlines: ${extra.length} added, ${extra.filter((f) => f.properties.imd !== undefined).length} of them with IMD figures`);

// ---- everyday names: unofficial, one for each MSOA (an area's name without its last letter) ----
const places = {};
for (const line of (await cached('msoa-names.csv', () => getText('https://houseofcommonslibrary.github.io/msoanames/MSOA-Names-Latest2.csv'))).split(/\r?\n/)) {
  const c = csvCells(line);
  if (/^(Liverpool|Wirral) \d/.test(c[1] || '')) places[c[1]] = c[3];
}
const unnamed = codes.map((c) => density.names.get(c).replace(/[A-Z]$/, '')).filter((m) => !places[m]);
check(!unnamed.length, `${Object.keys(places).length} neighbourhood names cover every area${unnamed.length ? `, except ${[...new Set(unnamed)]}` : ''}`);

// ---- ground height: high end of the ground under each area (so a raised area clears its own hill) ----
const meta = JSON.parse(readFileSync(path.join(ROOT, 'data', 'surface.json'), 'utf8'));
const terrain = createTerrain(decodeSurface(meta, new Uint8Array(gunzipSync(readFileSync(path.join(ROOT, 'data', 'surface.bin.gz'))))));
const ground = features.map((f) => {
  const polys = polysOf(f), b = bbox(polys), h = [];
  for (let i = 0; i < 30; i++) {
    for (let j = 0; j < 30; j++) {
      const x = b[0] + ((i + 0.5) / 30) * (b[2] - b[0]), y = b[1] + ((j + 0.5) / 30) * (b[3] - b[1]);
      const g = terrain.ground(x, y);
      if (Number.isFinite(g) && contains(polys, x, y)) h.push(g);
    }
  }
  h.sort((a, b) => a - b);
  return h.length > 3 ? Math.round(h[Math.floor(h.length * 0.95)]) : null;
});
console.log(`Ground heights for ${ground.filter((g) => g !== null).length} of ${features.length} areas (${Math.min(...ground.filter(Boolean))} to ${Math.max(...ground.filter(Boolean))} m)`);

// ---- house prices ----
let price = null;
if (PRICES) {
  console.log('House prices');
  const sales = [];
  const years = [];
  const now = new Date().getFullYear();
  for (const y of [now - 1, now]) {
    const file = path.join(CACHE, `pp-${y}.csv`);
    if (REFETCH || !existsSync(file)) {
      const res = await fetch(`${PPD}/pp-${y}.csv`);
      if (!res.ok) {
        console.log(`  pp-${y}.csv: HTTP ${res.status}`);
        continue;
      }
      await pipeline(Readable.fromWeb(res.body), createWriteStream(`${file}.part`));
      renameSync(`${file}.part`, file);
    }
    years.push(y);
    // id, price, date, postcode, type, new?, tenure, paon, saon, street, locality, town, district, county, category, status
    for await (const line of createInterface({ input: createReadStream(file) })) {
      if (!line.includes('"LIVERPOOL"') && !line.includes('"WIRRAL"')) continue;
      const c = csvCells(line);
      if (c[12] !== 'LIVERPOOL' && c[12] !== 'WIRRAL') continue;
      // A = a normal sale at market value; D S T F = houses and flats (O is shops, land and so on)
      if (c[14] === 'A' && 'DSTF'.includes(c[4]) && c[3]) sales.push({ price: Number(c[1]), month: c[2].slice(0, 7), postcode: c[3] });
    }
  }
  const months = [...new Set(sales.map((s) => s.month))].sort();
  const last12 = months.slice(-12);
  const used = sales.filter((s) => last12.includes(s.month));
  const postcodes = [...new Set(used.map((s) => s.postcode))].sort();
  const lookup = {};
  for (let i = 0; i < postcodes.length; i += 100) {
    const batch = postcodes.slice(i, i + 100);
    const j = JSON.parse(
      await cached(`pc-${batch[0]}-${batch.length}-${batch[batch.length - 1]}.json`.replace(/ /g, ''), async () => {
        await sleep(150);
        return getText('https://api.postcodes.io/postcodes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ postcodes: batch }) });
      }),
    );
    for (const { query, result } of j.result) if (result) lookup[query] = result.codes.lsoa21 || result.codes.lsoa;
  }
  const by = new Map();
  let lost = 0;
  for (const s of used) {
    const code = lookup[s.postcode];
    if (!density.data.has(code)) {
      lost++;
      continue;
    }
    for (const k of [code, density.names.get(code).startsWith('Wirral') ? W : L, 'ALL']) {
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(s.price);
    }
  }
  const n = rowCodes.map((c) => by.get(c)?.length || 0);
  price = { from: last12[0], to: last12[11], minSales: MIN_SALES, n, median: rowCodes.map((c, i) => (n[i] >= MIN_SALES ? Math.round(median(by.get(c))) : null)) };
  console.log(`  ${used.length} sales, ${last12[0]} to ${last12[11]}, from ${years}; ${lost} without a usable postcode; ${codes.filter((_, i) => n[i] < MIN_SALES).length} areas have fewer than ${MIN_SALES}`);
  console.log(`  medians: Liverpool £${price.median[at(L)].toLocaleString('en-GB')} (${n[at(L)]} sales), Wirral £${price.median[at(W)].toLocaleString('en-GB')} (${n[at(W)]} sales)`);
}

if (problems.length) {
  console.error(`\n${problems.length} check(s) failed, nothing written.`);
  process.exit(1);
}

writeFileSync(
  OUT,
  JSON.stringify({
    comment: 'Census 2021 for the LSOAs of Liverpool and Wirral, built by tools/build-census.mjs.',
    credit: 'Source: Office for National Statistics, Census 2021, via Nomis. Open Government Licence v3.0. Contains HM Land Registry data © Crown copyright and database right. Contains OS data © Crown copyright and database right. Neighbourhood names: House of Commons Library, Open Parliament Licence.',
    layout: 'codes: areas in the order of lsoa_imd.geojson then `extra`, then `refs` (districts, both together, England). counts[table][category][row]. The first `total` categories of a table add up to everyone counted in it.',
    built: new Date().toISOString().slice(0, 10),
    codes,
    refs: [...LADS.map(([code, name]) => ({ code, name })), { code: 'ALL', name: 'Liverpool and Wirral' }, { code: ENGLAND, name: 'England' }],
    tables,
    counts,
    area: area.map((v) => +v.toFixed(5)),
    density: rowCodes.map((c, i) => (c === 'ALL' ? +(residents[i] / area[i]).toFixed(1) : density.data.get(c)[0])),
    medianAge,
    ground,
    places,
    price,
    extra,
  }),
);
console.log(`Wrote ${path.relative(ROOT, OUT)}: ${codes.length} areas, ${(statSync(OUT).size / 1024).toFixed(0)} KB`);
