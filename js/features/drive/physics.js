// The car's physics, ground following, walls, bridges and chase camera, worked
// out on the 5 m city surface model (js/core/terrain.js). No Cesium in here, so
// tests/drive.test.mjs can drive it with known answers.
//
// Frame: local metres east (x) and north (y) of the surface model's origin;
// z = ellipsoid height of the car's underside (m). Heading: radians clockwise
// from north, like Cesium's camera heading.
//
// What the model can and can't tell a car:
//   - building outlines are walls (OpenStreetMap outlines, 5 m cells);
//   - open ground and tree cells are driven over: the car takes the highest of
//     the ground and the photographed surface that it can climb onto, so it
//     rolls under trees but onto a bridge deck that the photography caught;
//   - water, and sudden drops of more than P.drop, are edges. The model has no
//     bridges over water (water cells hold the water level), so a gap that has
//     land at about the car's height on both sides within P.bridge metres along
//     the way the car is going is taken as a bridge and crossed on a straight
//     deck between the two sides. A wider gap (the Mersey, a dock) stops the car.
//   - ground that rises by more than P.step within a car's length is a wall.

import { KIND } from '../../core/terrain.js';

/** The models in assets/models/vehicles/ that can be driven, with their sizes (m, from the GLB bounds). */
export const VEHICLES = {
  hatch: { file: 'car-hatchback.glb', label: 'Hatchback', length: 4.05, width: 2.0, height: 1.4, wheelbase: 2.5, paint: '#b5121b' },
  saloon: { file: 'car-saloon.glb', label: 'Saloon', length: 4.66, width: 2.0, height: 1.3, wheelbase: 2.8, paint: '#1f4e9c' },
  suv: { file: 'car-suv.glb', label: 'SUV', length: 4.6, width: 2.3, height: 1.67, wheelbase: 2.8, paint: '#4a5a52' },
  cab: { file: 'taxi-black-cab.glb', label: 'Black cab', length: 4.72, width: 1.9, height: 1.92, wheelbase: 2.9, paint: '#121417' },
  police: { file: 'police-car.glb', label: 'Police car', length: 4.66, width: 2.0, height: 1.42, wheelbase: 2.8, paint: '#f2f2f2' },
  van: { file: 'van.glb', label: 'Van', length: 5.73, width: 2.02, height: 2.5, wheelbase: 3.4, paint: '#e6e6e6', accel: 3 },
};

/** Handling, in metres and seconds. Arcade numbers, chosen to feel right rather than match a real car. */
export const PHYSICS = {
  accel: 4, // m/s² from rest at full throttle (falls to 0 at maxSpeed)
  brake: 9, // m/s²
  handbrake: 6, // m/s²
  maxSpeed: 31.3, // m/s (70 mph)
  reverseMax: 7, // m/s
  roll: 0.25, // rolling resistance, m/s²
  drag: 0.0012, // air drag: drag * v² m/s²
  maxSteer: 0.55, // front wheel angle at full lock, rad
  steerFalloff: 9, // m/s: the lock halves at this speed, so it's steady when fast
  steerRate: 4, // how fast the wheel turns, full lock per 1/4 s
  gravity: 9.81,
  step: 1.5, // m: highest rise the car climbs onto (kerbs, ramps, a bridge deck)
  drop: 2.5, // m: a fall bigger than this is an edge
  bridge: 70, // m: widest gap taken as a bridge
  bridgeScan: 2.5, // m between samples when looking for the far side
};

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** A fresh car state. */
export function makeCar(x, y, z, heading = 0) {
  return { x, y, z, vz: 0, heading, speed: 0, steer: 0, pitch: 0, roll: 0, hit: false, bridge: false, water: false, airborne: false };
}

/**
 * Speed and heading after dt seconds (no ground or walls). Mutates and returns `car`.
 * input: { throttle: -1..1 (negative = brake, then reverse), steer: -1..1 (positive = right), handbrake: bool }
 */
export function stepCar(car, input, dt, P = PHYSICS, V = VEHICLES.hatch) {
  const accel = V.accel ?? P.accel;
  const th = clamp(input.throttle || 0, -1, 1);
  let v = car.speed;
  let a = 0;
  let stops = false; // braking may bring the car to rest but not reverse it
  if (th > 0) {
    if (v < 0) (a = P.brake * th), (stops = true);
    else a = accel * th * Math.max(0, 1 - v / P.maxSpeed);
  } else if (th < 0) {
    if (v > 0) (a = P.brake * th), (stops = true);
    else a = accel * 0.7 * th * Math.max(0, 1 + v / P.reverseMax);
  }
  if (input.handbrake && Math.abs(v) > 0) (a += -Math.sign(v) * P.handbrake), (stops = true);
  const resist = Math.sign(v) * (P.roll + P.drag * v * v);
  const v1 = v + (a - resist) * dt;
  // Resistance and brakes slow the car to rest; they never push it backwards.
  if ((stops || th === 0) && v !== 0 && Math.sign(v1) !== Math.sign(v)) v = 0;
  else if (th === 0 && Math.abs(v1) < 0.05) v = 0;
  else v = v1;
  car.speed = v;

  // Steering: the wheel turns at steerRate, and the lock shrinks with speed.
  const want = clamp(input.steer || 0, -1, 1);
  const ds = P.steerRate * dt;
  car.steer += clamp(want - car.steer, -ds, ds);
  const angle = (car.steer * P.maxSteer) / (1 + Math.abs(v) / P.steerFalloff);
  car.heading = wrap(car.heading + (v / V.wheelbase) * Math.tan(angle) * dt);
  return car;
}

const TAU = Math.PI * 2;
/** Angle into [0, 2π). */
export const wrap = (h) => ((h % TAU) + TAU) % TAU;

/**
 * What the car would stand on at (x, y) if its underside is at z.
 * -> { h } | { wall: true } | { h, drop: true, water? }
 */
export function support(t, x, y, z, P = PHYSICS) {
  const k = t.kindXY(x, y);
  if (k === KIND.NONE) return { wall: true };
  const g = t.groundXY(x, y);
  if (!Number.isFinite(g)) return { wall: true };
  if (k === KIND.WATER) return { h: g, drop: true, water: true };
  const s = g + (t.aboveXY(x, y) || 0);
  if (k === KIND.BUILDING) return s <= z + P.step ? { h: s } : { wall: true };
  // Open ground or trees: the photographed surface if the car can get onto it
  // (a road, a kerb, a bridge deck), else the ground under it (under trees).
  const h = s <= z + P.step ? s : g;
  if (h > z + P.step) return { wall: true };
  if (h < z - P.drop) return { h, drop: true };
  return { h };
}

/**
 * If (x, y) is over a gap, the height of a straight deck across it along
 * direction (dx, dy): land at about height z must lie within P.bridge metres
 * across, counting both ways. NaN when there is no such land (a real edge).
 */
export function bridgeDeck(t, x, y, z, dx, dy, P = PHYSICS) {
  const far = (sign) => {
    for (let d = P.bridgeScan; d <= P.bridge; d += P.bridgeScan) {
      const s = support(t, x + dx * d * sign, y + dy * d * sign, z, P);
      if (s.wall) return null;
      if (!s.drop) return { d, h: s.h };
    }
    return null;
  };
  const ahead = far(1);
  if (!ahead) return NaN;
  const behind = far(-1);
  if (!behind || ahead.d + behind.d > P.bridge + P.bridgeScan) return NaN;
  return behind.h + ((ahead.h - behind.h) * behind.d) / (ahead.d + behind.d);
}

/** Corners and centre of the car's footprint at (x, y, heading), slightly inset so it can squeeze down narrow streets. */
export function footprint(x, y, heading, V) {
  const fx = Math.sin(heading), fy = Math.cos(heading); // forward
  const rx = fy, ry = -fx; // right
  const l = V.length / 2 - 0.25, w = V.width / 2 - 0.2;
  return [
    [x + fx * l - rx * w, y + fy * l - ry * w], // front left
    [x + fx * l + rx * w, y + fy * l + ry * w], // front right
    [x - fx * l - rx * w, y - fy * l - ry * w], // rear left
    [x - fx * l + rx * w, y - fy * l + ry * w], // rear right
    [x, y],
  ];
}

/**
 * Heights under the footprint at a pose, or null if any part is in a wall or
 * over an edge. `free`: the car is already over a gap with no bridge (falling),
 * so only walls stop it.
 */
function poseHeights(t, x, y, heading, z, V, P, free) {
  const pts = footprint(x, y, heading, V);
  const dir = [Math.sin(heading), Math.cos(heading)];
  const hs = [];
  let bridge = false, water = false;
  for (const [px, py] of pts) {
    const s = support(t, px, py, z, P);
    if (s.wall) return null;
    if (s.drop) {
      const deck = bridgeDeck(t, px, py, z, dir[0], dir[1], P);
      if (Number.isFinite(deck)) {
        hs.push(deck);
        bridge = true;
        continue;
      }
      if (!free) return null;
      water ||= !!s.water;
    }
    hs.push(s.h);
  }
  return { hs, bridge, water };
}

const median = (a) => {
  const s = [...a].sort((p, q) => p - q);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * One physics step with the city: speed and steering, then walls (sliding
 * along them), then ground following and gravity. Mutates and returns `car`.
 */
export function moveCar(car, input, dt, t, V = VEHICLES.hatch, P = PHYSICS) {
  const x0 = car.x, y0 = car.y, h0 = car.heading;
  stepCar(car, input, dt, P, V);
  const h1 = car.heading;
  const x1 = x0 + Math.sin(h1) * car.speed * dt;
  const y1 = y0 + Math.cos(h1) * car.speed * dt;

  // Over a gap already (fell, or put there)? Then only walls stop it.
  const here = poseHeights(t, x0, y0, h0, car.z, V, P, false);
  const free = !here;
  const tries = [
    [x1, y1, h1],
    [x1, y0, h1], // slide along a wall running north-south
    [x0, y1, h1], // ... or east-west
    [x0, y0, h1],
    [x0, y0, h0],
  ];
  let got = null, i = 0;
  for (; i < tries.length; i++) {
    got = poseHeights(t, tries[i][0], tries[i][1], tries[i][2], car.z, V, P, free);
    if (got) break;
  }
  car.hit = i > 0;
  if (!got) {
    // Boxed in (only when spawned somewhere odd): stay put.
    car.speed = 0;
    car.heading = h0;
    return car;
  }
  [car.x, car.y, car.heading] = tries[i];
  if (i === 1 || i === 2) car.speed *= Math.max(0, 1 - 0.6 * dt); // scraping along a wall
  else if (i >= 3) car.speed = Math.abs(car.speed) > 3 ? -0.25 * car.speed : 0; // hit head on: a small bounce

  // Ground following: climb at once, fall under gravity.
  const { hs } = got;
  const target = median(hs);
  if (target >= car.z) {
    car.z = target;
    car.vz = 0;
    car.airborne = false;
  } else {
    car.vz -= P.gravity * dt;
    car.z += car.vz * dt;
    if (car.z <= target) {
      car.z = target;
      car.vz = 0;
    }
    car.airborne = car.z > target + 0.05;
  }
  // Below an open surface by more than a step (nothing stands on open cells
  // that a car could be under): it went down to the ground model where the
  // road is really on an embankment. Put it back on the road.
  if (t.kindXY(car.x, car.y) === KIND.OPEN) {
    const top = t.surfaceXY(car.x, car.y);
    if (top - car.z > P.step + 0.2 && top - car.z < 5) {
      car.z = top;
      car.vz = 0;
      car.airborne = false;
    }
  }
  car.bridge = got.bridge;
  car.water = got.water && !car.airborne;
  // Lean with the ground, ignoring single bumps (a parked car under one wheel).
  const c = hs.map((h) => clamp(h, target - 0.6, target + 0.6));
  const along = V.length - 0.5, across = V.width - 0.4;
  car.pitch = Math.atan2((c[0] + c[1] - c[2] - c[3]) / 2, along);
  car.roll = Math.atan2((c[0] + c[2] - c[1] - c[3]) / 2, across);
  return car;
}

/** Is a car of size V able to stand at (x, y, heading)? -> its height, or NaN. */
export function standAt(t, x, y, heading, V = VEHICLES.hatch, P = PHYSICS) {
  // Open ground only: under trees the road may be on an embankment the 25 m
  // ground model doesn't have, and the car would start inside it.
  if (t.kindXY(x, y) !== KIND.OPEN) return NaN;
  const z = t.groundXY(x, y) + (t.aboveXY(x, y) || 0);
  const got = poseHeights(t, x, y, heading, z, V, P, false);
  return got && !got.bridge ? median(got.hs) : NaN;
}

/**
 * Nearest point on a set of polylines ([[x, y], ...] in the local frame).
 * -> [{ x, y, heading, dist, line, seg }] sorted by distance, one per line, at most `max`.
 */
export function nearestOnLines(lines, x, y, max = 20) {
  const out = [];
  lines.forEach((pts, line) => {
    let best = null;
    for (let s = 1; s < pts.length; s++) {
      const [ax, ay] = pts[s - 1], [bx, by] = pts[s];
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const u = l2 ? clamp(((x - ax) * dx + (y - ay) * dy) / l2, 0, 1) : 0;
      const px = ax + dx * u, py = ay + dy * u;
      const dist = Math.hypot(x - px, y - py);
      if (!best || dist < best.dist) best = { x: px, y: py, heading: wrap(Math.atan2(dx, dy)), dist, line, seg: s };
    }
    if (best) out.push(best);
  });
  return out.sort((a, b) => a.dist - b.dist).slice(0, max);
}

/**
 * Where the chase camera should be. `cam` carries the smoothed heading between
 * frames ({ heading }); returns { x, y, z, heading, pitch }. The camera sits
 * `back` m behind and `up` m above the car, swings round after it, and is
 * pulled in when a building is between it and the car.
 */
export function chaseCamera(car, cam, dt, t, { back = 9, up = 3.2, lag = 4 } = {}) {
  // Follow the way the car points; reversing doesn't spin the camera round.
  let d = car.heading - cam.heading;
  d = ((d + Math.PI) % TAU + TAU) % TAU - Math.PI;
  cam.heading = wrap(cam.heading + d * (1 - Math.exp(-lag * dt)));
  const fx = Math.sin(cam.heading), fy = Math.cos(cam.heading);
  const px = car.x, py = car.y, pz = car.z + 1.6; // what it looks at
  const N = 12;
  /** How far back the camera can go at height `u` before a building is in the way. */
  const clear = (u) => {
    for (let i = 1; i <= N; i++) {
      const f = i / N;
      const sx = px - fx * back * f, sy = py - fy * back * f, sz = pz + (u - 1.6) * f;
      if (t.kindXY(sx, sy) === KIND.BUILDING && t.surfaceXY(sx, sy) > sz - 0.5) return (back * (i - 1)) / N;
    }
    return back;
  };
  // Blocked: first try looking over the wall from higher up, then come closer.
  let dist = 0, u = up;
  for (const extra of [0, 4, 9, 16]) {
    const d = clear(up + extra);
    if (d > dist) (dist = d), (u = up + extra);
    if (d >= back) break;
  }
  dist = Math.max(1.5, dist);
  // Rise at once (or it would be inside the wall), come down gently.
  cam.up = cam.up === undefined || u > cam.up ? u : cam.up + (u - cam.up) * (1 - Math.exp(-2 * dt));
  const x = px - fx * dist, y = py - fy * dist;
  let z = pz + (cam.up - 1.6) * (dist / back);
  const g = t.groundXY(x, y);
  if (Number.isFinite(g)) z = Math.max(z, g + 1);
  const pitch = Math.atan2(pz - 0.6 - z, Math.max(dist, 0.1));
  return { x, y, z, heading: cam.heading, pitch };
}
