// Builds the realistic tree models in assets/models/trees/ for js/features/trees.js.
//
//   node tools/build-tree-models.mjs
//
// Textures come first: python tools/build-tree-textures.py (photographic CC0
// leaf-cluster atlases and bark from ambientCG).
//
// Each tree is grown inside a crown envelope of its species' shape (ovoid
// plane, tall lime, round sycamore, spreading oak, vase cherry, narrow birch,
// conical spruce, Scots pine with an umbrella crown on a tall clear trunk),
// made lumpy with a few lobes so no two crowns are perfect:
//   * a trunk (a leader through the crown, or for decurrent species a short
//     trunk that splits into limbs), branches placed by phyllotaxis whose
//     lengths reach the envelope, then smaller branches on those;
//   * bark tubes with a root flare and taper, UVs tiled by real circumference;
//   * leaf cluster cards (2 x 2 atlas of leafy twigs) along the outer parts of
//     the finest branches, so foliage sits in a shell the way real crowns do.
// Leaf normals are bent out from the crown centre (soft, volumetric shading);
// COLOR_0 darkens the crown interior and underside and varies each card;
// _SWAY is 0 at the trunk base and 1 at the crown top (wind); leaf vertices
// add 2 to it so the shader can tell foliage from bark.
//
// Output per variant: <name>.gltf (full), <name>_lod1.gltf (~1/3 triangles),
// <name>_lod2.gltf (~1/10), all sharing <name>.bin; extras = { height,
// crownRadius, crownBase, triangles }. Glossy names in VARIANTS must match
// js/features/trees.js.

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'assets', 'models', 'trees');
const DEG = Math.PI / 180;

// shape(t) = crown radius / R at t = 0 (crown base) .. 1 (top)
const SHAPES = {
  ovoid: (t) => Math.pow(Math.sin(Math.PI * Math.pow(t, 0.8)), 0.7),
  tall: (t) => Math.pow(Math.sin(Math.PI * Math.pow(t, 0.7)), 0.85),
  round: (t) => Math.sqrt(Math.max(0, 1 - (2 * t - 1) ** 2)),
  spreading: (t) => (t < 0.3 ? Math.pow(t / 0.3, 0.45) : Math.sqrt(Math.max(0, 1 - ((t - 0.3) / 0.7) ** 2.2))),
  vase: (t) => (t < 0.55 ? 0.35 + 0.65 * Math.pow(t / 0.55, 0.6) : Math.sqrt(Math.max(0, 1 - ((t - 0.55) / 0.45) ** 2))),
  conical: (t) => Math.min(1, t / 0.06) * Math.pow(1 - t, 0.95),
  umbrella: (t) => (t < 0.45 ? Math.pow(t / 0.45, 0.6) : Math.sqrt(Math.max(0, 1 - ((t - 0.45) / 0.55) ** 2))),
};

// Species presets. height / R / crownBase in metres.
//   form: 'excurrent' (leader through the crown) | 'decurrent' (limbs from a short trunk) | 'whorled' (conifer)
const VARIANTS = [
  { name: 'broadleaf_1', label: 'London plane', bark: 'plane', leaves: 'plane', seed: 11, height: 18, R: 7, crownBase: 4.5, shape: 'ovoid', form: 'excurrent', trunkR: 0.38, n1: 17, a1: [62, 38], n2: 1.3, a2: 42, card: 1.7, density: 1.0, up: 0.16, wander: 0.22 },
  { name: 'broadleaf_2', label: 'Common lime', bark: 'lime', leaves: 'lime', seed: 23, height: 17, R: 5.2, crownBase: 3, shape: 'tall', form: 'excurrent', trunkR: 0.33, n1: 26, a1: [70, 40], n2: 1.4, a2: 45, card: 1.4, density: 1.05, up: 0.1, wander: 0.18 },
  { name: 'broadleaf_3', label: 'Sycamore', bark: 'lime', leaves: 'sycamore', seed: 37, height: 14, R: 6.2, crownBase: 2.6, shape: 'round', form: 'decurrent', limbs: 4, trunkR: 0.34, n1: 1.6, a1: [55, 35], n2: 1.4, a2: 45, card: 1.5, density: 1.0, up: 0.12, wander: 0.25 },
  { name: 'street_1', label: 'Cherry', bark: 'cherry', leaves: 'cherry', seed: 41, height: 8, R: 3.6, crownBase: 1.9, shape: 'vase', form: 'decurrent', limbs: 4, trunkR: 0.17, n1: 2.2, a1: [40, 28], n2: 1.8, a2: 40, card: 1.05, density: 1.05, up: 0.18, wander: 0.25 },
  { name: 'street_2', label: 'Silver birch', bark: 'birch', leaves: 'birch', seed: 53, height: 13, R: 3.1, crownBase: 2.2, shape: 'tall', form: 'excurrent', trunkR: 0.17, n1: 24, a1: [65, 45], n2: 1.6, a2: 38, card: 1.1, density: 0.95, up: -0.08, wander: 0.2 },
  { name: 'conifer_1', label: 'Norway spruce', bark: 'pine', leaves: 'pine', seed: 67, height: 14, R: 3.3, crownBase: 0.8, shape: 'conical', form: 'whorled', trunkR: 0.26, whorl: 0.45, card: 1.35, density: 1.1, up: -0.06, wander: 0.12 },
  { name: 'conifer_2', label: 'Scots pine', bark: 'pine', leaves: 'pine', seed: 79, height: 16, R: 4.2, crownBase: 8.5, shape: 'umbrella', form: 'excurrent', trunkR: 0.3, n1: 13, a1: [72, 50], n2: 1.2, a2: 40, card: 2.1, density: 1.0, up: 0.02, wander: 0.3, clump: true },
  { name: 'oak_1', label: 'English oak', bark: 'oak', leaves: 'oak', seed: 83, height: 15, R: 8, crownBase: 2.8, shape: 'spreading', form: 'decurrent', limbs: 5, trunkR: 0.5, n1: 1.3, a1: [62, 40], n2: 1.3, a2: 50, card: 1.55, density: 1.0, up: 0.04, wander: 0.4 },
  { name: 'oak_2', label: 'English oak (old)', bark: 'oak', leaves: 'oak', seed: 97, height: 12.5, R: 7.2, crownBase: 2.3, shape: 'spreading', form: 'decurrent', limbs: 4, trunkR: 0.55, n1: 1.3, a1: [66, 45], n2: 1.3, a2: 52, card: 1.5, density: 1.0, up: 0.0, wander: 0.45 },
];

// ---------------------------------------------------------------------------
// math
// ---------------------------------------------------------------------------
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const lerp = (a, b, t) => a + (b - a) * t;
const lerpV = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
/** Any unit vector perpendicular to d. */
function perp(d) {
  const o = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  return norm(cross(d, o));
}
/** Rotate v about unit axis k by angle a (Rodrigues). */
function rot(v, k, a) {
  const c = Math.cos(a), s = Math.sin(a);
  return add(add(mul(v, c), mul(cross(k, v), s)), mul(k, dot(k, v) * (1 - c)));
}

// ---------------------------------------------------------------------------
// crown envelope
// ---------------------------------------------------------------------------
function makeEnvelope(sp, r) {
  const shape = SHAPES[sp.shape];
  const lobes = [0, 1, 2].map(() => ({ k: 2 + Math.floor(r() * 4), ph: r() * Math.PI * 2, a: 0.06 + r() * 0.08 }));
  const vph = r() * Math.PI * 2;
  const H = sp.height, cb = sp.crownBase;
  const radius = (y, x, z) => {
    const t = (y - cb) / (H - cb);
    if (t < 0 || t > 1) return 0;
    const th = Math.atan2(z, x);
    let f = 1;
    for (const l of lobes) f += l.a * Math.sin(l.k * th + l.ph + t * 2.5);
    f += 0.06 * Math.sin(t * 9 + vph);
    return sp.R * shape(t) * f;
  };
  return {
    radius,
    inside: (p) => {
      const rr = radius(p[1], p[0], p[2]);
      return rr > 0 && p[0] * p[0] + p[2] * p[2] <= rr * rr;
    },
    /** Distance from p along unit d to the envelope surface (p is assumed inside or just below it). */
    reach(p, d) {
      let s = 0;
      let wasIn = false;
      for (let i = 0; i < 160; i++) {
        const q = add(p, mul(d, s));
        const inn = this.inside(q);
        if (inn) wasIn = true;
        else if (wasIn) return s;
        s += 0.2;
      }
      return wasIn ? s : 0;
    },
  };
}

// ---------------------------------------------------------------------------
// skeleton
// ---------------------------------------------------------------------------
/**
 * A branch: polyline pts with radii, grown from p0 along d0 for length L. It
 * bends up (sp.up > 0) or droops, wanders a little, and tapers from r0.
 */
function grow(sp, r, p0, d0, L, r0, level, rTip = 0.012) {
  const seg = level === 0 ? 0.5 : level === 1 ? 0.45 : 0.35;
  const n = Math.max(2, Math.ceil(L / seg));
  const pts = [p0];
  const rad = [r0];
  let d = d0;
  let p = p0;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const w = sp.wander * (level === 0 ? 0.35 : 1);
    d = norm(add(d, [(r() - 0.5) * w, (r() - 0.5) * w * 0.5 + sp.up * (level === 0 ? 0 : 0.6), (r() - 0.5) * w]));
    if (level === 0 && sp.form !== 'decurrent') d = norm(add(d, [0, 0.25, 0])); // leaders stay upright
    p = add(p, mul(d, L / n));
    pts.push(p);
    rad.push(Math.max(rTip, r0 * Math.pow(1 - t, 0.85) + rTip * t));
  }
  return { pts, rad, level, L, children: [] };
}

/** Point, direction and radius at fraction t of a branch. */
function at(b, t) {
  const f = t * (b.pts.length - 1);
  const i = Math.min(b.pts.length - 2, Math.floor(f));
  const u = f - i;
  const p = add(b.pts[i], mul(sub(b.pts[i + 1], b.pts[i]), u));
  const d = norm(sub(b.pts[i + 1], b.pts[i]));
  return { p, d, r: lerp(b.rad[i], b.rad[i + 1], u) };
}

function buildSkeleton(sp) {
  const r = rng(sp.seed * 7919 + 13);
  const env = makeEnvelope(sp, r);
  const branches = [];
  const H = sp.height;
  const lean = [(r() - 0.5) * 0.06, 1, (r() - 0.5) * 0.06];
  let trunk;
  if (sp.form === 'decurrent') {
    // short trunk, then limbs that fork away from each other
    trunk = grow(sp, r, [0, 0, 0], norm(lean), sp.crownBase + 0.6, sp.trunkR, 0, sp.trunkR * 0.7);
    branches.push(trunk);
    const top = trunk.pts[trunk.pts.length - 1];
    const phi0 = r() * Math.PI * 2;
    for (let k = 0; k < sp.limbs; k++) {
      const phi = phi0 + (k / sp.limbs) * Math.PI * 2 + (r() - 0.5) * 0.6;
      const tilt = lerp(sp.a1[1], sp.a1[0], r()) * DEG * 0.8;
      const d = norm([Math.sin(tilt) * Math.cos(phi), Math.cos(tilt), Math.sin(tilt) * Math.sin(phi)]);
      const L = Math.max(2, env.reach(top, d) * lerp(0.8, 0.95, r()));
      const limb = grow(sp, r, top, d, L, sp.trunkR * lerp(0.55, 0.7, r()), 1, 0.03);
      trunk.children.push(limb);
      branches.push(limb);
      spawnChildren(sp, r, env, limb, 2, branches, sp.n1, sp.a1);
    }
  } else if (sp.form === 'whorled') {
    trunk = grow(sp, r, [0, 0, 0], norm(lean), H, sp.trunkR, 0, 0.02);
    branches.push(trunk);
    let phi = r() * Math.PI * 2;
    for (let y = sp.crownBase; y < H - 0.3; y += sp.whorl * lerp(0.85, 1.15, r())) {
      const t = y / H;
      const n = 4 + Math.floor(r() * 3);
      phi += 0.7;
      for (let k = 0; k < n; k++) {
        const ph = phi + (k / n) * Math.PI * 2 + (r() - 0.5) * 0.4;
        const tilt = (95 - 25 * t + (r() - 0.5) * 12) * DEG; // near horizontal, drooping low down
        const d = norm([Math.sin(tilt) * Math.cos(ph), Math.cos(tilt), Math.sin(tilt) * Math.sin(ph)]);
        const a = at(trunk, t);
        const L = Math.max(0.3, env.reach(a.p, d) * lerp(0.85, 1.0, r()));
        const br = grow(sp, r, a.p, d, L, Math.min(a.r * 0.45, 0.03 + L * 0.012), 1, 0.008);
        trunk.children.push(br);
        branches.push(br);
        // a few side shoots
        for (let s = 0.35; s < 0.95; s += 0.3) {
          if (r() < 0.35) continue;
          const pa = at(br, s);
          const side = rot(pa.d, [0, 1, 0], (r() < 0.5 ? -1 : 1) * 50 * DEG);
          const sl = L * (1 - s) * 0.55;
          if (sl < 0.3) continue;
          const sb = grow(sp, r, pa.p, norm(add(side, [0, -0.1, 0])), sl, pa.r * 0.6, 2, 0.006);
          br.children.push(sb);
          branches.push(sb);
        }
      }
    }
  } else {
    trunk = grow(sp, r, [0, 0, 0], norm(lean), H * 0.93, sp.trunkR, 0, 0.03);
    branches.push(trunk);
    const t0 = sp.crownBase / (H * 0.93);
    let phi = r() * Math.PI * 2;
    for (let k = 0; k < sp.n1; k++) {
      const t = lerp(t0, 0.96, (k + r() * 0.8) / sp.n1);
      phi += 137.5 * DEG + (r() - 0.5) * 0.5;
      const a = at(trunk, t);
      const tc = (t - t0) / (1 - t0);
      const tilt = lerp(sp.a1[0], sp.a1[1], tc) * DEG + (r() - 0.5) * 0.2;
      const d = norm([Math.sin(tilt) * Math.cos(phi), Math.cos(tilt), Math.sin(tilt) * Math.sin(phi)]);
      let L = env.reach(a.p, d) * lerp(0.82, 1.0, r());
      if (sp.clump) L *= 1.05;
      if (L < 0.6) continue;
      const br = grow(sp, r, a.p, d, L, Math.min(a.r * 0.6, 0.04 + L * 0.022), 1, 0.015);
      trunk.children.push(br);
      branches.push(br);
      spawnChildren(sp, r, env, br, 2, branches, sp.n2, [sp.a2, sp.a2]);
    }
  }
  return { env, branches };
}

/** Child branches along parent b: count ~ density per metre, angled away, reaching the envelope. */
function spawnChildren(sp, r, env, b, level, out, perMetre, angles) {
  if (level > 3) return;
  const n = Math.max(1, Math.round(b.L * perMetre * (level === 2 ? 1 : 0.8)));
  let phi = r() * Math.PI * 2;
  for (let k = 0; k < n; k++) {
    const t = lerp(0.18, 0.95, (k + r()) / n);
    const a = at(b, t);
    phi += 137.5 * DEG;
    const ang = lerp(angles[0], angles[1], r()) * DEG * lerp(0.8, 1.2, r());
    const side = rot(perp(a.d), a.d, phi);
    let d = norm(add(rot(a.d, side, ang), [0, sp.up * 0.6, 0]));
    const room = env.reach(a.p, d);
    const L = Math.min(room * lerp(0.75, 1.0, r()), b.L * (1 - t) * 0.9 + 0.6);
    if (L < 0.5) continue;
    const c = grow(sp, r, a.p, d, L, Math.min(a.r * 0.7, 0.015 + L * 0.02), level, 0.008);
    b.children.push(c);
    out.push(c);
    if (level < 3 && c.L > 2.2) spawnChildren(sp, r, env, c, level + 1, out, sp.n2 * 0.8, [sp.a2, sp.a2]);
  }
}

// ---------------------------------------------------------------------------
// mesh building
// ---------------------------------------------------------------------------
class Mesh {
  constructor() {
    this.pos = [];
    this.nrm = [];
    this.uv = [];
    this.col = [];
    this.sway = [];
    this.idx = [];
  }
  get count() {
    return this.pos.length / 3;
  }
  v(p, n, uv, c, s) {
    this.pos.push(...p);
    this.nrm.push(...n);
    this.uv.push(...uv);
    this.col.push(...c);
    this.sway.push(s);
    return this.count - 1;
  }
}

const swayAt = (sp, y, extra = 0) => Math.min(1, Math.max(0, Math.pow(Math.max(0, y - sp.crownBase * 0.5) / (sp.height - sp.crownBase * 0.5), 1.3) + extra));

/**
 * Bark tube along branch b with `sides` faces, its rings at least `seg` m apart
 * (the skeleton is finer than the mesh needs; the root flare keeps its rings).
 */
function tube(m, sp, b, sides, seg) {
  const keep = [0];
  let acc = 0;
  for (let i = 1; i < b.pts.length; i++) {
    acc += len(sub(b.pts[i], b.pts[i - 1]));
    if (i === b.pts.length - 1 || acc >= seg || (b.level === 0 && b.pts[i][1] < 1.2)) keep.push(i), (acc = 0);
  }
  const pts = keep.map((i) => b.pts[i]);
  const rad = keep.map((i) => b.rad[i]);
  if (b.level === 0) pts.splice(1, 0, lerpV(pts[0], pts[1], 0.35)), rad.splice(1, 0, lerp(rad[0], rad[1], 0.35));
  const N = pts.length;
  // frames along the polyline (parallel transport)
  let d = norm(sub(pts[1], pts[0]));
  let u = perp(d);
  let vlen = 0;
  const rings = [];
  for (let i = 0; i < N; i++) {
    const di = i < N - 1 ? norm(sub(pts[i + 1], pts[i])) : d;
    const dd = i === 0 ? di : norm(add(d, di));
    u = norm(sub(u, mul(dd, dot(u, dd))));
    const w = cross(dd, u);
    if (i > 0) vlen += len(sub(pts[i], pts[i - 1]));
    let rr = rad[i];
    if (b.level === 0 && pts[i][1] < 0.8) rr *= 1 + 0.45 * Math.pow(1 - pts[i][1] / 0.8, 2); // root flare
    const circ = 2 * Math.PI * rr;
    const reps = Math.max(1, Math.round(circ / 0.9));
    const ring = [];
    for (let s = 0; s <= sides; s++) {
      const a = (s / sides) * Math.PI * 2;
      const n = add(mul(u, Math.cos(a)), mul(w, Math.sin(a)));
      const p = add(pts[i], mul(n, rr));
      const inCrown = b.level > 0 ? 0.78 : pts[i][1] < 1 ? 0.82 + 0.18 * pts[i][1] : 1;
      const c = Math.round(255 * inCrown);
      ring.push(m.v(p, n, [(s / sides) * reps, vlen / 0.9], [c, c, c, 255], swayAt(sp, p[1]) * (b.level ? 1 : 0.6)));
    }
    rings.push(ring);
    d = di;
  }
  for (let i = 0; i < N - 1; i++) {
    for (let s = 0; s < sides; s++) {
      const a = rings[i][s], bb = rings[i][s + 1], c = rings[i + 1][s], e = rings[i + 1][s + 1];
      m.idx.push(a, c, bb, bb, c, e);
    }
  }
}

/**
 * Leaf cards: positions along the outer parts of the finest branches.
 * Returns [{ p, up (unit, along the twig), side (unit) }].
 */
function cardSpots(sp, skel, r) {
  const spots = [];
  const maxLevel = Math.max(...skel.branches.map((b) => b.level));
  for (const b of skel.branches) {
    const fine = b.level >= Math.max(1, maxLevel - 1) || (b.level === 1 && b.children.length < 2) || sp.form === 'whorled';
    if (!fine && b.level < 1) continue;
    const from = sp.clump ? 0.55 : sp.form === 'whorled' ? 0.15 : fine ? 0.25 : 0.6;
    const step = sp.card * 0.36 / sp.density;
    for (let s = b.L * from; s <= b.L + 0.01; s += step * lerp(0.7, 1.3, r())) {
      const a = at(b, Math.min(1, s / b.L));
      const ph = r() * Math.PI * 2;
      // the twig points out of the branch, forward and a little up
      let up = norm(add(add(mul(a.d, 0.7), mul(rot(perp(a.d), a.d, ph), 0.9)), [0, 0.25 + sp.up, 0]));
      if (sp.form === 'whorled') up = norm(add(a.d, [(r() - 0.5) * 0.6, (r() - 0.5) * 0.3, (r() - 0.5) * 0.6]));
      let side = norm(cross(up, norm([r() - 0.5, sp.form === 'whorled' ? 2 : r() - 0.3, r() - 0.5])));
      if (sp.clump) {
        // pine: needle masses held out flat-ish at the branch ends, as a crossed pair
        const h = norm([a.d[0], 0, a.d[2]]);
        up = norm(add(h, [0, 0.45 + r() * 0.5, 0]));
        side = norm(cross(up, [0, 1, 0]));
        spots.push({ p: a.p, up, side: norm(cross(up, side)), tip: s / b.L });
      }
      spots.push({ p: a.p, up, side, tip: s / b.L });
    }
  }
  return spots;
}

function leafCards(m, sp, env, spots, sizeMul, keep, r) {
  const cy = sp.crownBase + (sp.height - sp.crownBase) * 0.45;
  for (const sk of spots) {
    if (r() > keep) continue;
    const S = sp.card * sizeMul * lerp(0.85, 1.15, r());
    const cell = Math.floor(r() * 4);
    const u0 = (cell % 2) * 0.5, v0 = Math.floor(cell / 2) * 0.5;
    const base = sub(sk.p, mul(sk.up, S * 0.08));
    const hw = mul(sk.side, S * 0.5);
    const top = add(base, mul(sk.up, S));
    const P = [sub(base, hw), add(base, hw), add(top, hw), sub(top, hw)];
    // crown-ambient occlusion: dark deep inside and underneath, light at the rim and top
    const mid = add(base, mul(sk.up, S * 0.5));
    const rr = env.radius(mid[1], mid[0], mid[2]) || sp.R * 0.3;
    const rho = Math.min(1, Math.hypot(mid[0], mid[2]) / Math.max(0.5, rr));
    const t = Math.min(1, Math.max(0, (mid[1] - sp.crownBase) / (sp.height - sp.crownBase)));
    const ao = (0.42 + 0.58 * Math.pow(rho, 0.8)) * (0.72 + 0.28 * t) * lerp(0.88, 1.1, r());
    const warm = (r() - 0.5) * 0.12;
    const c = [Math.min(255, Math.round(255 * ao * (1 + warm))), Math.min(255, Math.round(255 * ao)), Math.min(255, Math.round(255 * ao * (1 - warm))), 255];
    const fn = norm(cross(sk.side, sk.up));
    const ids = P.map((p, k) => {
      const out = norm([p[0], (p[1] - cy) * 0.7, p[2]]);
      const n = norm(add(mul(out, 0.8), mul(fn, 0.2)));
      const uv = [[u0 + 0.01, v0 + 0.49], [u0 + 0.49, v0 + 0.49], [u0 + 0.49, v0 + 0.01], [u0 + 0.01, v0 + 0.01]][k];
      return m.v(p, n, uv, c, 2 + swayAt(sp, p[1], 0.12 + 0.1 * (k > 1)));
    });
    m.idx.push(ids[0], ids[1], ids[2], ids[0], ids[2], ids[3]);
  }
}

function buildLods(sp) {
  const skel = buildSkeleton(sp);
  const r = rng(sp.seed * 31 + 7);
  const spots = cardSpots(sp, skel, r);
  const lods = [];
  // fine twigs are hidden in the leaf cards (which carry their own twigs), so
  // only limbs and branches that can be seen get bark
  const cfg = [
    { sides: [8, 5, 4, 3], seg: [0.9, 1.1, 1.4, 1.8], minR: 0.022, cards: 1, size: 1 },
    { sides: [6, 4, 3, 0], seg: [1.6, 1.8, 2.4, 3], minR: 0.04, cards: 0.36, size: 1.5 },
    { sides: [4, 3, 0, 0], seg: [3, 3.5, 4, 4], minR: 0.09, cards: 0.12, size: 2.4 },
  ];
  for (const c of cfg) {
    const bark = new Mesh();
    for (const b of skel.branches) {
      const sides = c.sides[Math.min(3, b.level)];
      if (!sides || b.rad[0] < c.minR) continue;
      tube(bark, sp, b, sides, c.seg[Math.min(3, b.level)]);
    }
    const leaves = new Mesh();
    leafCards(leaves, sp, skel.env, spots, c.size, c.cards, rng(sp.seed * 101 + lods.length));
    lods.push({ bark, leaves });
  }
  // real extents
  let maxY = 0, maxR = 0, minLeafY = Infinity;
  const L0 = lods[0].leaves;
  for (let i = 0; i < L0.count; i++) {
    const x = L0.pos[i * 3], y = L0.pos[i * 3 + 1], z = L0.pos[i * 3 + 2];
    maxY = Math.max(maxY, y);
    maxR = Math.max(maxR, Math.hypot(x, z));
    minLeafY = Math.min(minLeafY, y);
  }
  // crown radius = 90th percentile of leaf distance (a few stray cards shouldn't count)
  const ds = [];
  for (let i = 0; i < L0.count; i++) ds.push(Math.hypot(L0.pos[i * 3], L0.pos[i * 3 + 2]));
  ds.sort((a, b) => a - b);
  return { lods, height: maxY, crownRadius: ds[Math.floor(ds.length * 0.9)], crownBase: minLeafY };
}

// ---------------------------------------------------------------------------
// glTF
// ---------------------------------------------------------------------------
async function writeVariant(sp) {
  const { lods, height, crownRadius, crownBase } = buildLods(sp);
  const chunks = [];
  let off = 0;
  const views = []; // per lod: list of bufferViews
  const pushView = (typed, target) => {
    const b = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    const v = { buffer: 0, byteOffset: off, byteLength: b.length, target };
    chunks.push(b);
    off += b.length;
    const pad = (4 - (off % 4)) % 4;
    if (pad) chunks.push(Buffer.alloc(pad)), (off += pad);
    return v;
  };
  const docs = [];
  for (let li = 0; li < lods.length; li++) {
    const g = {
      asset: { version: '2.0', generator: 'CesiumLiverpool tools/build-tree-models.mjs', copyright: 'Textures: ambientCG (CC0 1.0); geometry generated' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name: `${sp.name}_lod${li}` }],
      meshes: [{ primitives: [] }],
      materials: [
        { name: 'bark', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1 } },
        { name: 'leaves', pbrMetallicRoughness: { baseColorTexture: { index: 1 }, metallicFactor: 0, roughnessFactor: 0.9 }, alphaMode: 'MASK', alphaCutoff: 0.42, doubleSided: true },
      ],
      textures: [
        { sampler: 0, source: 0 },
        { sampler: 1, source: 1 },
      ],
      samplers: [
        { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 },
        { magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 },
      ],
      images: [{ uri: `bark_${sp.bark}.jpg` }, { uri: `leaves_${sp.leaves}.png` }],
      buffers: [{ uri: `${sp.name}.bin`, byteLength: 0 }],
      bufferViews: [],
      accessors: [],
      extras: {},
    };
    let tris = 0;
    for (const [mi, m] of [lods[li].bark, lods[li].leaves].entries()) {
      if (!m.count) continue;
      const P = new Float32Array(m.pos);
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < P.length; i++) (mn[i % 3] = Math.min(mn[i % 3], P[i])), (mx[i % 3] = Math.max(mx[i % 3], P[i]));
      const acc = (typed, type, ctype, extra = {}, target = 34962) => {
        g.bufferViews.push(pushView(typed, target));
        g.accessors.push({ bufferView: g.bufferViews.length - 1, componentType: ctype, count: typed.length / { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[type], type, ...extra });
        return g.accessors.length - 1;
      };
      const big = m.count > 65535;
      const prim = {
        attributes: {
          POSITION: acc(P, 'VEC3', 5126, { min: mn, max: mx }),
          NORMAL: acc(new Float32Array(m.nrm), 'VEC3', 5126),
          TEXCOORD_0: acc(new Float32Array(m.uv), 'VEC2', 5126),
          COLOR_0: acc(new Uint8Array(m.col), 'VEC4', 5121, { normalized: true }),
          _SWAY: acc(new Float32Array(m.sway), 'SCALAR', 5126),
        },
        indices: acc(big ? new Uint32Array(m.idx) : new Uint16Array(m.idx), 'SCALAR', big ? 5125 : 5123, {}, 34963),
        material: mi,
      };
      g.meshes[0].primitives.push(prim);
      tris += m.idx.length / 3;
    }
    g.extras = { height: +height.toFixed(3), crownRadius: +crownRadius.toFixed(3), crownBase: +crownBase.toFixed(3), triangles: tris, species: sp.label };
    docs.push(g);
  }
  const bin = Buffer.concat(chunks);
  for (const [li, g] of docs.entries()) {
    g.buffers[0].byteLength = bin.length;
    await writeFile(path.join(OUT, `${sp.name}${li ? `_lod${li}` : ''}.gltf`), JSON.stringify(g));
  }
  await writeFile(path.join(OUT, `${sp.name}.bin`), bin);
  console.log(`${sp.name.padEnd(12)} ${sp.label.padEnd(18)} h ${height.toFixed(1)} m, crown r ${crownRadius.toFixed(1)} m from ${crownBase.toFixed(1)} m, triangles ${docs.map((d) => d.extras.triangles).join(' / ')}, ${(bin.length / 1024).toFixed(0)} KB`);
}

for (const sp of VARIANTS) await writeVariant(sp);
