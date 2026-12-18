// Spatial analysis on made-up terrains whose answers follow from geometry, the
// sun against published figures, and the picture against Cesium's own mapping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { createTerrain, decodeSurface, encodeAbove, KIND } from '../js/core/terrain.js';
import * as core from '../js/features/analysis/core.js';
import * as sun from '../js/features/analysis/sun.js';
import { drapeFor, paint, pack } from '../js/features/analysis/raster.js';

const LON = -2.9916, LAT = 53.4084;
const near = (a, b, tol, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} is not within ${tol} of ${b}`);

/** A square terrain `size` m wide around (0, 0). build(x, y) -> [height above ground, kind]; slope(x, y) -> ground height. */
function make(size, build = () => [0, KIND.OPEN], slope = () => 60) {
  const n = size / 5, g = size / 25;
  const meta = { origin: { lon: LON, lat: LAT }, curvature: {}, x0: -size / 2, y0: -size / 2, ground: { nx: g, ny: g, cell: 25 }, above: { nx: n, ny: n, cell: 5 } };
  const ground = new Float32Array(g * g), above = new Uint8Array(n * n), kind = new Uint8Array(n * n);
  for (let j = 0; j < g; j++) for (let i = 0; i < g; i++) ground[j * g + i] = slope(meta.x0 + (i + 0.5) * 25, meta.y0 + (j + 0.5) * 25);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const [h, k] = build(meta.x0 + (i + 0.5) * 5, meta.y0 + (j + 0.5) * 5);
      above[j * n + i] = k === KIND.NONE ? 255 : encodeAbove(h);
      kind[j * n + i] = k === KIND.NONE ? 0 : k;
    }
  }
  return createTerrain({ meta, ground, above, kind });
}
const at = (r, x, y) => (Math.floor((y - r.y0) / r.cell) * r.nx + Math.floor((x - r.x0) / r.cell));

// ---- grid ----

test('the baked grid agrees with the terrain it came from', () => {
  const t = make(500, (x, y) => (x > 100 ? [20, KIND.CANOPY] : y > 200 ? [0, KIND.NONE] : [0, KIND.OPEN]), (x, y) => 60 + x * 0.05 - y * 0.02);
  const g = core.bakeGrid(t), bare = core.bakeGrid(t, { trees: false });
  for (const [x, y] of [[-247.5, -247.5], [2.5, 42.5], [152.5, -102.5], [247.5, 182.5]]) {
    near(g.h[core.cellAt(g, x, y)], t.surfaceXY(x, y), 1e-3);
    near(bare.h[core.cellAt(g, x, y)], t.groundXY(x, y), 1e-3);
  }
  assert.equal(bare.cls[core.cellAt(g, 152.5, 0)], core.CLASS.BARE_CANOPY);
  assert.equal(g.h[core.cellAt(g, -102.5, 222.5)], -Infinity);
  assert.equal(core.cellAt(g, 251, 0), -1);
});

// ---- line of sight ----

const wall = (x) => (x > 100 && x < 105 ? [20, KIND.BUILDING] : [0, KIND.OPEN]); // 20 m high, x = 100..105

test('a wall blocks the line, and by how much follows from similar triangles', () => {
  const g = core.bakeGrid(make(1000, wall));
  const A = { x: 2.5, y: 2.5, z: 61.6 }, B = { x: 202.5, y: 2.5, z: 61.6 };
  const r = core.lineOfSight(g, A, B);
  assert.equal(r.clear, false);
  assert.equal(r.blocks.length, 1);
  assert.equal(r.blocks[0].cls, KIND.BUILDING);
  near(r.blocks[0].from, 97.5, 1e-6);
  near(r.blocks[0].to, 102.5, 1e-6);
  near(r.blocks[0].over, 20 - 1.6, 0.01);
  // To clear the wall's far edge, 102.5 m away, on to a target 97.5 m beyond it:
  near(r.raiseEye, (18.4 * 200) / 97.5, 0.01);
  near(r.raiseTarget, (18.4 * 200) / 97.5, 0.01); // symmetrical: near edge is 97.5 m from the eye
  const up = (dz) => core.lineOfSight(g, { ...A, z: A.z + dz }, B).clear;
  assert.equal(up(r.raiseEye - 0.02), false);
  assert.equal(up(r.raiseEye + 0.02), true);
  const taller = (dz) => core.lineOfSight(g, A, { ...B, z: B.z + dz }).clear;
  assert.equal(taller(r.raiseTarget - 0.02), false);
  assert.equal(taller(r.raiseTarget + 0.02), true);
});

test('earth curvature and refraction hide what they should over a long line', () => {
  const g = core.bakeGrid(make(12000));
  const line = (eye, target) => core.lineOfSight(g, { x: -5000, y: 2.5, z: 60 + eye }, { x: 5000, y: 2.5, z: 60 + target });
  // Over 10 km the middle bulges by C * 5000^2 = 1.70 m.
  near(core.CURV * 5000 * 5000, 1.703, 0.01);
  assert.equal(line(1.6, 1.6).clear, false);
  assert.equal(line(1.8, 1.8).clear, true);
  assert.equal(line(1.6, 1.6).outside, 0);
});

test('the same line backwards gives the same answer', () => {
  const g = core.bakeGrid(make(1000, (x, y) => (Math.hypot(x, y) < 40 ? [12 + 8 * Math.sin(x), KIND.CANOPY] : [0, KIND.OPEN]), (x, y) => 60 + x * 0.03 + y * 0.01));
  for (let a = 0; a < 360; a += 7) {
    const p = (q, z) => ({ x: 300 * Math.cos(q), y: 300 * Math.sin(q), z });
    const A = p(a, 80), B = p(a + 2.5, 78);
    const f = core.lineOfSight(g, A, B), b = core.lineOfSight(g, B, A);
    assert.equal(f.clear, b.clear);
    near(f.raiseEye, b.raiseTarget, 1e-3);
  }
});

test('ground outside the model is counted, not guessed', () => {
  const g = core.bakeGrid(make(1000, (x) => (x > 50 && x < 150 ? [0, KIND.NONE] : [0, KIND.OPEN])));
  near(core.lineOfSight(g, { x: -100, y: 2.5, z: 62 }, { x: 300, y: 2.5, z: 62 }).outside, 100, 1e-6);
  near(core.lineOfSight(g, { x: 400, y: 2.5, z: 62 }, { x: 700, y: 2.5, z: 62 }).outside, 200, 1e-6);
});

// ---- viewshed ----

test('flat ground is all visible up to the horizon and no further', () => {
  const g = core.bakeGrid(make(5000));
  const eye = 0.1; // low, so that the horizon is close: sqrt(0.1 / C) = 1211 m
  const r = core.finish(core.viewshed(g, { x: 2.5, y: 2.5, z: 60 + eye }, { radius: 2000, cellHeight: 0 }));
  const horizon = Math.sqrt(eye / core.CURV);
  near(horizon, 1211, 2);
  near(r.visible * 25, Math.PI * horizon ** 2, Math.PI * horizon ** 2 * 0.01);
  near(r.total * 25, Math.PI * 2000 ** 2, Math.PI * 2000 ** 2 * 0.002);
  // A person standing there is seen from much further.
  const p = core.finish(core.viewshed(g, { x: 2.5, y: 2.5, z: 61.6 }, { radius: 2000, cellHeight: 1.6 }));
  assert.equal(p.visible, p.total);
});

test('a wall hides exactly the ground behind it that geometry says', () => {
  // Eye 41 m up, wall 20 m high: its far top edge (102.5 m away) hides the ground out to 102.5 * 41 / (41 - 20) = 200.1 m.
  const g = core.bakeGrid(make(1000, wall));
  const r = core.finish(core.viewshed(g, { x: 2.5, y: 2.5, z: 101 }, { radius: 400, cellHeight: 0 }));
  const row = [];
  for (let x = 107.5; x < 390; x += 5) row.push([x - 2.5, r.seen[at(r, x, 2.5)]]);
  for (const [d, v] of row) assert.equal(v, d < 200.1 ? 1 : 2, `${d} m`);
  assert.equal(r.seen[at(r, 102.5, 2.5)], 2); // the top of the wall itself
  assert.equal(r.seen[at(r, 97.5, 2.5)], 2);
  assert.deepEqual(r.by.canopy, [0, 0]);
  assert.equal(r.by.open[1] + r.by.building[1], r.total);
});

test('a slope does not hide itself', () => {
  const g = core.bakeGrid(make(2000, undefined, (x) => 100 + x * 0.08));
  for (const x of [-900, 2.5, 900]) {
    const r = core.finish(core.viewshed(g, { x, y: 2.5, z: 100 + x * 0.08 + 1.6 }, { radius: 900, cellHeight: 1.6 }));
    assert.equal(r.visible, r.total);
  }
});

test('the viewshed agrees with the line of sight, cell by cell', () => {
  const t = make(1000, (x, y) => ((Math.floor(x / 40) * 7 + Math.floor(y / 40) * 3) % 5 === 0 ? [8 + (Math.abs(x) % 13), KIND.BUILDING] : [0, KIND.OPEN]), (x, y) => 60 + 5 * Math.sin(x / 200) + y * 0.01);
  const g = core.bakeGrid(t);
  const P = { x: 11, y: -23, z: t.groundXY(11, -23) + 12 };
  const r = core.finish(core.viewshed(g, P, { radius: 300, cellHeight: 1.6 }));
  let n = 0, seen = 0, diff = 0;
  for (let k = 0; k < r.seen.length; k += 3) {
    if (!r.seen[k]) continue;
    const x = r.x0 + ((k % r.nx) + 0.5) * 5, y = r.y0 + (Math.floor(k / r.nx) + 0.5) * 5;
    const c = core.cellAt(g, x, y);
    const clear = core.lineOfSight(g, P, { x, y, z: g.h[c] + (core.isSolid(g.cls[c]) ? 0 : 1.6) }).clear;
    n++;
    if (clear) seen++;
    if (clear !== (r.seen[k] === 2)) diff++;
  }
  assert.ok(seen > n * 0.1 && seen < n * 0.95, `${seen} of ${n}: a fair mix`);
  assert.ok(diff <= n * 0.001, `${diff} of ${n} differ`); // rays through a cell corner may go either way
});

test('a tower is seen over its own parapet but not through other buildings', () => {
  // A 20 m square tower, 50 m high, and a 30 m slab in front of one side.
  const t = make(1000, (x, y) => (Math.abs(x) < 10 && Math.abs(y) < 10 ? [50, KIND.BUILDING] : x > 30 && x < 40 && Math.abs(y) < 100 ? [49, KIND.BUILDING] : [0, KIND.OPEN]));
  const g = core.bakeGrid(t);
  const p = core.resolvePoint(t, 2.5, 2.5, { role: 'target' });
  assert.equal(p.on, 'roof');
  const own = core.ownCells(g, p);
  assert.equal(own.size, 16);
  const r = core.finish(core.viewshed(g, p, { radius: 400, cellHeight: 1.6, own }));
  assert.equal(r.seen[at(r, -200, 2.5)], 2);
  assert.equal(r.seen[at(r, 200, 2.5)], 1);
  // Without its own cells out of the way, the roof would hide itself from the street.
  const bad = core.finish(core.viewshed(g, p, { radius: 400, cellHeight: 1.6 }));
  assert.equal(bad.seen[at(bad, -200, 2.5)], 1);
});

// ---- clicks ----

test('a click becomes the right point: roof, wall, pavement, tree', () => {
  const t = make(500, (x, y) => (x > 0 && x < 50 && y > 0 && y < 50 ? [x < 10 && y < 10 ? 60 : 30, KIND.BUILDING] : x < -100 ? [12, KIND.CANOPY] : [0, KIND.OPEN]));
  const roof = core.resolvePoint(t, 27.5, 27.5, { clicked: 90 });
  assert.deepEqual([roof.on, roof.z], ['roof', 90]);
  const street = core.resolvePoint(t, 48, 27.5, { clicked: 60.4 });
  assert.equal(street.on, 'ground');
  assert.equal(street.x, 52.5);
  const wallSpot = core.resolvePoint(t, 48, 27.5, { clicked: 75, role: 'target' });
  assert.deepEqual([wallSpot.on, wallSpot.z], ['wall', 75]);
  const tower = core.resolvePoint(t, 12.5, 12.5, { role: 'target' });
  near(tower.z, 120, 0.01);
  assert.equal(core.resolvePoint(t, -150, 0).z, 60);
  assert.equal(core.resolvePoint(t, -150, 0, { role: 'target' }).z, 72);
  assert.equal(core.resolvePoint(t, -150, 0, { role: 'target', trees: false }).z, 60);
  assert.equal(core.resolvePoint(t, 9999, 0), null);
});

// ---- sun ----

test('solar position matches NREL\'s published SPA example', () => {
  // Reda & Andreas (2003), appendix: 17 Oct 2003 12:30:30 UTC-7, 39.742476 N 105.1786 W,
  // topocentric zenith 50.11162, azimuth 194.34024.
  const p = sun.sunPosition(Date.UTC(2003, 9, 17, 19, 30, 30), -105.1786, 39.742476);
  near(90 - p.elevation, 50.11162, 0.02, 'zenith');
  near(p.azimuth, 194.34024, 0.02, 'azimuth');
});

test('sun times for Liverpool match timeanddate.com', () => {
  // timeanddate.com/sun/uk/liverpool, 2026: [date, sunrise, sunset, day length (h), noon altitude]
  const hms = (h, m, s) => h + m / 60 + s / 3600;
  for (const [y, m, d, rise, set, length, alt] of [
    [2026, 3, 21, 6 + 12 / 60, 18 + 27 / 60, hms(12, 14, 50), 37.0],
    [2026, 3, 29, 6 + 52 / 60, 19 + 41 / 60, hms(12, 48, 48), 40.1], // the morning the clocks go forward
    [2026, 6, 21, 4 + 43 / 60, 21 + 44 / 60, hms(17, 0, 59), 60.0],
    [2026, 12, 21, 8 + 25 / 60, 15 + 54 / 60, hms(7, 29, 15), 13.2],
  ]) {
    const t = sun.sunTimes({ y, m, d }, -2.98, 53.41);
    near(sun.londonHour(t.sunrise), rise, 2 / 60, `${d}/${m} sunrise`);
    near(sun.londonHour(t.sunset), set, 2 / 60, `${d}/${m} sunset`);
    near((t.sunset - t.sunrise) / 3600e3, length, 2 / 60, `${d}/${m} day length`);
    near(sun.sunPosition(t.noon, -2.98, 53.41).elevation, alt, 0.1, `${d}/${m} noon`);
  }
  const eq = sun.sunTimes({ y: 2026, m: 3, d: 21 }, -2.98, 53.41);
  near(sun.sunPosition(eq.sunrise, -2.98, 53.41).azimuth, 88, 1);
  near(sun.sunPosition(eq.sunset, -2.98, 53.41).azimuth, 272, 1);
});

test('solar position stays within 0.05 degrees of Cesium\'s ephemeris all year', () => {
  const Cesium = createRequire(import.meta.url)('cesium');
  // In 2000, because Cesium's inertial frame is fixed to that year and the
  // shortcut used here (no precession data files) drifts 0.014 degrees a year.
  const site = Cesium.Cartesian3.fromDegrees(LON, LAT);
  const toEnu = Cesium.Matrix4.inverse(Cesium.Transforms.eastNorthUpToFixedFrame(site), new Cesium.Matrix4());
  let n = 0;
  for (let day = 0; day < 365; day += 13) {
    for (const hour of [6, 9, 12, 15, 18]) {
      const ms = Date.UTC(2000, 0, 1 + day, hour, 17);
      const jd = Cesium.JulianDate.fromDate(new Date(ms));
      const p = Cesium.Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(jd);
      Cesium.Matrix3.multiplyByVector(Cesium.Transforms.computeTemeToPseudoFixedMatrix(jd), p, p);
      const e = Cesium.Cartesian3.normalize(Cesium.Matrix4.multiplyByPoint(toEnu, p, p), p);
      const el = (Math.asin(e.z) * 180) / Math.PI;
      if (el < -5) continue;
      const az = ((Math.atan2(e.x, e.y) * 180) / Math.PI + 360) % 360;
      const s = sun.sunPosition(ms, LON, LAT);
      near(s.geometric, el, 0.05, `elevation ${new Date(ms).toISOString()}`);
      near(s.azimuth, az, 0.05, `azimuth ${new Date(ms).toISOString()}`);
      n++;
    }
  }
  assert.ok(n > 80);
});

test('UK time follows the clock changes', () => {
  assert.equal(sun.londonToUtc({ y: 2026, m: 6, d: 21 }, 13), Date.UTC(2026, 5, 21, 12));
  assert.equal(sun.londonToUtc({ y: 2026, m: 12, d: 21 }, 13), Date.UTC(2026, 11, 21, 13));
  assert.equal(sun.londonOffset(Date.UTC(2026, 2, 29, 0, 59)), 0);
  assert.equal(sun.londonOffset(Date.UTC(2026, 2, 29, 1, 1)), 1);
  near(sun.londonHour(Date.UTC(2026, 5, 21, 12, 30)), 13.5, 1e-9);
  assert.equal(sun.clock(16.999), '17:00');
  assert.equal(sun.duration(5.85), '5 h 51 min');
  assert.equal(sun.duration(0.5), '30 min');
  assert.equal(sun.duration(2), '2 h');
});

test('golden hour runs from 4 below to 6 above the horizon', () => {
  const t = sun.sunTimes({ y: 2026, m: 3, d: 21 }, LON, LAT);
  for (const [ms, el] of [[t.goldenMorning[0], -4], [t.goldenMorning[1], 6], [t.goldenEvening[0], 6], [t.goldenEvening[1], -4]]) {
    near(sun.sunPosition(ms, LON, LAT).geometric, el, 0.01);
  }
  assert.ok(t.goldenMorning[0] < t.sunrise && t.sunrise < t.goldenMorning[1] && t.goldenEvening[0] < t.sunset);
});

// ---- sunlight ----

test('open ground gets the whole day length', () => {
  const g = core.bakeGrid(make(500));
  const day = sun.daySlices({ y: 2026, m: 6, d: 21 }, LON, LAT, 10);
  const r = core.finish(core.sunHours(g, { x: 0, y: 0, radius: 50 }, day));
  for (const v of r.hours) if (!Number.isNaN(v)) near(v, 17.02, 0.05);
  near(r.by.open.cells * 25, Math.PI * 2500, 300);
  assert.equal(r.by.open.two, r.by.open.cells);
  assert.equal(r.by.open.hist[17], r.by.open.cells);
});

test('a wall\'s shadow is as long as geometry says', () => {
  // 20 m wall along x = 100..105, sun due east at 30 degrees, measured 1 m up: the
  // shadow reaches (20 - 1) / tan 30 = 32.9 m west of its near face at x = 100.
  const g = core.bakeGrid(make(1000, wall));
  const r = core.finish(core.sunHours(g, { x: 50, y: 2.5, radius: 60 }, { suns: [{ azimuth: 90, elevation: 30 }], hours: 1, lift: 1 }));
  for (let x = 2.5; x < 100; x += 5) assert.equal(r.hours[at(r, x, 2.5)], 100 - x < 19 / Math.tan(Math.PI / 6) ? 0 : 1, `x = ${x}`);
  // The same wall with the sun behind you casts nothing.
  const w = core.finish(core.sunHours(g, { x: 50, y: 2.5, radius: 40 }, { suns: [{ azimuth: 270, elevation: 30 }], hours: 1, lift: 1 }));
  for (const v of w.hours) if (!Number.isNaN(v)) assert.equal(v, 1);
});

test('a shadow falls the right way on a slanting sun', () => {
  // One 30 m column at the origin, sun in the south-west at 45 degrees: shadow to the north-east, 29 m long.
  const g = core.bakeGrid(make(500, (x, y) => (Math.abs(x - 2.5) < 1 && Math.abs(y - 2.5) < 1 ? [30, KIND.BUILDING] : [0, KIND.OPEN])));
  const r = core.finish(core.sunHours(g, { x: 0, y: 0, radius: 80 }, { suns: [{ azimuth: 225, elevation: 45 }], hours: 1, lift: 1 }));
  const dark = [];
  for (let k = 0; k < r.hours.length; k++) if (r.hours[k] === 0) dark.push([r.x0 + ((k % r.nx) + 0.5) * 5 - 2.5, r.y0 + (Math.floor(k / r.nx) + 0.5) * 5 - 2.5]);
  assert.ok(dark.some(([x, y]) => x === 20 && y === 20)); // 28.3 m away, minus the half cell to its edge
  assert.ok(dark.every(([x, y]) => x >= 0 && y >= 0 && Math.abs(x - y) <= 5 && Math.hypot(x, y) < 29 + 7.1));
});

test('the sun at a point agrees with the map of sun hours', () => {
  const t = make(800, (x, y) => ((Math.floor(x / 30) + 2 * Math.floor(y / 30)) % 4 === 0 ? [15, KIND.BUILDING] : [0, KIND.OPEN]));
  const g = core.bakeGrid(t);
  const day = sun.daySlices({ y: 2026, m: 3, d: 21 }, LON, LAT, 5);
  const r = core.finish(core.sunHours(g, { x: 0, y: 0, radius: 40 }, day));
  let worst = 0;
  for (let k = 0; k < r.hours.length; k += 5) {
    if (Number.isNaN(r.hours[k])) continue;
    const x = r.x0 + ((k % r.nx) + 0.5) * 5, y = r.y0 + (Math.floor(k / r.nx) + 0.5) * 5;
    let h = 0;
    for (const s of day.suns) if (s.elevation > core.horizonAt(g, x, y, g.h[core.cellAt(g, x, y)] + 1, s.azimuth).angle) h += day.hours;
    worst = Math.max(worst, Math.abs(h - r.hours[k]));
  }
  assert.ok(worst <= 2 * day.hours + 1e-6, `${worst} h apart`);
});

test('the skyline of a wall has the right height', () => {
  const g = core.bakeGrid(make(1000, wall));
  const h = core.horizonAt(g, 2.5, 2.5, 61.6, 90);
  near(h.angle, (Math.atan(18.4 / 97.5) * 180) / Math.PI, 0.01);
  near(h.distance, 97.5, 1e-6);
  near(core.horizonAt(g, 2.5, 2.5, 61.6, 270).angle, 0, 0.3); // level ground, seen from 1.6 m
});

test('sunny spells are read off the minute samples', () => {
  const s = [0, 1, 1, 0, 0, 1].map((lit, t) => ({ t, lit: !!lit }));
  assert.deepEqual(core.litPeriods(s), [[0.5, 2.5], [4.5, 5]]);
  assert.deepEqual(core.litPeriods([]), []);
});

test('points in and out of a polygon', () => {
  const L = [[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]];
  assert.ok(core.insideRing(L, 2, 8) && core.insideRing(L, 8, 2));
  assert.ok(!core.insideRing(L, 8, 8) && !core.insideRing(L, -1, 2));
});

// ---- profile ----

test('a profile measures a known hill', () => {
  // A 10 % ramp up from x = -200 to 200, then level.
  const t = make(1000, (x) => (x > 250 && x < 300 ? [15, KIND.BUILDING] : x > 400 ? [0, KIND.NONE] : [0, KIND.OPEN]), (x) => 60 + 0.1 * Math.max(0, Math.min(400, x + 200)));
  const p = core.profile(t, [[-400, 0], [480, 0]]);
  near(p.length, 880, 1e-6);
  near(p.climb, 40, 1);
  near(p.descent, 0, 1e-6);
  near(p.steepest, 0.1, 0.002);
  near(p.low.ground, 60, 0.01);
  near(p.high.ground, 100, 0.01);
  near(p.tallest.surface - p.tallest.ground, 15, 0.01);
  near(p.outside, 80, 3);
  const back = core.profile(t, [[480, 0], [-400, 0]]);
  near(back.descent, 40, 1);
  near(back.climb, 0, 1e-6);
  const bent = core.profile(t, [[-400, 0], [-400, 100], [-300, 100]]);
  assert.deepEqual(bent.corners, [0, 100, 200]);
});

// ---- picture ----

test('the picture lands where Cesium will drape it, to 10 cm', () => {
  // Ask Cesium itself which plane it maps the picture on, then follow places
  // through both chains: place -> Cesium uv -> grid, and place -> grid.
  const Cesium = createRequire(import.meta.url)('cesium');
  const meta = JSON.parse(readFileSync(new URL('../data/surface.json', import.meta.url)));
  const tiny = { ...meta, ground: { nx: 2, ny: 2, cell: 9999 }, above: { nx: 1, ny: 1, cell: 5 } };
  const { frame } = createTerrain({ meta: tiny, ground: new Float32Array(4), above: new Uint8Array(1), kind: new Uint8Array(1) });
  for (const box of [{ x0: -6000, y0: -3000, nx: 1200, ny: 1200, cell: 5 }, { x0: 5000, y0: 5000, nx: 80, ny: 40, cell: 5 }]) {
    const { rectangle: r, toGrid } = drapeFor(frame, box);
    const R = Cesium.Rectangle.fromDegrees(r.west, r.south, r.east, r.north);
    const a = Cesium.ShadowVolumeAppearance.getPlanarTextureCoordinateAttributes(R, [0, 0, 0, 1, 1, 0], Cesium.Ellipsoid.WGS84, new Cesium.GeographicProjection(), 0);
    const vec = (n) => Cesium.Cartesian3.fromArray(a[n].value);
    const corner = Cesium.Cartesian3.add(vec('southWest_HIGH'), vec('southWest_LOW'), new Cesium.Cartesian3());
    for (const fx of [0.02, 0.5, 0.97]) {
      for (const fy of [0.03, 0.4, 0.98]) {
        const x = box.x0 + fx * box.nx * 5, y = box.y0 + fy * box.ny * 5;
        const [lon, lat] = frame.toLonLat(x, y);
        const p = Cesium.Cartesian3.subtract(Cesium.Cartesian3.fromDegrees(lon, lat, 0), corner, new Cesium.Cartesian3());
        const uv = ['eastward', 'northward'].map((n) => Cesium.Cartesian3.dot(p, vec(n)) / Cesium.Cartesian3.magnitudeSquared(vec(n)));
        const [gx, gy] = toGrid(...uv);
        near(gx, x, 0.1);
        near(gy, y, 0.1);
      }
    }
  }
});

test('paint puts north at the top and packs colours for a canvas', () => {
  const t = make(1000);
  const g = { x0: 0, y0: 0, nx: 4, ny: 4, cell: 5 };
  const img = paint(t.frame, g, Uint8Array.from({ length: 16 }, (_, k) => (k === 12 ? 1 : 0)), (v) => (v ? pack('#102030', 200) : 0)); // k = 12: west column, top row
  assert.equal(img.pixels.length, img.width * img.height * 4);
  assert.deepEqual([...img.pixels.slice((img.width + 1) * 4, (img.width + 1) * 4 + 4)], [0x10, 0x20, 0x30, 200]);
  const last = (img.height - 2) * img.width + 1;
  assert.equal(img.pixels[last * 4 + 3], 0);
});

// ---- the real city ----

test('the real model gives believable answers', () => {
  const data = (f) => readFileSync(new URL(`../data/${f}`, import.meta.url));
  const t = createTerrain(decodeSurface(JSON.parse(data('surface.json')), new Uint8Array(zlib.gunzipSync(data('surface.bin.gz')))));
  const g = core.bakeGrid(t);
  // Anglican cathedral tower: about 100 m, its top own cells, visible from the river by Pier Head.
  const [cx, cy] = t.frame.toLocal(-2.97315, 53.39745);
  const tower = core.resolvePoint(t, cx, cy, { role: 'target' });
  assert.equal(tower.on, 'roof');
  near(tower.z - tower.ground, 102, 6);
  const own = core.ownCells(g, tower);
  assert.ok(own.size > 5 && own.size < 60, `${own.size} cells in the tower top`);
  const r = core.finish(core.viewshed(g, tower, { radius: 1500, cellHeight: 1.6, own }));
  const share = r.by.open[0] / r.by.open[1];
  assert.ok(share > 0.05 && share < 0.8, `${share} of open ground sees the tower`);
  // Grid north at the Pier Head is turned by (longitude difference) * sin(latitude).
  near(core.gridNorth(t.frame, -3.1, 53.4), (-3.1 + 2.9552) * Math.sin((53.4 * Math.PI) / 180) * -1, 0.003);
});
