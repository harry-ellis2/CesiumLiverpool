// Builds data/tides.json for js/features/tides.js: the Environment Agency's
// tide, river level and rain gauges in the area the viewer covers, with each
// one's measure id, usual range and highest level on record.
//
//   node tools/build-tides.mjs
//
// The page fetches the readings themselves live. The station list is baked
// because it rarely changes and the EA's station search was slow when checked
// (once nothing after 25 s), while the readings answer in a few seconds.
//
// Source: Environment Agency real-time flood-monitoring API (keyless, Open
// Government Licence v3.0), https://environment.data.gov.uk/flood-monitoring/
//   /id/stations?lat&long&dist   stations near Liverpool
//   /id/stations/{id}            one station's measures and stage scale
// Stations whose newest reading is more than 30 days old are left out, and so
// are river gauges that aren't on the public Check for flooding service (no
// RLOI id): those are the EA's own pumping-station gauges, with no usual range
// to judge a reading by, and one (Frodsham PS) is placed 20 km from Frodsham.

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stationFromDetail } from '../js/features/tides/model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'tides.json');
const API = 'https://environment.data.gov.uk/flood-monitoring';
// js/core/geo.js BOUNDS, a little wider so gauges on the edge of the view stay.
const BOX = { west: -3.25, south: 53.28, east: -2.75, north: 53.52 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
      if (res.status === 404) return null; // listed but gone (E70139 is)
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { fatal: true });
      return await res.json();
    } catch (err) {
      if (err.fatal || attempt >= 4) throw new Error(`${url}: ${err.message}`);
      await sleep(3000 * attempt);
    }
  }
}

const list = await getJson(`${API}/id/stations?lat=53.40&long=-3.00&dist=25`);
const refs = [...new Set(list.items.map((s) => s.stationReference || s.notation).filter(Boolean))];
console.log(`${refs.length} stations within 25 km`);

const now = Date.now();
const stations = [];
for (const ref of refs) {
  const j = await getJson(`${API}/id/stations/${encodeURIComponent(ref)}`);
  const item = Array.isArray(j?.items) ? j.items[0] : j?.items;
  const s = stationFromDetail(item);
  const inBox = s && s.lon >= BOX.west && s.lon <= BOX.east && s.lat >= BOX.south && s.lat <= BOX.north;
  const measures = Array.isArray(item?.measures) ? item.measures : [item?.measures];
  const m = measures.find((x) => x && String(x['@id']).endsWith(s?.measure));
  const latest = Date.parse(m?.latestReading?.dateTime);
  const fresh = Number.isFinite(latest) && now - latest < 30 * 86400e3;
  console.log(`${ref.padEnd(8)} ${(item?.label || '').padEnd(28)} ${s ? s.kind.padEnd(6) : 'skip  '} ${!s ? '' : !inBox ? 'outside the area' : !fresh ? 'no recent readings' : s.kind === 'river' && !s.rloi ? 'not on Check for flooding' : 'ok'}`);
  const listed = s && (s.kind !== 'river' || s.rloi);
  if (s && inBox && fresh && listed) stations.push(s);
  await sleep(250);
}

const order = { tide: 0, river: 1, rain: 2 };
stations.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
const out = {
  source: 'Environment Agency real-time flood-monitoring API. Open Government Licence v3.0.',
  built: new Date().toISOString().slice(0, 10),
  stations,
};
writeFileSync(OUT, JSON.stringify(out, null, 0).replace(/\},\{/g, '},\n{') + '\n');
console.log(`wrote ${path.relative(ROOT, OUT)}: ${stations.length} gauges (${Object.entries(Object.groupBy(stations, (s) => s.kind)).map(([k, v]) => `${v.length} ${k}`).join(', ')})`);
