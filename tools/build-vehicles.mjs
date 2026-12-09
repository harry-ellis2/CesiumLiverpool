// Builds the traffic vehicle models in assets/models/vehicles/ (see CREDITS.md there).
//
//   node tools/build-vehicles.mjs <dir with the Quaternius GLBs>
//
// The source folder must hold the CC0 Quaternius "Cars" models downloaded from
// poly.pizza as q_car_a.glb (NormalCar2), q_car_b.glb (NormalCar1), q_suv.glb
// and q_taxi.glb. The other vehicles (black cab, double-decker and single-deck
// buses, van, lorry, ambulance) are generated here from simple profiles.
//
// Every output model is ONE mesh primitive with ONE material and per-vertex
// colours (one draw call per vehicle), in Cesium's native frame: +X forward,
// +Y left, +Z up, origin on the ground under the vehicle centre, metres. Load
// with { upAxis: Axis.Z, forwardAxis: Axis.X }. Parts that the viewer
// recolours or lights are marked with pure key colours (see KEY); the traffic
// feature's custom shader replaces them (paint = Model.color, lights glow at night).

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'models', 'vehicles');
const SRC = process.argv[2];

/** Key colours (linear RGB 0..1) understood by the custom shader in js/features/traffic.js. */
const KEY = {
  paint: [1, 0, 1],
  glass: [1, 0, 0],
  head: [0, 1, 1],
  tail: [0, 1, 0],
  beacon: [0, 0, 1],
  sign: [1, 1, 0],
};
const C = {
  tyre: [0.018, 0.018, 0.02],
  hub: [0.32, 0.33, 0.35],
  trim: [0.035, 0.037, 0.04],
  grille: [0.06, 0.062, 0.065],
  chrome: [0.45, 0.46, 0.48],
  chassis: [0.03, 0.03, 0.032],
  trailer: [0.78, 0.79, 0.8],
  hiYellow: [0.85, 0.75, 0.0],
  green: [0.0, 0.22, 0.06],
  white: [0.82, 0.82, 0.82],
  plate: [0.75, 0.65, 0.05],
};

// ---------------------------------------------------------------------------
// Mesh builder (flat-shaded triangles, vertex colours)
// ---------------------------------------------------------------------------

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

class Mesh {
  constructor() {
    this.tris = []; // [p0, p1, p2, color, normal]
  }
  /** Triangle; if `centre` is given the winding is flipped so the face points away from it. */
  tri(a, b, c, color, centre) {
    let n = cross(sub(b, a), sub(c, a));
    if (Math.hypot(...n) < 1e-9) return;
    n = norm(n);
    if (centre) {
      const m = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
      if (dot(n, sub(m, centre)) < 0) {
        [b, c] = [c, b];
        n = [-n[0], -n[1], -n[2]];
      }
    }
    this.tris.push([a, b, c, color, n]);
  }
  quad(a, b, c, d, color, centre) {
    this.tri(a, b, c, color, centre);
    this.tri(a, c, d, color, centre);
  }
  /** Simple polygon (ear clipping in the plane given by dropping axis `drop`). */
  poly(pts, color, centre, drop) {
    const ax = [0, 1, 2].filter((i) => i !== drop);
    const P = pts.map((p) => [p[ax[0]], p[ax[1]]]);
    let area = 0;
    for (let i = 0; i < P.length; i++) {
      const [x0, y0] = P[i];
      const [x1, y1] = P[(i + 1) % P.length];
      area += x0 * y1 - x1 * y0;
    }
    const idx = P.map((_, i) => i);
    if (area < 0) idx.reverse();
    const inTri = (p, a, b, c) => {
      const s = (u, v, w) => (v[0] - u[0]) * (w[1] - u[1]) - (v[1] - u[1]) * (w[0] - u[0]);
      return s(a, b, p) >= 0 && s(b, c, p) >= 0 && s(c, a, p) >= 0;
    };
    let guard = 0;
    while (idx.length > 3 && guard++ < 1000) {
      let clipped = false;
      for (let i = 0; i < idx.length; i++) {
        const i0 = idx[(i + idx.length - 1) % idx.length];
        const i1 = idx[i];
        const i2 = idx[(i + 1) % idx.length];
        const a = P[i0], b = P[i1], c = P[i2];
        if ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) <= 1e-12) continue; // reflex
        if (idx.some((j) => j !== i0 && j !== i1 && j !== i2 && inTri(P[j], a, b, c))) continue;
        this.tri(pts[i0], pts[i1], pts[i2], color, centre);
        idx.splice(i, 1);
        clipped = true;
        break;
      }
      if (!clipped) break;
    }
    if (idx.length === 3) this.tri(pts[idx[0]], pts[idx[1]], pts[idx[2]], color, centre);
  }
  box(x0, x1, y0, y1, z0, z1, color, { bottom = false } = {}) {
    const c = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
    const v = (x, y, z) => [x, y, z];
    this.quad(v(x0, y0, z1), v(x1, y0, z1), v(x1, y1, z1), v(x0, y1, z1), color, c); // top
    if (bottom) this.quad(v(x0, y0, z0), v(x1, y0, z0), v(x1, y1, z0), v(x0, y1, z0), color, c);
    this.quad(v(x1, y0, z0), v(x1, y1, z0), v(x1, y1, z1), v(x1, y0, z1), color, c); // front
    this.quad(v(x0, y0, z0), v(x0, y1, z0), v(x0, y1, z1), v(x0, y0, z1), color, c); // back
    this.quad(v(x0, y1, z0), v(x1, y1, z0), v(x1, y1, z1), v(x0, y1, z1), color, c); // left
    this.quad(v(x0, y0, z0), v(x1, y0, z0), v(x1, y0, z1), v(x0, y0, z1), color, c); // right
  }
  /** Wheel: cylinder along Y centred at (x, y, r). */
  wheel(x, y, r, w, n = 12) {
    const y0 = y - w / 2;
    const y1 = y + w / 2;
    const out = y > 0 ? y1 : y0; // outer face gets the hub
    const c = [x, y, r];
    const ring = (yy, rr) => Array.from({ length: n }, (_, i) => [x + rr * Math.cos((i / n) * 2 * Math.PI), yy, r + rr * Math.sin((i / n) * 2 * Math.PI)]);
    const a = ring(y0, r);
    const b = ring(y1, r);
    for (let i = 0; i < n; i++) this.quad(a[i], a[(i + 1) % n], b[(i + 1) % n], b[i], C.tyre, c);
    const inner = out === y1 ? a : b;
    this.poly(inner, C.tyre, c, 1);
    const hubOut = ring(out + (out === y1 ? 0.005 : -0.005), r * 0.62);
    const rimOut = out === y1 ? b : a;
    for (let i = 0; i < n; i++) this.quad(rimOut[i], rimOut[(i + 1) % n], hubOut[(i + 1) % n], hubOut[i], C.tyre, [x, out - (out === y1 ? 1 : -1), r]);
    this.poly(hubOut, C.hub, [x, out === y1 ? out - 1 : out + 1, r], 1);
  }
  /**
   * Body from a side profile [[x, z], ...] (a simple polygon) extruded across
   * the width; halfW(z) gives the half width at each height (tumblehome).
   * stripColor(i) colours the strip between profile points i and i+1.
   */
  body(profile, halfW, sideColor, stripColor = () => sideColor) {
    const n = profile.length;
    const cx = profile.reduce((s, p) => s + p[0], 0) / n;
    const cz = profile.reduce((s, p) => s + p[1], 0) / n;
    const L = profile.map(([x, z]) => [x, halfW(z), z]);
    const R = profile.map(([x, z]) => [x, -halfW(z), z]);
    this.poly(L, sideColor, [cx, 0, cz], 1);
    this.poly(R, sideColor, [cx, 0, cz], 1);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const mid = [(profile[i][0] + profile[j][0]) / 2, (profile[i][1] + profile[j][1]) / 2];
      // Point just inside the strip, for orienting it outwards.
      const inside = [cx + (mid[0] - cx) * 0.5, 0, cz + (mid[1] - cz) * 0.5];
      this.quad(L[i], L[j], R[j], R[i], stripColor(i), inside);
    }
  }
  /** Flat panel (windows, decals) on the left and right sides following halfW, offset outwards. */
  sidePanel(pts, halfW, color, { off = 0.012, sides = [1, -1] } = {}) {
    for (const s of sides) {
      const P = pts.map(([x, z]) => [x, s * (halfW(z) + off), z]);
      this.poly(P, color, [pts[0][0], 0, pts[0][1]], 1);
    }
  }
  /** Flat panel on a face perpendicular to X (front or back) at x, given [y, z] points. */
  endPanel(x, pts, color, dir) {
    const P = pts.map(([y, z]) => [x, y, z]);
    this.poly(P, color, [x - dir, 0, pts[0][1]], 0);
  }
  merge(other) {
    this.tris.push(...other.tris);
    return this;
  }
}

// ---------------------------------------------------------------------------
// GLB writer: one primitive, POSITION float, NORMAL int8 (KHR_mesh_quantization),
// COLOR_0 uint8 normalised, uint16/uint32 indices.
// ---------------------------------------------------------------------------

function writeGlb(file, mesh, name) {
  const map = new Map();
  const pos = [];
  const nrm = [];
  const col = [];
  const idx = [];
  const q = (v) => Math.round(v * 1000);
  for (const [a, b, c, color, n] of mesh.tris) {
    const ni = n.map((v) => Math.max(-127, Math.min(127, Math.round(v * 127))));
    const ci = color.map((v) => Math.max(0, Math.min(255, Math.round(v * 255))));
    for (const p of [a, b, c]) {
      const k = `${q(p[0])},${q(p[1])},${q(p[2])},${ni},${ci}`;
      let i = map.get(k);
      if (i === undefined) {
        i = pos.length / 3;
        map.set(k, i);
        pos.push(p[0], p[1], p[2]);
        nrm.push(ni[0], ni[1], ni[2], 0);
        col.push(ci[0], ci[1], ci[2], 255);
      }
      idx.push(i);
    }
  }
  const nv = pos.length / 3;
  const big = nv > 65535;
  const P = Buffer.from(new Float32Array(pos).buffer);
  const N = Buffer.from(new Int8Array(nrm).buffer);
  const K = Buffer.from(new Uint8Array(col).buffer);
  let I = Buffer.from((big ? new Uint32Array(idx) : new Uint16Array(idx)).buffer);
  if (I.length % 4) I = Buffer.concat([I, Buffer.alloc(4 - (I.length % 4))]);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < nv; i++)
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], pos[i * 3 + k]);
      max[k] = Math.max(max[k], pos[i * 3 + k]);
    }
  const bin = Buffer.concat([P, N, K, I]);
  const json = {
    asset: { version: '2.0', generator: 'CesiumLiverpool build-vehicles.mjs' },
    extensionsUsed: ['KHR_mesh_quantization'],
    extensionsRequired: ['KHR_mesh_quantization'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name, mesh: 0 }],
    meshes: [{ name, primitives: [{ attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 }, indices: 3, material: 0 }] }],
    materials: [{ name: 'vehicle', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.55 } }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: P.length, target: 34962 },
      { buffer: 0, byteOffset: P.length, byteLength: N.length, target: 34962 },
      { buffer: 0, byteOffset: P.length + N.length, byteLength: K.length, target: 34962 },
      { buffer: 0, byteOffset: P.length + N.length + K.length, byteLength: idx.length * (big ? 4 : 2), target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: nv, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5120, normalized: true, count: nv, type: 'VEC3', byteStride: undefined },
      { bufferView: 2, componentType: 5121, normalized: true, count: nv, type: 'VEC4' },
      { bufferView: 3, componentType: big ? 5125 : 5123, count: idx.length, type: 'SCALAR' },
    ],
  };
  json.bufferViews[1].byteStride = 4;
  delete json.accessors[1].byteStride;
  let js = Buffer.from(JSON.stringify(json));
  if (js.length % 4) js = Buffer.concat([js, Buffer.alloc(4 - (js.length % 4), 0x20)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(js.length, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(bin.length, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  const out = Buffer.concat([header, jh, js, bh, bin]);
  writeFileSync(path.join(OUT, file), out);
  console.log(`${file}: ${mesh.tris.length} tris, ${nv} verts, ${(out.length / 1024).toFixed(1)} KB, size ${(max[0] - min[0]).toFixed(2)} x ${(max[1] - min[1]).toFixed(2)} x ${(max[2] - min[2]).toFixed(2)} m`);
}

// ---------------------------------------------------------------------------
// Quaternius "Cars" (CC0) -> one primitive, key colours, metres, X forward
// ---------------------------------------------------------------------------

function readGlb(file) {
  const b = readFileSync(file);
  const jl = b.readUInt32LE(12);
  const json = JSON.parse(b.subarray(20, 20 + jl).toString('utf8'));
  const binStart = 20 + jl + 8;
  return { json, bin: b.subarray(binStart) };
}

function accessorData(g, i) {
  const a = g.json.accessors[i];
  const bv = g.json.bufferViews[a.bufferView];
  const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type];
  const T = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array }[a.componentType];
  const stride = bv.byteStride || comps * T.BYTES_PER_ELEMENT;
  const base = g.bin.byteOffset + (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = [];
  const dv = new DataView(g.bin.buffer);
  for (let k = 0; k < a.count; k++) {
    const v = [];
    for (let c = 0; c < comps; c++) {
      const o = base + k * stride + c * T.BYTES_PER_ELEMENT;
      v.push(T === Float32Array ? dv.getFloat32(o, true) : T === Uint32Array ? dv.getUint32(o, true) : T === Uint16Array ? dv.getUint16(o, true) : dv.getUint8(o));
    }
    out.push(v);
  }
  return out;
}

/** Material name -> output colour. The first (named-colour) material is the paint. */
function quaterniusColor(name, isPaint) {
  if (isPaint) return KEY.paint;
  const n = name.toLowerCase();
  if (n.includes('window')) return KEY.glass;
  if (n.includes('headlight') || n.includes('whitelight')) return KEY.head;
  if (n.includes('tail')) return KEY.tail;
  if (n.includes('bluelight')) return KEY.beacon;
  if (n === 'black') return C.tyre;
  if (n === 'grey') return C.trim;
  return null; // use the material colour
}

function convertQuaternius(file, targetLength, extra) {
  const g = readGlb(file);
  const j = g.json;
  const paintMat = 0;
  const tris = [];
  for (const node of j.nodes) {
    if (node.mesh === undefined) continue;
    if (node.rotation || node.scale || node.matrix) throw new Error(`${file}: node transforms not supported`);
    const t = node.translation || [0, 0, 0];
    for (const p of j.meshes[node.mesh].primitives) {
      const pos = accessorData(g, p.attributes.POSITION).map((v) => [v[0] + t[0], v[1] + t[1], v[2] + t[2]]);
      const ind = p.indices !== undefined ? accessorData(g, p.indices).map((v) => v[0]) : pos.map((_, i) => i);
      const m = j.materials[p.material];
      const color = quaterniusColor(m.name, p.material === paintMat) || m.pbrMetallicRoughness.baseColorFactor.slice(0, 3);
      for (let i = 0; i < ind.length; i += 3) tris.push([pos[ind[i]], pos[ind[i + 1]], pos[ind[i + 2]], color, m.name]);
    }
  }
  // Which way is the front? Headlights are at the front (glTF z axis).
  let hz = 0;
  let hn = 0;
  for (const t of tris) if (/headlight/i.test(t[4])) for (const p of t.slice(0, 3)) (hz += p[2]), hn++;
  const front = hz / hn > 0 ? 1 : -1;
  // glTF (x right?, y up, z) -> (X forward, Y left, Z up), a proper rotation.
  const tf = front > 0 ? (p) => [p[2], p[0], p[1]] : (p) => [-p[2], -p[0], p[1]];
  const mesh = new Mesh();
  let mn = [Infinity, Infinity, Infinity];
  let mx = [-Infinity, -Infinity, -Infinity];
  const T = tris.map(([a, b, c, color]) => {
    const r = [tf(a), tf(b), tf(c)];
    for (const p of r) for (let k = 0; k < 3; k++) (mn[k] = Math.min(mn[k], p[k])), (mx[k] = Math.max(mx[k], p[k]));
    return [...r, color];
  });
  const s = targetLength / (mx[0] - mn[0]);
  const cx = (mn[0] + mx[0]) / 2;
  const cy = (mn[1] + mx[1]) / 2;
  const P = (p) => [(p[0] - cx) * s, (p[1] - cy) * s, (p[2] - mn[2]) * s];
  for (const [a, b, c, color] of T) mesh.tri(P(a), P(b), P(c), color);
  const dims = { L: (mx[0] - mn[0]) * s, W: (mx[1] - mn[1]) * s, H: (mx[2] - mn[2]) * s };
  if (extra) extra(mesh, dims);
  return mesh;
}

// ---------------------------------------------------------------------------
// Generated vehicles
// ---------------------------------------------------------------------------

/** London-style hackney carriage (TX4 shape), Liverpool's black cab. */
function blackCab() {
  const m = new Mesh();
  const hw = (z) => (z < 1.0 ? 0.94 : 0.94 - (z - 1.0) * 0.2);
  const prof = [
    [-2.27, 0.3], [2.24, 0.3], [2.31, 0.5], [2.3, 0.8], [2.2, 0.9], [1.5, 1.02], [0.98, 1.66], [0.72, 1.8], [-1.55, 1.81], [-1.95, 1.7], [-2.2, 1.15], [-2.31, 0.95], [-2.32, 0.55],
  ];
  m.body(prof, hw, KEY.paint, (i) => (i === 5 || i === 9 ? KEY.glass : KEY.paint));
  // Side windows: front door, rear door, quarter.
  m.sidePanel([[0.92, 1.08], [0.24, 1.08], [0.24, 1.66], [0.7, 1.66]], hw, KEY.glass);
  m.sidePanel([[0.12, 1.08], [-0.9, 1.08], [-0.9, 1.68], [0.12, 1.68]], hw, KEY.glass);
  m.sidePanel([[-1.02, 1.08], [-1.9, 1.08], [-1.82, 1.6], [-1.55, 1.68], [-1.02, 1.68]], hw, KEY.glass);
  // Grille, bumpers, sills.
  m.endPanel(2.312, [[-0.36, 0.52], [0.36, 0.52], [0.36, 0.82], [-0.36, 0.82]], C.chrome, 1);
  m.box(2.1, 2.36, -0.93, 0.93, 0.28, 0.5, C.trim);
  m.box(-2.36, -2.1, -0.93, 0.93, 0.28, 0.52, C.trim);
  m.box(-1.9, 1.9, -0.95, 0.95, 0.26, 0.36, C.trim);
  // Round-ish headlights, indicators, tail lights, plate.
  for (const s of [1, -1]) {
    m.endPanel(2.305, [[s * 0.5, 0.6], [s * 0.78, 0.6], [s * 0.8, 0.72], [s * 0.72, 0.82], [s * 0.52, 0.8]].map(([y, z]) => [y, z]), KEY.head, 1);
    m.box(-2.34, -2.29, s > 0 ? 0.62 : -0.86, s > 0 ? 0.86 : -0.62, 0.62, 0.92, KEY.tail);
  }
  m.endPanel(-2.335, [[-0.26, 0.55], [0.26, 0.55], [0.26, 0.66], [-0.26, 0.66]], C.plate, -1);
  // Roof TAXI sign.
  m.box(0.05, 0.42, -0.2, 0.2, 1.8, 1.92, KEY.sign);
  for (const [x, s] of [[1.45, 1], [1.45, -1], [-1.43, 1], [-1.43, -1]]) m.wheel(x, s * 0.8, 0.33, 0.21);
  return m;
}

/** Common bus parts. */
function busBase(L, H, decks) {
  const m = new Mesh();
  const x1 = L / 2;
  const x0 = -L / 2;
  const hwBody = 1.27;
  const hw = (z) => (z < H - 0.25 ? hwBody : hwBody - (z - (H - 0.25)) * 0.5);
  const prof =
    decks === 2
      ? [[x0, 0.3], [x1 - 0.1, 0.3], [x1, 0.55], [x1 + 0.02, 1.0], [x1, 2.25], [x1 - 0.01, 2.7], [x1 - 0.03, 4.0], [x1 - 0.12, H], [x0 + 0.12, H], [x0, H - 0.25], [x0 + 0.02, 2.65], [x0 + 0.02, 1.0]]
      : [[x0, 0.3], [x1 - 0.1, 0.3], [x1, 0.55], [x1 + 0.02, 0.95], [x1 - 0.06, H - 0.35], [x1 - 0.2, H], [x0 + 0.15, H], [x0, H - 0.3], [x0 + 0.02, 1.0]];
  const glassStrips = decks === 2 ? [3, 5] : [3];
  m.body(prof, hw, KEY.paint, (i) => (glassStrips.includes(i) ? KEY.glass : KEY.paint));
  // Lower deck windows (both sides), front door on the nearside (left, +Y).
  m.sidePanel([[x1 - 1.4, 1.2], [x0 + 1.6, 1.2], [x0 + 1.6, 2.2], [x1 - 1.4, 2.2]], hw, KEY.glass, { sides: [-1] });
  m.sidePanel([[x1 - 3.0, 1.2], [x0 + 1.6, 1.2], [x0 + 1.6, 2.2], [x1 - 3.0, 2.2]], hw, KEY.glass, { sides: [1] });
  m.sidePanel([[x1 - 0.3, 0.45], [x1 - 1.3, 0.45], [x1 - 1.3, 2.3], [x1 - 0.3, 2.3]], hw, KEY.glass, { sides: [1] }); // front door
  m.sidePanel([[x1 - 1.85, 0.5], [x1 - 2.9, 0.5], [x1 - 2.9, 2.3], [x1 - 1.85, 2.3]], hw, KEY.glass, { sides: [1] }); // centre door
  m.sidePanel([[x1 - 0.12, 1.0], [x1 - 0.32, 1.0], [x1 - 0.32, 2.3], [x1 - 0.12, 2.3]], hw, KEY.glass, { sides: [-1] });
  if (decks === 2) {
    m.sidePanel([[x1 - 0.15, 2.85], [x0 + 0.25, 2.85], [x0 + 0.25, 3.9], [x1 - 0.15, 3.9]], hw, KEY.glass);
    m.endPanel(x0 + 0.015, [[-1.1, 2.9], [1.1, 2.9], [1.1, 3.85], [-1.1, 3.85]], KEY.glass, -1);
    m.endPanel(x1 - 0.025, [[-0.9, 3.98], [0.9, 3.98], [0.9, 4.18], [-0.9, 4.18]], KEY.sign, 1); // destination display
  } else {
    m.endPanel(x0 + 0.015, [[-1.0, 1.7], [1.0, 1.7], [1.0, 2.6], [-1.0, 2.6]], KEY.glass, -1);
    m.endPanel(x1 - 0.05, [[-0.9, H - 0.32], [0.9, H - 0.32], [0.9, H - 0.12], [-0.9, H - 0.12]], KEY.sign, 1);
  }
  // Skirt, bumpers.
  m.box(x0 + 0.05, x1 - 0.1, -hwBody - 0.01, hwBody + 0.01, 0.28, 0.55, C.trim);
  m.box(x1 - 0.12, x1 + 0.05, -1.25, 1.25, 0.28, 0.58, C.trim);
  m.box(x0 - 0.04, x0 + 0.12, -1.25, 1.25, 0.28, 0.65, C.trim);
  for (const s of [1, -1]) {
    m.endPanel(x1 + 0.055, [[s * 0.85, 0.36], [s * 1.18, 0.36], [s * 1.18, 0.52], [s * 0.85, 0.52]], KEY.head, 1);
    m.endPanel(x0 - 0.045, [[s * 0.95, 0.75], [s * 1.2, 0.75], [s * 1.2, 1.25], [s * 0.95, 1.25]], KEY.tail, -1);
  }
  const wf = x1 - 2.4;
  const wr = decks === 2 ? x0 + 2.9 : x0 + 3.2;
  for (const s of [1, -1]) {
    m.wheel(wf, s * 1.05, 0.5, 0.3);
    m.wheel(wr, s * 1.0, 0.5, 0.42);
  }
  return m;
}
const doubleDecker = () => busBase(10.9, 4.3, 2);
const singleDecker = () => busBase(12, 3.15, 1);

/** Panel van (Transit / Sprinter shape). */
function van() {
  const m = new Mesh();
  const hw = (z) => (z < 1.3 ? 1.0 : 1.0 - (z - 1.3) * 0.07);
  const prof = [[-2.78, 0.33], [2.72, 0.33], [2.82, 0.55], [2.8, 0.9], [2.62, 1.12], [1.95, 1.3], [1.3, 2.22], [1.05, 2.48], [-2.72, 2.5], [-2.8, 2.38]];
  m.body(prof, hw, KEY.paint, (i) => (i === 5 ? KEY.glass : KEY.paint));
  m.sidePanel([[1.82, 1.36], [0.95, 1.36], [0.95, 2.12], [1.26, 2.16]], hw, KEY.glass);
  m.box(2.55, 2.88, -1.0, 1.0, 0.3, 0.55, C.trim);
  m.box(-2.85, -2.7, -1.0, 1.0, 0.3, 0.5, C.trim);
  m.box(-2.6, 2.6, -1.01, 1.01, 0.3, 0.42, C.trim);
  m.endPanel(2.825, [[-0.45, 0.62], [0.45, 0.62], [0.45, 0.88], [-0.45, 0.88]], C.grille, 1);
  for (const s of [1, -1]) {
    m.endPanel(2.815, [[s * 0.55, 0.75], [s * 0.92, 0.75], [s * 0.9, 0.98], [s * 0.6, 0.95]], KEY.head, 1);
    m.box(-2.83, -2.78, s > 0 ? 0.78 : -0.98, s > 0 ? 0.98 : -0.78, 0.7, 1.25, KEY.tail);
  }
  m.endPanel(-2.805, [[-0.03, 0.4], [0.03, 0.4], [0.03, 2.45], [-0.03, 2.45]], C.trim, -1); // rear door split
  for (const [x, s] of [[1.85, 1], [1.85, -1], [-1.75, 1], [-1.75, -1]]) m.wheel(x, s * 0.86, 0.36, 0.23);
  return m;
}

/** Articulated lorry: tractor unit (paint) + box trailer. */
function hgv() {
  const m = new Mesh();
  const hwc = (z) => (z < 2.4 ? 1.24 : 1.24 - (z - 2.4) * 0.06);
  const xf = 6.5;
  const prof = [[4.1, 0.55], [xf - 0.05, 0.55], [xf, 1.0], [xf + 0.02, 2.0], [xf - 0.04, 2.25], [xf - 0.18, 3.25], [xf - 0.35, 3.75], [4.1, 3.8]];
  m.body(prof, hwc, KEY.paint, (i) => (i === 4 ? KEY.glass : KEY.paint));
  m.sidePanel([[xf - 0.28, 2.3], [5.3, 2.3], [5.3, 3.15], [xf - 0.4, 3.15]], hwc, KEY.glass);
  m.box(xf - 0.12, xf + 0.06, -1.25, 1.25, 0.45, 0.9, C.trim);
  m.endPanel(xf + 0.025, [[-0.75, 1.15], [0.75, 1.15], [0.75, 1.9], [-0.75, 1.9]], C.grille, 1);
  for (const s of [1, -1]) {
    m.endPanel(xf + 0.065, [[s * 0.8, 0.62], [s * 1.18, 0.62], [s * 1.18, 0.82], [s * 0.8, 0.82]], KEY.head, 1);
  }
  m.box(4.1, xf - 0.2, -1.2, 1.2, 3.8, 3.98, KEY.paint); // roof fairing
  // Trailer: box on a chassis.
  const t0 = -6.5;
  const t1 = 3.9;
  m.box(t0, t1, -1.27, 1.27, 1.25, 4.0, C.trailer);
  m.box(t0 + 0.05, t1 - 0.05, -1.28, 1.28, 1.25, 1.42, KEY.paint); // coloured side rail
  m.box(-1.2, 6.0, -0.5, 0.5, 0.6, 1.25, C.chassis, { bottom: true });
  m.box(t0 + 0.2, t0 + 3.6, -1.1, 1.1, 0.75, 1.25, C.chassis);
  m.box(t0 - 0.02, t0 + 0.08, -1.25, 1.25, 0.5, 0.75, C.trim);
  for (const s of [1, -1]) m.box(t0 - 0.05, t0, s > 0 ? 0.8 : -1.15, s > 0 ? 1.15 : -0.8, 0.8, 1.15, KEY.tail);
  for (const s of [1, -1]) {
    m.wheel(5.55, s * 1.05, 0.52, 0.32);
    m.wheel(3.6, s * 1.0, 0.52, 0.42);
    for (const x of [-3.7, -4.75, -5.8]) m.wheel(x, s * 1.0, 0.45, 0.42);
  }
  return m;
}

/** UK ambulance: Sprinter-style cab with box body and yellow/green Battenburg. */
function ambulance() {
  const m = new Mesh();
  const hw = (z) => (z < 1.3 ? 1.0 : 1.0 - (z - 1.3) * 0.08);
  const cab = [[0.9, 0.33], [2.82, 0.33], [2.9, 0.55], [2.88, 0.9], [2.7, 1.12], [2.05, 1.3], [1.4, 2.25], [0.9, 2.35]];
  m.body(cab, hw, KEY.paint, (i) => (i === 5 ? KEY.glass : KEY.paint));
  m.sidePanel([[1.92, 1.36], [1.05, 1.36], [1.05, 2.12], [1.38, 2.18]], hw, KEY.glass);
  const bx0 = -2.9;
  const bx1 = 1.05;
  m.box(bx0, bx1, -1.07, 1.07, 0.45, 2.85, KEY.paint);
  // Battenburg: two rows of alternating squares on both sides and the back.
  const sq = 0.55;
  for (let r = 0; r < 2; r++)
    for (let i = 0; bx0 + (i + 1) * sq <= bx1 + 1e-6; i++) {
      if ((i + r) % 2) continue;
      const x0 = bx0 + i * sq;
      const z0 = 0.75 + r * sq;
      for (const s of [1, -1]) {
        const y = s * 1.082;
        const P = [[x0, y, z0], [x0 + sq, y, z0], [x0 + sq, y, z0 + sq], [x0, y, z0 + sq]];
        m.poly(P, C.green, [x0 + sq / 2, 0, z0 + sq / 2], 1);
      }
    }
  for (let i = 0; i < 4; i++) {
    if (i % 2) continue;
    m.endPanel(bx0 - 0.012, [[-1.07 + i * 0.535, 0.75], [-1.07 + (i + 1) * 0.535, 0.75], [-1.07 + (i + 1) * 0.535, 1.3], [-1.07 + i * 0.535, 1.3]], C.green, -1);
  }
  m.box(2.65, 2.95, -1.0, 1.0, 0.3, 0.55, C.trim);
  m.box(-2.98, -2.85, -1.05, 1.05, 0.3, 0.5, C.trim);
  for (const s of [1, -1]) {
    m.endPanel(2.895, [[s * 0.55, 0.75], [s * 0.92, 0.75], [s * 0.9, 0.98], [s * 0.6, 0.95]], KEY.head, 1);
    m.box(-2.93, -2.9, s > 0 ? 0.8 : -1.0, s > 0 ? 1.0 : -0.8, 0.7, 1.3, KEY.tail);
    // Blue beacons: roof corners and a bar over the cab.
    m.box(0.8, 1.02, s > 0 ? 0.62 : -0.98, s > 0 ? 0.98 : -0.62, 2.85, 2.97, KEY.beacon);
    m.box(-2.88, -2.7, s > 0 ? 0.8 : -1.0, s > 0 ? 1.0 : -0.8, 2.85, 2.95, KEY.beacon);
    m.endPanel(2.9, [[s * 0.15, 0.6], [s * 0.4, 0.6], [s * 0.4, 0.68], [s * 0.15, 0.68]], KEY.beacon, 1);
  }
  for (const [x, s] of [[1.95, 1], [1.95, -1], [-1.75, 1], [-1.75, -1]]) m.wheel(x, s * 0.86, 0.36, 0.23);
  return m;
}

// ---------------------------------------------------------------------------

if (!SRC) {
  console.error('usage: node build-vehicles.mjs <dir with q_car_a.glb, q_car_b.glb, q_suv.glb, q_taxi.glb>');
  process.exit(1);
}
const q = (f) => path.join(SRC, f);
writeGlb('car-hatchback.glb', convertQuaternius(q('q_car_a.glb'), 4.05), 'car-hatchback');
writeGlb('car-saloon.glb', convertQuaternius(q('q_car_b.glb'), 4.65), 'car-saloon');
writeGlb('car-suv.glb', convertQuaternius(q('q_suv.glb'), 4.6), 'car-suv');
writeGlb('taxi-private-hire.glb', convertQuaternius(q('q_taxi.glb'), 4.7), 'taxi-private-hire');
writeGlb(
  'police-car.glb',
  convertQuaternius(q('q_car_b.glb'), 4.65, (m, d) => {
    // Roof light bar for a UK police car.
    const z = d.H;
    m.box(-0.35, -0.05, -0.55, 0.55, z - 0.02, z + 0.1, C.white);
    m.box(-0.33, -0.07, 0.08, 0.53, z + 0.0, z + 0.12, KEY.beacon);
    m.box(-0.33, -0.07, -0.53, -0.08, z + 0.0, z + 0.12, KEY.beacon);
  }),
  'police-car',
);
writeGlb('taxi-black-cab.glb', blackCab(), 'taxi-black-cab');
writeGlb('bus-double-decker.glb', doubleDecker(), 'bus-double-decker');
writeGlb('bus-single-decker.glb', singleDecker(), 'bus-single-decker');
writeGlb('van.glb', van(), 'van');
writeGlb('hgv.glb', hgv(), 'hgv');
writeGlb('ambulance.glb', ambulance(), 'ambulance');
