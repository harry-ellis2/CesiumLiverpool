// Builds data/water.geojson for the water feature (js/features/water.js).
//
//   node tools/build-water.mjs                      rebuild from resources/ + OSM coastline
//   node tools/build-water.mjs --samples out.json   also write interior sample points (for height sampling)
//   node tools/build-water.mjs --heights in.json    merge sampled water heights { "<id>": metres, ... }
//
// Inputs:
//   resources/Waterways(Polygons).geojson   OSM water areas (git-ignored source data)
//   OSM natural=coastline for the Mersey     fetched once from the Overpass API and cached in the OS temp
//                                            folder (or pass --coastline file.json with an Overpass JSON result)
//
// OSM maps the tidal Mersey as coastline, not as a water polygon, so the estuary
// is rebuilt here: coastline ways are chained, clipped to a box around the
// modelled area (Eastham to New Brighton / Crosby) and closed along the box edge.
//
// Output: a small FeatureCollection; each feature has
//   id     stable id ("estuary" or "osm<id>")
//   kind   'river' | 'dock' | 'lake' | 'canal'
//   tidal  true for the Mersey estuary (follows the tide slider)
//   h      water-surface ellipsoid height in metres (sampled from the 3D tiles when known)
//   name   OSM name, if any
//
// Heights previously written to data/water.geojson are kept (matched by id), so
// re-running the build does not lose sampled heights. To (re)sample them:
//   1. node tools/build-water.mjs --samples samples.json
//   2. in the viewer with all four tilesets loaded (or via tools/smoke.mjs --eval), for each
//      sample set run app.scene.sampleHeightMostDetailed() on its 3 interior points and keep
//      the lowest height above 20 m (lower values are holes in the mesh; higher ones are
//      trees, bridges or boats over the water). Write { "<id>": height | null, ... }.
//   3. node tools/build-water.mjs --heights heights.json

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'resources', 'Waterways(Polygons).geojson');
const OUT = path.join(ROOT, 'data', 'water.geojson');

const args = process.argv.slice(2);
const argOf = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

// Areas covered by the four Liverpool / Wirral 3D tilesets (from their tileset.json
// bounding regions). Water outside them would float over the 0 m globe.
const TILE_REGIONS = [
  [-3.0595, 53.3882, -2.8784, 53.4831], // NE
  [-3.0967, 53.3739, -2.9964, 53.4481], // NW
  [-2.9962, 53.3203, -2.8137, 53.4149], // SE
  [-3.0653, 53.3218, -2.939, 53.3921], // SW
];

// Box the estuary polygon is clipped to [west, south, east, north].
const ESTUARY_BOX = [-3.1, 53.315, -2.86, 53.47];

// Default water heights (ellipsoid metres, measured on the photogrammetry) for
// features without a sampled height. Features left without any height are dropped.
const ESTUARY_H = 53.5;
const DEFAULT_H = { river: null, dock: 55.2, canal: null, lake: null };

const SIMPLIFY_M = 1.5; // Douglas-Peucker tolerance
const DECIMALS = 6; // ~0.1 m

// ---- geometry helpers (local equirectangular metres around Liverpool) ----
const RAD = Math.PI / 180;
const R = 6371008.8;
const KX = Math.cos(53.4 * RAD) * R * RAD; // metres per degree of longitude
const KY = R * RAD; // metres per degree of latitude

function ringArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j][0] * KX * ring[i][1] * KY - ring[i][0] * KX * ring[j][1] * KY;
  }
  return a / 2; // signed: > 0 counter-clockwise
}

function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function pointInPolygon(pt, rings) {
  if (!pointInRing(pt, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) if (pointInRing(pt, rings[i])) return false;
  return true;
}

// Douglas-Peucker on a (closed) ring, in metres.
function simplify(points, tol) {
  if (points.length <= 4) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  const tol2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = points[a][0] * KX, ay = points[a][1] * KY;
    const bx = points[b][0] * KX, by = points[b][1] * KY;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let maxD = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const px = points[i][0] * KX - ax, py = points[i][1] * KY - ay;
      let d2;
      if (len2 === 0) d2 = px * px + py * py;
      else {
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / len2));
        const ex = px - t * dx, ey = py - t * dy;
        d2 = ex * ex + ey * ey;
      }
      if (d2 > maxD) (maxD = d2), (idx = i);
    }
    if (maxD > tol2) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

const round = (v) => Number(v.toFixed(DECIMALS));

function cleanRing(ring) {
  let r = simplify(ring, SIMPLIFY_M).map(([x, y]) => [round(x), round(y)]);
  r = r.filter((p, i) => i === 0 || p[0] !== r[i - 1][0] || p[1] !== r[i - 1][1]);
  if (r[0][0] !== r[r.length - 1][0] || r[0][1] !== r[r.length - 1][1]) r.push(r[0]);
  return r.length >= 4 ? r : null;
}

// A few points well inside a polygon: on horizontal scan lines, the middle of the
// widest inside interval. Used to sample the water height from the 3D tiles.
function interiorPoints(rings, n = 3) {
  const outer = rings[0];
  let minY = Infinity, maxY = -Infinity;
  for (const p of outer) (minY = Math.min(minY, p[1])), (maxY = Math.max(maxY, p[1]));
  const pts = [];
  for (let k = 1; k <= n; k++) {
    const y = minY + ((maxY - minY) * k) / (n + 1);
    const xs = [];
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if (yi > y !== yj > y) xs.push(((xj - xi) * (y - yi)) / (yj - yi) + xi);
      }
    }
    xs.sort((a, b) => a - b);
    let best = null;
    for (let i = 0; i + 1 < xs.length; i += 2) {
      if (!best || xs[i + 1] - xs[i] > best[1] - best[0]) best = [xs[i], xs[i + 1]];
    }
    if (best) pts.push([round((best[0] + best[1]) / 2), round(y)]);
  }
  return pts;
}

// ---- 1. OSM water polygons ----
function classify(p) {
  const w = p.water, ww = p.waterway;
  if (p.natural !== 'water' && !ww) return null;
  if (ww === 'dock' || ww === 'derelict_dock') return { kind: 'dock', minArea: 0 };
  if (ww === 'boatyard' || ww === 'pumping_station') return null;
  switch (w) {
    case 'river': return { kind: 'river', minArea: 300 };
    case 'canal': return { kind: 'canal', minArea: 100 };
    case 'lock': return { kind: 'canal', minArea: 0 };
    case 'basin': return { kind: 'lake', minArea: 800 };
    case 'lake':
    case 'lagoon': return { kind: 'lake', minArea: 300 };
    case 'reservoir': return { kind: 'lake', minArea: 1000 };
    case 'pond': return { kind: 'lake', minArea: 1500 };
    case null:
    case undefined: return { kind: 'lake', minArea: 1000 };
    default: return null; // wastewater, ditch, stream, shallow...
  }
}

const inTiles = ([x, y]) => TILE_REGIONS.some(([w, s, e, n]) => x >= w && x <= e && y >= s && y <= n);

const src = JSON.parse(readFileSync(SRC, 'utf8'));
const features = [];
let dropped = 0;
for (const f of src.features) {
  const c = classify(f.properties);
  if (!c) {
    dropped++;
    continue;
  }
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  for (const poly of polys) {
    const area = Math.abs(ringArea(poly[0]));
    const [cx, cy] = interiorPoints([poly[0]], 1)[0] || poly[0][0];
    if (area < c.minArea || !inTiles([cx, cy])) {
      dropped++;
      continue;
    }
    const rings = poly.map(cleanRing).filter(Boolean);
    if (!rings.length) continue;
    const id = `osm${f.properties.osm_id}${polys.length > 1 ? '_' + polys.indexOf(poly) : ''}`;
    features.push({ id, kind: c.kind, name: f.properties.name || undefined, rings, area });
  }
}

// ---- 2. Mersey estuary from the OSM coastline ----
async function loadCoastline() {
  const file = argOf('--coastline') || path.join(tmpdir(), 'cesium-liverpool-mersey-coastline.json');
  if (!existsSync(file)) {
    const [w, s, e, n] = ESTUARY_BOX;
    const q = `[out:json][timeout:60];way["natural"="coastline"](${s - 0.05},${w - 0.05},${n + 0.05},${e + 0.05});out geom;`;
    console.log('Fetching coastline from Overpass…');
    const res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      body: new URLSearchParams({ data: q }),
      headers: { 'User-Agent': 'cesium-liverpool-build-water' },
    });
    if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
    writeFileSync(file, await res.text());
  }
  const json = JSON.parse(readFileSync(file, 'utf8'));
  return json.elements.filter((e) => e.type === 'way' && e.geometry).map((w) => w.geometry.map((p) => [p.lon, p.lat]));
}

// Join ways end-to-start into longer chains. Coastline ways have land on the left.
function chainWays(ways) {
  const key = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
  let chains = ways.map((w) => w.slice());
  for (let merged = true; merged; ) {
    merged = false;
    const byStart = new Map(chains.map((c, i) => [key(c[0]), i]));
    for (let i = 0; i < chains.length && !merged; i++) {
      const j = byStart.get(key(chains[i][chains[i].length - 1]));
      if (j !== undefined && j !== i) {
        chains[i] = chains[i].concat(chains[j].slice(1));
        chains.splice(j, 1);
        merged = true;
      }
    }
  }
  return chains;
}

// Clip an open chain to the box: returns the pieces inside it, each starting and
// ending on the box edge.
function clipChain(chain, [w, s, e, n]) {
  const inside = ([x, y]) => x >= w && x <= e && y >= s && y <= n;
  // Intersection of segment a->b with the box boundary (first crossing from a).
  const cross = (a, b) => {
    let best = null;
    const test = (t) => {
      if (t > 0 && t <= 1 && (!best || t < best)) {
        const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
        if (x >= w - 1e-9 && x <= e + 1e-9 && y >= s - 1e-9 && y <= n + 1e-9) best = t;
      }
    };
    if (b[0] !== a[0]) [w, e].forEach((X) => test((X - a[0]) / (b[0] - a[0])));
    if (b[1] !== a[1]) [s, n].forEach((Y) => test((Y - a[1]) / (b[1] - a[1])));
    return best === null ? null : [a[0] + (b[0] - a[0]) * best, a[1] + (b[1] - a[1]) * best];
  };
  const pieces = [];
  let cur = null;
  for (let i = 0; i < chain.length; i++) {
    const p = chain[i];
    if (inside(p)) {
      if (!cur) {
        if (i === 0) throw new Error('coastline chain starts inside the estuary box; widen the Overpass query');
        cur = [cross(p, chain[i - 1])];
      }
      cur.push(p);
    } else if (cur) {
      cur.push(cross(chain[i - 1], p));
      pieces.push(cur);
      cur = null;
    }
  }
  if (cur) throw new Error('coastline chain ends inside the estuary box; widen the Overpass query');
  return pieces;
}

// Rebuild water polygons from clipped coastline pieces. With land on the left,
// water is on the right, so the water ring continues clockwise along the box
// edge from where one piece leaves the box to where the next one enters it.
function closeWithBox(pieces, box) {
  const [w, s, e, n] = box;
  // Clockwise perimeter parameter: top edge (0..1), right (1..2), bottom (2..3), left (3..4).
  const perim = ([x, y]) => {
    const eps = 1e-9;
    if (Math.abs(y - n) < eps) return (x - w) / (e - w);
    if (Math.abs(x - e) < eps) return 1 + (n - y) / (n - s);
    if (Math.abs(y - s) < eps) return 2 + (e - x) / (e - w);
    return 3 + (y - s) / (n - s);
  };
  const corners = [[e, n], [e, s], [w, s], [w, n]]; // at t = 1, 2, 3, 4
  const unused = new Set(pieces.map((_, i) => i));
  const rings = [];
  while (unused.size) {
    const first = unused.values().next().value;
    let ring = [];
    let i = first;
    for (let guard = 0; guard < 100; guard++) {
      unused.delete(i);
      ring = ring.concat(pieces[i]);
      const tExit = perim(pieces[i][pieces[i].length - 1]);
      // next entry clockwise from tExit
      let next = -1, bestD = Infinity;
      for (let j = 0; j < pieces.length; j++) {
        if (!unused.has(j) && j !== first) continue;
        const d = (perim(pieces[j][0]) - tExit + 4) % 4;
        if (d < bestD) (bestD = d), (next = j);
      }
      // box corners passed on the way from this exit to the next entry
      corners
        .map((p, k) => ({ p, d: (k + 1 - tExit + 4) % 4 }))
        .filter((c) => c.d > 0 && c.d < bestD)
        .sort((a, b) => a.d - b.d)
        .forEach((c) => ring.push(c.p));
      if (next === first) break;
      i = next;
    }
    ring.push(ring[0]);
    rings.push(ring);
  }
  return rings;
}

const coast = chainWays(await loadCoastline()).filter((c) => {
  const a = c[0], b = c[c.length - 1];
  return a[0] !== b[0] || a[1] !== b[1]; // closed rings are small islands / forts: skip
});
const pieces = coast.flatMap((c) => clipChain(c, ESTUARY_BOX));
const estuaryRings = closeWithBox(pieces, ESTUARY_BOX).filter((r) => Math.abs(ringArea(r)) > 1e5);
estuaryRings.forEach((r, i) => {
  const ring = cleanRing(r);
  features.unshift({ id: estuaryRings.length > 1 ? `estuary${i}` : 'estuary', kind: 'river', tidal: true, name: 'River Mersey', rings: [ring.reverse()], area: Math.abs(ringArea(r)) });
});

// Sanity checks: the Mersey at Pier Head and mid-river must be inside, the Albert Dock quayside not.
const estuary = features.filter((f) => f.tidal);
const inEstuary = (pt) => estuary.some((f) => pointInPolygon(pt, f.rings));
for (const [pt, want] of [[[-3.0005, 53.4045], true], [[-3.01, 53.405], true], [[-2.96, 53.36], true], [[-2.9925, 53.4003], false], [[-2.985, 53.405], false]]) {
  console.log(`estuary contains ${pt}: ${inEstuary(pt)}${inEstuary(pt) === want ? '' : '   <-- UNEXPECTED'}`);
}

// ---- 3. heights ----
const heights = {};
if (existsSync(OUT)) {
  try {
    for (const f of JSON.parse(readFileSync(OUT, 'utf8')).features) {
      if (f.properties.sampled) heights[f.properties.id] = f.properties.h;
    }
  } catch {
    /* ignore a broken previous output */
  }
}
const heightsFile = argOf('--heights');
if (heightsFile) Object.assign(heights, JSON.parse(readFileSync(heightsFile, 'utf8')));

// ---- 4. write ----
// A null in the heights file means "the 3D tiles have no surface there" (holes,
// outside the model): such features are dropped, like any feature with no height.
let noHeight = 0;
const out = {
  type: 'FeatureCollection',
  features: features
    .map((f) => {
      const sampled = typeof heights[f.id] === 'number' && !f.tidal;
      const h = f.tidal ? ESTUARY_H : sampled ? Number(heights[f.id].toFixed(2)) : heights[f.id] === null ? null : DEFAULT_H[f.kind];
      if (h == null) {
        noHeight++;
        return null;
      }
      const properties = { id: f.id, kind: f.kind, h };
      if (f.tidal) properties.tidal = true;
      if (sampled) properties.sampled = true;
      if (f.name) properties.name = f.name;
      return { type: 'Feature', properties, geometry: { type: 'Polygon', coordinates: f.rings } };
    })
    .filter(Boolean),
};
writeFileSync(OUT, JSON.stringify(out));

const samplesFile = argOf('--samples');
if (samplesFile) {
  const samples = features.filter((f) => !f.tidal).map((f) => ({ id: f.id, pts: interiorPoints(f.rings, 3) }));
  writeFileSync(samplesFile, JSON.stringify(samples));
  console.log(`Wrote ${samples.length} sample sets to ${samplesFile}`);
}

const kinds = {};
for (const f of out.features) kinds[f.properties.kind] = (kinds[f.properties.kind] || 0) + 1;
console.log(`Kept ${out.features.length} polygons (${JSON.stringify(kinds)}); dropped ${dropped} by type/size/area and ${noHeight} without a height.`);
console.log(`Wrote ${OUT} (${(JSON.stringify(out).length / 1024).toFixed(0)} KB)`);
