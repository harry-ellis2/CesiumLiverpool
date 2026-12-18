// Builds data/counts.json for js/features/counts.js: every Department for
// Transport road traffic count point in Liverpool and Wirral, with its annual
// average daily flow (AADF) for each year from 2000, split by vehicle type.
//
//   node tools/build-counts.mjs
//
// Source: DfT road traffic statistics API (keyless, Open Government Licence v3.0),
//   https://roadtraffic.dft.gov.uk/api/average-annual-daily-flow?filter[local_authority_id]=<id>
// The DfT's own local authority ids (not ONS codes): Liverpool 161, Wirral 84,
// checked against /api/local-authorities on 2026-12-17 (85 is not Liverpool).
// The rows carry each point's position, road and junctions, so the separate
// count-points list isn't needed.
//
// Output: { source, built, vehicles, methods, points: [{ id, road, cat, major,
// from, to, la, km, lon, lat, rows: [[year, method, ...vehicles]] }] }.

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VEHICLES, groupRows } from '../js/features/counts/model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'counts.json');
const API = 'https://roadtraffic.dft.gov.uk/api/average-annual-daily-flow';
const AUTHORITIES = { 161: 'Liverpool', 84: 'Wirral' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const rows = [];
for (const id of Object.keys(AUTHORITIES)) {
  for (let page = 1; ; page++) {
    const url = `${API}?${encodeURIComponent('filter[local_authority_id]')}=${id}&${encodeURIComponent('page[size]')}=1000&${encodeURIComponent('page[number]')}=${page}`;
    const j = await getJson(url);
    // Guard against a wrong id: every row must be in the authority asked for.
    for (const r of j.data) if (+r.local_authority_id !== +id) throw new Error(`row for authority ${r.local_authority_id} in ${AUTHORITIES[id]}`);
    rows.push(...j.data);
    console.log(`${AUTHORITIES[id]}: page ${page} of ${j.last_page} (${j.total} rows)`);
    if (page >= j.last_page) break;
    await sleep(300);
  }
}

const { methods, points } = groupRows(rows, AUTHORITIES);
const years = rows.map((r) => +r.year);
const out = {
  source: 'Department for Transport, road traffic statistics (roadtraffic.dft.gov.uk). Open Government Licence v3.0.',
  built: new Date().toISOString().slice(0, 10),
  first: Math.min(...years),
  last: Math.max(...years),
  vehicles: VEHICLES.map((v) => v.key),
  methods,
  points,
};
writeFileSync(OUT, JSON.stringify(out));
console.log(`${points.length} count points, ${rows.length} rows, ${out.first}-${out.last} -> ${path.relative(ROOT, OUT)}`);
