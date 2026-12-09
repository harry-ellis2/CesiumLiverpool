// Work around CesiumJS skinning with scaled mesh nodes.
// Cesium computes jointMatrix = inverseTransformation(meshNodeWorld) * jointWorld * IBM, and
// Matrix4.inverseTransformation assumes a rigid matrix, so a mesh node whose world transform
// carries scale (Quaternius rigs: x100, plus our streetlife-root) gets joint matrices that are
// scale^2 too large and the character explodes into huge polygons.
// glTF says a skinned mesh node's own transform is ignored, so we bake M = meshNodeWorld into the
// vertex data (POSITION by M, NORMAL by M's rotation), set IBM' = IBM * M^-1 (render is identical:
// jointWorld * IBM * M^-1 * M * v), and move the mesh node to the scene root with no transform.
//   node tools/flatten-skins.mjs assets/models/streetlife/man.glb [...]   (rewritten in place; safe to re-run)
import { readFileSync, writeFileSync } from 'node:fs';

const mul = (a, b) => { // column-major 4x4
  const r = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let rr = 0; rr < 4; rr++) for (let k = 0; k < 4; k++) r[c * 4 + rr] += a[k * 4 + rr] * b[c * 4 + k];
  return r;
};
const trs = (n) => {
  if (n.matrix) return n.matrix.slice();
  const [x, y, z, w] = n.rotation || [0, 0, 0, 1], [sx, sy, sz] = n.scale || [1, 1, 1], t = n.translation || [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    t[0], t[1], t[2], 1];
};
const invert = (m) => { // general 4x4 inverse
  const inv = new Array(16);
  inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
  inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
  inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
  inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
  inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
  inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
  inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
  inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
  inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
  inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
  inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
  inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
  inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
  inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
  inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
  inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
  const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
  return inv.map((v) => v / det);
};

for (const f of process.argv.slice(2)) {
  const b = readFileSync(f);
  const jl = b.readUInt32LE(12);
  const j = JSON.parse(b.slice(20, 20 + jl).toString().replace(/[\s\0]+$/, ''));
  const binLen = b.readUInt32LE(20 + jl);
  const bin = Buffer.from(b.slice(20 + jl + 8, 20 + jl + 8 + binLen));
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.length);
  const parent = new Map();
  j.nodes.forEach((n, i) => (n.children || []).forEach((c) => parent.set(c, i)));
  const world = (i) => { let m = trs(j.nodes[i]); for (let p = parent.get(i); p !== undefined; p = parent.get(p)) m = mul(trs(j.nodes[p]), m); return m; };
  const viewOf = (ai) => { const a = j.accessors[ai], bv = j.bufferViews[a.bufferView]; return { a, off: (bv.byteOffset || 0) + (a.byteOffset || 0), stride: bv.byteStride }; };
  const baked = new Map(); // accessor -> matrix key, to catch accessors shared by nodes with different M
  const scene = j.scenes[j.scene || 0];
  let count = 0;
  j.nodes.forEach((n, ni) => {
    if (n.skin === undefined) return;
    const M = world(ni);
    const key = M.map((v) => v.toFixed(9)).join(',');
    const Minv = invert(M);
    // rotation part of M for normals (M is rotation * uniform scale; normalise after)
    for (const p of j.meshes[n.mesh].primitives) {
      for (const [attr, isNormal] of [['POSITION', false], ['NORMAL', true]]) {
        const ai = p.attributes[attr];
        if (ai === undefined) continue;
        if (baked.has(ai)) { if (baked.get(ai) !== key) throw new Error(`${f}: accessor ${ai} shared with a different transform`); continue; }
        baked.set(ai, key);
        const { a, off, stride } = viewOf(ai);
        const ct = a.componentType, size = ct === 5126 ? 4 : ct === 5122 ? 2 : 1, st = stride || size * 3;
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < a.count; i++) {
          const o = off + i * st, v = [];
          for (let c = 0; c < 3; c++) {
            let x = ct === 5126 ? dv.getFloat32(o + c * 4, true) : ct === 5122 ? dv.getInt16(o + c * 2, true) : dv.getInt8(o + c);
            if (ct !== 5126 && a.normalized) x = Math.max(x / (ct === 5122 ? 32767 : 127), -1);
            v.push(x);
          }
          let r = [0, 1, 2].map((rr) => M[rr] * v[0] + M[4 + rr] * v[1] + M[8 + rr] * v[2] + (isNormal ? 0 : M[12 + rr]));
          if (isNormal) { const l = Math.hypot(...r) || 1; r = r.map((x) => x / l); }
          for (let c = 0; c < 3; c++) {
            if (ct === 5126) dv.setFloat32(o + c * 4, r[c], true);
            else if (ct === 5122) dv.setInt16(o + c * 2, Math.round(r[c] * 32767), true);
            else if (ct === 5120) dv.setInt8(o + c, Math.round(r[c] * 127));
            else throw new Error(`${f}: unsupported ${attr} componentType ${ct}`);
            min[c] = Math.min(min[c], r[c]); max[c] = Math.max(max[c], r[c]);
          }
        }
        if (!isNormal || a.min) { a.min = min; a.max = max; }
      }
      if (p.attributes.TANGENT !== undefined) throw new Error(`${f}: TANGENT not handled`);
    }
    // inverse bind matrices of this node's skin
    const skin = j.skins[n.skin];
    const ibmKey = `ibm${skin.inverseBindMatrices}`;
    if (baked.has(ibmKey)) { if (baked.get(ibmKey) !== key) throw new Error(`${f}: IBM accessor shared with a different transform`); }
    else {
      baked.set(ibmKey, key);
      const { a, off } = viewOf(skin.inverseBindMatrices);
      for (let i = 0; i < a.count; i++) {
        const o = off + i * 64, m = [];
        for (let k = 0; k < 16; k++) m.push(dv.getFloat32(o + k * 4, true));
        const r = mul(m, Minv);
        for (let k = 0; k < 16; k++) dv.setFloat32(o + k * 4, r[k], true);
      }
    }
    // detach: no transform, at scene root
    delete n.translation; delete n.rotation; delete n.scale; delete n.matrix;
    const p = parent.get(ni);
    if (p !== undefined) { j.nodes[p].children = j.nodes[p].children.filter((c) => c !== ni); if (!j.nodes[p].children.length) delete j.nodes[p].children; }
    if (!scene.nodes.includes(ni)) scene.nodes.push(ni);
    count++;
  });
  let json = Buffer.from(JSON.stringify(j));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const binOut = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(12 + 8 + json.length + 8 + binOut.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(json.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(binOut.length, 0); bh.writeUInt32LE(0x004e4942, 4);
  writeFileSync(f, Buffer.concat([header, jh, json, bh, binOut]));
  console.log(`${f.split(/[\\/]/).pop()}: ${count} skinned nodes flattened`);
}
