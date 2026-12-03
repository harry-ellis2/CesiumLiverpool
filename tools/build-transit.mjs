// Builds the offline data for the transit feature (js/features/transit.js):
//
//   data/transit_rail.geojson   rail lines (LineString) + railway stations (Point)
//   data/transit_bus.geojson    bus-route network (LineString) + bus stations (Point),
//                               with a route table and the stops of every route
//
//   node tools/build-transit.mjs               rebuild (uses cached Overpass responses)
//   node tools/build-transit.mjs --refresh     re-download everything from Overpass
//   node tools/build-transit.mjs --no-heights  skip baking marker heights from the 3D tiles
//
// Inputs:
//   resources/Railways_(Lines).geojson   OSM railway ways (git-ignored source data)
//   Overpass API (bbox lon -3.25..-2.75, lat 53.28..53.55), cached in the OS temp folder:
//     railways     current tags (+ geometry) of every railway way, to drop sidings/yards and
//                  find tunnels, and to add track built since the resources/ export
//     trainroutes  route=train relations (which services run on which track)
//     trainstops   the stop nodes of those relations (which lines serve which station)
//     stations     railway=station / halt
//     busroutes    route=bus relations with member geometry (ref, name, operator, from, to)
//     busstops     the stop / platform nodes of those relations (names)
//     busstations  amenity=bus_station
//
// Rail output. Line features have short property keys:
//   c   category: 'northern' | 'wirral' | 'city' | 'borderlands' | 'mainline' | 'freight'
//   t   1 = in tunnel (the Mersey Railway, the Liverpool loop and link, Edge Hill / Wapping ...)
//   n   line or tunnel name, when known
//   s   indices into the top-level `services` table (passenger services using the track)
// Station features: { kind: 'station', name, op (operator), c: [categories], s: [service indices] }
// with [lon, lat, h] coordinates (h = ground height above the WGS84 ellipsoid, when inside the tiles).
//
// Bus output. Every OSM way used by any bus route appears once (shared street
// segments are not repeated per route); runs of ways with the same set of routes
// are joined. Line features: { r: [route indices] }. Top level:
//   routes  [{ ref, name, op, k? (1, 2, .. when the same ref + operator is used by unrelated
//           routes in different places), from, to, colour?, v (variants merged), st: [stop indices] }]
//   stops   [[lon, lat, h | null, name]]
// Bus station features: { kind: 'bus_station', name, op }.
//
// The lines are draped on the 3D tiles at run time (GroundPolylinePrimitive), so
// they carry no heights; only the point markers do.

import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RAIL_SRC = path.join(ROOT, 'resources', 'Railways_(Lines).geojson');
const RAIL_OUT = path.join(ROOT, 'data', 'transit_rail.geojson');
const BUS_OUT = path.join(ROOT, 'data', 'transit_bus.geojson');

const BBOX = { west: -3.25, south: 53.28, east: -2.75, north: 53.55 };
const OB = `${BBOX.south},${BBOX.west},${BBOX.north},${BBOX.east}`;
const TRAIN_ROUTE = '["type"="route"]["route"~"^(train|subway|light_rail)$"]';
const QUERIES = {
  railways: `[out:json][timeout:120];way["railway"~"^(rail|light_rail|subway|narrow_gauge|disused|abandoned|construction)$"](${OB});out tags geom;`,
  trainroutes: `[out:json][timeout:120];relation${TRAIN_ROUTE}(${OB});out body;`,
  trainstops: `[out:json][timeout:120];relation${TRAIN_ROUTE}(${OB});node(r)(${OB});out skel;`,
  stations: `[out:json][timeout:120];(nwr["railway"~"^(station|halt)$"](${OB});nwr["public_transport"="station"]["train"="yes"](${OB}););out center tags;`,
  busroutes: `[out:json][timeout:180];relation["type"="route"]["route"="bus"](${OB});out geom;`,
  busstops: `[out:json][timeout:120];relation["type"="route"]["route"="bus"](${OB});node(r)(${OB});out;`,
  busstations: `[out:json][timeout:120];nwr["amenity"="bus_station"](${OB});out center tags;`,
};
const REFRESH = process.argv.includes('--refresh');

const RAIL_SIMPLIFY_M = 1.5;
const BUS_SIMPLIFY_M = 3;
const DECIMALS = 5; // ~1 m
const TARGET_ERROR = 4; // m, geometric error of the tiles used for heights
const STATION_STOP_M = 400; // a route's stop node belongs to the nearest station within this

// ---- geometry helpers (local equirectangular metres, fine at city scale) ----
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LON = 111320 * Math.cos((53.4 * Math.PI) / 180);
const dist = (p, q) => Math.hypot((p[0] - q[0]) * M_PER_DEG_LON, (p[1] - q[1]) * M_PER_DEG_LAT);
const inBox = (p) => p[0] >= BBOX.west && p[0] <= BBOX.east && p[1] >= BBOX.south && p[1] <= BBOX.north;
const key = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
const round = (v) => +v.toFixed(DECIMALS);
const lengthOf = (pts) => pts.reduce((s, p, i) => (i ? s + dist(pts[i - 1], p) : 0), 0);

function segDist(p, a, b) {
  const ax = a[0] * M_PER_DEG_LON, ay = a[1] * M_PER_DEG_LAT;
  const dx = b[0] * M_PER_DEG_LON - ax, dy = b[1] * M_PER_DEG_LAT - ay;
  const px = p[0] * M_PER_DEG_LON - ax, py = p[1] * M_PER_DEG_LAT - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
  return Math.hypot(px - t * dx, py - t * dy);
}

function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    let maxD = 0, idx = -1;
    for (let k = i + 1; k < j; k++) {
      const d = segDist(pts[k], pts[i], pts[j]);
      if (d > maxD) (maxD = d), (idx = k);
    }
    if (maxD > tol) {
      keep[idx] = 1;
      stack.push([i, idx], [idx, j]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Split a line wherever it leaves the bbox. */
function clip(pts) {
  const out = [];
  let run = [];
  for (const q of pts) {
    if (inBox(q)) run.push(q);
    else {
      if (run.length > 1) out.push(run);
      run = [];
    }
  }
  if (run.length > 1) out.push(run);
  return out;
}

/**
 * Join pieces end to end where exactly two pieces meet at a vertex and both
 * have the same `key`. Pieces are undirected. Returns the joined pieces.
 */
function joinChains(pieces) {
  let list = pieces.filter((p) => p.pts.length > 1);
  const inc = new Map();
  list.forEach((p, i) => {
    for (const end of [key(p.pts[0]), key(p.pts[p.pts.length - 1])]) {
      if (!inc.has(end)) inc.set(end, []);
      inc.get(end).push(i);
    }
  });
  for (const [node, ids] of inc) {
    if (ids.length !== 2) continue;
    const [i, j] = ids;
    if (i === j || !list[i] || !list[j] || list[i].key !== list[j].key) continue;
    let a = list[i].pts, b = list[j].pts;
    if (key(a[a.length - 1]) !== node) a = [...a].reverse();
    if (key(b[0]) !== node) b = [...b].reverse();
    if (key(a[a.length - 1]) !== node || key(b[0]) !== node) continue;
    if (key(a[0]) === key(b[b.length - 1])) continue; // would close a loop
    list[i] = { ...list[i], pts: [...a, ...b.slice(1)] };
    list[j] = null;
    const far = inc.get(key(b[b.length - 1]));
    far[far.indexOf(j)] = i;
    inc.set(node, []);
  }
  return list.filter(Boolean);
}

async function overpass(name) {
  const file = path.join(tmpdir(), `cesium-liverpool-transit-${name}.json`);
  if (REFRESH || !existsSync(file)) {
    // The main instance often answers 429/502/504 when busy: retry, then try a mirror.
    const endpoints = ['https://overpass-api.de/api/interpreter', 'https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
    let text = null, lastErr = null;
    for (const [attempt, url] of endpoints.entries()) {
      console.log(`Fetching ${name} from ${new URL(url).host}…`);
      try {
        const res = await fetch(url, {
          method: 'POST',
          body: new URLSearchParams({ data: QUERIES[name] }),
          headers: { 'User-Agent': 'cesium-liverpool-build-transit' },
        });
        if (!res.ok) throw new Error(`Overpass HTTP ${res.status} for ${name}`);
        text = await res.text();
        if (!text.trimStart().startsWith('{')) throw new Error(`Overpass returned non-JSON for ${name}`);
        break;
      } catch (err) {
        lastErr = err;
        text = null;
        console.warn(`  ${err.message}`);
        await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
      }
    }
    if (!text) throw lastErr;
    writeFileSync(file, text);
  }
  return JSON.parse(readFileSync(file, 'utf8')).elements;
}

// ===========================================================================
// Rail
// ===========================================================================

const CATEGORY_RANK = { northern: 0, wirral: 0, city: 1, borderlands: 2, mainline: 3, freight: 4 };

function serviceCategory(t) {
  const name = t.name || '';
  if (t.ref === 'Northern' || /^(Merseyrail )?Northern Line\b/i.test(name)) return 'northern';
  if (t.ref === 'Wirral' || /\bWirral Line\b/i.test(name)) return 'wirral';
  if (t.ref === 'City' || /^City Line\b/i.test(name)) return 'city';
  if (/borderlands/i.test(name)) return 'borderlands';
  return 'mainline';
}
/** Category from a way's name, for track that no route relation covers. */
function nameCategory(name) {
  if (/Merseyrail Northern|^Northern Line|Hunts Cross East Junction to Southport/i.test(name)) return 'northern';
  if (/Wirral Line|Mersey Railway|Birkenhead and New Brighton|West Kirby/i.test(name)) return 'wirral';
  if (/Wrexham Central and Bidston|Borderlands/i.test(name)) return 'borderlands';
  return null;
}
/** "Merseyrail Northern Line (Down Southport)" -> "Merseyrail Northern Line"; "Up Fast" -> null. */
function lineName(n) {
  if (!n) return null;
  const s = n.replace(/\s*\((Up|Down)[^)]*\)\s*$/i, '').trim();
  return /^(Up|Down)\b/i.test(s) ? null : s;
}

// One at a time: Overpass rate-limits parallel queries per IP.
const railWays = await overpass('railways');
const trainRoutes = await overpass('trainroutes');
const trainStops = await overpass('trainstops');
const stationEls = await overpass('stations');
const busRoutes = await overpass('busroutes');
const busStopEls = await overpass('busstops');
const busStationEls = await overpass('busstations');

// ---- services ----
const services = [];
const wayServices = new Map(); // way id -> Set(service index)
for (const r of trainRoutes) {
  const t = r.tags || {};
  if (!t.name) continue;
  const idx = services.length;
  services.push({ name: t.name, ref: t.ref || undefined, op: t.operator || undefined, net: t.network || undefined, colour: t.colour || undefined, c: serviceCategory(t), rel: r });
  for (const m of r.members) {
    if (m.type !== 'way' || /platform/.test(m.role)) continue;
    if (!wayServices.has(m.ref)) wayServices.set(m.ref, new Set());
    wayServices.get(m.ref).add(idx);
  }
}
console.log(`${services.length} rail services`);

// ---- track ----
const osmWays = new Map(railWays.map((w) => [String(w.id), w]));
const ACTIVE = new Set(['rail', 'light_rail', 'subway']);
const SERVICE_TRACK = new Set(['siding', 'yard', 'spur', 'crossover']);
const keepWay = (t) => ACTIVE.has(t.railway) && !SERVICE_TRACK.has(t.service) && t.usage !== 'test';

const railPieces = [];
function addRailWay(id, coords, tags, fallbackLayer) {
  const ids = [...(wayServices.get(Number(id)) || [])].sort((a, b) => a - b);
  let c = null;
  for (const s of ids) if (!c || CATEGORY_RANK[services[s].c] < CATEGORY_RANK[c]) c = services[s].c;
  c ??= nameCategory(tags.name || '') ?? 'freight';
  const tunnel = tags.tunnel ? tags.tunnel === 'yes' : fallbackLayer < 0;
  const n = (tunnel && tags['tunnel:name']) || lineName(tags.name) || null;
  const props = { c, t: tunnel ? 1 : 0, n, s: ids };
  for (const pts of clip(coords)) railPieces.push({ pts, props, key: JSON.stringify(props) });
}

let fromResources = 0, fromOverpass = 0, dropped = 0;
const seen = new Set();
if (existsSync(RAIL_SRC)) {
  const src = JSON.parse(readFileSync(RAIL_SRC, 'utf8'));
  for (const f of src.features) {
    const p = f.properties || {};
    const id = String(p.osm_id);
    seen.add(id);
    const live = osmWays.get(id);
    // Current OSM tags win: the export is older and has no service/tunnel tags.
    const tags = live ? live.tags : { railway: p.railway, name: p.name };
    if (!keepWay(tags)) {
      dropped++;
      continue;
    }
    const lines = f.geometry?.type === 'LineString' ? [f.geometry.coordinates] : f.geometry?.type === 'MultiLineString' ? f.geometry.coordinates : [];
    for (const l of lines) addRailWay(id, l, tags, Number(p.layer) || 0);
    fromResources++;
  }
} else {
  console.warn(`${RAIL_SRC} not found: using Overpass geometry only`);
}
// Track mapped since the export (e.g. Headbolt Lane) comes straight from Overpass.
for (const w of railWays) {
  if (seen.has(String(w.id)) || !keepWay(w.tags) || !w.geometry) continue;
  addRailWay(w.id, w.geometry.map((g) => [g.lon, g.lat]), w.tags, Number(w.tags.layer) || 0);
  fromOverpass++;
}
console.log(`rail ways: ${fromResources} from resources/, ${fromOverpass} added from Overpass, ${dropped} sidings/yards/disused dropped`);

const railLines = joinChains(railPieces).map((p) => ({ ...p, pts: simplify(p.pts, RAIL_SIMPLIFY_M).map((q) => [round(q[0]), round(q[1])]) }));
const railKm = railLines.reduce((s, l) => s + lengthOf(l.pts), 0) / 1000;
console.log(`${railLines.length} rail lines after joining, ${railKm.toFixed(0)} km`);

// ---- stations ----
const stations = [];
for (const e of stationEls) {
  const t = e.tags || {};
  if (!t.name || t.usage === 'tourism' || t.railway === 'disused' || /miniature/i.test(t.name)) continue;
  const lon = e.lon ?? e.center?.lon;
  const lat = e.lat ?? e.center?.lat;
  if (lon === undefined || stations.some((s) => s.name === t.name && dist([s.lon, s.lat], [lon, lat]) < 300)) continue;
  stations.push({ name: t.name, op: t.operator || undefined, lon, lat, s: new Set() });
}
const stopCoords = new Map(trainStops.map((n) => [n.id, [n.lon, n.lat]]));
services.forEach((svc, idx) => {
  for (const m of svc.rel.members) {
    if (m.type !== 'node' || !/^(stop|platform)/.test(m.role)) continue;
    const q = stopCoords.get(m.ref);
    if (!q) continue;
    let best = null, bestD = STATION_STOP_M;
    for (const st of stations) {
      const d = dist(q, [st.lon, st.lat]);
      if (d < bestD) (best = st), (bestD = d);
    }
    best?.s.add(idx);
  }
});
for (const st of stations) {
  st.s = [...st.s].sort((a, b) => a - b);
  const cats = new Set(st.s.map((i) => services[i].c));
  if (!cats.size) {
    // Not a stop of any mapped service: use the nearest passenger line.
    let best = null, bestD = 150;
    for (const l of railLines) {
      if (l.props.c === 'freight') continue;
      for (let i = 1; i < l.pts.length; i++) {
        const d = segDist([st.lon, st.lat], l.pts[i - 1], l.pts[i]);
        if (d < bestD) (bestD = d), (best = l.props.c);
      }
    }
    if (best) cats.add(best);
  }
  st.c = [...cats].sort((a, b) => CATEGORY_RANK[a] - CATEGORY_RANK[b] || a.localeCompare(b));
}
console.log(`${stations.length} stations`);

// ===========================================================================
// Bus
// ===========================================================================

function operatorName(t) {
  const o = t.operator || '';
  if (/arriva/i.test(o)) return 'Arriva';
  if (/stagecoach/i.test(o)) return 'Stagecoach';
  if (/hatton/i.test(o)) return "Hattons Travel";
  if (o) return o;
  if (/arriva/i.test(t.network || '')) return 'Arriva';
  return 'Other';
}
function routeName(t) {
  return (t.name || '').replace(/^Bus( Route)?\s+[\w/]+\s*:?\s*/i, '').trim() || null;
}

// One route per (ref, operator): directions and variants are merged. The same
// number can be used by unrelated routes in different towns (e.g. Stagecoach 17
// in Liverpool and in Cheshire), so relations of one (ref, operator) that share
// no way and lie more than 3 km apart stay separate routes (`k` = 1, 2, ...).
const clusterKey = new Map(); // relation -> route key
{
  const groups = new Map();
  for (const r of busRoutes) {
    if (!r.tags?.ref) continue;
    const k = `${r.tags.ref}|${operatorName(r.tags)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  for (const [k, rels] of groups) {
    const parent = rels.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const union = (a, b) => (parent[find(a)] = find(b));
    const owner = new Map();
    const centre = rels.map((r) => {
      let x = 0, y = 0, n = 0;
      for (const m of r.members) if (m.type === 'way' && m.geometry) for (const g of m.geometry) if (g) (x += g.lon), (y += g.lat), n++;
      return n ? [x / n, y / n] : null;
    });
    rels.forEach((r, i) => {
      for (const m of r.members) {
        if (m.type !== 'way') continue;
        if (owner.has(m.ref)) union(i, owner.get(m.ref));
        else owner.set(m.ref, i);
      }
      for (let j = 0; j < i; j++) if (centre[i] && centre[j] && dist(centre[i], centre[j]) < 3000) union(i, j);
    });
    const roots = [...new Set(rels.map((_, i) => find(i)))];
    rels.forEach((r, i) => clusterKey.set(r, { key: roots.length > 1 ? `${k}~${roots.indexOf(find(i)) + 1}` : k, k: roots.length > 1 ? roots.indexOf(find(i)) + 1 : 0 }));
  }
}
const routeIndex = new Map();
const routes = [];
const wayRoutes = new Map(); // way id -> { pts, set }
const stopIds = new Map(); // node id -> stop index
const stops = [];
const stopEl = new Map(busStopEls.map((n) => [n.id, n]));
for (const r of busRoutes) {
  const t = r.tags || {};
  if (!t.ref) continue;
  const op = operatorName(t);
  const { key: k, k: cluster } = clusterKey.get(r);
  if (!routeIndex.has(k)) {
    routeIndex.set(k, routes.length);
    routes.push({ ref: t.ref, name: routeName(t), op, k: cluster, from: t.from || null, to: t.to || null, colour: t.colour || null, v: 0, st: new Set(), len: 0 });
  }
  const idx = routeIndex.get(k);
  const route = routes[idx];
  route.v++;
  route.from ??= t.from || null;
  route.to ??= t.to || null;
  route.name ??= routeName(t);
  route.colour ??= t.colour || null;
  // Stops: platforms carry names; fall back to stop positions when a route maps no platforms.
  const members = r.members.filter((m) => m.type === 'node' && /^(platform|stop)/.test(m.role));
  const platforms = members.filter((m) => m.role.startsWith('platform'));
  for (const m of platforms.length ? platforms : members) {
    const n = stopEl.get(m.ref);
    if (!n || !inBox([n.lon, n.lat])) continue;
    if (!stopIds.has(m.ref)) {
      stopIds.set(m.ref, stops.length);
      stops.push({ lon: n.lon, lat: n.lat, name: n.tags?.name || null });
    }
    route.st.add(stopIds.get(m.ref));
  }
  for (const m of r.members) {
    if (m.type !== 'way' || !m.geometry || /platform/.test(m.role)) continue;
    if (!wayRoutes.has(m.ref)) wayRoutes.set(m.ref, { pts: m.geometry.filter(Boolean).map((g) => [g.lon, g.lat]), set: new Set() });
    wayRoutes.get(m.ref).set.add(idx);
  }
}

// Sort routes by number then operator, and renumber the references.
const order = routes.map((_, i) => i).sort((a, b) => {
  const ra = routes[a], rb = routes[b];
  const na = parseInt(ra.ref, 10), nb = parseInt(rb.ref, 10);
  return (Number.isNaN(na) ? 1e9 : na) - (Number.isNaN(nb) ? 1e9 : nb) || ra.ref.localeCompare(rb.ref) || ra.op.localeCompare(rb.op);
});
const renumber = new Map(order.map((old, i) => [old, i]));
const sortedRoutes = order.map((i) => routes[i]);

const busPieces = [];
for (const { pts, set } of wayRoutes.values()) {
  const r = [...set].map((i) => renumber.get(i)).sort((a, b) => a - b);
  for (const run of clip(pts)) busPieces.push({ pts: run, r, key: r.join(',') });
}
const busLines = joinChains(busPieces)
  .map((p) => ({ ...p, pts: simplify(p.pts, BUS_SIMPLIFY_M).map((q) => [round(q[0]), round(q[1])]) }))
  .filter((p) => lengthOf(p.pts) > 2);
for (const l of busLines) {
  const len = lengthOf(l.pts);
  for (const i of l.r) sortedRoutes[i].len += len;
}
// Routes with nothing left inside the area (e.g. their ways are all outside) are dropped.
const keepRoute = sortedRoutes.map((r) => r.len > 50);
const finalIndex = new Map();
sortedRoutes.forEach((r, i) => keepRoute[i] && finalIndex.set(i, finalIndex.size));
for (const l of busLines) l.r = l.r.filter((i) => keepRoute[i]).map((i) => finalIndex.get(i));
const finalRoutes = sortedRoutes.filter((_, i) => keepRoute[i]);
console.log(`${finalRoutes.length} bus routes (${busRoutes.length} relations), ${busLines.length} line pieces from ${wayRoutes.size} ways, ${stops.length} stops`);

// ---- bus stations ----
const busStations = [];
for (const e of busStationEls) {
  const t = e.tags || {};
  const lon = e.lon ?? e.center?.lon;
  const lat = e.lat ?? e.center?.lat;
  if (lon === undefined || !inBox([lon, lat])) continue;
  const near = busStations.find((s) => dist([s.lon, s.lat], [lon, lat]) < 300);
  if (near) {
    near.name ??= t.name || null;
    continue;
  }
  busStations.push({ name: t.name || null, op: t.operator || null, lon, lat });
}
console.log(`${busStations.length} bus stations`);

// ===========================================================================
// Heights for the point markers
// ===========================================================================

// Tunnels are drawn as 3D lines "seen through" the ground (a ground-draped line
// would vanish under the opaque water surface on the Mersey crossing), so they
// get a surface height every TUNNEL_STEP metres.
const TUNNEL_STEP = 40;
const tunnelLines = railLines.filter((l) => l.props.t);
for (const l of tunnelLines) {
  const dense = [l.pts[0]];
  for (let i = 1; i < l.pts.length; i++) {
    const n = Math.ceil(dist(l.pts[i - 1], l.pts[i]) / TUNNEL_STEP);
    for (let k = 1; k <= n; k++) {
      const f = k / n;
      dense.push([round(l.pts[i - 1][0] + (l.pts[i][0] - l.pts[i - 1][0]) * f), round(l.pts[i - 1][1] + (l.pts[i][1] - l.pts[i - 1][1]) * f)]);
    }
  }
  l.samples = dense.map(([lon, lat]) => ({ lon, lat, hits: [] }));
}
const markers = [...stations, ...busStations, ...stops];
for (const m of markers) m.hits = [];
const tunnelSamples = tunnelLines.flatMap((l) => l.samples);
if (!process.argv.includes('--no-heights')) {
  try {
    await bakeHeights([...markers, ...tunnelSamples]);
  } catch (err) {
    console.warn(`Heights skipped (${err.message}). The viewer then puts markers on the globe.`);
  }
}
// Tunnel surface profile: the lower envelope of the hits within ±60 m (the mesh
// has no ground under buildings, so a sample inside a footprint hits the roof),
// gaps interpolated, then lightly smoothed. Lines with no hits at all keep 2D
// coordinates and the viewer puts them on the globe.
for (const l of tunnelLines) {
  const s = [0];
  for (let i = 1; i < l.samples.length; i++) s.push(s[i - 1] + dist([l.samples[i - 1].lon, l.samples[i - 1].lat], [l.samples[i].lon, l.samples[i].lat]));
  const raw = l.samples.map((p) => (p.hits.length ? Math.min(...p.hits) : NaN));
  if (raw.every(Number.isNaN)) {
    l.pts = l.samples.map((p) => [p.lon, p.lat]);
    continue;
  }
  const env = raw.map((_, i) => {
    let m = NaN;
    for (let j = 0; j < raw.length; j++) {
      if (Math.abs(s[j] - s[i]) <= 60 && !Number.isNaN(raw[j]) && (Number.isNaN(m) || raw[j] < m)) m = raw[j];
    }
    return m;
  });
  let last = -1;
  for (let i = 0; i < env.length; i++) {
    if (Number.isNaN(env[i])) continue;
    if (last < 0) for (let j = 0; j < i; j++) env[j] = env[i];
    else for (let j = last + 1; j < i; j++) env[j] = env[last] + ((env[i] - env[last]) * (s[j] - s[last])) / (s[i] - s[last]);
    last = i;
  }
  for (let j = last + 1; j < env.length; j++) env[j] = env[last];
  const h = env.map((v, i) => (env[Math.max(0, i - 1)] + v + env[Math.min(env.length - 1, i + 1)]) / 3);
  l.pts = l.samples.map((p, i) => [p.lon, p.lat, Math.round(h[i] * 10) / 10]);
}
// The ground: the lowest surface (skips roofs, trees and canopies over the point).
const heightOf = (m) => (m.hits.length ? Math.round(Math.min(...m.hits) * 10) / 10 : null);
const coord = (m) => {
  const h = heightOf(m);
  return h === null ? [round(m.lon), round(m.lat)] : [round(m.lon), round(m.lat), h];
};

// ===========================================================================
// Write
// ===========================================================================

const SOURCE = 'OpenStreetMap contributors (ODbL), via resources/ and the Overpass API; built by tools/build-transit.mjs';
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== 0 && !(Array.isArray(v) && !v.length)));

function write(file, head, features) {
  const body = features.map((f) => JSON.stringify(f)).join(',\n');
  writeFileSync(file, `{"type":"FeatureCollection","source":${JSON.stringify(SOURCE)},${head},"features":[\n${body}\n]}\n`);
  console.log(`Wrote ${file}: ${features.length} features, ${(statSync(file).size / 1024).toFixed(0)} KB`);
}

write(
  RAIL_OUT,
  `"services":${JSON.stringify(services.map((s) => clean({ name: s.name, ref: s.ref, op: s.op, colour: s.colour, c: s.c })))}`,
  [
    ...railLines.map((l) => ({ type: 'Feature', properties: clean(l.props), geometry: { type: 'LineString', coordinates: l.pts } })),
    ...stations.map((s) => ({ type: 'Feature', properties: clean({ kind: 'station', name: s.name, op: s.op, c: s.c, s: s.s }), geometry: { type: 'Point', coordinates: coord(s) } })),
  ],
);

write(
  BUS_OUT,
  `"routes":${JSON.stringify(
    finalRoutes.map((r) => clean({ ref: r.ref, name: r.name, op: r.op, k: r.k, from: r.from, to: r.to, colour: r.colour, v: r.v, st: [...r.st].sort((a, b) => a - b) })),
  )},\n"stops":${JSON.stringify(stops.map((s) => [round(s.lon), round(s.lat), heightOf(s), s.name]))}`,
  [
    ...busLines.map((l) => ({ type: 'Feature', properties: { r: l.r }, geometry: { type: 'LineString', coordinates: l.pts } })),
    ...busStations.map((s) => ({ type: 'Feature', properties: clean({ kind: 'bus_station', name: s.name, op: s.op }), geometry: { type: 'Point', coordinates: coord(s) } })),
  ],
);

// ===========================================================================
// Height baking (adapted from tools/build-roads.mjs)
// ===========================================================================

/** Record in `p.hits` the heights of every tile surface above or below each point. */
async function bakeHeights(points) {
  const TILES_DIR = process.env.TILES_DIR || 'Z:\\DataFromSkyline\\Cesium';
  const SETS = ['NE_Liverpool', 'SE_Liverpool', 'NW_Liverpool', 'SW_Liverpool'];
  console.log(`Baking marker heights from ${TILES_DIR} (tiles with geometric error <= ${TARGET_ERROR} m)...`);
  const roots = [];
  for (const s of SETS) {
    const file = path.join(TILES_DIR, s, 'tileset.json');
    roots.push({ node: JSON.parse(await readFile(file, 'utf8')).root, dir: path.dirname(file) });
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
    // Unlike build-roads (dense samples along a line, where one tile per sample
    // is enough), a marker is a single point: collect EVERY tile at the target
    // detail whose region contains it, because overlapping sibling regions
    // often contain a point their mesh does not cover.
    const fine = [];
    let coarse = null;
    async function search(node, dir) {
      if (node.content?.uri?.endsWith('.json')) {
        const file = path.join(dir, node.content.uri);
        if (inside(node)) await search(await loadJson(file), path.dirname(file));
        return;
      }
      if (!inside(node)) return;
      const own = node.content?.uri ? path.join(dir, node.content.uri) : null;
      if (own && node.geometricError <= TARGET_ERROR) {
        fine.push(own);
        return;
      }
      if (own) coarse = own;
      for (const child of node.children || []) await search(child, dir);
    }
    for (const root of roots) await search(root.node, root.dir);
    return fine.length ? fine : coarse ? [coarse] : [];
  }
  const byTile = new Map();
  for (const p of points) {
    for (const tile of await locate(p)) {
      if (!byTile.has(tile)) byTile.set(tile, []);
      byTile.get(tile).push(p);
    }
  }
  console.log(`  ${points.length} markers in ${byTile.size} tiles`);
  const queue = [...byTile.entries()];
  async function worker() {
    while (queue.length) {
      const [file, pts] = queue.pop();
      try {
        castTile(await readFile(file), pts);
      } catch (err) {
        console.warn(`  ${file}: ${err.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
  console.log(`  heights for ${points.filter((p) => p.hits.length).length}/${points.length} markers`);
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

/** Parse a b3dm (uncompressed glTF with RTC_CENTER, Y-up) and ray-cast vertically at each point. */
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
