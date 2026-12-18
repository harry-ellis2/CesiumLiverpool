// Models used only by the scene planner, written to assets/models/planner/:
//  - people standing or walking, frozen in one pose. The animated characters in
//    assets/models/streetlife rest in a T-pose and need a skinning pass every
//    frame; the planner wants still figures that can be drawn many at a time, so
//    the pose is baked into the vertices here;
//  - simple street and site furniture made from boxes and lathed shapes.
//   node tools/build-planner-models.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportGlb, parseGlb, readAccessor } from '../js/features/planner/glb.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'assets/models/planner');
mkdirSync(OUT, { recursive: true });

// ---- people ----

const mul = (a, b) => {
  const r = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let i = 0; i < 4; i++) for (let k = 0; k < 4; k++) r[c * 4 + i] += a[k * 4 + i] * b[c * 4 + k];
  return r;
};
function trs(n) {
  if (n.matrix) return n.matrix;
  const [x, y, z, w] = n.rotation || [0, 0, 0, 1], [sx, sy, sz] = n.scale || [1, 1, 1], t = n.translation || [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    t[0], t[1], t[2], 1];
}
const toSrgb = (v) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));

/** Skin a character at `time` (0-1 of the clip) and return one still mesh, z up. */
function pose(file, clip, time) {
  const g = parseGlb(readFileSync(path.join(ROOT, 'assets/models/streetlife', file)));
  const { json } = g;
  const nodes = json.nodes.map((n) => ({ ...n }));
  const anim = json.animations.find((a) => a.name === clip);
  for (const ch of anim.channels) {
    const s = anim.samplers[ch.sampler];
    const times = readAccessor(g, s.input), vals = readAccessor(g, s.output);
    const w = vals.length / times.length;
    const t = time * times.at(-1);
    let i = 0;
    while (i < times.length - 2 && times[i + 1] < t) i++;
    const f = times.length > 1 ? Math.min(1, Math.max(0, (t - times[i]) / (times[i + 1] - times[i] || 1))) : 0;
    const a = vals.slice(i * w, i * w + w), b = times.length > 1 ? vals.slice((i + 1) * w, (i + 2) * w) : a;
    const flip = w === 4 && a.reduce((q, x, k) => q + x * b[k], 0) < 0 ? -1 : 1;
    let v = [...a].map((x, k) => x * (1 - f) + b[k] * flip * f);
    if (w === 4) v = v.map((x) => x / Math.hypot(...v));
    nodes[ch.target.node][ch.target.path] = v;
  }
  const world = [];
  const walk = (i, parent) => {
    world[i] = mul(parent, trs(nodes[i]));
    for (const c of nodes[i].children || []) walk(c, world[i]);
  };
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const r of json.scenes[0].nodes) walk(r, I);

  const m = { name: file.replace('.glb', ''), positions: [], normals: [], colors: [], indices: [] };
  nodes.forEach((n) => {
    if (n.mesh === undefined) return;
    const skin = json.skins[n.skin];
    const ibm = readAccessor(g, skin.inverseBindMatrices);
    const J = skin.joints.map((j, k) => mul(world[j], [...ibm.slice(k * 16, k * 16 + 16)]));
    for (const p of json.meshes[n.mesh].primitives) {
      const P = readAccessor(g, p.attributes.POSITION), N = readAccessor(g, p.attributes.NORMAL);
      const JI = readAccessor(g, p.attributes.JOINTS_0), W = readAccessor(g, p.attributes.WEIGHTS_0);
      const pbr = json.materials[p.material].pbrMetallicRoughness;
      if (pbr.baseColorTexture) console.warn(`${file}: material ${p.material} has a texture, using its factor only`);
      const col = (pbr.baseColorFactor || [1, 1, 1]).slice(0, 3).map(toSrgb);
      const base = m.positions.length / 3;
      for (let i = 0; i < P.length / 3; i++) {
        const o = [0, 0, 0], q = [0, 0, 0];
        let sum = 0;
        for (let k = 0; k < 4; k++) {
          const w = W[i * 4 + k];
          if (!w) continue;
          sum += w;
          const M = J[JI[i * 4 + k]];
          for (let r = 0; r < 3; r++) {
            o[r] += w * (M[r] * P[i * 3] + M[4 + r] * P[i * 3 + 1] + M[8 + r] * P[i * 3 + 2] + M[12 + r]);
            q[r] += w * (M[r] * N[i * 3] + M[4 + r] * N[i * 3 + 1] + M[8 + r] * N[i * 3 + 2]);
          }
        }
        const l = Math.hypot(...q) || 1;
        // y up -> z up
        m.positions.push(o[0] / sum, -o[2] / sum, o[1] / sum);
        m.normals.push(q[0] / l, -q[2] / l, q[1] / l);
        m.colors.push(...col, 0);
      }
      for (const i of readAccessor(g, p.indices)) m.indices.push(base + i);
    }
  });
  return m;
}

// ---- furniture ----

class Shape {
  positions = [];
  normals = [];
  colors = [];
  indices = [];
  constructor(name) {
    this.name = name;
  }
  v(p, n, c) {
    this.positions.push(...p);
    this.normals.push(...n);
    this.colors.push(...c, 0);
    return this.positions.length / 3 - 1;
  }
  quad(a, b, c, d, col) {
    const u = b.map((x, i) => x - a[i]), v = d.map((x, i) => x - a[i]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(...n) || 1, nn = n.map((x) => x / l);
    const i = [a, b, c, d].map((p) => this.v(p, nn, col));
    this.indices.push(i[0], i[1], i[2], i[0], i[2], i[3]);
  }
  /** Box centred on (x, y), standing on z, optionally turned about its centre. */
  box(x, y, z, w, d, h, hex, turn = 0) {
    const col = rgb(hex), c = Math.cos(turn), s = Math.sin(turn);
    const p = (i, j, k) => [x + (i * w * c) / 2 - (j * d * s) / 2, y + (i * w * s) / 2 + (j * d * c) / 2, z + k * h];
    this.quad(p(-1, -1, 1), p(1, -1, 1), p(1, 1, 1), p(-1, 1, 1), col);
    this.quad(p(-1, 1, 0), p(1, 1, 0), p(1, -1, 0), p(-1, -1, 0), col);
    this.quad(p(-1, -1, 0), p(1, -1, 0), p(1, -1, 1), p(-1, -1, 1), col);
    this.quad(p(1, 1, 0), p(-1, 1, 0), p(-1, 1, 1), p(1, 1, 1), col);
    this.quad(p(1, -1, 0), p(1, 1, 0), p(1, 1, 1), p(1, -1, 1), col);
    this.quad(p(-1, 1, 0), p(-1, -1, 0), p(-1, -1, 1), p(-1, 1, 1), col);
    return this;
  }
  /** Lathe: profile [[radius, z, hex?]...] bottom to top. */
  lathe(x, y, profile, hex, sides = 14) {
    for (let k = 0; k < profile.length - 1; k++) {
      const [r0, z0] = profile[k], [r1, z1] = profile[k + 1];
      const col = rgb(profile[k][2] || hex);
      const l = Math.hypot(r1 - r0, z1 - z0) || 1;
      const nr = (z1 - z0) / l, nz = -(r1 - r0) / l;
      for (let i = 0; i < sides; i++) {
        const a = (i / sides) * Math.PI * 2, b = ((i + 1) / sides) * Math.PI * 2;
        const at = (t, r, z) => this.v([x + r * Math.cos(t), y + r * Math.sin(t), z], [nr * Math.cos(t), nr * Math.sin(t), nz], col);
        const q = [at(a, r0, z0), at(b, r0, z0), at(b, r1, z1), at(a, r1, z1)];
        this.indices.push(q[0], q[1], q[2], q[0], q[2], q[3]);
      }
    }
    return this;
  }
  /** Round bar between two points. */
  bar(a, b, r, hex, sides = 8) {
    const d = b.map((x, i) => x - a[i]), l = Math.hypot(...d), u = d.map((x) => x / l);
    const ref = Math.abs(u[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1];
    const cr = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    let e = cr(ref, u);
    const el = Math.hypot(...e);
    e = e.map((x) => x / el);
    const f = cr(u, e), col = rgb(hex);
    for (let i = 0; i < sides; i++) {
      const at = (t, end) => {
        const n = e.map((x, k) => x * Math.cos(t) + f[k] * Math.sin(t));
        return this.v(end.map((x, k) => x + n[k] * r), n, col);
      };
      const t0 = (i / sides) * Math.PI * 2, t1 = ((i + 1) / sides) * Math.PI * 2;
      const q = [at(t0, a), at(t1, a), at(t1, b), at(t0, b)];
      this.indices.push(q[0], q[1], q[2], q[0], q[2], q[3]);
    }
    return this;
  }
}
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

const cone = new Shape('cone')
  .box(0, 0, 0, 0.4, 0.4, 0.04, '#22252b')
  .lathe(0, 0, [[0.15, 0.04, '#f0521d'], [0.115, 0.26, '#f4f4f0'], [0.085, 0.43, '#f0521d'], [0.03, 0.74, '#f0521d'], [0, 0.75]], '#f0521d');

const barrier = new Shape('barrier'); // red and white site barrier, 2 m along x
for (const z of [0.95, 0.5]) for (let i = 0; i < 8; i++) barrier.box(-0.875 + i * 0.25, 0, z, 0.25, 0.05, 0.16, i % 2 ? '#f2f2ee' : '#d8321f');
for (const x of [-0.9, 0.9]) barrier.box(x, 0, 0.05, 0.06, 0.06, 1.1, '#d9d9d4').box(x, 0, 0, 0.2, 0.6, 0.06, '#2a2c31');

const bollard = new Shape('bollard').lathe(0, 0, [[0.1, 0], [0.1, 0.06], [0.075, 0.08], [0.07, 0.82, '#e9e6da'], [0.07, 0.9], [0.085, 0.93], [0.07, 1.02], [0, 1.06]], '#1d2026');

const bin = new Shape('bin').lathe(0, 0, [[0.2, 0], [0.26, 0.05], [0.28, 0.9, '#c9a44a'], [0.28, 0.94], [0.3, 1.0], [0.22, 1.16], [0, 1.22]], '#1e2a24');

const planter = new Shape('planter').box(0, 0, 0, 2, 0.8, 0.55, '#8a5f3c').box(0, 0, 0.55, 1.86, 0.66, 0.03, '#3a2b20');
for (let i = 0; i < 9; i++) {
  const x = -0.8 + i * 0.2, y = i % 2 ? 0.13 : -0.13, h = 0.28 + ((i * 7) % 5) * 0.06;
  planter.lathe(x, y, [[0.03, 0.56], [0.16, 0.56 + h * 0.45], [0.13, 0.56 + h * 0.8], [0, 0.56 + h]], ['#4c7a36', '#5d8f3f', '#3f6a33'][i % 3], 8);
  if (i % 3 === 1) planter.lathe(x, y, [[0.05, 0.54 + h], [0.05, 0.58 + h], [0, 0.6 + h]], '#d8568f', 6);
}

const stand = new Shape('cycle-stand'); // three Sheffield stands, 1 m apart along x
for (const x of [-1, 0, 1]) {
  stand.bar([x, -0.36, 0], [x, -0.36, 0.7], 0.025, '#aeb4ba').bar([x, 0.36, 0], [x, 0.36, 0.7], 0.025, '#aeb4ba');
  stand.bar([x, -0.36, 0.7], [x, -0.28, 0.78], 0.025, '#aeb4ba').bar([x, 0.36, 0.7], [x, 0.28, 0.78], 0.025, '#aeb4ba').bar([x, -0.28, 0.78], [x, 0.28, 0.78], 0.025, '#aeb4ba');
}

// the bus shelter faces +x... its long side runs along y, open to the kerb at +x
const shelter = new Shape('bus-shelter');
for (const y of [-1.9, 0, 1.9]) shelter.box(-0.6, y, 0, 0.07, 0.07, 2.35, '#33383f');
for (const y of [-1.9, 1.9]) shelter.box(0.5, y, 0, 0.07, 0.07, 2.35, '#33383f');
for (const y of [-0.95, 0.95]) shelter.box(-0.6, y, 0.35, 0.03, 1.82, 1.8, '#a9c4cc');
shelter.box(-0.05, -1.9, 0.35, 1.02, 0.03, 1.8, '#a9c4cc').box(-0.03, 0, 2.35, 1.45, 4.1, 0.1, '#3c424a').box(-0.35, 0, 0.45, 0.35, 2.6, 0.05, '#c8402c');
for (const y of [-1.1, 1.1]) shelter.box(-0.35, y, 0, 0.05, 0.05, 0.45, '#33383f');
shelter.box(0.75, 1.9, 2.1, 0.04, 0.5, 0.5, '#f0c419').box(0.75, 1.9, 0, 0.07, 0.07, 2.6, '#33383f');

const table = new Shape('picnic-table').box(0, 0, 0.72, 1.8, 0.75, 0.05, '#9a6c42').box(0, 0.65, 0.43, 1.8, 0.28, 0.05, '#9a6c42').box(0, -0.65, 0.43, 1.8, 0.28, 0.05, '#9a6c42');
for (const x of [-0.65, 0.65]) {
  table.bar([x, -0.65, 0], [x, 0.22, 0.72], 0.04, '#6e4b2c').bar([x, 0.65, 0], [x, -0.22, 0.72], 0.04, '#6e4b2c').box(x, 0, 0.38, 0.06, 1.5, 0.08, '#6e4b2c');
}

const hoarding = new Shape('hoarding').box(0, 0, 0, 4.8, 0.05, 2.4, '#2d6fb3').box(0, 0, 1.5, 4.8, 0.06, 0.35, '#f2f4f6');
for (const x of [-2.2, -0.75, 0.75, 2.2]) hoarding.box(x, 0.1, 0, 0.1, 0.1, 2.3, '#a98a5e').bar([x, 0.1, 2], [x, 1, 0], 0.04, '#a98a5e');

// tower crane: 45 m to the jib, 40 m reach along +x
const crane = new Shape('tower-crane').box(0, 0, 0, 6, 6, 0.8, '#b9b9b2');
{
  const Y = '#f2b705', s = 0.9;
  const lattice = (p, q, n, w) => {
    // square lattice from p to q (along z or x) with diagonals
    const alongX = Math.abs(q[0] - p[0]) > 1;
    const at = (t, i, j) => (alongX ? [p[0] + (q[0] - p[0]) * t, p[1] + i * w, p[2] + j * w] : [p[0] + i * w, p[1] + j * w, p[2] + (q[2] - p[2]) * t]);
    const C = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (const [i, j] of C) crane.bar(at(0, i, j), at(1, i, j), 0.11, Y, 4);
    for (let k = 0; k < n; k++) C.forEach(([i, j], e) => crane.bar(at(k / n, i, j), at((k + 1) / n, ...C[(e + 1) % 4]), 0.06, Y, 4));
  };
  lattice([0, 0, 0.8], [0, 0, 43], 14, s);
  lattice([-12, 0, 45], [40, 0, 45], 20, 0.6);
  crane.box(0, 0, 43, 2.4, 2.4, 1.4, '#4b5058').box(1.3, 1.6, 42, 1.6, 1.4, 2, '#e8ecef').box(-10.5, 0, 42.8, 2.6, 2, 2, '#8d8f8c');
  crane.bar([0, 0, 45.6], [0, 0, 52], 0.25, Y, 6).bar([0, 0, 52], [30, 0, 45.6], 0.06, '#30343a', 4).bar([0, 0, 52], [-11, 0, 45.6], 0.06, '#30343a', 4);
  crane.box(24, 0, 44, 1.4, 1.2, 0.4, '#4b5058').bar([24, 0, 44], [24, 0, 22], 0.04, '#30343a', 4).box(24, 0, 21.2, 0.5, 0.3, 0.8, '#d8321f');
}

const people = [
  ['person-a', 'man.glb', 'idle', 0.2],
  ['person-b', 'woman.glb', 'walk', 0.15],
  ['person-c', 'casual.glb', 'walk', 0.6],
  ['person-d', 'business.glb', 'idle', 0.3],
  ['person-e', 'woman-b.glb', 'idle', 0.2],
  ['person-f', 'woman-c.glb', 'walk', 0.12],
].map(([name, ...a]) => ({ ...pose(...a), name }));

for (const m of [cone, barrier, bollard, bin, planter, stand, shelter, table, hoarding, crane, ...people]) {
  const glb = exportGlb([m]);
  writeFileSync(path.join(OUT, `${m.name}.glb`), glb);
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  m.positions.forEach((v, i) => ((lo[i % 3] = Math.min(lo[i % 3], v)), (hi[i % 3] = Math.max(hi[i % 3], v))));
  console.log(m.name.padEnd(14), `${(glb.length / 1024).toFixed(0)} KB`.padStart(7), `${m.indices.length / 3} triangles`.padStart(16), ' box', JSON.stringify([...lo, ...hi].map((v) => +v.toFixed(2))));
}
