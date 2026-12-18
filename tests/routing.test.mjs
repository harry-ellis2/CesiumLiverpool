import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { CLASS, CLASSES, EDGE, NODE, NO_HEIGHT, decodeGraph, encodeGraph } from '../js/features/routing/format.js';
import { buildNetwork, distance, Heap, mainAreas, reachable, shortestPath, snap } from '../js/features/routing/graph.js';
import { costs, nodeFlags, tagsToEdge } from '../js/features/routing/profiles.js';
import { climbOf, createPlanner, RouteError } from '../js/features/routing/planner.js';
import { compass, formatDistance, formatTime, makeSteps, stepsAsText, toGPX, turnAngle } from '../js/features/routing/directions.js';
import { areaWithin, bandsFor, paint, peopleWithin, timeGrid } from '../js/features/routing/areas.js';
import { coordinates, findStreets, matchRank, postcode } from '../js/features/routing/find.js';
import { makeFlight } from '../js/features/routing/flyalong.js';
import { edgePoints } from '../js/features/routing/graph.js';

const near = (a, b, tol, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} ${a} is not within ${tol} of ${b}`);

// ---------------------------------------------------------------------------
// Small hand-made towns. Grid units are 100 m; y runs north.
// ---------------------------------------------------------------------------
const LON = -2.98, LAT = 53.4;
const KX = 100 / distance(LON, LAT, LON + 1e-2, LAT) * 1e-2, KY = 100 / distance(LON, LAT, LON, LAT + 1e-2) * 1e-2;
const at = (x, y) => ({ lon: LON + x * KX, lat: LAT + y * KY });
const BOTH = EDGE.FOOT | EDGE.CAR_F | EDGE.CAR_B | EDGE.BIKE_F | EDGE.BIKE_B;
const ONEWAY = EDGE.FOOT | EDGE.CAR_F | EDGE.BIKE_F | (2 * EDGE.BIKE_B);

/** nodes: [[x, y, height?, flags?]], edges: [[a, b, name, { cls, flags, via: [[x, y]] }]] with a <= b */
function town(nodes, edges) {
  const names = [''];
  const id = (n) => (names.includes(n) ? names.indexOf(n) : names.push(n) - 1);
  const q = (p) => [Math.round(p.lon * 1e6), Math.round(p.lat * 1e6)];
  const pos = nodes.map(([x, y]) => q(at(x, y)));
  edges = edges.map(([a, b, n = '', o = {}]) => ({ a, b, n, cls: 'residential', flags: BOTH, via: [], ...o })).sort((p, r) => p.a - r.a);
  const shapeStart = [0];
  for (const e of edges) shapeStart.push(shapeStart.at(-1) + e.via.length);
  return {
    header: { source: 'test', names },
    lon: Int32Array.from(pos, (p) => p[0]), lat: Int32Array.from(pos, (p) => p[1]),
    h: Int16Array.from(nodes, (n) => (n[2] === undefined ? NO_HEIGHT : n[2] * 10)), nflags: Uint8Array.from(nodes, (n) => n[3] || 0),
    a: Int32Array.from(edges, (e) => e.a), b: Int32Array.from(edges, (e) => e.b),
    cls: Uint8Array.from(edges, (e) => CLASS[e.cls]), flags: Uint16Array.from(edges, (e) => e.flags), speed: new Uint8Array(edges.length),
    name: Int32Array.from(edges, (e) => id(e.n)), dip: new Int32Array(edges.length),
    shapeStart: Int32Array.from(shapeStart), shape: Int32Array.from(edges.flatMap((e) => e.via.flatMap((v) => q(at(...v))))),
  };
}
const go = (G, mode, from, to, opts = {}) => createPlanner(G, opts.heightAt || null).plan({ mode, stops: [{ ...at(...from), label: 'A' }, { ...at(...to), label: 'B' }], ...opts });
const streets = (route) => route.steps.map((s) => s.text);

// A 2 x 1 block: the direct way along the south, a detour over the north.
const block = (south = {}) =>
  town(
    [[0, 0], [2, 0], [4, 0], [0, 2], [4, 2]],
    [[0, 1, 'South Street', south], [1, 2, 'South Street', south], [0, 3, 'West Lane'], [3, 4, 'North Road'], [2, 4, 'East Lane']],
  );

test('the heap gives keys back in order', () => {
  const h = new Heap(2);
  const keys = Array.from({ length: 500 }, (_, i) => (i * 7919) % 503);
  keys.forEach((k) => h.push(k, k));
  const out = [];
  while (h.pop() >= 0) out.push(h.key);
  assert.deepEqual(out, [...keys].sort((a, b) => a - b));
});

test('the graph file round-trips every column', () => {
  const G = town([[0, 0, 12.3], [3, 1], [5, -2, -4.1, NODE.NO_CAR]], [[0, 1, 'Bold Street', { via: [[1, 1], [2, -1]] }], [0, 2, "St John's Lane", { cls: 'steps', flags: 0xffff }], [1, 2, 'Bold Street']]);
  const back = decodeGraph(encodeGraph(G));
  for (const k of ['lon', 'lat', 'h', 'nflags', 'a', 'b', 'cls', 'flags', 'speed', 'name', 'dip', 'shapeStart', 'shape']) assert.deepEqual([...back[k]], [...G[k]], k);
  assert.deepEqual(back.header.names, G.header.names);
  assert.throws(() => decodeGraph(new Uint8Array(40)), /street graph/);
});

test('shortest way round a block, with the length and time known', () => {
  const r = go(buildNetwork(block()), 'walk', [0, 0], [4, 0]).routes[0];
  near(r.distance, 400, 0.5);
  near(r.time, 400 / (4.8 / 3.6), 1); // 4.8 km/h
  assert.equal(streets(r).join('|'), 'From A, head east along South Street|Arrive at B');
});

test('a car obeys a one-way street and a walker does not', () => {
  const G = buildNetwork(block({ flags: ONEWAY }));
  near(go(G, 'drive', [0, 0], [4, 0]).routes[0].distance, 400, 0.5);
  near(go(G, 'drive', [4, 0], [0, 0]).routes[0].distance, 800, 0.8);
  near(go(G, 'walk', [4, 0], [0, 0]).routes[0].distance, 400, 0.5);
});

test('a cyclist may push a bike the wrong way along a one-way street, slowly', () => {
  const r = go(buildNetwork(block({ flags: ONEWAY })), 'cycle', [4, 0], [2, 0]).routes[0];
  near(r.distance, 200, 0.5);
  near(r.time, 200 / (4.8 / 3.6), 1);
  assert.match(streets(r)[0], /push your bike west/);
});

test('a bollard stops a car but not a walker', () => {
  const G = block();
  G.nflags[1] = NODE.NO_CAR;
  buildNetwork(G);
  near(go(G, 'drive', [0, 0], [4, 0]).routes[0].distance, 800, 0.8);
  near(go(G, 'walk', [0, 0], [4, 0]).routes[0].distance, 400, 0.5);
  near(go(G, 'drive', [0, 0], [1.5, 0]).routes[0].distance, 150, 0.5, 'up to the bollard is fine');
});

test('start and end part-way along the same street, in both directions', () => {
  const G = buildNetwork(block());
  for (const [a, b] of [[0.5, 1.5], [1.5, 0.5]]) near(go(G, 'walk', [a, 0.1], [b, 0.1]).routes[0].distance, 100, 0.5);
});

test('the same street the wrong way round a one-way goes round the block', () => {
  const G = buildNetwork(block({ flags: ONEWAY }));
  near(go(G, 'drive', [1.5, 0], [0.5, 0]).routes[0].distance, 50 + 200 + 800 + 50, 1.5);
});

test('A* agrees with a plain Dijkstra on a random network', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const n = 14, nodes = [], edges = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) nodes.push([i + rnd() * 0.6, j + rnd() * 0.6, rnd() * 20]);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const k = j * n + i;
      if (i < n - 1) edges.push([k, k + 1, '', { flags: rnd() < 0.3 ? ONEWAY : BOTH }]);
      if (j < n - 1 && rnd() < 0.8) edges.push([k, k + n, '', { flags: rnd() < 0.3 ? ONEWAY : BOTH }]);
    }
  }
  const G = buildNetwork(town(nodes, edges));
  for (const mode of ['walk', 'cycle', 'drive']) {
    const P = costs(G, mode), area = mainAreas(G, P);
    for (let t = 0; t < 25; t++) {
      const from = snap(G, P, area, ...Object.values(at(rnd() * n, rnd() * n))), to = snap(G, P, area, ...Object.values(at(rnd() * n, rnd() * n)));
      if (from.edge === to.edge) continue;
      const path = shortestPath(G, P, from, to);
      const R = reachable(G, { ...P, time: P.cost }, from, Infinity);
      const d = new Map(Array.from(R.node, (v, i) => [v, R.time[i]]));
      const e = to.edge;
      near(path.cost, Math.min((d.get(G.a[e]) ?? Infinity) + to.t * P.cost[e * 2], (d.get(G.b[e]) ?? Infinity) + (1 - to.t) * P.cost[e * 2 + 1]), 1e-3, mode);
      near(path.parts.reduce((s, p) => s + (p.to - p.from) * P.cost[p.arc], 0), path.cost, 0.1, 'the parts add up');
    }
  }
});

test('hills slow walkers by a minute per 10 m, and "flattest" goes round them', () => {
  // the direct street climbs 30 m to the middle and drops again
  const G = buildNetwork(town([[0, 0, 5], [2, 0, 35], [4, 0, 5], [0, 2, 5], [4, 2, 5]], [[0, 1, 'Hill Street'], [1, 2, 'Hill Street'], [0, 3, 'Low Lane'], [3, 4, 'Low Lane'], [2, 4, 'Low Lane']]));
  const { routes } = go(G, 'walk', [0, 0], [4, 0]);
  near(routes[0].time, 400 / (4.8 / 3.6) + 180, 2);
  near(routes[0].up, 30, 1.6); // samples 20 m apart can miss the very top by 10 m, at 15%
  const flat = routes.find((r) => r.variant === 'flat');
  near(flat.distance, 800, 1);
  assert.equal(flat.up, 0);
});

test('two sides of a river: a clear message, or the ferry when allowed', () => {
  const bank = (x) => Array.from({ length: 6 }, (_, i) => [x, i]);
  const G = buildNetwork(
    town([...bank(0), ...bank(12)], [...[0, 1, 2, 3, 4].flatMap((i) => [[i, i + 1, 'Left Bank'], [i + 6, i + 7, 'Right Bank']]), [2, 8, 'Mersey Ferry', { cls: 'ferry', flags: EDGE.FOOT | EDGE.BIKE_F | EDGE.BIKE_B }], [0, 6, 'Queensway', { cls: 'primary', flags: EDGE.CAR_F | EDGE.CAR_B | EDGE.TUNNEL | EDGE.TOLL }]]),
  );
  assert.throws(() => go(G, 'walk', [0, 4], [12, 4]), (e) => e instanceof RouteError && /Ferry/.test(e.message));
  const r = go(G, 'walk', [0, 4], [12, 4], { ferry: true }).routes[0];
  assert.ok(streets(r).some((s) => s === 'Take the Mersey Ferry across the river'), streets(r).join());
  const car = go(G, 'drive', [0, 4], [12, 4], { ferry: true }).routes[0];
  assert.ok(streets(car).some((s) => /into the Queensway tunnel/.test(s)), streets(car).join());
  assert.deepEqual(car.spans.map((s) => s.type), ['tunnel']);
});

test('snapping picks the nearest usable street and skips isolated bits', () => {
  const G = buildNetwork(town([[0, 0], [4, 0], [0, 0.3], [1, 0.3], [0, -1], [4, -1]], [[0, 1, 'Main'], [2, 3, 'Locked yard'], [0, 4, 'Side'], [4, 5, 'Back'], [1, 5, 'Side']]));
  const P = costs(G, 'walk'), area = mainAreas(G, P, 3);
  const s = snap(G, P, area, ...Object.values(at(1, 0.28)));
  assert.equal(G.header.names[G.name[s.edge]], 'Main');
  near(s.t, 0.25, 0.01);
  near(s.offset, 28, 0.5);
  assert.equal(snap(G, P, area, ...Object.values(at(60, 60))), null, 'nothing within 1.5 km');
});

test('OSM tags decide who may go where', () => {
  const who = (tags, len = 50) => {
    const e = tagsToEdge(tags, len);
    return e && { foot: !!(e.flags & EDGE.FOOT), car: [!!(e.flags & EDGE.CAR_F), !!(e.flags & EDGE.CAR_B)], bike: [(e.flags >> 3) & 3, (e.flags >> 5) & 3] };
  };
  assert.deepEqual(who({ highway: 'residential' }), { foot: true, car: [true, true], bike: [1, 1] });
  assert.deepEqual(who({ highway: 'residential', oneway: '-1' }), { foot: true, car: [false, true], bike: [2, 1] });
  assert.deepEqual(who({ highway: 'residential', oneway: 'yes', 'oneway:bicycle': 'no' }), { foot: true, car: [true, false], bike: [1, 1] });
  assert.deepEqual(who({ highway: 'primary', junction: 'roundabout' }), { foot: true, car: [true, false], bike: [1, 0] });
  assert.deepEqual(who({ highway: 'motorway' }), { foot: false, car: [true, false], bike: [0, 0] });
  assert.deepEqual(who({ highway: 'footway' }), { foot: true, car: [false, false], bike: [2, 2] });
  assert.deepEqual(who({ highway: 'footway', bicycle: 'yes' }), { foot: true, car: [false, false], bike: [1, 1] });
  assert.equal(who({ highway: 'service', access: 'private' }), null);
  assert.deepEqual(who({ highway: 'service', access: 'private', foot: 'yes' }).foot, true);
  assert.equal(who({ highway: 'construction' }), null);
  // the Mersey tunnels, with and without the access tags the old export lacks
  assert.deepEqual(who({ highway: 'trunk', layer: '-1', oneway: 'yes', name: 'Kingsway' }, 2640), { foot: false, car: [true, false], bike: [0, 0] });
  assert.deepEqual(who({ highway: 'primary', tunnel: 'yes', foot: 'no', 'bicycle:conditional': 'no @ (Mo-Fr 06:00-20:00)' }, 2546), { foot: false, car: [true, true], bike: [0, 0] });
  assert.equal(nodeFlags({ barrier: 'bollard' }) & NODE.NO_CAR, NODE.NO_CAR);
  assert.equal(nodeFlags({ barrier: 'gate' }) & NODE.NO_CAR, 0);
  assert.equal(nodeFlags({ barrier: 'gate', access: 'private' }) & NODE.NO_CAR, NODE.NO_CAR);
});

// ---------------------------------------------------------------------------
// Directions and text
// ---------------------------------------------------------------------------
const piece = (name, deg, len, o = {}) => ({ name, cls: 'residential', len, time: len, in: deg, out: deg, choice: true, lon: 0, lat: 0, ...o });

test('turns are named by angle and side', () => {
  assert.equal(turnAngle(350, 20), 30);
  assert.equal(turnAngle(20, 350), -30);
  const text = (d) => makeSteps([piece('A', 0, 100), piece('B', d, 100)])[1].text;
  assert.equal(text(5), 'Continue onto B');
  assert.equal(text(35), 'Bear right onto B');
  assert.equal(text(90), 'Turn right onto B');
  assert.equal(text(270), 'Turn left onto B');
  assert.equal(text(150), 'Turn sharp right onto B');
  assert.equal(text(180), 'Turn back onto B');
  assert.equal(compass(225), 'south-west');
  assert.equal(compass(-2), 'north');
});

test('one street is one step, a bend without a choice is not a turn, crumbs are folded', () => {
  const steps = makeSteps([piece('A', 0, 100), piece('A', 10, 50), piece('A', 80, 60, { choice: false }), piece('', 80, 8, { cls: 'footway' }), piece('B', 80, 40)]);
  assert.deepEqual(steps.map((s) => s.text), ['Head north along A', 'Continue onto B', 'Arrive']);
  assert.equal(steps[0].len, 218);
  assert.equal(steps[1].at, 218);
  const stay = makeSteps([piece('A', 0, 100), piece('A', 90, 100)]);
  assert.equal(stay[1].text, 'Turn right to stay on A');
});

test('roundabouts count exits and swallow the road they leave by', () => {
  const ring = (deg, exits) => piece('', deg, 15, { roundabout: true, exits });
  const steps = makeSteps([piece('A', 0, 100), ring(-45, 1), ring(0, 1), ring(60, 1), piece('B', 90, 200)], { mode: 'drive' });
  assert.deepEqual(steps.map((s) => s.text), ['Head north along A', 'At the roundabout, take the 3rd exit onto B', 'Arrive']);
  assert.equal(steps[1].len, 245);
});

test('distances and times read naturally', () => {
  assert.deepEqual([3, 42, 96, 99, 444, 996, 1449, 12400].map(formatDistance), ['5 m', '40 m', '95 m', '100 m', '440 m', '1.0 km', '1.4 km', '12 km']);
  assert.deepEqual([10, 59 * 60, 3600, 3900].map(formatTime), ['1 min', '59 min', '1 h 00 min', '1 h 05 min']);
});

test('climb counts hills and ignores wobbles', () => {
  const p = (...h) => h.map((v, i) => [i * 20, v]);
  assert.deepEqual(climbOf(p(0, 10, 4, 12)), { up: 18, down: 6 });
  assert.deepEqual(climbOf(p(5, 6, 5, 6, 5)), { up: 0, down: 0 });
  assert.deepEqual(climbOf(p(0, 5, null, 10)), { up: 10, down: 0 });
});

test('GPX is well formed, in order, and escaped', () => {
  const gpx = toGPX({ name: 'Fish & <Chips>', points: [[-2.98, 53.4, 12.34], [-2.97, 53.41, NaN]], stops: [{ lon: -2.98, lat: 53.4, label: 'A "quoted" place' }] });
  assert.match(gpx, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<gpx version="1.1"/);
  assert.match(gpx, /<trkpt lat="53.400000" lon="-2.980000"><ele>12.3<\/ele><\/trkpt>\n\s*<trkpt lat="53.410000" lon="-2.970000"><\/trkpt>/);
  assert.match(gpx, /<name>Fish &amp; &lt;Chips&gt;<\/name>/);
  assert.match(gpx, /A &quot;quoted&quot; place/);
  // every element opened is closed
  const depth = [];
  for (const [, close, tag, self] of gpx.matchAll(/<(\/?)([a-z]+)[^>]*?(\/?)>/gi)) {
    if (self) continue;
    if (close) assert.equal(depth.pop(), tag);
    else depth.push(tag);
  }
  assert.deepEqual(depth, []);
});

test('typed text becomes postcodes, coordinates and ranked names', () => {
  assert.equal(postcode('l31hu'), 'L3 1HU');
  assert.equal(postcode('CH41 6AE'), 'CH41 6AE');
  assert.equal(postcode('Lime Street'), null);
  assert.deepEqual(coordinates('53.4045, -2.9916'), { lat: 53.4045, lon: -2.9916 });
  assert.deepEqual(coordinates('-2.9916 53.4045'), { lat: 53.4045, lon: -2.9916 });
  assert.equal(coordinates('12 Bold Street'), null);
  assert.deepEqual(['Lime Street', 'Lime Street North', 'Old Lime Street', 'Sublime Street', 'Bold'].map((n) => matchRank(n, 'lime street')), [0, 1, 2, 3, -1]);
});

// ---------------------------------------------------------------------------
// Travel-time areas
// ---------------------------------------------------------------------------
test('a travel-time area on one straight street reaches as far as the clock allows', () => {
  const G = buildNetwork(town([[0, 0], [10, 0], [20, 0]], [[0, 1, 'Long Road'], [1, 2, 'Long Road']]));
  const P = costs(G, 'walk');
  const from = snap(G, P, mainAreas(G, P), ...Object.values(at(10, 0)));
  const grid = timeGrid(G, P, from, 600);
  const time = (x, y) => {
    const p = at(x, y);
    const i = Math.floor(((p.lon - grid.west) / (grid.east - grid.west)) * grid.w), j = Math.floor(((p.lat - grid.south) / (grid.north - grid.south)) * grid.h);
    return i < 0 || j < 0 || i >= grid.w || j >= grid.h ? Infinity : grid.time[j * grid.w + i];
  };
  near(time(14, 0), 300, 8); // 400 m at 80 m a minute
  near(time(6, 0), 300, 8);
  assert.ok(time(17.8, 0) < 600 && time(18.3, 0) === Infinity, 'stops at 800 m');
  assert.ok(time(10, 0.5) < 60 && time(10, 0.9) === Infinity, 'doors within 60 m of the street, not beyond');
  const minutes = bandsFor(10);
  assert.deepEqual(minutes, [5, 10]);
  const [five, ten] = areaWithin(grid, minutes);
  // 60 m each side; a door 60 m off the street costs 60 m of the walk, so the ends taper by 30 m on average
  near(five, (800 - 60) * 120, 6000);
  near(ten, (1600 - 60) * 120, 12000);

  // 1,000 people in a square well inside the 5 minutes, half of it within 60 m of the street
  const c = (x, y) => Object.values(at(x, y));
  const square = { pop: 1000, polygons: [[[c(7, -1.2), c(9, -1.2), c(9, 1.2), c(7, 1.2), c(7, -1.2)]]] };
  const { people, outside } = peopleWithin(grid, minutes, [square]);
  near(people[0], 500, 30);
  near(people[1], people[0], 1, 'all of it is within 5 minutes');
  assert.ok(outside > 0.5);
  const holed = { pop: 1000, polygons: [[square.polygons[0][0], [c(7.5, -1), c(8.5, -1), c(8.5, 1), c(7.5, 1), c(7.5, -1)]]] };
  assert.ok(peopleWithin(grid, minutes, [holed]).people[0] < people[0], 'nobody lives in the hole');
  const px = paint(grid, minutes);
  assert.equal(px.length, grid.w * grid.h * 4);
});

test('the fly-along keeps the route ahead, clears the roofs and ends at the end', () => {
  const path = Array.from({ length: 101 }, (_, i) => ({ ...at(i < 50 ? i * 0.2 : 10, i < 50 ? 0 : (i - 50) * 0.2), d: i * 20, z: 60 }));
  const f = makeFlight(path, () => 120);
  near(f.length, 2000, 1e-9);
  for (let d = 0; d <= 2000; d += 50) {
    const p = f.pose(d);
    assert.ok(p.height >= 160, 'above the roofs');
    assert.ok(p.pitch < -0.2 && p.pitch > -1.2);
  }
  near(f.pose(300).heading, Math.PI / 2, 0.05, 'east');
  near(f.pose(1800).heading, 0, 0.05, 'then north');
  // heading east with the left of the screen covered, the camera moves north (its left) and still looks east
  const aside = makeFlight(path, () => 120, 60).pose(300);
  near(distance(aside.lon, aside.lat, aside.lon, f.pose(300).lat), 60, 1);
  assert.ok(aside.lat > f.pose(300).lat);
  near(aside.heading, f.pose(300).heading, 1e-9);
  let last = f.pose(0).heading;
  for (let d = 5; d <= 2000; d += 5) {
    const h = f.pose(d).heading;
    assert.ok(Math.abs(h - last) < 0.06, 'no sudden swings');
    last = h;
  }
});

// ---------------------------------------------------------------------------
// The real city
// ---------------------------------------------------------------------------
const city = buildNetwork(decodeGraph(zlib.gunzipSync(readFileSync(new URL('../data/routes.bin.gz', import.meta.url)))));
const planner = createPlanner(city);
const P = {
  lime: [-2.9779, 53.4075, 'Lime Street'], anglican: [-2.9731, 53.3975, 'Anglican Cathedral'], pier: [-2.9962, 53.4047, 'Pier Head'], hamilton: [-3.0165, 53.3937, 'Hamilton Square'],
  wallasey: [-3.0403, 53.4218, 'Wallasey'], airport: [-2.8568, 53.3372, 'Airport'], anfield: [-2.9608, 53.4308, 'Anfield'], sefton: [-2.9379, 53.3826, 'Sefton Park'],
};
const stopsOf = (...keys) => keys.map((k) => ({ lon: P[k][0], lat: P[k][1], label: P[k][2] }));
const real = (mode, keys, opts) => planner.plan({ mode, stops: stopsOf(...keys), ...opts }).routes[0];

test('nearly all of the network is joined up, for every way of travelling', () => {
  for (const mode of ['walk', 'cycle', 'drive']) {
    const C = planner.profile(mode, 'fast', true), area = planner.areaOf(mode, true);
    let all = 0, main = 0;
    for (let e = 0; e < city.a.length; e++) {
      if (C.cost[e * 2] === Infinity && C.cost[e * 2 + 1] === Infinity) continue;
      all += city.len[e];
      if (area.nodes[city.a[e]] === 1 && area.nodes[city.b[e]] === 1) main += city.len[e];
    }
    assert.ok(main / all > 0.97, `${mode}: ${((main / all) * 100).toFixed(1)}%`);
    assert.ok(main > 5e6, `${mode}: ${(main / 1000).toFixed(0)} km`);
  }
});

test('Lime Street to the Anglican Cathedral on foot', () => {
  const r = real('walk', ['lime', 'anglican']);
  assert.ok(r.distance > 1200 && r.distance < 1600, `${r.distance} m`);
  assert.ok(r.time > 15 * 60 && r.time < 25 * 60, `${r.time / 60} min`);
  assert.ok(r.up > 8 && r.up < 45, `${r.up} m up the hill`);
  near(r.steps.reduce((s, q) => s + q.len, 0), r.distance, 1, 'the steps add up to the route');
});

test('Liverpool to Birkenhead by car takes the Queensway, to Wallasey the Kingsway', () => {
  const tunnels = (r) => r.steps.filter((s) => /tunnel/.test(s.text)).map((s) => s.text).join();
  const b = real('drive', ['lime', 'hamilton']);
  assert.match(tunnels(b), /Queensway/);
  assert.ok(b.time > 8 * 60 && b.time < 20 * 60, `${b.time / 60} min`);
  assert.match(tunnels(real('drive', ['anfield', 'wallasey'])), /Kingsway/);
  assert.match(tunnels(real('drive', ['hamilton', 'lime'])), /Queensway/, 'and back');
});

test('nobody walks or cycles through a road tunnel', () => {
  for (const mode of ['walk', 'cycle']) {
    assert.throws(() => real(mode, ['pier', 'hamilton']), /closed to/);
    const r = real(mode, ['pier', 'hamilton'], { ferry: true });
    assert.ok(r.steps.some((s) => s.type === 'ferry'));
    assert.ok(!r.spans.some((s) => s.type === 'tunnel' && s.to - s.from > 300));
    const C = planner.profile(mode, 'fast', true);
    for (let e = 0; e < city.a.length; e++) {
      if (!/Queensway|Kingsway/.test(city.header.names[city.name[e]]) || !(city.flags[e] & EDGE.TUNNEL)) continue;
      assert.equal(Math.min(C.cost[e * 2], C.cost[e * 2 + 1]), Infinity);
    }
  }
});

test('plausible times across the city, and every choice keeps its promise', () => {
  const a = real('drive', ['lime', 'airport']);
  assert.ok(a.distance > 11000 && a.distance < 17000 && a.time > 18 * 60 && a.time < 35 * 60, `${a.distance} m, ${a.time / 60} min`);
  const c = real('cycle', ['pier', 'sefton']);
  assert.ok(c.distance > 4500 && c.distance < 7000 && c.time > 17 * 60 && c.time < 35 * 60, `${c.distance} m, ${c.time / 60} min`);
  for (const [mode, ...keys] of [['walk', 'pier', 'anfield'], ['cycle', 'anfield', 'sefton'], ['cycle', 'pier', 'airport'], ['drive', 'anfield', 'airport'], ['drive', 'lime', 'hamilton']]) {
    const { routes } = planner.plan({ mode, stops: stopsOf(...keys) });
    const [best, ...rest] = routes;
    for (const r of rest) {
      if (r.variant === 'flat') assert.ok(r.up < best.up);
      if (r.variant === 'quiet') assert.ok(r.busy < best.busy);
      if (r.variant === 'short') assert.ok(r.distance < best.distance && r.time > best.time);
    }
  }
});

test('a stop on the way is visited, and reversing the route comes back', () => {
  const r = real('walk', ['lime', 'pier', 'anglican']);
  assert.equal(r.steps.filter((s) => s.type === 'stop').length, 1);
  assert.equal(r.steps.at(-1).text, 'Arrive at Anglican Cathedral');
  const legs = real('walk', ['lime', 'pier']).distance + real('walk', ['pier', 'anglican']).distance;
  near(r.distance, legs, 1);
  near(real('walk', ['anglican', 'lime']).distance, real('walk', ['lime', 'anglican']).distance, 150);
  assert.match(stepsAsText(r, { title: 'Test' }), /^Test \(on foot\)\n.*about .*\n\n1\. From Lime Street, head/);
});

test('a cross-city route is planned within a quarter of a second', () => {
  real('drive', ['anfield', 'airport']); // the first one also works out the cost tables
  // The quickest of several runs: the others measure whatever else this computer is doing.
  const runs = Array.from({ length: 8 }, () => {
    const t = performance.now();
    planner.plan({ mode: 'drive', stops: stopsOf('wallasey', 'airport') });
    return performance.now() - t;
  });
  assert.ok(Math.min(...runs) < 250, `${Math.min(...runs).toFixed(0)} ms`);
});

test('streets can be found by name', () => {
  const [first] = findStreets(city, 'bold street', { lon: -2.98, lat: 53.404 }, 6, { edgePoints, distance });
  assert.equal(first.label, 'Bold Street');
  assert.ok(first.away < 800, `${first.away} m`);
  assert.deepEqual(findStreets(city, 'no such street', { lon: -2.98, lat: 53.404 }, 6, { edgePoints, distance }), []);
  assert.ok(CLASSES.length < 256);
});
