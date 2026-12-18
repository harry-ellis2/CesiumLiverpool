// Drive: the car's physics, walls, bridges, ground following and chase camera,
// on small made-up cities with known answers (js/features/drive/physics.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { KIND } from '../js/core/terrain.js';
import { PHYSICS, VEHICLES, makeCar, stepCar, moveCar, support, bridgeDeck, footprint, standAt, nearestOnLines, chaseCamera, wrap } from '../js/features/drive/physics.js';

const NO_DRAG = { ...PHYSICS, roll: 0, drag: 0 };
const CAR = VEHICLES.hatch;
const EAST = Math.PI / 2;

/** A made-up city: functions of local (x, y). */
function city({ ground = () => 50, above = () => 0, kind = () => KIND.OPEN } = {}) {
  return { groundXY: ground, aboveXY: above, kindXY: kind, surfaceXY: (x, y) => ground(x, y) + above(x, y) };
}
const flat = city();

/** Drive for `secs` with a fixed input; returns the samples seen along the way. */
function drive(car, input, secs, t = flat, dt = 1 / 60, V = CAR, P = PHYSICS) {
  const seen = { hit: false, bridge: false, water: false, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
  for (let i = 0; i < Math.round(secs / dt); i++) {
    moveCar(car, input, dt, t, V, P);
    seen.hit ||= car.hit;
    seen.bridge ||= car.bridge;
    seen.water ||= car.water;
    seen.maxX = Math.max(seen.maxX, car.x);
    seen.minZ = Math.min(seen.minZ, car.z);
    seen.maxZ = Math.max(seen.maxZ, car.z);
  }
  return seen;
}

test('full throttle from rest follows v = Vmax (1 - e^(-a t / Vmax))', () => {
  const car = makeCar(0, 0, 50);
  const dt = 0.001;
  for (let i = 0; i < 2000; i++) stepCar(car, { throttle: 1 }, dt, NO_DRAG);
  const expected = NO_DRAG.maxSpeed * (1 - Math.exp((-NO_DRAG.accel * 2) / NO_DRAG.maxSpeed)); // 7.06 m/s
  assert.ok(Math.abs(car.speed - expected) < 0.01, `${car.speed} vs ${expected}`);
});

test('braking from 20 m/s stops in v² / 2b = 22.2 m and does not roll back while braking', () => {
  const car = makeCar(0, 0, 50);
  car.speed = 20;
  const dt = 0.0005;
  let dist = 0;
  while (car.speed > 0) {
    stepCar(car, { throttle: -1 }, dt, NO_DRAG);
    dist += car.speed * dt;
  }
  assert.equal(car.speed, 0);
  assert.ok(Math.abs(dist - 400 / (2 * NO_DRAG.brake)) < 0.05, `${dist}`);
});

test('holding brake once stopped reverses, up to the reverse limit', () => {
  const car = makeCar(0, 0, 50);
  for (let i = 0; i < 60 * 30; i++) stepCar(car, { throttle: -1 }, 1 / 60);
  assert.ok(car.speed < -6 && car.speed >= -PHYSICS.reverseMax, `${car.speed}`);
});

test('coasting: rolling resistance brings the car to rest and leaves it there', () => {
  const car = makeCar(0, 0, 50);
  car.speed = 1;
  const P = { ...PHYSICS, drag: 0 }; // 0.25 m/s²: stops after 4 s
  for (let i = 0; i < 60 * 3.7; i++) stepCar(car, {}, 1 / 60, P);
  assert.ok(car.speed > 0 && car.speed < 0.1, `${car.speed}`);
  for (let i = 0; i < 60; i++) stepCar(car, {}, 1 / 60, P);
  assert.equal(car.speed, 0);
});

test('turning: yaw rate = v / wheelbase × tan(steer angle)', () => {
  const car = makeCar(0, 0, 50);
  car.speed = 10;
  car.steer = 1;
  const P = { ...NO_DRAG, maxSteer: 0.5, steerFalloff: Infinity };
  const dt = 0.001;
  for (let i = 0; i < 500; i++) stepCar(car, { steer: 1 }, dt, P, { ...CAR, wheelbase: 2.5 });
  const expected = (10 / 2.5) * Math.tan(0.5) * 0.5; // 1.093 rad, clockwise (to the right)
  assert.ok(Math.abs(car.heading - expected) < 1e-6, `${car.heading} vs ${expected}`);
  assert.equal(car.speed, 10);
});

test('a car pointing east moves east; heading is clockwise from north', () => {
  const car = makeCar(0, 0, 50, EAST);
  car.speed = 10;
  moveCar(car, {}, 0.1, flat, CAR, NO_DRAG);
  assert.ok(Math.abs(car.x - 1) < 1e-9 && Math.abs(car.y) < 1e-9);
  assert.equal(wrap(-Math.PI / 2), (3 * Math.PI) / 2);
});

test('footprint corners are where they should be', () => {
  const [fl, fr, rl, rr, c] = footprint(0, 0, 0, { length: 4.5, width: 2.4 }); // facing north
  assert.deepEqual(c, [0, 0]);
  const near = (p, q) => assert.ok(Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-9, `${p} vs ${q}`);
  near(fl, [-1, 2]);
  near(fr, [1, 2]);
  near(rl, [-1, -2]);
  near(rr, [1, -2]);
});

const wallAt = (x0) => city({ kind: (x) => (x > x0 ? KIND.BUILDING : KIND.OPEN), above: (x) => (x > x0 ? 12 : 0) });

test('a building stops the car before its front reaches the wall', () => {
  const car = makeCar(0, 0, 50, EAST);
  const seen = drive(car, { throttle: 1 }, 10, wallAt(20));
  assert.ok(seen.hit);
  assert.ok(seen.maxX < 20 - (CAR.length / 2 - 0.25) + 1e-9, `got to ${seen.maxX}`);
  assert.ok(seen.maxX > 16, `stopped early at ${seen.maxX}`);
});

test('hitting a wall at an angle slides along it', () => {
  const car = makeCar(0, 0, 50, Math.PI / 4); // north-east, towards a wall running north-south
  drive(car, { throttle: 1 }, 6, wallAt(20));
  assert.ok(car.x < 20, `${car.x}`);
  assert.ok(car.y > 25, `slid to y = ${car.y}`);
});

test('kerbs and gentle steps are climbed; ground that rises 3 m at once is a wall', () => {
  const kerb = city({ above: (x) => (x > 5 ? 0.15 : 0) });
  const car = makeCar(0, 0, 50, EAST);
  drive(car, { throttle: 0.5 }, 4, kerb);
  assert.ok(car.x > 10 && Math.abs(car.z - 50.15) < 1e-9, `${car.x}, ${car.z}`);

  const cliff = city({ ground: (x) => (x > 10 ? 53 : 50) });
  const car2 = makeCar(0, 0, 50, EAST);
  const seen = drive(car2, { throttle: 1 }, 6, cliff);
  assert.ok(seen.hit && seen.maxX < 10, `${seen.maxX}`);
  assert.equal(seen.maxZ, 50);
});

test('the car drives under trees, but onto a bridge deck the photography caught', () => {
  const trees = city({ kind: (x) => (x > 10 && x < 30 ? KIND.CANOPY : KIND.OPEN), above: (x) => (x > 10 && x < 30 ? 8 : 0) });
  const car = makeCar(0, 0, 50, EAST);
  const seen = drive(car, { throttle: 0.6 }, 8, trees);
  assert.ok(car.x > 35, `${car.x}`);
  assert.equal(seen.maxZ, 50);

  // A road bridge over a railway cutting: the ground drops 8 m, the deck stays at road level.
  const cutting = city({
    ground: (x) => (x > 20 && x < 40 ? 42 : 50),
    kind: (x) => (x > 20 && x < 40 ? KIND.CANOPY : KIND.OPEN),
    above: (x) => (x > 20 && x < 40 ? 8 : 0),
  });
  const car2 = makeCar(0, 0, 50, EAST);
  const seen2 = drive(car2, { throttle: 0.6 }, 8, cutting);
  assert.ok(car2.x > 45, `${car2.x}`);
  assert.equal(seen2.minZ, 50);
});

test('bridges over water: a 30 m gap is crossed on a level deck; the open river stops the car', () => {
  const dock = city({ ground: (x) => (x > 20 && x < 50 ? 44 : 50), kind: (x) => (x > 20 && x < 50 ? KIND.WATER : KIND.OPEN) });
  const car = makeCar(0, 0, 50, EAST);
  const seen = drive(car, { throttle: 0.6 }, 10, dock);
  assert.ok(car.x > 60, `${car.x}`);
  assert.ok(seen.bridge && !seen.water && !seen.hit);
  assert.ok(seen.minZ > 49.99, `${seen.minZ}`);

  const river = city({ ground: (x) => (x > 20 ? 44 : 50), kind: (x) => (x > 20 ? KIND.WATER : KIND.OPEN) });
  const car2 = makeCar(0, 0, 50, EAST);
  const seen2 = drive(car2, { throttle: 1 }, 10, river);
  assert.ok(seen2.hit && !seen2.water && seen2.maxX < 20, `${seen2.maxX}`);
  assert.equal(seen2.minZ, 50);
});

test('a deck between banks at different heights slopes between them', () => {
  const t = city({ ground: (x) => (x < 0 ? 50 : x > 40 ? 51 : 40), kind: (x) => (x >= 0 && x <= 40 ? KIND.WATER : KIND.OPEN) });
  const h = bridgeDeck(t, 20, 0, 50, 1, 0);
  // the scan steps 2.5 m: land behind at 2.5 m short of -2.5... first land found 22.5 m behind and 22.5 m ahead
  assert.ok(Math.abs(h - 50.5) < 1e-9, `${h}`);
  assert.ok(Number.isNaN(bridgeDeck(t, 20, 0, 50, 0, 1)), 'no land north or south: no bridge');
});

test('a car put over open water falls under gravity and ends up in it', () => {
  const sea = city({ ground: () => 45, kind: () => KIND.WATER });
  const car = makeCar(0, 0, 50);
  const dt = 0.001;
  for (let i = 0; i < 500; i++) moveCar(car, {}, dt, sea);
  assert.ok(Math.abs(car.z - (50 - 0.5 * 9.81 * 0.25)) < 0.01, `${car.z}`);
  for (let i = 0; i < 2000; i++) moveCar(car, {}, dt, sea);
  assert.equal(car.z, 45);
  assert.ok(car.water);
});

test('support: walls, drops and what the car stands on', () => {
  const t = city({
    ground: () => 50,
    above: (x) => [0, 0.5, 12, 3, 0][x],
    kind: (x) => [KIND.OPEN, KIND.OPEN, KIND.BUILDING, KIND.CANOPY, KIND.NONE][x],
  });
  assert.deepEqual(support(t, 0, 0, 50), { h: 50 });
  assert.deepEqual(support(t, 1, 0, 50), { h: 50.5 });
  assert.deepEqual(support(t, 2, 0, 50), { wall: true });
  assert.deepEqual(support(t, 3, 0, 50), { h: 50 }, 'under a 3 m tree');
  assert.deepEqual(support(t, 3, 0, 52), { h: 53 }, 'onto a deck at its own height');
  assert.deepEqual(support(t, 4, 0, 50), { wall: true }, 'outside the model');
});

test('standAt finds the road height, and refuses buildings and water', () => {
  assert.equal(standAt(flat, 0, 0, 0), 50);
  assert.ok(Number.isNaN(standAt(wallAt(0), 5, 0, 0)));
  assert.ok(Number.isNaN(standAt(city({ kind: () => KIND.WATER }), 0, 0, 0)));
});

test('nearestOnLines: closest point, distance and the road direction', () => {
  const lines = [
    [[-10, 0], [10, 0]], // east-west
    [[100, -50], [100, 50]], // far away
  ];
  const [a, b] = nearestOnLines(lines, 3, 4);
  assert.deepEqual([a.x, a.y, a.dist, a.line], [3, 0, 4, 0]);
  assert.ok(Math.abs(a.heading - EAST) < 1e-12);
  assert.equal(b.line, 1);
  assert.equal(b.dist, 97);
  assert.equal(nearestOnLines(lines, 20, 0)[0].x, 10, 'clamped to the end');
});

test('chase camera: behind and above the car, pulled in when a building is in the way', () => {
  const car = makeCar(0, 0, 50, 0);
  const cam = chaseCamera(car, { heading: 0 }, 1 / 60, flat);
  assert.ok(Math.abs(cam.x) < 1e-9 && Math.abs(cam.y + 9) < 1e-9 && Math.abs(cam.z - 53.2) < 1e-9);
  assert.ok(Math.abs(cam.pitch - Math.atan2(-2.2, 9)) < 1e-9);

  const block = city({ kind: (x, y) => (y < -4 && y > -7 ? KIND.BUILDING : KIND.OPEN), above: (x, y) => (y < -4 && y > -7 ? 20 : 0) });
  const cam2 = chaseCamera(car, { heading: 0 }, 1 / 60, block);
  assert.ok(cam2.y > -4.5 && cam2.y < -1, `${cam2.y}`);

  // A low wall behind: the camera looks over it from higher up instead of coming closer.
  const wall = city({ kind: (x, y) => (y < -4 && y > -6 ? KIND.BUILDING : KIND.OPEN), above: (x, y) => (y < -4 && y > -6 ? 5 : 0) });
  const cam3 = chaseCamera(car, { heading: 0 }, 1 / 60, wall);
  assert.ok(Math.abs(cam3.y + 9) < 1e-9 && cam3.z > 56, `${cam3.y}, ${cam3.z}`);

  // It swings round after the car rather than snapping.
  const state = { heading: 0 };
  car.heading = EAST;
  chaseCamera(car, state, 0.1, flat, { lag: 4 });
  assert.ok(Math.abs(state.heading - EAST * (1 - Math.exp(-0.4))) < 1e-9);
});
