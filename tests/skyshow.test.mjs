import test from 'node:test';
import assert from 'node:assert/strict';
import {
  G, positionAt, velocityAt, stepParticle, FlashLimiter, maxInWindow, darkness, reducedMotion, ease,
  sphereDirections, ringDirections, destination, lookAt, windDrift,
} from '../js/features/skyshow/physics.js';
import {
  SHOW, samplePath, pad, word, graces, liverbird, university, vec, vectext, finale, textPixels, assign, FONT,
  FORMATIONS, SEQUENCE, NEEDS, sequenceFor, compose, share, fillPolygon, inside, ANIMATIONS, flapAngle, CUBE, cubePoint,
} from '../js/features/skyshow/shapes.js';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} expected ${b}, got ${a}`);

// ---- particle steps ----

test('without drag a star follows the ballistic formula', () => {
  const p = positionAt([0, 0, 0], [1, 2, 3], [10, 0, 20], 0, 2);
  near(p[0], 21, 1e-9);
  near(p[1], 2, 1e-9);
  near(p[2], 3 + 40 - 0.5 * G * 4, 1e-9); // 23.38
});

test('with drag, horizontal travel tends to v0 / k', () => {
  const p = positionAt([0, 0, 0], [0, 0, 0], [60, 0, 0], 1.5, 100);
  near(p[0], 40, 1e-6);
});

test('a falling star reaches terminal speed g / k', () => {
  const v = velocityAt([0, 0, 0], [0, 0, 50], 2, 30);
  near(v[2], -G / 2, 1e-9);
});

test('drag below 1e-6 matches the no-drag formula', () => {
  const a = positionAt([0, 0, 0], [0, 0, 0], [5, 5, 30], 1e-7, 3);
  const b = positionAt([0, 0, 0], [0, 0, 0], [5, 5, 30], 0, 3);
  for (let i = 0; i < 3; i++) near(a[i], b[i], 1e-4);
});

test('ten steps of 0.1 s land where one step of 1 s does (exact steps)', () => {
  const a = { x: 0, y: 0, z: 200, vx: 40, vy: -10, vz: 30, k: 1.2 };
  const b = { ...a };
  for (let i = 0; i < 10; i++) stepParticle(a, 0.1);
  stepParticle(b, 1);
  for (const key of ['x', 'y', 'z', 'vx', 'vy', 'vz']) near(a[key], b[key], 1e-9, key);
});

test('a star thrown straight up with drag peaks lower than without', () => {
  const peak = (k) => {
    let best = -Infinity;
    for (let t = 0; t < 10; t += 0.01) best = Math.max(best, positionAt([0, 0, 0], [0, 0, 0], [0, 0, 50], k, t)[2]);
    return best;
  };
  near(peak(0), (50 * 50) / (2 * G), 0.01); // 127.4 m
  assert.ok(peak(1) < peak(0) * 0.5);
});

// ---- flash limit ----

test('no more than three flashes in a second', () => {
  const lim = new FlashLimiter(3, 1000);
  const allowed = [0, 0, 0, 0, 0].map((t) => lim.take(t));
  assert.deepEqual(allowed, [true, true, true, false, false]);
  assert.equal(lim.next(500), 1000);
  assert.equal(lim.take(999), false);
  assert.equal(lim.take(1000), true);
});

test('a burst wanted every 0.1 s is thinned to three in any second', () => {
  const lim = new FlashLimiter(3, 1000);
  const times = [];
  for (let t = 0; t < 10000; t += 100) if (lim.take(t)) times.push(t);
  assert.equal(maxInWindow(times, 1000), 3);
  assert.equal(times.length, 30); // three each second for ten seconds
});

test('maxInWindow counts a half-open one second window', () => {
  assert.equal(maxInWindow([0, 500, 999, 1000], 1000), 3);
  assert.equal(maxInWindow([0, 100, 200, 300], 1000), 4);
  assert.equal(maxInWindow([], 1000), 0);
});

test('a limit of one a second spaces flashes a second apart', () => {
  const lim = new FlashLimiter(1, 1000);
  const times = [];
  for (let t = 0; t <= 3000; t += 250) if (lim.take(t)) times.push(t);
  assert.deepEqual(times, [0, 1000, 2000, 3000]);
});

// ---- sky and motion ----

test('darkness is 0 in daylight and 1 after nautical dusk', () => {
  assert.equal(darkness(20), 0);
  assert.equal(darkness(-2), 0);
  assert.equal(darkness(-12), 1);
  assert.equal(darkness(-30), 1);
  near(darkness(-7), 0.5, 1e-9);
  assert.equal(darkness(undefined), 0);
});

test('reduced motion follows the device on auto', () => {
  assert.equal(reducedMotion('auto', true), true);
  assert.equal(reducedMotion('auto', false), false);
  assert.equal(reducedMotion('full', true), false);
  assert.equal(reducedMotion('reduced', false), true);
});

test('ease starts and ends still', () => {
  assert.equal(ease(0), 0);
  assert.equal(ease(1), 1);
  assert.equal(ease(0.5), 0.5);
  assert.ok(ease(0.01) < 0.001);
});

test('burst directions are unit vectors; a ring lies in one plane', () => {
  const s = sphereDirections(50);
  let zsum = 0;
  for (let i = 0; i < 50; i++) {
    near(Math.hypot(s[3 * i], s[3 * i + 1], s[3 * i + 2]), 1, 1e-6);
    zsum += s[3 * i + 2];
  }
  near(zsum, 0, 1e-5); // balanced top and bottom
  const tilt = 0.6, az = 1.1;
  const r = ringDirections(36, tilt, az);
  // the ring's normal: z axis tipped by tilt about the turned x axis
  const nx = Math.sin(tilt) * Math.sin(az), ny = -Math.sin(tilt) * Math.cos(az), nz = Math.cos(tilt);
  for (let i = 0; i < 36; i++) {
    near(Math.hypot(r[3 * i], r[3 * i + 1], r[3 * i + 2]), 1, 1e-6);
    near(r[3 * i] * nx + r[3 * i + 1] * ny + r[3 * i + 2] * nz, 0, 1e-6);
  }
});

// ---- geography ----

test('111.2 km due north is one degree of latitude', () => {
  const [lon, lat] = destination(-3, 53, 0, 111195.08);
  near(lat, 54, 1e-5);
  near(lon, -3, 1e-9);
});

test('lookAt from a point due south and below looks north and up 45 degrees', () => {
  const r = lookAt({ lon: -3, lat: 53.4, height: 0 }, { lon: -3, lat: 53.4 + 1000 / 111195.08, height: 1000 });
  near(r.heading, 0, 1e-6);
  near(r.pitch, 45, 0.01);
  near(r.distance, Math.SQRT2 * 1000, 1);
  near(lookAt({ lon: 0, lat: 0, height: 0 }, { lon: -0.01, lat: 0, height: 0 }).heading, 270, 1e-6);
});

test('wind from the west carries things east', () => {
  const [u, v] = windDrift(36, 270);
  near(u, 10, 1e-9);
  near(v, 0, 1e-9);
  const [u2, v2] = windDrift(18, 0); // from the north: south
  near(u2, 0, 1e-9);
  near(v2, -5, 1e-9);
});

// ---- drone formations ----

const unitAt = (f, i) => [f.pos[3 * i], f.pos[3 * i + 1], f.pos[3 * i + 2]];
const lit = (f) => f.on.reduce((a, b) => a + b, 0);
const zc = SHOW.base + SHOW.height / 2;

test('every formation gives exactly n drones, lit ones inside the picture', () => {
  for (const name of SEQUENCE) {
    for (const n of [200, 300, 400, 800]) {
      const f = FORMATIONS[name](n);
      assert.equal(f.pos.length, 3 * n, name);
      assert.equal(f.on.length, n, name);
      assert.ok(f.pos.every(Number.isFinite), name);
      if (name === 'pad') continue;
      assert.equal(f.part.length, n, name);
      for (let i = 0; i < n; i++) {
        const [u, w, z] = unitAt(f, i);
        if (!f.on[i]) {
          assert.ok(w < 0 && z > SHOW.base + SHOW.height, `${name}: parked drones wait dark behind the picture`);
          continue;
        }
        assert.ok(Math.abs(u) <= SHOW.width / 2 + 1, `${name} n=${n}: u ${u}`);
        assert.ok(z >= SHOW.base - 1 && z <= SHOW.base + SHOW.height + 1, `${name} n=${n}: z ${z}`);
      }
    }
  }
});

test('the show is about Liverpool: bird, Three Graces, ferry, the University and the VEC', () => {
  assert.deepEqual(SEQUENCE, ['pad', 'word', 'graces', 'liverbird', 'ferry', 'victoria', 'university', 'vec', 'vectext', 'finale']);
  // every letter the show spells is in the font
  for (const text of ['LIVERPOOL', 'UNIVERSITY OF LIVERPOOL', 'VIRTUAL ENGINEERING CENTRE', 'VEC']) for (const ch of text.replace(/ /g, '')) assert.ok(FONT[ch], ch);
});

test('LIVERPOOL in the 5 x 7 font has 129 lit pixels', () => {
  assert.equal(textPixels('LIVERPOOL').length, 129);
  assert.deepEqual(textPixels('L').slice(-5), [[0, 6], [1, 6], [2, 6], [3, 6], [4, 6]]);
  assert.equal(textPixels('A B').length, textPixels('AB').length); // a space lights nothing
});

test('lettering is never thinned: words light every pixel, bold when there are drones to spare', () => {
  const w = word(300);
  assert.equal(lit(w), 129);
  for (let i = 129; i < 300; i++) assert.equal(w.on[i], 0);
  assert.equal(lit(word(600)), 4 * 129); // bold: 2 x 2 drones a pixel
  assert.equal(lit(university(300)), NEEDS.university);
  assert.equal(NEEDS.university, 298);
  assert.equal(lit(vectext(400)), NEEDS.vectext);
  assert.equal(NEEDS.vectext, 373);
  // VEC: the letters stay whole and the cube takes the rest
  const v = vec(300);
  const letters = Array.from(v.part).filter((p, i) => v.on[i] && p === 1).length;
  assert.equal(letters, textPixels('VEC').length);
  assert.equal(lit(v), 300);
});

test('with too few drones, pictures with too much lettering are left out', () => {
  assert.deepEqual(sequenceFor(800), SEQUENCE);
  assert.deepEqual(sequenceFor(400), SEQUENCE);
  assert.ok(sequenceFor(300).includes('university') && !sequenceFor(300).includes('vectext'));
  assert.ok(!sequenceFor(250).includes('university'));
  assert.equal(sequenceFor(100)[0], 'pad');
  assert.ok(!sequenceFor(100).includes('word'));
});

test('compose: kept pieces stay whole and the rest share what is left', () => {
  const dots = Array.from({ length: 30 }, (_, i) => [i - 15, 0]);
  const line = [[-60, -30], [60, -30]];
  const f = compose(50, [{ dots, part: 1, keep: true }, { line, closed: false, part: 2 }]);
  const parts = Array.from(f.part).filter((p, i) => f.on[i]);
  assert.equal(parts.filter((p) => p === 1).length, 30);
  assert.equal(parts.filter((p) => p === 2).length, 20);
  assert.deepEqual(share([1, 1, 2], 7), [2, 2, 3]);
});

test('fillPolygon puts about the asked number of points inside, off the edge', () => {
  const sq = [[-10, -10], [10, -10], [10, 10], [-10, 10]];
  const pts = fillPolygon(sq, 40);
  assert.equal(pts.length, 40);
  for (const [x, y] of pts) assert.ok(inside(sq, x, y) && Math.abs(x) < 10 && Math.abs(y) < 10);
});

test('the Liver Bird flaps its wings about the shoulders; the body stays still', () => {
  const f = liverbird(400);
  const out = new Float32Array(f.pos.length);
  ANIMATIONS.liverbird(f, 0, out);
  for (let i = 0; i < out.length; i++) near(out[i], f.pos[i], 1e-4); // starts from the formation
  assert.ok(Math.abs(flapAngle(0.8)) > 0.1); // a quarter beat in: wings at their highest
  ANIMATIONS.liverbird(f, 0.8, out);
  let wing = 0;
  for (let i = 0; i < 400; i++) {
    if (!f.on[i]) continue;
    const moved = Math.hypot(out[3 * i] - f.pos[3 * i], out[3 * i + 2] - f.pos[3 * i + 2]);
    if (f.part[i] === 1 || f.part[i] === 2) wing += moved > 0.5;
    else near(moved, 0, 1e-6);
    assert.equal(out[3 * i + 1], f.pos[3 * i + 1]); // flaps in the picture plane
  }
  assert.ok(wing > 50, `${wing} wing drones moved`);
});

test('the VEC cube turns about its own upright axis; the letters stay still', () => {
  const f = vec(400);
  const out = new Float32Array(f.pos.length);
  ANIMATIONS.vec(f, 0, out);
  for (let i = 0; i < out.length; i++) near(out[i], f.pos[i], 1e-3);
  ANIMATIONS.vec(f, 3, out);
  const centre = [CUBE.cx * (SHOW.height / 100), 0, zc + CUBE.cy * (SHOW.height / 100)];
  const r = (p, i) => Math.hypot(p[3 * i] - centre[0], p[3 * i + 1] - centre[1], p[3 * i + 2] - centre[2]);
  let turned = 0;
  for (let i = 0; i < 400; i++) {
    if (!f.on[i]) continue;
    if (f.part[i] === 0) {
      near(r(out, i), r(f.pos, i), 1e-3); // a rigid turn
      turned += Math.hypot(out[3 * i] - f.pos[3 * i], out[3 * i + 1] - f.pos[3 * i + 1]) > 0.5;
    } else for (let a = 0; a < 3; a++) assert.equal(out[3 * i + a], f.pos[3 * i + a]);
  }
  assert.ok(turned > 100);
  // cubePoint keeps lengths
  const p = cubePoint(3, 4, 12, 0.7);
  near(Math.hypot(...p), 13, 1e-9);
});

test('every picture has a colour for each of its parts; parked drones are dark', () => {
  for (const name of SEQUENCE) {
    const f = FORMATIONS[name](400);
    const c = coloursOf(name, f);
    for (let i = 0; i < 400; i++) {
      const rgba = c.subarray(4 * i, 4 * i + 4);
      if (!f.on[i]) assert.equal(rgba[3], 0, name);
      else {
        assert.ok(rgba[3] > 0.5 && rgba.every((v) => v >= 0 && v <= 1), `${name} part ${f.part?.[i]}`);
        assert.ok(PALETTE[name][f.part?.[i] ?? 0], `${name} has a colour for part ${f.part?.[i]}`);
      }
    }
  }
  // the Victoria Building is red brick, the Liver Bird gold
  const [r, g, b] = PALETTE.victoria[0];
  assert.ok(r > 0.8 && g < 0.5 && b < 0.4);
  const [r2, g2, b2] = PALETTE.liverbird[0];
  assert.ok(r2 > 0.9 && g2 > 0.6 && b2 < 0.4);
});

test('words hold longer than pictures, and longer still with reduced motion', () => {
  assert.equal(holdFor('pad', false), 3);
  assert.ok(holdFor('vectext', false) > holdFor('graces', false));
  assert.ok(holdFor('graces', true) > holdFor('graces', false));
});

test('the pad lies flat on the water, 3 m apart', () => {
  const f = pad(200);
  for (let i = 0; i < 200; i++) assert.equal(f.pos[3 * i + 2], 2);
  near(Math.abs(f.pos[3] - f.pos[0]), 3, 1e-9);
});

test('samplePath spaces points evenly along a square', () => {
  const pts = samplePath([[0, 0], [4, 0], [4, 4], [0, 4]], 8);
  assert.deepEqual(pts, [[0, 0], [2, 0], [4, 0], [4, 2], [4, 4], [2, 4], [0, 4], [0, 2]]);
});

test('assign gives a permutation, and the identity for the same shape', () => {
  const N = 300;
  const a = graces(N).pos, b = liverbird(N).pos;
  const p = assign(a, b);
  assert.deepEqual([...p].sort((x, y) => x - y), Array.from({ length: N }, (_, i) => i));
  assert.deepEqual([...assign(a, a)], Array.from({ length: N }, (_, i) => i));
  // a shape moved bodily: every drone goes to its own point
  const moved = a.map((v, i) => (i % 3 === 0 ? v + 0.5 : v));
  assert.deepEqual([...assign(a, moved)], Array.from({ length: N }, (_, i) => i));
});

test('assign keeps paths short: bird to finale is far shorter than index order', () => {
  const N = 300;
  const a = liverbird(N).pos, b = finale(N).pos;
  const p = assign(a, b);
  let greedy = 0, plain = 0;
  for (let i = 0; i < N; i++) {
    greedy += Math.hypot(a[3 * i] - b[3 * p[i]], a[3 * i + 2] - b[3 * p[i] + 2]);
    const j = (i + N / 2) % N; // index order after rotating the target by half a turn
    plain += Math.hypot(a[3 * i] - b[3 * j], a[3 * i + 2] - b[3 * j + 2]);
  }
  assert.ok(greedy < plain / 2, `${greedy} vs ${plain}`);
});

// ---- where the show is and where to watch from ----

import { createDrones, DRONES_SITE, DRONES_VIEW, PALETTE, coloursOf, holdFor } from '../js/features/skyshow/drones.js';

test('the show is over the river off the Pier Head, and the view looks east at it across the water', () => {
  const liver = { lon: -2.9959, lat: 53.4058, height: DRONES_SITE.water };
  const site = { ...DRONES_SITE, height: DRONES_SITE.water };
  const toLiver = lookAt(site, liver);
  assert.ok(toLiver.distance > 150 && toLiver.distance < 400, `${toLiver.distance} m from the Royal Liver Building`);
  assert.ok(toLiver.heading > 45 && toLiver.heading < 135, 'the Liver Building is east of the show');
  assert.equal(DRONES_SITE.facing, 270); // the picture faces the river and the Wirral
  const v = lookAt(DRONES_VIEW.camera, DRONES_VIEW.target);
  assert.ok(v.heading > 60 && v.heading < 105, `view heading ${v.heading}`);
  assert.ok(v.distance > 400 && v.distance < 1200, `view distance ${v.distance}`);
  // the camera is west of the show, over the river (between the show and Seacombe)
  assert.ok(DRONES_VIEW.camera.lon < DRONES_SITE.lon - 0.006 && DRONES_VIEW.camera.lon > -3.016);
  // the picture's bottom edge is above the Liver Building's 98 m
  assert.ok(SHOW.base > 98);
});

// ---- drones: no frames while holding still (review fix) ----

/** Just enough of Cesium for createDrones, with no rendering. */
function fakeCtx() {
  class C3 { constructor(x = 0, y = 0, z = 0) { Object.assign(this, { x, y, z }); } static fromDegrees() { return new C3(); } }
  const Cesium = {
    Cartesian3: C3,
    Color: Object.assign(class { constructor() { Object.assign(this, { red: 1, green: 1, blue: 1, alpha: 1 }); } }, { WHITE: {} }),
    NearFarScalar: class {},
    BoundingSphere: class { constructor(center, radius) { Object.assign(this, { center, radius }); } },
    Transforms: { eastNorthUpToFixedFrame: () => ({}) },
    PointPrimitiveCollection: class { add(o) { return { ...o }; } },
  };
  let requests = 0;
  const ctx = { Cesium, scene: { primitives: { add() {}, remove() {} } }, render: { request: () => requests++ } };
  return { ctx, requests: () => requests };
}

test('drones: a still hold needs no frames and says when the next move starts', () => {
  const { ctx, requests } = fakeCtx();
  const d = createDrones(ctx, { count: 300 });
  const full = { reduced: false };
  // on the pad: a 3 s still hold
  assert.equal(d.update(0, full), false);
  near(d.wakeIn(), 3, 1e-9);
  assert.equal(d.update(1, full), false);
  near(d.wakeIn(), 2, 1e-9);
  // the hold ends (one long idle step in real time): the move starts and frames are needed
  assert.equal(d.update(2.5, full), true);
  assert.equal(d.wakeIn(), 0);
  assert.equal(d.status().phase, 'move');
  assert.equal(d.status().shape, 'word');
  assert.equal(d.update(0.1, full), true, 'moving drones need frames');
  // a still shape holds without frames; the flapping bird and turning cube keep asking for them
  d.jump('word');
  assert.equal(d.update(0.1, full), false);
  near(d.wakeIn(), holdFor('word', false) - 0.1, 1e-9);
  for (const name of ['liverbird', 'vec', 'finale']) {
    d.jump(name);
    assert.equal(d.update(0.1, full), true, name);
    assert.equal(d.wakeIn(), 0);
    assert.equal(d.update(0.1, { reduced: true }), false, `with reduced motion the ${name} holds still`);
  }
  assert.ok(requests() >= 2, 'jump() asks for a frame');
});

test('drones: the show runs through every picture and loops back to the first, not the pad', () => {
  const { ctx } = fakeCtx();
  const d = createDrones(ctx, { count: 400 });
  const seen = [];
  const full = { reduced: false };
  for (let k = 0; k < 4000 && seen.length < SEQUENCE.length + 1; k++) {
    d.update(0.1, full);
    const s = d.status();
    if (s.phase === 'hold' && seen[seen.length - 1] !== s.shape) seen.push(s.shape);
  }
  assert.deepEqual(seen, [...SEQUENCE, 'word']);
});
