// Camera path maths for the tours and the camera path editor: easing, smooth
// splines through keyframes, timing, flights that clear the buildings, and the
// saved-path format. No Cesium and no DOM, so tests/tours.test.mjs can run it.
//
// A pose is { lon, lat, height, heading, pitch, roll }: degrees, and metres
// above the ellipsoid (the same heights as the 3D tiles and ctx.terrain).
//
// A path is
//   { name, keyframes: [{ ...pose, duration, ease }], loop, loopDuration, hours: { from, to } | null }
// where keyframe i's `duration` (seconds) and `ease` belong to the leg that
// starts at it and ends at i + 1. With `loop`, the last keyframe's leg leads
// back to the first.

const RAD = Math.PI / 180;
const EARTH = 6371008.8; // mean radius: plenty for spacing keyframes

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
/** Zero speed and zero acceleration at both ends, so a flight starts and lands gently. */
export const smootherstep = (t) => { t = clamp(t, 0, 1); return t * t * t * (t * (6 * t - 15) + 10); };

/** Easing for one leg: how far along the leg we are (0..1) at a fraction of its time. */
export const EASES = {
  steady: { label: 'Keep moving', fn: (t) => t },
  inout: { label: 'Stop at both ends', fn: smoothstep },
  in: { label: 'Start slowly', fn: (t) => t * t },
  out: { label: 'Slow to a stop', fn: (t) => t * (2 - t) },
};
export const ease = (name, t) => (EASES[name] || EASES.steady).fn(clamp(t, 0, 1));

// ---------------------------------------------------------------------------
// Angles
// ---------------------------------------------------------------------------

/** Wrap to -180..180. */
export const wrap180 = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
export const wrap360 = (d) => ((d % 360) + 360) % 360;

/**
 * The same orientation as `next`, written so that it is as close as possible
 * to `prev`. Headings lose their 359 -> 1 jump; and because (h, p, r) and
 * (h + 180, -180 - p, r + 180) are the same orientation, a camera that tips
 * past straight down carries on to pitch -100 instead of spinning round by
 * half a turn at -90.
 */
export function nearestAngles(prev, next) {
  const near = (h, p, r) => ({
    heading: prev.heading + wrap180(h - prev.heading),
    pitch: prev.pitch + wrap180(p - prev.pitch),
    roll: (prev.roll || 0) + wrap180(r - (prev.roll || 0)),
  });
  const a = near(next.heading, next.pitch, next.roll || 0);
  const b = near(next.heading + 180, -180 - next.pitch, (next.roll || 0) + 180);
  const cost = (c) => Math.abs(c.heading - prev.heading) + Math.abs(c.pitch - prev.pitch) + Math.abs(c.roll - (prev.roll || 0));
  return cost(b) < cost(a) - 1e-6 ? b : a;
}

/** Unit view direction in local east, north, up for a heading and pitch in degrees. */
export function direction(heading, pitch) {
  const c = Math.cos(pitch * RAD);
  return [Math.sin(heading * RAD) * c, Math.cos(heading * RAD) * c, Math.sin(pitch * RAD)];
}

// ---------------------------------------------------------------------------
// Local metres
// ---------------------------------------------------------------------------

/** Equirectangular metres around a point; fine for anything the size of a region. */
export function localFrame(lon0, lat0) {
  const kx = EARTH * RAD * Math.cos(lat0 * RAD);
  const ky = EARTH * RAD;
  return {
    to: (lon, lat) => [wrap180(lon - lon0) * kx, (lat - lat0) * ky],
    from: (x, y) => [lon0 + x / kx, lat0 + y / ky],
  };
}

export function distance(a, b) {
  const x = wrap180(b.lon - a.lon) * EARTH * RAD * Math.cos(((a.lat + b.lat) / 2) * RAD);
  const y = (b.lat - a.lat) * EARTH * RAD;
  return Math.hypot(x, y, b.height - a.height);
}

/** The camera pose that looks at `target` { lon, lat, height } from `range` metres away. */
export function poseLookingAt(target, { heading, pitch, range }) {
  const [e, n, u] = direction(heading, pitch);
  const f = localFrame(target.lon, target.lat);
  const [lon, lat] = f.from(-e * range, -n * range);
  return { lon, lat, height: target.height - u * range, heading: wrap360(heading), pitch, roll: 0 };
}

// ---------------------------------------------------------------------------
// Spline
// ---------------------------------------------------------------------------

/** Cubic Hermite: value at u (0..1) from p0 to p1 with tangents m0, m1 (per unit u). */
export const hermite = (p0, m0, p1, m1, u) => {
  const u2 = u * u, u3 = u2 * u;
  return (2 * u3 - 3 * u2 + 1) * p0 + (u3 - 2 * u2 + u) * m0 + (3 * u2 - 2 * u3) * p1 + (u3 - u2) * m1;
};

/**
 * Speed at a keyframe between two legs with mean speeds v0 and v1 lasting d0
 * and d1 seconds, for one number (height, heading, pitch...). Where the value
 * turns round it is 0, and elsewhere it is limited (Fritsch-Carlson), so the
 * curve never passes beyond the keyframes on either side.
 */
export function tangent(v0, v1, d0, d1) {
  if (v0 * v1 <= 0) return 0;
  const m = (v0 * d1 + v1 * d0) / (d0 + d1);
  const max = 3 * Math.min(Math.abs(v0), Math.abs(v1));
  return Math.sign(m) * Math.min(Math.abs(m), max);
}

/**
 * The same for the ground track. The limit is on the length of the velocity,
 * not on x and y separately, so the shape doesn't depend on which way is
 * north: a slow leg next to a fast one can't be thrown wide.
 */
export function tangent2(v0, v1, d0, d1) {
  const m = [(v0[0] * d1 + v1[0] * d0) / (d0 + d1), (v0[1] * d1 + v1[1] * d0) / (d0 + d1)];
  const len = Math.hypot(...m);
  const max = 1.5 * Math.min(Math.hypot(...v0), Math.hypot(...v1));
  const k = len > max ? max / len : 1;
  return [m[0] * k, m[1] * k];
}

const MIN_LEG = 0.05; // seconds

/**
 * Turn a path into something that can be sampled quickly:
 *   const c = compile(path); c.duration; c.at(seconds) -> pose; c.leg(seconds)
 * Position and angles are C1-smooth through the keyframes when the legs use
 * the 'steady' ease.
 */
export function compile(path) {
  const keys = path.keyframes;
  const n = keys.length;
  if (!n) throw new Error('the path has no keyframes');
  const f = localFrame(keys[0].lon, keys[0].lat);
  const loop = !!path.loop && n > 1;
  const legs = n < 2 ? 0 : loop ? n : n - 1;

  // Points, with one extra for the way back to the start.
  const pts = [];
  let prev = { heading: keys[0].heading, pitch: keys[0].pitch, roll: keys[0].roll || 0 };
  for (let i = 0; i <= legs || i < n; i++) {
    const k = keys[i % n];
    if (i) prev = nearestAngles(prev, k);
    const [x, y] = f.to(k.lon, k.lat);
    pts.push({ x, y, h: k.height, ...prev });
  }
  const durations = [];
  for (let i = 0; i < legs; i++) {
    const d = i === n - 1 ? path.loopDuration ?? keys[i].duration : keys[i].duration;
    durations.push(Math.max(MIN_LEG, Number(d) || MIN_LEG));
  }
  const starts = [0];
  for (const d of durations) starts.push(starts[starts.length - 1] + d);
  const duration = starts[starts.length - 1];

  const SCALARS = ['h', 'heading', 'pitch', 'roll'];
  const speed = (i) => {
    const a = pts[i], b = pts[i + 1], d = durations[i];
    const v = { xy: [(b.x - a.x) / d, (b.y - a.y) / d] };
    for (const s of SCALARS) v[s] = (b[s] - a[s]) / d;
    return v;
  };
  const v = durations.map((_, i) => speed(i));
  // Tangents (per second) at every point. Open ends: the first / last leg's mean speed.
  const tan = pts.map((_, i) => {
    if (!legs) return null;
    let a = i - 1, b = i;
    if (loop) {
      a = (i - 1 + legs) % legs;
      b = i % legs;
    }
    if (a < 0) a = b;
    if (b >= legs) b = a;
    const t = { xy: a === b && legs > 1 ? v[a].xy : tangent2(v[a].xy, v[b].xy, durations[a], durations[b]) };
    for (const s of SCALARS) t[s] = tangent(v[a][s], v[b][s], durations[a], durations[b]);
    return t;
  });

  const legAt = (time) => {
    let i = 0;
    while (i < legs - 1 && time >= starts[i + 1]) i++;
    return i;
  };

  return {
    duration,
    legs,
    starts,
    leg: (time) => (legs ? legAt(clamp(time, 0, duration)) : 0),
    /** Camera pose at `time` seconds from the start (clamped; a loop wraps round). */
    at(time) {
      if (!legs) return { ...pick(keys[0]), roll: keys[0].roll || 0 };
      const t = loop ? ((time % duration) + duration) % duration : clamp(time, 0, duration);
      const i = legAt(t);
      const d = durations[i];
      const u = ease(keys[i % n].ease, (t - starts[i]) / d);
      const a = pts[i], b = pts[i + 1], ta = tan[i], tb = tan[i + 1];
      const x = hermite(a.x, ta.xy[0] * d, b.x, tb.xy[0] * d, u);
      const y = hermite(a.y, ta.xy[1] * d, b.y, tb.xy[1] * d, u);
      const s = (k) => hermite(a[k], ta[k] * d, b[k], tb[k] * d, u);
      const [lon, lat] = f.from(x, y);
      return { lon, lat, height: s('h'), heading: s('heading'), pitch: s('pitch'), roll: s('roll') };
    },
  };
}

const pick = ({ lon, lat, height, heading, pitch, roll }) => ({ lon, lat, height, heading, pitch, roll });

/** Hour of the day at `time` along a path that animates it, or null. */
export function hourAt(path, time, duration) {
  if (!path.hours) return null;
  const { from, to } = path.hours;
  const u = duration > 0 ? clamp(time / duration, 0, 1) : 0;
  return ((lerp(from, to < from ? to + 24 : to, u) % 24) + 24) % 24;
}

/** A sensible length for a leg: about walking a crane shot, never hurried. */
export function suggestDuration(a, b) {
  const b2 = nearestAngles(a, b);
  const turn = Math.hypot(b2.heading - a.heading, b2.pitch - a.pitch, b2.roll - (a.roll || 0));
  return Math.round(clamp(Math.max(2 + Math.sqrt(distance(a, b)) * 0.22, turn / 15), 2, 20) * 2) / 2;
}

// ---------------------------------------------------------------------------
// Flights between tour stops
// ---------------------------------------------------------------------------

/** How long a flight of `metres` takes (s): short hops are quick, long ones cover ground faster. */
export const flightSeconds = (metres) => clamp(3 + Math.sqrt(metres) * 0.1, 3.5, 13);

/**
 * Plan a flight from pose a to pose b that rises over whatever is in the way.
 *   surface(lon, lat) -> height of the roof / tree top / ground, or NaN where unknown
 * Returns { duration, length, at(t 0..1) -> pose }.
 *
 * The camera climbs a smooth hump just high enough to clear every surface
 * along the track by `clearance` metres; long flights climb further anyway, to
 * give a view of where they are going, and turn to face the way they fly.
 */
export function planFlight(a, b, { surface, clearance = 25, duration } = {}) {
  const f = localFrame(a.lon, a.lat);
  const [bx, by] = f.to(b.lon, b.lat);
  const ground = Math.hypot(bx, by);
  const length = Math.hypot(ground, b.height - a.height);
  const end = nearestAngles(a, b);

  // 0 at the ends, 1 in the middle, and steep enough to be up in good time.
  const hump = (s) => 1 - (2 * s - 1) ** 4;
  let rise = ground > 600 ? Math.min(450, (ground - 600) * 0.09) : 0;
  if (surface && ground > 1) {
    const steps = Math.min(600, Math.max(8, Math.ceil(ground / 8)));
    for (let i = 1; i < steps; i++) {
      const s = i / steps;
      const [lon, lat] = f.from(bx * s, by * s);
      const top = surface(lon, lat);
      if (!Number.isFinite(top)) continue;
      const base = lerp(a.height, b.height, s);
      // Near the ends the stops themselves are known to be clear, and dividing
      // by a tiny hump would send the camera into orbit.
      const need = (top + clearance - base) / Math.max(hump(s), 0.25);
      if (need > rise) rise = need;
    }
  }

  // Facing the way we go: only worth turning for on a long flight.
  const travel = ground > 1 ? Math.atan2(bx, by) / RAD : a.heading;
  const turnTo = clamp((ground - 900) / 1500, 0, 1);
  const mid = { heading: a.heading + wrap180(travel - a.heading), pitch: -28, roll: 0 };
  // Coming out of the turn, take the short way round from the travel heading.
  const endFromMid = mid.heading + wrap180(b.heading - mid.heading);
  const steep = clamp(rise / 400, 0, 1) * 12; // look down a little more when high

  return {
    duration: duration ?? flightSeconds(length),
    length,
    rise,
    at(t) {
      const s = smootherstep(t);
      const [lon, lat] = f.from(bx * s, by * s);
      const height = lerp(a.height, b.height, s) + rise * hump(s);
      const direct = lerp(a.heading, end.heading, s);
      const s1 = smootherstep(t / 0.5), s2 = smootherstep((t - 0.5) / 0.5);
      const viaTravel = t < 0.5 ? lerp(a.heading, mid.heading, s1) : lerp(mid.heading, endFromMid, s2);
      const bump = smootherstep(1 - Math.abs(2 * t - 1));
      const basePitch = lerp(a.pitch, end.pitch, s);
      return {
        lon,
        lat,
        height,
        heading: turnTo > 0 ? direct + wrap180(viaTravel - direct) * turnTo : direct,
        pitch: lerp(basePitch, Math.min(basePitch, mid.pitch - steep), bump * Math.max(turnTo, clamp(rise / 120, 0, 1) * 0.5)),
        roll: lerp(a.roll || 0, end.roll, s),
      };
    },
  };
}

/**
 * A slow swing around what the camera looks at, for the time spent at a stop.
 * `seconds` since arriving; `rate` in degrees a second. Starts from rest.
 */
export function drift(target, view, seconds, rate = 0.5) {
  const ramp = 3; // s to reach full speed
  const s = seconds < ramp ? (seconds * seconds) / (2 * ramp) : seconds - ramp / 2;
  return poseLookingAt(target, { ...view, heading: view.heading + rate * s });
}

/** Seconds to leave a caption up: a comfortable reading speed, within reason. */
export function readingSeconds(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return clamp(3 + words / 2.8, 7, 30);
}

// ---------------------------------------------------------------------------
// Saved paths
// ---------------------------------------------------------------------------

export const PATH_FORMAT = 'metaliverpool-camera-path';

const num = (v, name, min, max) => {
  const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v);
  if (v === null || !Number.isFinite(n) || n < min || n > max) throw new Error(`${name} should be a number from ${min} to ${max}`);
  return n;
};

/** Check an imported path and return a clean copy; throws an Error with a readable message. */
export function normalisePath(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('not a camera path');
  const list = raw.keyframes;
  if (!Array.isArray(list) || !list.length) throw new Error('the path has no keyframes');
  if (list.length > 500) throw new Error('the path has more than 500 keyframes');
  const keyframes = list.map((k, i) => {
    const at = `Keyframe ${i + 1}: `;
    if (!k || typeof k !== 'object') throw new Error(`${at}not a keyframe`);
    return {
      lon: num(k.lon, `${at}lon`, -180, 180),
      lat: num(k.lat, `${at}lat`, -90, 90),
      height: num(k.height, `${at}height`, -1000, 5e7),
      heading: wrap360(num(k.heading ?? 0, `${at}heading`, -3600, 3600)),
      pitch: num(k.pitch ?? 0, `${at}pitch`, -180, 180),
      roll: wrap180(num(k.roll ?? 0, `${at}roll`, -3600, 3600)),
      duration: num(k.duration ?? 4, `${at}duration`, 0.05, 600),
      ease: Object.hasOwn(EASES, k.ease) ? k.ease : 'steady',
    };
  });
  let hours = null;
  if (raw.hours) hours = { from: num(raw.hours.from, 'Start hour', 0, 24), to: num(raw.hours.to, 'End hour', 0, 24) };
  return {
    name: String(raw.name || 'Untitled path').slice(0, 80),
    keyframes,
    loop: !!raw.loop,
    loopDuration: num(raw.loopDuration ?? keyframes[keyframes.length - 1].duration, 'Loop duration', 0.05, 600),
    hours,
  };
}

/** Text to save in a file. */
export const exportPath = (path) => JSON.stringify({ format: PATH_FORMAT, version: 1, ...normalisePath(path) }, null, 2);

export function importPath(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('the file is not JSON');
  }
  if (raw?.format && raw.format !== PATH_FORMAT) throw new Error('the file is not a camera path');
  return normalisePath(raw);
}

/** '1:05' for 65 seconds. */
export function clock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
