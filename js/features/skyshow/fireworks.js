// Fireworks: a display fired from three barges in the river off the Pier Head,
// bursting over the Mersey in front of the Three Graces.
//
// The show follows a script (programme()) like a real display: an opening of
// comets and shells, a main body of single shells, pairs and comet fans, a
// build-up, a finale barrage of salvos, and a last crown of hanging gold
// willows; then a few seconds of quiet and it starts again with a new script.
// Shell types: peony, chrysanthemum (trails), willow and brocade (long gold
// trails that droop), palm (a few thick gold fronds), ring (sometimes double),
// crossette (stars that split into crosses), crackle (each star ends in a
// scatter of popping glitter), strobe (blinking stars) and comets fired from
// the barge. Some stars change colour mid-flight; some shells have a pistil
// (a small inner sphere of another colour).
//
// Every particle (shell, star, trail ember, glitter) moves under gravity and
// air drag towards the wind (exact solution, so the frame rate doesn't change
// the paths); trails are embers shed along a star's path that cool from gold
// to red and drift down. The particles live in fixed typed arrays (a budget
// from the stars setting) and are drawn by one DrawCommand of points with
// additive blending, uploaded each frame into one reused buffer. Near the
// budget the trails thin out first; shells and stars always get their slots.
//
// A burst also lights the waterfront for a moment (createFireworks' `glow`):
// a post-process stage, switched on only while a burst is lighting the
// scene, that brightens surfaces near the burst (inverse square) and the haze
// round it.
//
// Comfort: a burst is a bright, sudden change on screen, so bursts go through
// a FlashLimiter: at most three in any second (one with reduced motion).
// Shells of one salvo burst together and count as one flash. A shell that
// reaches the top while the limit is used up waits there, then fizzles.
// Reduced motion: a gentler script (no barrage, strobes or crackle), slower
// stars and no scene glow.

import { G, rng, FlashLimiter, sphereDirections, ringDirections, windDrift, launchSpeed, timeToApex } from './physics.js';

/** The middle barge, about 370 m off the Pier Head river wall, opposite the Royal Liver Building and Cunard. */
export const FIREWORKS_SITE = { lon: -3.003, lat: 53.405, water: 53 };
/** Barges, metres [east, north] of the site: along the river in front of the Three Graces. */
export const BARGES = [
  [15, -210],
  [0, 0],
  [-15, 210],
];
/** Watch from a boat near the Wirral side of the river, looking east at the Pier Head. */
export const FIREWORKS_VIEW = {
  cam: { lon: -3.013, lat: 53.4032, height: 62 },
  target: { lon: -2.999, lat: 53.4052, height: 250 },
};

export const LOOP = 90; // s: one show, then quiet until the next starts
const SHELL_K = 0.6; // drag on a rising shell (1/s): fast off the barge, slowing to the top in about 4 s
const SALVO_MS = 80; // bursts this close together are one flash

const C = {
  red: [1, 0.14, 0.08],
  orange: [1, 0.46, 0.1],
  gold: [1, 0.7, 0.26],
  lemon: [1, 0.93, 0.38],
  green: [0.25, 1, 0.32],
  aqua: [0.28, 0.92, 1],
  blue: [0.25, 0.42, 1],
  violet: [0.72, 0.3, 1],
  pink: [1, 0.36, 0.76],
  silver: [0.94, 0.95, 1],
};
const COLOURS = Object.keys(C);
const TRAIL_GOLD = [1, 0.58, 0.2];
const SPARK = [1, 0.62, 0.28];

/** Relative weights of the shell types in the main part of a show. */
export const WEIGHTS = { peony: 3, chrysanthemum: 4, willow: 2, brocade: 2, palm: 2, ring: 2, crossette: 1.5, crackle: 1.5, strobe: 1 };
/** With reduced motion: nothing that blinks, pops or splits. */
export const GENTLE = { peony: 3, chrysanthemum: 3, willow: 3, brocade: 2, palm: 2, ring: 2 };
const STAR_SHARE = { peony: 1, chrysanthemum: 0.9, willow: 0.55, brocade: 0.65, palm: 0, ring: 0.55, crossette: 0, crackle: 0.6, strobe: 0.5 };

// ---- the script ----

/**
 * One show's cues, sorted by time (s from the start):
 *   { t, type: 'shell', kind, barge, dx, dy, vx, vy, cal, lift, colours: [a, b, c] }
 *   { t, type: 'comets', barge, n, colour, crackle }
 * Shells of a salvo share cal and lift, so they rise for the same time and burst together.
 */
export function programme(random, reduced = false) {
  const cues = [];
  const pick = (a) => a[Math.floor(random() * a.length)];
  const between = (a, b) => a + random() * (b - a);
  const weighted = (w) => {
    const keys = Object.keys(w);
    let r = random() * keys.reduce((s, k) => s + w[k], 0);
    for (const k of keys) if ((r -= w[k]) < 0) return k;
    return keys[keys.length - 1];
  };
  const colours = () => {
    const a = pick(COLOURS);
    let b = pick(COLOURS);
    while (b === a) b = pick(COLOURS);
    return [a, b, pick(COLOURS)];
  };
  const safe = (kind) => (reduced && !GENTLE[kind] ? 'chrysanthemum' : kind);
  const shell = (t, kind, barge, o = {}) =>
    cues.push({
      t,
      type: 'shell',
      kind: safe(kind),
      barge,
      dx: between(-25, 25),
      dy: between(-35, 35),
      vx: between(-3, 3),
      vy: between(-4, 4),
      cal: between(0.85, 1.4),
      lift: between(0, 35),
      colours: colours(),
      ...o,
    });
  const salvo = (t, kind, barges = [0, 1, 2], o = {}) => {
    const shared = { cal: between(0.9, 1.35), lift: between(0, 30), colours: colours(), ...o };
    for (const b of barges) shell(t, kind, b, shared);
  };
  const comets = (t, barge, o = {}) =>
    cues.push({ t, type: 'comets', barge, n: 5 + Math.floor(random() * 3), colour: pick(['gold', 'silver', 'gold', pick(COLOURS)]), crackle: !reduced && random() < 0.4, ...o });

  if (reduced) {
    let t = 0.5;
    comets(t, 1);
    for (t = 2; t < 62; t += between(1.8, 3.4)) shell(t, weighted(GENTLE), Math.floor(random() * 3));
    for (let i = 0; i < 4; i++) salvo(64 + i * 1.6, i < 2 ? 'brocade' : 'willow', [0, 1, 2], { cal: 1.3, lift: 30 });
  } else {
    // opening
    comets(0.5, 1);
    salvo(2, 'chrysanthemum', [0, 2]);
    comets(3.6, 0);
    comets(3.6, 2);
    shell(4.8, 'peony', 1, { pistil: true });
    shell(6.2, 'brocade', 1, { cal: 1.35 });
    // main
    let t = 8;
    while (t < 50) {
      const r = random();
      if (r < 0.1) {
        comets(t, Math.floor(random() * 3));
        t += between(0.6, 1);
      } else if (r < 0.26) {
        salvo(t, weighted(WEIGHTS), [0, 2]);
        t += between(1.4, 2.2);
      } else if (r < 0.32) {
        for (let b = 0; b < 3; b++) shell(t + b * 0.3, 'crossette', b);
        t += 2;
      } else {
        shell(t, weighted(WEIGHTS), Math.floor(random() * 3));
        t += between(0.7, 1.6);
      }
    }
    // build-up
    const heavy = ['brocade', 'willow', 'strobe', 'crackle', 'palm', 'chrysanthemum'];
    for (let next = 52; t < 60; t += between(0.45, 0.85)) {
      shell(t, pick(heavy), Math.floor(random() * 3));
      if (t >= next) {
        comets(t, pick([0, 2]));
        next = t + 3;
      }
    }
    // finale: salvos at just under three a second, comet fans between
    const kinds = ['chrysanthemum', 'crackle', 'strobe', 'peony', 'brocade', 'palm', 'ring', 'crackle'];
    for (let i = 0, ft = 61; ft < 71; ft += 0.36, i++) salvo(ft, kinds[i % kinds.length]);
    for (let ft = 61.6; ft < 71; ft += 1.2) comets(ft, ft % 2.4 < 1.2 ? 0 : 2);
    // and a crown of hanging gold
    for (let i = 0; i < 3; i++) salvo(71.6 + i * 0.7, 'willow', [0, 1, 2], { cal: 1.4, lift: 45 });
  }
  return cues.sort((a, b) => a.t - b.t);
}

/** Height above the water (m) at which a shell of calibre `cal` bursts. */
export const apexOf = (cue) => (cue.kind === 'willow' ? 135 : 145) + 70 * cue.cal + cue.lift;

// ---- the particles ----

const SHELL = 0, STAR = 1, EMBER = 2, GLITTER = 3, GLOW = 4;

const dirCache = new Map();
const sphereOf = (n) => {
  if (!dirCache.has(n)) dirCache.set(n, sphereDirections(n));
  return dirCache.get(n);
};
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/**
 * The show without any Cesium, so it can run in Node: positions are metres
 * east / north / up of FIREWORKS_SITE at the water.
 *   update(dt, { reduced, wind: [east, north] m/s }) -> whether anything is alive
 *   fill(out) writes [x, y, z, size m, r, g, b, intensity] per visible particle, returns the count
 */
export function createShow({ stars = 80, capacity = 18000, seed = 1 } = {}) {
  const random = rng(seed);
  const between = (a, b) => a + random() * (b - a);
  const N = capacity;
  const px = new Float32Array(N), py = new Float32Array(N), pz = new Float32Array(N);
  const vx = new Float32Array(N), vy = new Float32Array(N), vz = new Float32Array(N);
  const kd = new Float32Array(N), age = new Float32Array(N), life = new Float32Array(N);
  const acc = new Float32Array(N), phase = new Float32Array(N);
  const grp = new Array(N).fill(null);
  let count = 0;

  const limiter = new FlashLimiter(3, 1000);
  let lastFlash = -1e9;
  const flashes = []; // show-clock times (ms) of bursts that counted as a flash
  const lights = []; // { x, y, z, c, peak, age }
  let clock = 0;
  let loopStart = 0;
  let reduced = false;
  let cues = programme(random, false);
  let cueReduced = false;
  let ci = 0;
  let wind = [0, 0];
  let emitScale = 1;
  const stats = { bursts: 0, fizzled: 0, dropped: 0, peak: 0 };

  function spawn(g, x, y, z, ux, uy, uz, k, l, a0 = 0) {
    const minor = g.kind === EMBER || g.kind === GLITTER;
    if (count >= N || (minor && count >= N * 0.92)) {
      stats.dropped++;
      return -1;
    }
    const i = count++;
    px[i] = x, py[i] = y, pz[i] = z, vx[i] = ux, vy[i] = uy, vz[i] = uz;
    kd[i] = k, life[i] = l, age[i] = a0, acc[i] = random(), phase[i] = random();
    grp[i] = g;
    return i;
  }

  function remove(i) {
    const j = --count;
    if (i !== j) {
      px[i] = px[j], py[i] = py[j], pz[i] = pz[j], vx[i] = vx[j], vy[i] = vy[j], vz[i] = vz[j];
      kd[i] = kd[j], life[i] = life[j], age[i] = age[j], acc[i] = acc[j], phase[i] = phase[j];
      grp[i] = grp[j];
    }
    grp[j] = null;
  }

  // ---- groups: what a particle is and how it looks ----
  const slow = () => (reduced ? 0.85 : 1);
  const emitter = (o) => ({ kind: o.glitter ? GLITTER : EMBER, rate: 20, life: [0.4, 0.8], k: 2.4, size: 1.8, bright: 0.5, spread: 2, ...o, trail: true });
  const star = (o) => ({ kind: STAR, size: 3.6, bright: 1, fade: 0.55, flicker: true, c2: null, changeAt: Infinity, strobe: 0, crackle: 0, split: null, emit: null, ...o });
  const POP = { kind: GLITTER, c: [1, 0.97, 0.88], size: 2.2, bright: 1.6, pop: true };

  /** Stars in every direction from (x, y, z), carried on by the shell's own velocity. */
  function sphereBurst(g, n, speed, k, lifeRange, x, y, z, base = [0, 0, 0], upOnly = false) {
    const dirs = sphereOf(upOnly ? n * 2 : n);
    const rot = random() * Math.PI * 2, cr = Math.cos(rot), sr = Math.sin(rot);
    let made = 0;
    for (let i = 0; i < dirs.length / 3 && made < n; i++) {
      let dx = dirs[3 * i] * cr - dirs[3 * i + 1] * sr, dy = dirs[3 * i] * sr + dirs[3 * i + 1] * cr, dz = dirs[3 * i + 2];
      if (upOnly && dz < -0.15) continue;
      dx += (random() - 0.5) * 0.12, dy += (random() - 0.5) * 0.12, dz += (random() - 0.5) * 0.12;
      const s = (speed * (0.93 + random() * 0.14)) / Math.hypot(dx, dy, dz);
      spawn(g, x, y, z, base[0] + dx * s, base[1] + dy * s, base[2] + dz * s, k, between(...lifeRange));
      made++;
    }
  }

  function ringBurst(g, n, speed, k, lifeRange, x, y, z) {
    // mostly facing the waterfront and the Wirral (the ring's axis near east-west)
    const dirs = ringDirections(n, between(1.0, 1.57), Math.PI / 2 + between(-0.5, 0.5));
    for (let i = 0; i < n; i++) {
      const s = speed * (0.97 + random() * 0.06);
      spawn(g, x, y, z, dirs[3 * i] * s, dirs[3 * i + 1] * s, dirs[3 * i + 2] * s, k, between(...lifeRange));
    }
  }

  function burst(cue, x, y, z) {
    const cal = cue.cal;
    const [ca, cb, cc] = cue.colours.map((c) => C[c]);
    const s = slow();
    const n = Math.max(10, Math.round(stars * cal * STAR_SHARE[cue.kind]));
    const lf = (a, b) => [a / s, b / s];
    let light = ca, power = 1;
    switch (cue.kind) {
      case 'peony': {
        const change = random() < 0.25;
        sphereBurst(star({ c1: ca, c2: change ? cb : null, changeAt: between(0.9, 1.3) }), n, 78 * cal * s, 1.45, lf(2, 2.6), x, y, z);
        if (cue.pistil || random() < 0.4) sphereBurst(star({ c1: cc, size: 2.8 }), Math.round(n * 0.3), 34 * cal * s, 1.45, lf(1.5, 1.9), x, y, z);
        break;
      }
      case 'chrysanthemum': {
        const change = random() < 0.3;
        const emit = emitter({ c: mix(ca, TRAIL_GOLD, 0.55), rate: 45, life: [0.5, 0.9], bright: 0.6 });
        sphereBurst(star({ c1: ca, c2: change ? cb : null, changeAt: between(1, 1.4), emit }), n, 80 * cal * s, 1.45, lf(2.2, 2.8), x, y, z);
        if (random() < 0.3) sphereBurst(star({ c1: cc, size: 2.8 }), Math.round(n * 0.3), 36 * cal * s, 1.45, lf(1.6, 2), x, y, z);
        break;
      }
      case 'willow': {
        const emit = emitter({ c: TRAIL_GOLD, rate: 22, life: [2, 2.8], k: 3, size: 2.2, bright: 0.5, spread: 1 });
        sphereBurst(star({ c1: [1, 0.62, 0.25], size: 2.6, bright: 0.6, fade: 0.75, flicker: false, emit }), n, 52 * cal * s, 0.85, lf(4.2, 5.2), x, y, z);
        light = [1, 0.62, 0.3];
        power = 0.7;
        break;
      }
      case 'brocade': {
        const tips = random() < 0.35;
        const emit = emitter({ c: [1, 0.72, 0.36], rate: 32, life: [1.1, 1.7], k: 2.4, size: 2, bright: 0.7, glitter: true });
        sphereBurst(star({ c1: [1, 0.75, 0.4], c2: tips ? ca : null, changeAt: 2, bright: 0.9, fade: 0.7, emit }), n, 64 * cal * s, 1, lf(3, 3.6), x, y, z);
        light = [1, 0.7, 0.4];
        break;
      }
      case 'palm': {
        const fronds = 7 + Math.floor(random() * 4);
        const emit = emitter({ c: TRAIL_GOLD, rate: 70, life: [0.8, 1.3], k: 1.8, size: 2.2, bright: 0.75, glitter: true, spread: 3 });
        sphereBurst(star({ c1: random() < 0.5 ? [1, 0.7, 0.3] : ca, size: 4.5, fade: 0.65, emit }), fronds, 62 * cal * s, 0.7, lf(2.6, 3.2), x, y, z, [0, 0, 0], true);
        if (random() < 0.4) sphereBurst(star({ c1: ca, size: 2.8 }), Math.round(stars * 0.35), 30 * cal * s, 1.45, lf(1.4, 1.8), x, y, z);
        light = [1, 0.7, 0.35];
        power = 0.8;
        break;
      }
      case 'ring': {
        ringBurst(star({ c1: ca }), n, 70 * cal * s, 1.4, lf(2, 2.4), x, y, z);
        if (random() < 0.35) ringBurst(star({ c1: cb }), n, 58 * cal * s, 1.4, lf(1.9, 2.3), x, y, z);
        sphereBurst(star({ c1: cc, size: 2.6 }), Math.round(n * 0.2), 22 * cal * s, 1.45, lf(1.3, 1.7), x, y, z);
        break;
      }
      case 'crossette': {
        const child = star({ c1: random() < 0.5 ? ca : [1, 0.75, 0.4], size: 2.8, emit: emitter({ c: TRAIL_GOLD, rate: 24, life: [0.35, 0.5] }), crackle: !reduced && random() < 0.3 ? 3 : 0 });
        const g = star({ c1: [1, 0.78, 0.45], fade: 1, flicker: false, emit: emitter({ c: TRAIL_GOLD, rate: 30, life: [0.35, 0.6] }), split: { speed: 26 * s, child } });
        sphereBurst(g, 10 + Math.floor(random() * 5), 52 * cal * s, 1.1, lf(0.8, 0.95), x, y, z);
        light = [1, 0.75, 0.45];
        power = 0.7;
        break;
      }
      case 'crackle': {
        const emit = emitter({ c: TRAIL_GOLD, rate: 22, life: [0.3, 0.5], k: 2.5, glitter: true });
        sphereBurst(star({ c1: [1, 0.86, 0.55], size: 2.6, bright: 0.8, fade: 0.8, emit, crackle: 4 }), n, 66 * cal * s, 1.25, lf(1.3, 1.7), x, y, z);
        light = [1, 0.85, 0.6];
        break;
      }
      case 'strobe': {
        const c1 = random() < 0.6 ? C.silver : ca;
        sphereBurst(star({ c1, size: 3, fade: 0.7, flicker: false, strobe: reduced ? 0 : between(8, 11) }), n, 58 * cal * s, 1.15, lf(3, 3.6), x, y, z);
        power = 0.6;
        break;
      }
    }
    // the bursting charge: a big soft glow for a moment
    spawn({ kind: GLOW, c: mix(light, [1, 1, 1], 0.4), size: 28 * cal, bright: 1 }, x, y, z, 0, 0, 0, 0, 0.16);
    if (!reduced) lights.push({ x, y, z, c: light, peak: power * cal, age: 0 });
    stats.bursts++;
  }

  function fire(cue) {
    const [bx, by] = BARGES[cue.barge];
    if (cue.type === 'comets') {
      const c = C[cue.colour];
      const g = star({
        c1: c,
        size: 4.5,
        bright: 1.1,
        fade: 0.6,
        emit: emitter({ c: cue.colour === 'silver' ? [0.95, 0.9, 0.8] : TRAIL_GOLD, rate: 80, life: [0.6, 1.1], k: 2, size: 2, bright: 0.7, glitter: true, spread: 3 }),
        crackle: cue.crackle ? 6 : 0,
      });
      // a fan along the river, so it opens out seen from either bank
      for (let i = 0; i < cue.n; i++) {
        const a = ((i / (cue.n - 1) - 0.5) * 70 * Math.PI) / 180;
        const sp = between(74, 82) * slow();
        spawn(g, bx, by, 2, between(-3, 3), Math.sin(a) * sp, Math.cos(a) * sp, 0.35, between(2.4, 3) / slow(), -i * 0.06);
      }
      return;
    }
    const apex = apexOf(cue);
    const up = launchSpeed(apex, SHELL_K);
    const palm = cue.kind === 'palm';
    const g = {
      kind: SHELL,
      cue,
      wait: 0,
      size: palm ? 3 : 2.2,
      bright: 0.9,
      emit: emitter({ c: SPARK, rate: palm ? 140 : 70, life: palm ? [0.5, 0.9] : [0.25, 0.55], k: 2.5, size: palm ? 2.2 : 1.6, bright: palm ? 0.75 : 0.6, spread: 5, glitter: palm }),
    };
    spawn(g, bx + cue.dx, by + cue.dy, 2, cue.vx, cue.vy, up, SHELL_K, timeToApex(up, SHELL_K) * 0.985);
  }

  /** May this burst happen now? Bursts within SALVO_MS of the last flash join it. */
  function flashOk() {
    const ms = clock * 1000;
    if (ms - lastFlash < SALVO_MS) return true;
    if (!limiter.take(ms)) return false;
    lastFlash = ms;
    flashes.push(ms);
    if (flashes.length > 60) flashes.shift();
    return true;
  }

  /** A particle's time is up. Returns false to keep it a little longer (a shell waiting for the flash limit). */
  function expire(i, g) {
    if (g.kind === SHELL) {
      if (flashOk()) burst(g.cue, px[i], py[i], pz[i]);
      else if (g.wait < 1.5) {
        g.wait += 0.05;
        life[i] += 0.05;
        return false;
      } else stats.fizzled++;
      return true;
    }
    if (g.split) {
      // four stars in a cross, square to the way it was going
      const sp = Math.hypot(vx[i], vy[i], vz[i]) || 1;
      const ux = vx[i] / sp, uy = vy[i] / sp, uz = vz[i] / sp;
      let ax = -uy, ay = ux, az = 0;
      const al = Math.hypot(ax, ay) || 1;
      ax /= al, ay /= al;
      const bx = uy * az - uz * ay, by = uz * ax - ux * az, bz = ux * ay - uy * ax;
      const s = g.split.speed;
      for (const [p, q] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        spawn(g.split.child, px[i], py[i], pz[i], vx[i] * 0.3 + s * (p * ax + q * bx), vy[i] * 0.3 + s * (p * ay + q * by), vz[i] * 0.3 + s * (p * az + q * bz), 1.1, between(1.2, 1.6) / slow());
      }
    }
    if (g.crackle) {
      for (let j = 0; j < g.crackle; j++) {
        const a = random() * Math.PI * 2, b = random() * 2 - 1, r = Math.sqrt(1 - b * b), s = between(4, 9);
        spawn(POP, px[i], py[i], pz[i], r * Math.cos(a) * s, r * Math.sin(a) * s, b * s, 3, between(0.05, 0.14), -between(0, 0.4));
      }
    }
    return true;
  }

  function step(dt) {
    clock += dt;
    const tShow = clock - loopStart;
    if (reduced !== cueReduced) {
      // motion setting changed: carry on from here with the other script
      cueReduced = reduced;
      cues = programme(random, reduced);
      ci = cues.findIndex((c) => c.t > tShow);
      if (ci < 0) ci = cues.length;
    }
    while (ci < cues.length && cues[ci].t <= tShow) fire(cues[ci++]);
    if (tShow >= LOOP) {
      loopStart = clock;
      cues = programme(random, reduced);
      ci = 0;
    }
    limiter.max = reduced ? 1 : 3;
    emitScale = Math.min(1, Math.max(0, (N * 0.92 - count) / (N * 0.3)));
    const [wx, wy] = wind;
    for (let i = count - 1; i >= 0; i--) {
      const g = grp[i];
      const before = age[i];
      const a = before + dt;
      age[i] = a;
      if (a <= 0) continue; // not started yet (crackle pops wait their turn)
      const h = before < 0 ? a : dt;
      if (a >= life[i] && expire(i, g)) {
        remove(i);
        continue;
      }
      const x0 = px[i], y0 = py[i], z0 = pz[i];
      const k = kd[i];
      if (k > 1e-6) {
        const e = Math.exp(-k * h), f = (1 - e) / k, gk = G / k;
        px[i] += wx * h + (vx[i] - wx) * f;
        py[i] += wy * h + (vy[i] - wy) * f;
        pz[i] += (vz[i] + gk) * f - gk * h;
        vx[i] = wx + (vx[i] - wx) * e;
        vy[i] = wy + (vy[i] - wy) * e;
        vz[i] = (vz[i] + gk) * e - gk;
      } else {
        px[i] += vx[i] * h;
        py[i] += vy[i] * h;
        pz[i] += vz[i] * h - 0.5 * G * h * h;
        vz[i] -= G * h;
      }
      const em = g.emit;
      if (em && emitScale > 0) {
        acc[i] += em.rate * h * emitScale;
        const m = Math.floor(acc[i]);
        if (m > 0) {
          acc[i] -= m;
          // spread along the path since the last frame, so trails don't gap at low frame rates
          for (let j = 0; j < m; j++) {
            const f = (j + random()) / m;
            const sp = em.spread;
            spawn(em, x0 + (px[i] - x0) * f, y0 + (py[i] - y0) * f, z0 + (pz[i] - z0) * f, vx[i] * 0.15 + (random() - 0.5) * sp, vy[i] * 0.15 + (random() - 0.5) * sp, vz[i] * 0.15 + (random() - 0.5) * sp, em.k, between(em.life[0], em.life[1]), (1 - f) * h);
          }
        }
      }
    }
    for (let i = lights.length - 1; i >= 0; i--) if ((lights[i].age += dt) > 2.5) lights.splice(i, 1);
    stats.peak = Math.max(stats.peak, count);
  }

  const lightNow = (l) => l.peak * (0.85 * Math.exp(-l.age / 0.12) + 0.15 * Math.max(0, 1 - l.age / 2.5));

  return {
    /** Advance the show by dt seconds. Returns whether anything is alive (or about to be). */
    update(dt, opts = {}) {
      reduced = !!opts.reduced;
      wind = opts.wind || [0, 0];
      // long steps (after a pause) in pieces, so emitters and bursts keep their timing
      while (dt > 0) {
        const h = Math.min(dt, 0.1);
        step(h);
        dt -= h;
      }
      return count > 0 || lights.length > 0;
    },
    /** Seconds until the next cue, when nothing is alive (for a timer instead of frames). */
    wakeIn() {
      const tShow = clock - loopStart;
      const next = ci < cues.length ? cues[ci].t : LOOP;
      return Math.max(0, next - tShow);
    },
    /** Jump to `t` seconds into the show, with the 6 s before it run fast (for tests and screenshots). */
    seek(t) {
      count = 0;
      lights.length = 0;
      grp.fill(null);
      const from = Math.max(0, t - 6);
      loopStart = clock - from;
      ci = cues.findIndex((c) => c.t >= from);
      if (ci < 0) ci = cues.length;
      const saved = limiter.max;
      for (let s = from; s < t; s += 1 / 30) step(1 / 30);
      limiter.max = saved;
    },
    fill(out) {
      let n = 0;
      for (let i = 0; i < count; i++) {
        const a = age[i];
        if (a <= 0) continue;
        const g = grp[i];
        const f = Math.min(1, a / life[i]);
        let r, gr, b, I, size = g.size;
        if (g.kind === STAR) {
          let c = g.c1;
          if (g.c2 && a > g.changeAt) c = mix(g.c1, g.c2, Math.min(1, (a - g.changeAt) / 0.15));
          r = c[0], gr = c[1], b = c[2];
          I = g.bright * (a < 0.08 ? 1 + (1 - a / 0.08) * 1.2 : 1);
          if (f > g.fade) I *= ((1 - f) / (1 - g.fade)) ** 1.3;
          if (g.flicker && f > 0.7) I *= 0.55 + 0.45 * random();
          if (g.strobe && (a * g.strobe + phase[i]) % 1 > 0.35) I *= 0.04;
        } else if (g.kind === SHELL) {
          r = 1, gr = 0.78, b = 0.45;
          I = g.bright;
        } else if (g.kind === GLOW) {
          r = g.c[0], gr = g.c[1], b = g.c[2];
          I = g.bright * (1 - f) ** 2;
          size *= 1 + f * 1.5;
        } else {
          // embers cool from their colour towards a dull red; glitter twinkles
          const c = g.c;
          r = c[0];
          gr = c[1] * (1 - 0.55 * f);
          b = c[2] * (1 - 0.9 * f);
          I = g.bright * (g.pop ? 1 : (1 - f) ** 1.5);
          if (g.kind === GLITTER && !reduced) I *= random() < 0.35 ? 1.7 : 0.3;
          size *= 1 - 0.4 * f;
        }
        if (!(I > 0.01)) continue;
        const o = n * 8;
        out[o] = px[i];
        out[o + 1] = py[i];
        out[o + 2] = pz[i];
        out[o + 3] = size;
        out[o + 4] = r;
        out[o + 5] = gr;
        out[o + 6] = b;
        out[o + 7] = I;
        n++;
      }
      return n;
    },
    /** The brightest `max` burst lights now: [{ x, y, z, c, intensity }]. */
    lights(max = 2) {
      return lights
        .map((l) => ({ x: l.x, y: l.y, z: l.z, c: l.c, intensity: lightNow(l) }))
        .sort((a, b) => b.intensity - a.intensity)
        .slice(0, max);
    },
    get count() {
      return count;
    },
    get clock() {
      return clock - loopStart;
    },
    status: () => ({ particles: count, capacity: N, ...stats, flashTimes: [...flashes] }),
  };
}

// ---- drawing ----

const VS = /* glsl */ `
in vec4 a_pos; // metres east / north / up of the site; w: size (m)
in vec4 a_col; // colour; w: intensity
out vec4 v_col;
void main() {
  vec4 pe = czm_modelView * vec4(a_pos.xyz, 1.0);
  gl_Position = czm_projection * pe;
  float px = a_pos.w * czm_projection[1][1] * 0.5 * czm_viewport.w / max(1.0, -pe.z);
  float s = clamp(px, 2.5 * czm_pixelRatio, 72.0 * czm_pixelRatio);
  gl_PointSize = s;
  // a far particle drawn bigger than it is gets dimmer, but stays visible
  float k = min(1.0, px / s);
  v_col = vec4(a_col.rgb, a_col.a * max(0.35, k * k));
}`;

const FS = /* glsl */ `
in vec4 v_col;
void main() {
  vec2 c = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(c, c);
  if (r2 > 1.0) discard;
  float core = exp(-r2 * 9.0);
  float halo = exp(-r2 * 3.0) * 0.35 * (1.0 - r2);
  vec3 col = mix(v_col.rgb, vec3(1.0), core * 0.55) * (core * 1.3 + halo);
  out_FragColor = vec4(col * v_col.a, 0.0);
}`;

const GLOW_FS = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform vec4 u_l0; // eye-space position, intensity
uniform vec3 u_c0;
uniform vec4 u_l1;
uniform vec3 u_c1;
uniform vec2 u_tan; // tan of half the field of view, x and y
in vec2 v_textureCoordinates;

vec3 burstLight(vec4 L, vec3 c, vec3 dir, float dist, bool sky, vec3 base) {
  if (L.w <= 0.0) return vec3(0.0);
  vec3 add = vec3(0.0);
  if (!sky) {
    vec3 d = L.xyz - dir * dist;
    float surf = L.w * 2.0e5 / (dot(d, d) + 4.0e4); // inverse square with a soft core (~200 m)
    add += c * surf * (0.025 + 3.0 * base);
  }
  // the haze round the burst, along the view ray up to whatever it hits
  float t = clamp(dot(L.xyz, dir), 0.0, dist);
  vec3 m = L.xyz - dir * t;
  add += c * L.w * 0.07 * 2.0e4 / (dot(m, m) + 2.0e4);
  return add;
}

void main() {
  vec4 color = texture(colorTexture, v_textureCoordinates);
  float raw = texture(depthTexture, v_textureCoordinates).r;
  vec3 dir = normalize(vec3((v_textureCoordinates * 2.0 - 1.0) * u_tan, -1.0));
  bool sky = raw >= 1.0;
  float dist = 1.0e7;
  if (!sky) {
    vec4 eye = czm_windowToEyeCoordinates(gl_FragCoord.xy, raw);
    dist = length(eye.xyz / eye.w);
  }
  vec3 add = burstLight(u_l0, u_c0, dir, dist, sky, color.rgb) + burstLight(u_l1, u_c1, dir, dist, sky, color.rgb);
  out_FragColor = vec4(color.rgb + add, color.a);
}`;

const ATTR = { a_pos: 0, a_col: 1 };

/**
 * The fireworks in the scene. `stars` sets stars per shell and the particle
 * budget; `glow` lights the waterfront with the bursts (a post-process stage).
 */
export function createFireworks(ctx, { stars = 80, glow = true } = {}) {
  const { Cesium, scene } = ctx;
  const capacity = Math.round(Math.min(40000, Math.max(8000, stars * 220)));
  const show = createShow({ stars, capacity, seed: (Date.now() & 0xffff) + 1 });
  const data = new Float32Array(capacity * 8);
  let visible = 0;
  let dirty = false; // new particle data to upload

  const origin = Cesium.Cartesian3.fromDegrees(FIREWORKS_SITE.lon, FIREWORKS_SITE.lat, FIREWORKS_SITE.water);
  const enu = Cesium.Transforms.eastNorthUpToFixedFrame(origin);
  const sphere = new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(FIREWORKS_SITE.lon, FIREWORKS_SITE.lat, FIREWORKS_SITE.water + 230), 450);

  let res = null;
  let destroyed = false;
  const primitive = {
    show: true,
    keepInFirstPerson: true, // part of the scene, not a map marker
    update(frameState) {
      if (destroyed || !primitive.show || !visible || !frameState.passes.render) return;
      if (!res) res = createResources(frameState.context);
      if (dirty) {
        res.vb.copyFromArrayView(data.subarray(0, visible * 8), 0);
        res.cmd.count = visible;
        dirty = false;
      }
      frameState.commandList.push(res.cmd);
    },
    isDestroyed: () => destroyed,
    destroy() {
      destroyed = true;
      if (res) {
        res.va.destroy(); // also destroys the vertex buffer
        res.sp.destroy();
      }
      res = null;
    },
  };

  function createResources(context) {
    const vb = Cesium.Buffer.createVertexBuffer({ context, sizeInBytes: data.byteLength, usage: Cesium.BufferUsage.DYNAMIC_DRAW });
    const attr = (index, offset) => ({ index, vertexBuffer: vb, componentsPerAttribute: 4, componentDatatype: Cesium.ComponentDatatype.FLOAT, offsetInBytes: offset, strideInBytes: 32 });
    const va = new Cesium.VertexArray({ context, attributes: [attr(ATTR.a_pos, 0), attr(ATTR.a_col, 16)] });
    const sp = Cesium.ShaderProgram.fromCache({ context, vertexShaderSource: VS, fragmentShaderSource: FS, attributeLocations: ATTR });
    const E = Cesium.WebGLConstants;
    const renderState = Cesium.RenderState.fromCache({
      depthTest: { enabled: true },
      depthMask: false,
      blending: {
        enabled: true,
        equationRgb: E.FUNC_ADD,
        equationAlpha: E.FUNC_ADD,
        functionSourceRgb: E.ONE,
        functionDestinationRgb: E.ONE,
        functionSourceAlpha: E.ZERO,
        functionDestinationAlpha: E.ONE,
      },
    });
    const cmd = new Cesium.DrawCommand({
      vertexArray: va,
      shaderProgram: sp,
      uniformMap: {},
      renderState,
      primitiveType: Cesium.PrimitiveType.POINTS,
      // after everything opaque (tiles, water) and outside order-independent
      // translucency, which would average the stars instead of adding them up
      pass: Cesium.Pass.GAUSSIAN_SPLATS ?? Cesium.Pass.TRANSLUCENT,
      boundingVolume: sphere,
      modelMatrix: enu,
      owner: primitive,
      count: 0,
    });
    return { vb, va, sp, cmd };
  }
  scene.primitives.add(primitive);

  // ---- the waterfront lit by the bursts ----
  let stage = null;
  const L = [new Cesium.Cartesian4(), new Cesium.Cartesian4()];
  const LC = [new Cesium.Cartesian3(), new Cesium.Cartesian3()];
  const tan = new Cesium.Cartesian2();
  const local = new Cesium.Cartesian3();
  const world = new Cesium.Cartesian3();
  const eye = new Cesium.Cartesian3();
  if (glow) {
    stage = scene.postProcessStages.add(
      new Cesium.PostProcessStage({
        name: 'skyshow-fireworks-glow',
        fragmentShader: GLOW_FS,
        uniforms: { u_l0: () => L[0], u_c0: () => LC[0], u_l1: () => L[1], u_c1: () => LC[1], u_tan: () => tan },
      }),
    );
    stage.enabled = false;
  }

  function updateGlow() {
    if (!stage) return;
    const lights = show.lights(2);
    let any = false;
    for (let j = 0; j < 2; j++) {
      const l = lights[j];
      if (!l || l.intensity < 0.01) {
        L[j].w = 0;
        continue;
      }
      any = true;
      Cesium.Matrix4.multiplyByPoint(enu, Cesium.Cartesian3.fromElements(l.x, l.y, l.z, local), world);
      Cesium.Matrix4.multiplyByPoint(scene.camera.viewMatrix, world, eye);
      L[j].x = eye.x, L[j].y = eye.y, L[j].z = eye.z, L[j].w = l.intensity;
      LC[j].x = l.c[0], LC[j].y = l.c[1], LC[j].z = l.c[2];
    }
    const fr = scene.camera.frustum;
    if (fr.fovy !== undefined) {
      tan.y = Math.tan(fr.fovy / 2);
      tan.x = tan.y * (fr.aspectRatio || 1);
    }
    stage.enabled = any && tan.y > 0;
  }

  const windNow = () => {
    const w = ctx.env?.weather;
    const [u, v] = windDrift(w?.windSpeedKmh, w?.windDirectionDeg);
    return [u * 0.6, v * 0.6]; // the wind higher up, roughly, eased a little
  };

  return {
    id: 'fireworks',
    sphere,
    range: 15000,
    /** Advance by dt seconds of show time. Returns whether frames are needed. */
    update(dt, { reduced }) {
      const busy = show.update(dt, { reduced, wind: windNow() });
      visible = show.fill(data);
      dirty = true;
      updateGlow();
      return busy;
    },
    /** Nothing in the air: seconds until the next shell goes up. */
    wakeIn: () => (show.count ? 0 : show.wakeIn()),
    seek(t) {
      show.seek(t);
      visible = show.fill(data);
      dirty = true;
      ctx.render?.request();
    },
    status: () => ({ ...show.status(), clock: +show.clock.toFixed(1), visible, glow: !!stage?.enabled }),
    destroy() {
      scene.primitives.remove(primitive); // also destroys it
      if (stage) scene.postProcessStages.remove(stage); // also destroys it
      stage = null;
    },
  };
}
