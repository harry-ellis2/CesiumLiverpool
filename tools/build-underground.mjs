// Builds data/underground.json for js/features/underground.js: the plan lines
// of the Mersey road tunnels, the Merseyrail tunnels and the old freight
// tunnels, the underground stations, and a short sourced note for each.
//
//   node tools/build-underground.mjs            rebuild (uses cached OpenStreetMap data)
//   node tools/build-underground.mjs --refresh  download the tunnels from Overpass again
//
// Inputs (OpenStreetMap, ODbL):
//   - the Overpass answers that tools/build-transit.mjs and tools/build-routes.mjs
//     cache in the OS temp folder (cesium-liverpool-transit-railways.json,
//     cesium-liverpool-routes-osm.json), if they are there;
//   - otherwise one small Overpass query for tunnels in central Liverpool and
//     Birkenhead, cached as cesium-liverpool-underground.json.
//   - station points from data/transit_rail.geojson.
// The notes below were checked against the sources listed with them on
// 2026-12-17. OpenStreetMap has the plan line of each tunnel but not its depth;
// the page draws depths from `depth` here, which are approximate and only for
// display. Published figures, where there are any, are in `depthNote`.
//
// Output:
//   tunnels  [{ id, name, kind: 'road' | 'rail' | 'freight', line?, years, depth: { land, river? },
//              depthNote, facts: [...], sources: [{ title, url }], lines: [{ c: [[lon, lat]...], p: [0|1, 0|1] }] }]
//            p = whether each end is a portal (the tunnel comes out into the open there)
//   stations [{ name, lon, lat, line, facts, depthNote, sources }]

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { joinWays, simplify, metres, distances } from '../js/features/underground/geom.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'underground.json');
const REFRESH = process.argv.includes('--refresh');
const BOX = { west: -3.07, south: 53.38, east: -2.9, north: 53.43 };

const W = (title, page) => ({ title: `${title} (Wikipedia)`, url: `https://en.wikipedia.org/wiki/${page}` });
const SRC = {
  queensway: W('Queensway Tunnel', 'Queensway_Tunnel'),
  kingsway: W('Kingsway Tunnel', 'Kingsway_Tunnel'),
  mersey: W('Mersey Railway', 'Mersey_Railway'),
  wirral: W('Wirral line', 'Wirral_line'),
  northern: W('Northern line (Merseyrail)', 'Northern_line_(Merseyrail)'),
  moorfields: W('Moorfields railway station', 'Moorfields_railway_station'),
  central: W('Liverpool Central railway station', 'Liverpool_Central_railway_station'),
  centralHigh: W('Liverpool Central High Level railway station', 'Liverpool_Central_High_Level_railway_station'),
  james: W('Liverpool James Street railway station', 'Liverpool_James_Street_railway_station'),
  lime: W('Liverpool Lime Street railway station', 'Liverpool_Lime_Street_railway_station'),
  hamilton: W('Birkenhead Hamilton Square railway station', 'Birkenhead_Hamilton_Square_railway_station'),
  conway: W('Conway Park railway station', 'Conway_Park_railway_station'),
  wapping: W('Wapping Tunnel', 'Wapping_Tunnel'),
  crown: W('Crown Street railway station', 'Crown_Street_railway_station'),
  victoria: W('Victoria Tunnel (Liverpool)', 'Victoria_Tunnel_(Liverpool)'),
  waterloo: W('Waterloo Tunnel', 'Waterloo_Tunnel'),
};
const NOT_PUBLISHED = 'Depth not given in the sources checked, so it is drawn at an approximate depth.';

// Which OpenStreetMap ways make up each tunnel: match(tags) on ways tagged tunnel=*.
const TUNNELS = [
  {
    id: 'queensway',
    name: 'Queensway Tunnel (Birkenhead Tunnel)',
    kind: 'road',
    years: 'Opened 1934',
    match: (t) => t.highway && /Queensway|Mersey Tunnel/.test(`${t.name} ${t['tunnel:name']}`) && !/Rendel/.test(t.name || ''),
    depth: { land: 20, river: 40 },
    depthNote: NOT_PUBLISHED,
    facts: [
      'Opened on 18 July 1934 by King George V; 200,000 people watched.',
      '3.43 km (2.13 miles) long: the longest road tunnel in the UK.',
      'Four lanes on one deck. A lower deck, first meant for trams, holds the ventilation and seven emergency refuges.',
      'A branch leads off on each side to the docks. The Liverpool branch is still used, for traffic leaving the tunnel only.',
    ],
    sources: [SRC.queensway],
  },
  {
    id: 'rendel',
    name: 'Queensway: Birkenhead dock branch (closed)',
    kind: 'road',
    years: 'Closed 1965',
    closed: true,
    match: (t) => t.highway && /Rendel/.test(t.name || ''),
    depth: { land: 15 },
    depthNote: NOT_PUBLISHED,
    facts: [
      'The Birkenhead branch of the Queensway Tunnel, known as the Rendel Street branch or Dock Exit, closed in 1965.',
      'It carried one lane each way, mainly for Birkenhead docks and New Brighton. Its exit can still be seen from Rendel Street.',
    ],
    sources: [SRC.queensway],
  },
  {
    id: 'kingsway',
    name: 'Kingsway Tunnel (Wallasey Tunnel)',
    kind: 'road',
    years: 'Opened 1971',
    match: (t) => t.highway && /Kingsway/.test(`${t.name} ${t['tunnel:name']}`),
    depth: { land: 20, river: 40 },
    depthNote: NOT_PUBLISHED,
    facts: [
      'Opened by Queen Elizabeth II on 24 June 1971. The second of its twin tunnels opened on 13 February 1974.',
      '2.4 km (1.5 miles) long, carrying the A59; about 45,000 vehicles a day.',
      'On the Wirral side the approach uses the cutting of the old Seacombe branch railway.',
    ],
    sources: [SRC.kingsway],
  },
  {
    id: 'mersey-railway',
    name: 'Mersey Railway tunnel (Wirral line)',
    kind: 'rail',
    line: 'wirral',
    years: 'Opened 1886',
    match: (t) =>
      t.railway && /^(Mann Island to Birkenhead Central Tunnel|Hinderton Field Tunnel|Green Lane Tunnel|Derby Square to Mann Island Junction Tunnel)$/.test(t['tunnel:name'] || '') && !/Stock Interchange/.test(t.name || ''),
    depth: { land: 20, river: 45 },
    depthNote: 'The tunnel under the river was started from two pumping shafts, one on each bank, 52 m (171 ft) deep in one source and 55 m (180 ft) in another. The drawn depth is approximate.',
    facts: [
      'The first tunnel under the Mersey. Opened on 20 January 1886, with passenger trains from 1 February.',
      "The world's oldest underground railway outside London.",
      'Extended under the city from James Street to Liverpool Central in 1892.',
    ],
    sources: [SRC.mersey, SRC.wirral],
  },
  {
    id: 'loop',
    name: 'The Loop (Wirral line)',
    kind: 'rail',
    line: 'wirral',
    years: 'Opened 1977',
    match: (t) => t.railway && /Wirral Line \(Loop\)/.test(t.name || '') && !t['tunnel:name'],
    depth: { land: 28 },
    depthNote: 'Published depth: 17.6 m to 37.8 m. The drawn depth is approximate.',
    facts: [
      'A single-track tunnel 3.2 km (2 miles) long and 4.7 m across, driven through sandstone in 1972 and 1973.',
      'Trains run round it clockwise, calling at Moorfields, Lime Street and Liverpool Central before James Street again.',
      'Opened in May 1977, a week after the Link.',
    ],
    sources: [SRC.wirral, SRC.mersey],
  },
  {
    id: 'interchange',
    name: '1892 tunnel, James Street to Central (empty trains only)',
    kind: 'rail',
    line: 'wirral',
    years: 'Opened 1892',
    match: (t) => t.railway && /Stock Interchange/.test(t.name || ''),
    depth: { land: 22 },
    depthNote: NOT_PUBLISHED,
    facts: [
      'Opened on 11 January 1892, when the Mersey Railway was extended from James Street to Liverpool Central.',
      'Once the Loop opened it was kept only for moving trains around (shunting).',
    ],
    sources: [SRC.wirral, SRC.centralHigh],
  },
  {
    id: 'park-branch',
    name: 'Birkenhead Park branch tunnel (Wirral line)',
    kind: 'rail',
    line: 'wirral',
    years: 'Opened 1888',
    match: (t) => t.railway && t['tunnel:name'] === 'Park Branch Tunnel',
    depth: { land: 18 },
    depthNote: 'At Conway Park the tunnel roof is 18 m below ground (published). Elsewhere the drawn depth is approximate.',
    facts: [
      'The Mersey Railway branch from Hamilton Square to Birkenhead Park opened on 2 January 1888.',
      'Conway Park station was built into it in 1998 by digging a box down and opening out the tunnel roof.',
    ],
    sources: [SRC.wirral, SRC.conway],
  },
  {
    id: 'link',
    name: 'Northern line tunnels and the Link',
    kind: 'rail',
    line: 'northern',
    years: 'Link opened 1977',
    match: (t) => t.railway && /Merseyrail Northern Line/.test(t.name || ''),
    keep: (c) => c.every((p) => p[1] > 53.394), // the city-centre tunnels, not the short ones further south
    depth: { land: 20 },
    depthNote: NOT_PUBLISHED,
    facts: [
      'The Link joins Moorfields to the old Mersey Railway platforms at Liverpool Central, giving a north-south line under the city.',
      'It opened to passengers on 2 May 1977, when Exchange station closed.',
      'Electric trains to Garston, south of Central, began in 1978.',
    ],
    sources: [SRC.wirral, SRC.northern, SRC.moorfields],
  },
  {
    id: 'wapping',
    name: 'Wapping Tunnel',
    kind: 'freight',
    years: '1830 to 1972',
    match: (t) => t.railway && /Wapping Tunnel|Edge Hill Junction to Park Lane Goods/.test(t.name || ''),
    depth: { land: 15 },
    depthNote: 'It falls at 1 in 48 towards the docks (published), but its depth is not given, so it is drawn at an approximate depth.',
    facts: [
      'Designed by George Stephenson and built from 1826 to 1829 for the Liverpool and Manchester Railway: the first transport tunnel in the world bored under a city.',
      '2,030 m long, from Edge Hill down to Park Lane goods station near Wapping Dock. Wagons were hauled up it by rope from a stationary steam engine.',
      'Opened in 1830, closed on 15 May 1972.',
    ],
    sources: [SRC.wapping],
  },
  {
    id: 'crown-street',
    name: 'Crown Street tunnel',
    kind: 'freight',
    years: '1830 to 1972',
    match: (t) => t.railway && /Crown Street Tunnel/.test(t.name || ''),
    depth: { land: 10 },
    depthNote: NOT_PUBLISHED,
    facts: [
      'A single-track tunnel 266 m long, 4.6 m wide and 3.7 m high, rising from the Edge Hill cutting to Crown Street station.',
      "Crown Street was the Liverpool and Manchester Railway's Liverpool terminus from 1830 until Lime Street opened in 1836. Coal trains used the tunnel until 1972.",
    ],
    sources: [SRC.crown],
  },
  {
    id: 'victoria',
    name: 'Victoria Tunnel',
    kind: 'freight',
    years: '1849 to 1972',
    match: (t) => t.railway && /^Victoria Tunnel$/.test(t.name || ''),
    depth: { land: 12 },
    depthNote: 'Shallow enough that the builders had to take care not to disturb the buildings above (published), but its depth is not given, so it is drawn at an approximate depth.',
    facts: [
      'Opened in 1849: 2.47 km from Edge Hill station, falling at 1 in 57 to a short open cutting at Byrom Street.',
      'Wagons were pulled up it by a wire rope wound by a steam engine.',
      'Closed on 19 November 1972.',
    ],
    sources: [SRC.victoria, SRC.waterloo],
  },
  {
    id: 'waterloo',
    name: 'Waterloo Tunnel',
    kind: 'freight',
    years: '1849 to 1972',
    match: (t) => t.railway && /^Waterloo Tunnel$/.test(t.name || ''),
    depth: { land: 10 },
    depthNote: NOT_PUBLISHED,
    facts: [
      '779 m long, opened in 1849, from the Byrom Street cutting to Waterloo Dock goods station.',
      'From 1895 boat trains ran on to Liverpool Riverside station at the Pier Head for the ocean liners.',
      'Closed on 19 November 1972. Merseytravel keeps it for possible future use.',
    ],
    sources: [SRC.waterloo, W('Liverpool Riverside railway station', 'Liverpool_Riverside_railway_station')],
  },
];

// Underground stations: OpenStreetMap name in data/transit_rail.geojson -> note.
const STATIONS = [
  {
    osm: 'Liverpool James Street',
    name: 'James Street',
    line: 'wirral',
    facts: ['Opened in 1886 as the Liverpool end of the Mersey Railway. Lifts take passengers down to the platforms.'],
    depthNote: 'Deep underground, reached by lifts (published). Depth not given.',
    sources: [SRC.james, SRC.mersey],
  },
  {
    osm: 'Moorfields',
    name: 'Moorfields',
    line: 'northern',
    facts: ['Opened on 2 May 1977 to replace Exchange station. The largest underground station on Merseyrail, on both the Northern and Wirral lines.'],
    depthNote: 'Depth not given in the sources checked.',
    sources: [SRC.moorfields],
  },
  {
    osm: 'Liverpool Lime Street',
    name: 'Lime Street (Low Level)',
    line: 'wirral',
    facts: ['The underground Wirral line station on the Loop, between the main line station and St George’s Hall, linked to it by a subway. The marker is at the main station.'],
    depthNote: 'Depth not given in the sources checked.',
    sources: [SRC.lime],
  },
  {
    osm: 'Liverpool Central',
    name: 'Liverpool Central',
    line: 'northern',
    facts: [
      'Underground on two levels: the Mersey Railway platforms of 1892, now used by the Northern line, and a deep-level Wirral line platform built for the Loop.',
      'The busiest underground station outside London.',
    ],
    depthNote: 'Depth not given in the sources checked.',
    sources: [SRC.central, SRC.wirral],
  },
  {
    osm: 'Hamilton Square',
    name: 'Hamilton Square',
    line: 'wirral',
    facts: ['Opened by the Mersey Railway on 1 February 1886. The platforms are deep, so three hydraulic lifts were built, each for up to 100 people.'],
    depthNote: 'Deep level (published). Depth not given.',
    sources: [SRC.hamilton],
  },
  {
    osm: 'Conway Park',
    name: 'Conway Park',
    line: 'wirral',
    facts: ['Opened on 22 June 1998, built into the 1880s Mersey Railway tunnel on the Birkenhead Park branch.'],
    depthNote: 'The tunnel roof is 18 m below ground here (published).',
    sources: [SRC.conway],
  },
];

// ---- OpenStreetMap input ----

const inBox = (p) => p[0] > BOX.west && p[0] < BOX.east && p[1] > BOX.south && p[1] < BOX.north;

async function overpass() {
  const file = path.join(tmpdir(), 'cesium-liverpool-underground.json');
  if (!REFRESH && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const b = `${BOX.south},${BOX.west},${BOX.north},${BOX.east}`;
  const query = `[out:json][timeout:120];(way["highway"](${b});way["railway"](${b}););out tags geom;`;
  const hosts = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
  for (let i = 0, wait = 10000; i < 8; i++, wait *= 1.5) {
    const host = hosts[i % hosts.length];
    try {
      console.log(`Fetching tunnels from ${new URL(host).host}...`);
      const res = await fetch(host, { method: 'POST', body: new URLSearchParams({ data: query }), headers: { 'User-Agent': 'osm-data-builder/1.0' } });
      const text = await res.text();
      if (!res.ok || !text.startsWith('{')) throw new Error(`HTTP ${res.status}`);
      writeFileSync(file, text);
      return JSON.parse(text);
    } catch (err) {
      console.warn(`  ${err.message}; waiting ${Math.round(wait / 1000)} s`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw new Error('Overpass did not answer');
}

/** Every way as { tags, c: [[lon, lat]...] } from whichever source is available. */
async function loadWays() {
  const rail = path.join(tmpdir(), 'cesium-liverpool-transit-railways.json');
  const roads = path.join(tmpdir(), 'cesium-liverpool-routes-osm.json');
  if (!REFRESH && existsSync(rail) && existsSync(roads)) {
    console.log('Using the cached Overpass answers of build-transit and build-routes');
    const out = [];
    for (const w of JSON.parse(readFileSync(rail, 'utf8')).elements) if (w.type === 'way' && w.geometry) out.push({ tags: w.tags || {}, c: w.geometry.map((p) => [p.lon, p.lat]) });
    const r = JSON.parse(readFileSync(roads, 'utf8'));
    const nodes = new Map();
    for (const e of r.elements) if (e.type === 'node') nodes.set(e.id, [e.lon, e.lat]);
    for (const w of r.elements) if (w.type === 'way') out.push({ tags: w.tags || {}, c: w.nodes.map((n) => nodes.get(n)).filter(Boolean) });
    return out;
  }
  return (await overpass()).elements.filter((w) => w.type === 'way' && w.geometry).map((w) => ({ tags: w.tags || {}, c: w.geometry.map((p) => [p.lon, p.lat]) }));
}

// ---- build ----

const ways = (await loadWays()).filter((w) => w.c.length >= 2 && w.c.some(inBox));
const isTunnel = (t) => t.tunnel && t.tunnel !== 'no' && t.tunnel !== 'building_passage';
const pkey = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
// points on open-air (not tunnel) railways and main roads: a tunnel end on one of these is a portal
const openAir = new Set();
for (const w of ways) if (!isTunnel(w.tags) && (w.tags.railway || /^(motorway|trunk|primary|secondary)/.test(w.tags.highway || ''))) for (const p of w.c) openAir.add(pkey(p));
// how many tunnel ways pass through each point: an end that no other tunnel way
// touches is a dead end, so the tunnel must come out (or stop) there
const tunnelPts = new Map();
for (const w of ways) if (isTunnel(w.tags)) for (const p of w.c) tunnelPts.set(pkey(p), (tunnelPts.get(pkey(p)) || 0) + 1);

const rail = JSON.parse(readFileSync(path.join(ROOT, 'data', 'transit_rail.geojson'), 'utf8'));
const stations = STATIONS.map(({ osm, ...s }) => {
  const f = rail.features.find((x) => x.properties.kind === 'station' && x.properties.name === osm);
  if (!f) throw new Error(`No station ${osm} in transit_rail.geojson`);
  const [lon, lat] = f.geometry.coordinates;
  return { name: s.name, lon: +lon.toFixed(6), lat: +lat.toFixed(6), line: s.line, facts: s.facts, depthNote: s.depthNote, sources: s.sources };
});

const used = new Set();
const tunnels = [];
for (const { match, keep, ...t } of TUNNELS) {
  const mine = ways.filter((w) => isTunnel(w.tags) && !used.has(w) && match(w.tags));
  mine.forEach((w) => used.add(w));
  const joined = joinWays(mine.map((w) => w.c));
  const lines = joined
    .map((c) => {
      // an end is a portal if it meets an open-air way, or no other tunnel, and no underground station is close
      const portal = (p) => (openAir.has(pkey(p)) || tunnelPts.get(pkey(p)) === 1) && !stations.some((s) => metres(p, [s.lon, s.lat]) < 150);
      const p = [portal(c[0]) ? 1 : 0, portal(c[c.length - 1]) ? 1 : 0];
      return { c: simplify(c, 1.5).map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]), p };
    })
    // drop scraps, and short covered stretches open at both ends (bridges tagged as tunnels)
    .filter((l) => !keep || keep(l.c))
    .filter((l) => { const d = distances(l.c), len = d[d.length - 1]; return len >= 40 && !(l.p[0] && l.p[1] && len < 150 && t.kind !== 'freight'); });
  if (!lines.length) throw new Error(`No OpenStreetMap ways for ${t.id}`);
  const length = lines.reduce((s, l) => { const d = distances(l.c); return s + d[d.length - 1]; }, 0);
  console.log(`${t.id.padEnd(15)} ${String(mine.length).padStart(3)} ways -> ${String(lines.length).padStart(2)} lines, ${Math.round(length)} m, ${lines.reduce((s, l) => s + l.p[0] + l.p[1], 0)} portals`);
  tunnels.push({ ...t, lines });
}

const out = {
  comment:
    'Tunnels and underground stations for js/features/underground.js, built by tools/build-underground.mjs. Plan lines: OpenStreetMap contributors (ODbL). Notes checked against the listed sources on 2026-12-17. `depth` values are approximate and only for drawing; published figures are in `depthNote`.',
  accessed: '2026-12-17',
  tunnels,
  stations,
};
writeFileSync(OUT, JSON.stringify(out));
console.log(`Wrote ${path.relative(ROOT, OUT)} (${(JSON.stringify(out).length / 1024).toFixed(0)} KB)`);
