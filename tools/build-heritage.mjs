// Builds data/heritage.json for js/features/heritage.js: listed buildings,
// conservation areas and brownfield land in the modelled area (Liverpool, Wirral
// and the edges of their neighbours: the same box as BOUNDS in js/core/geo.js).
//
//   node tools/build-heritage.mjs
//
// Source: planning.data.gov.uk (Department for Housing, Communities and Local
// Government; keyless, Open Government Licence v3.0). Dataset names, checked
// against https://www.planning.data.gov.uk/dataset.json on 2026-12-17:
//   listed-building     points from Historic England's National Heritage List
//   conservation-area   polygons from the local councils
//   brownfield-land     points from the councils' brownfield land registers
// Records with an end date (no longer current) are left out. Brownfield sites
// with no published location can't go on the map and are counted, not kept.
// Council records are kept only from the councils whose land the box covers:
// in 2026-12 Newcastle-under-Lyme had published five brownfield sites with
// points near Hale, about 70 km from their addresses.
//
// Output: { source, built, organisations: { id: name }, listed: [...],
// conservation: [...], brownfield: [...] } (fields below).

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOUNDS } from '../js/core/geo.js';
import { parsePoint, parsePolygons, simplifyRing, normaliseGrade, tidyName } from '../js/features/heritage/model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'heritage.json');
const API = 'https://www.planning.data.gov.uk';
const { west: W, south: S, east: E, north: N } = BOUNDS;
const BOX = `POLYGON((${W} ${S},${E} ${S},${E} ${N},${W} ${N},${W} ${S}))`;
const PAGE = 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v) => +(+v).toFixed(6);

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { fatal: true });
      return await res.json();
    } catch (err) {
      if (err.fatal || attempt >= 4) throw new Error(`${url}: ${err.message}`);
      await sleep(2000 * attempt);
    }
  }
}

async function entities(dataset) {
  const out = [];
  for (let offset = 0; ; offset += PAGE) {
    const q = new URLSearchParams({ dataset, geometry: BOX, geometry_relation: 'intersects', limit: PAGE, offset });
    const j = await getJson(`${API}/entity.json?${q}`);
    if (j.count_is_capped) throw new Error(`${dataset}: the API capped the count; split the box`);
    out.push(...j.entities);
    console.log(`${dataset}: ${out.length} of ${j.count}`);
    if (!j.entities.length || out.length >= j.count) break;
    await sleep(300);
  }
  if (!out.length) throw new Error(`${dataset}: nothing found. Has the dataset been renamed?`);
  return out.filter((e) => !e['end-date']);
}

const orgs = {};
const orgJson = await getJson(`${API}/organisation.json`);
for (const list of Object.values(orgJson.organisations)) for (const o of list) orgs[o.entity] = o.name;

const LOCAL = /^(Liverpool|Wirral|Sefton|Knowsley|Halton|Cheshire West)/;
const local = (e) => LOCAL.test(orgs[e['organisation-entity']] || '');
let foreign = 0;

const used = new Set();
const org = (e) => {
  const id = e['organisation-entity'];
  if (id !== '' && id != null) used.add(String(id));
  return id === '' || id == null ? null : +id;
};

// ---- listed buildings ----
const listed = [];
let noGrade = 0;
for (const e of await entities('listed-building')) {
  const p = parsePoint(e.point);
  if (!p) continue;
  const grade = normaliseGrade(e['listed-building-grade']);
  if (!grade) noGrade++;
  listed.push({
    entity: e.entity,
    ref: e.reference,
    name: tidyName(e.name),
    grade,
    listed: e['start-date'] || '',
    lon: round(p[0]),
    lat: round(p[1]),
  });
}

// ---- conservation areas ----
const conservation = [];
for (const e of await entities('conservation-area')) {
  if (!local(e)) {
    foreign++;
    continue;
  }
  const polys = parsePolygons(e.geometry).map((poly) => poly.map((ring) => simplifyRing(ring, 0.5).map(([x, y]) => [round(x), round(y)])));
  if (!polys.length) continue;
  conservation.push({
    entity: e.entity,
    ref: e.reference,
    name: e.name,
    org: org(e),
    designated: e['designation-date'] || e['start-date'] || '',
    doc: e['documentation-url'] || e['document-url'] || '',
    polys,
  });
}

// ---- brownfield land ----
const brownfield = [];
let unplaced = 0;
for (const e of await entities('brownfield-land')) {
  if (!local(e)) {
    foreign++;
    continue;
  }
  const p = parsePoint(e.point);
  if (!p) {
    unplaced++;
    continue;
  }
  brownfield.push({
    entity: e.entity,
    ref: e.reference,
    address: e['site-address'] || e.name || '',
    org: org(e),
    ha: e.hectares === '' || e.hectares == null ? null : +e.hectares,
    permission: e['planning-permission-status'] || '',
    permissionType: e['planning-permission-type'] || '',
    permissionDate: e['planning-permission-date'] || '',
    ownership: e['ownership-status'] || '',
    deliverable: e.deliverable || '',
    minHomes: e['minimum-net-dwellings'] ?? '',
    maxHomes: e['maximum-net-dwellings'] ?? '',
    notes: e.notes || '',
    plan: e['site-plan-url'] || '',
    updated: e['entry-date'] || '',
    lon: round(p[0]),
    lat: round(p[1]),
  });
}

const out = {
  source:
    'planning.data.gov.uk: listed buildings from the National Heritage List for England (Historic England), ' +
    'conservation areas and brownfield land registers from the local councils. Open Government Licence v3.0.',
  built: new Date().toISOString().slice(0, 10),
  organisations: Object.fromEntries([...used].map((id) => [id, orgs[id] || `Organisation ${id}`])),
  listed,
  conservation,
  brownfield,
};
writeFileSync(OUT, JSON.stringify(out));
console.log(
  `${listed.length} listed buildings (${noGrade} without a grade), ${conservation.length} conservation areas, ` +
    `${brownfield.length} brownfield sites (${unplaced} without a location left out), ` +
    `${foreign} council records from councils outside the area left out -> ${path.relative(ROOT, OUT)}`,
);
