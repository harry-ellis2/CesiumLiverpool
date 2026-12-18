// Sky show maths with no Cesium in it, so it can be tested in Node:
// firework star motion and shell launch speeds, the flash-rate limit, how
// dark the sky is, and small geographic helpers.
//
// Star motion uses gravity plus air drag proportional to speed, solved
// exactly, so a star's position at any time follows from where and how fast
// it started. That makes trails cheap (the same formula a moment earlier) and
// the result doesn't depend on the frame rate.

export const G = 9.81; // m/s²

/**
 * Position at time t (s) of a particle that started at p0 with velocity v0
 * (both [x, y, z], z up), under gravity g and linear drag k (1/s):
 *   dv/dt = (0, 0, -g) - k v
 * Writes into `out` and returns it.
 */
export function positionAt(out, p0, v0, k, t, g = G) {
  if (k < 1e-6) {
    out[0] = p0[0] + v0[0] * t;
    out[1] = p0[1] + v0[1] * t;
    out[2] = p0[2] + v0[2] * t - 0.5 * g * t * t;
    return out;
  }
  const f = (1 - Math.exp(-k * t)) / k; // how far the starting velocity carries, per m/s
  out[0] = p0[0] + v0[0] * f;
  out[1] = p0[1] + v0[1] * f;
  // terminal velocity -g/k plus the part of the start velocity that decays away
  out[2] = p0[2] + (v0[2] + g / k) * f - (g / k) * t;
  return out;
}

/** Time (s) for something thrown straight up at v0 (m/s) to stop rising, with drag k. */
export function timeToApex(v0, k, g = G) {
  return k < 1e-6 ? v0 / g : Math.log(1 + (k * v0) / g) / k;
}

/** Height (m) it then reaches: (v0 - g t) / k with drag, v0² / 2g without. */
export function apexHeight(v0, k, g = G) {
  return k < 1e-6 ? (v0 * v0) / (2 * g) : (v0 - g * timeToApex(v0, k, g)) / k;
}

/** Launch speed straight up that just reaches `height` m with drag k (bisection; apexHeight grows with v0). */
export function launchSpeed(height, k, g = G) {
  let lo = 0, hi = 50;
  while (apexHeight(hi, k, g) < height && hi < 1e5) hi *= 2;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (apexHeight(mid, k, g) < height) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Velocity at time t, same model as positionAt. */
export function velocityAt(out, v0, k, t, g = G) {
  const e = Math.exp(-k * t);
  out[0] = v0[0] * e;
  out[1] = v0[1] * e;
  out[2] = k < 1e-6 ? v0[2] - g * t : (v0[2] + g / k) * e - g / k;
  return out;
}

/** One step of dt for a particle { x, y, z, vx, vy, vz, k }, in place. Exact, so steps add up. */
export function stepParticle(p, dt, g = G) {
  const pos = positionAt([0, 0, 0], [p.x, p.y, p.z], [p.vx, p.vy, p.vz], p.k, dt, g);
  const vel = velocityAt([0, 0, 0], [p.vx, p.vy, p.vz], p.k, dt, g);
  p.x = pos[0];
  p.y = pos[1];
  p.z = pos[2];
  p.vx = vel[0];
  p.vy = vel[1];
  p.vz = vel[2];
  return p;
}

/**
 * Keeps bright flashes (firework bursts) to at most `max` in any `windowMs`
 * period. WCAG 2.3.1 allows no more than three flashes in any one second.
 * take(t) says whether a flash may happen at time t (ms) and, if so, counts it.
 */
export class FlashLimiter {
  constructor(max = 3, windowMs = 1000) {
    this.max = max;
    this.windowMs = windowMs;
    this.times = [];
  }
  /** Earliest time at or after t when a flash would be allowed. */
  next(t) {
    while (this.times.length && this.times[0] <= t - this.windowMs) this.times.shift();
    if (this.times.length < this.max) return t;
    return this.times[this.times.length - this.max] + this.windowMs;
  }
  take(t) {
    if (this.next(t) > t) return false;
    this.times.push(t);
    return true;
  }
  reset() {
    this.times.length = 0;
  }
}

/** Largest number of times in `times` (ms, sorted) that fall in any half-open window of windowMs. */
export function maxInWindow(times, windowMs = 1000) {
  let best = 0;
  for (let i = 0, j = 0; i < times.length; i++) {
    while (times[i] - times[j] >= windowMs) j++;
    best = Math.max(best, i - j + 1);
  }
  return best;
}

/** 0 in daylight to 1 in a fully dark sky, from the sun's elevation in degrees. */
export function darkness(sunElevationDeg) {
  if (!Number.isFinite(sunElevationDeg)) return 0;
  const t = Math.min(1, Math.max(0, (-2 - sunElevationDeg) / 10)); // -2° (sunset glow) to -12° (nautical dusk)
  return t * t * (3 - 2 * t);
}

/** Whether to use reduced motion: setting is 'auto' (follow the device), 'reduced' or 'full'. */
export function reducedMotion(setting, devicePrefersReduced) {
  return setting === 'reduced' || (setting !== 'full' && !!devicePrefersReduced);
}

/** Smooth 0..1 ease for drone moves (zero speed at both ends). */
export const ease = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/** Small seeded random number generator (mulberry32), so shows can be repeated in tests. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** n unit vectors spread evenly over a sphere (Fibonacci lattice), as a flat [x, y, z, ...] array. */
export function sphereDirections(n) {
  const out = new Float32Array(3 * n);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const z = n === 1 ? 1 : 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const a = golden * i;
    out[3 * i] = r * Math.cos(a);
    out[3 * i + 1] = r * Math.sin(a);
    out[3 * i + 2] = z;
  }
  return out;
}

/** n unit vectors round a circle, tipped `tilt` radians from horizontal about an axis at `azimuth`. */
export function ringDirections(n, tilt, azimuth) {
  const out = new Float32Array(3 * n);
  const ct = Math.cos(tilt), st = Math.sin(tilt), ca = Math.cos(azimuth), sa = Math.sin(azimuth);
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    // circle in the x-y plane, tipped about the x axis, then turned about z
    const x = Math.cos(a), y = Math.sin(a) * ct, z = Math.sin(a) * st;
    out[3 * i] = x * ca - y * sa;
    out[3 * i + 1] = x * sa + y * ca;
    out[3 * i + 2] = z;
  }
  return out;
}

// ---- geography ----

const R_EARTH = 6371008.8;
const rad = Math.PI / 180;

/** The point `distance` metres from (lon, lat) along `bearingDeg`, on a sphere. [lon, lat] in degrees. */
export function destination(lon, lat, bearingDeg, distance) {
  const d = distance / R_EARTH, b = bearingDeg * rad, p1 = lat * rad, l1 = lon * rad;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [l2 / rad, p2 / rad];
}

/** Heading (degrees from north) and pitch (degrees up) to look from one point to another nearby. Heights in metres. */
export function lookAt(from, to) {
  const k = Math.cos(((from.lat + to.lat) / 2) * rad) * R_EARTH * rad;
  const east = (to.lon - from.lon) * k;
  const north = (to.lat - from.lat) * R_EARTH * rad;
  const ground = Math.hypot(east, north);
  const heading = ((Math.atan2(east, north) / rad) + 360) % 360;
  const pitch = Math.atan2(to.height - from.height, ground) / rad;
  return { heading, pitch, distance: Math.hypot(ground, to.height - from.height) };
}

/** Wind blowing from `fromDeg` at `speedKmh`, as the [east, north] velocity in m/s of something carried by it. */
export function windDrift(speedKmh, fromDeg) {
  const s = (speedKmh || 0) / 3.6, b = (fromDeg || 0) * rad;
  return [-s * Math.sin(b), -s * Math.cos(b)];
}
