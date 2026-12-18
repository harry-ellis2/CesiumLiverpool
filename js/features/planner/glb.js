// Small glTF binary helpers for the planner: read a .glb, draw one model many
// times from a single file (EXT_mesh_gpu_instancing), repaint the vehicles and
// write the massing model out. No Cesium and no DOM, so it runs in Node tests
// and in tools/build-planner-models.mjs too.

const COMP = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

/** { json, bin } of a .glb file (ArrayBuffer or Uint8Array). */
export function parseGlb(data) {
  // a plain Uint8Array even for a Node Buffer, whose slice() doesn't copy
  const u8 = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a .glb file');
  let json = null, bin = new Uint8Array(0);
  for (let o = 12; o + 8 <= u8.length; ) {
    const len = dv.getUint32(o, true), type = dv.getUint32(o + 4, true);
    const chunk = u8.slice(o + 8, o + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk));
    else if (type === 0x004e4942) bin = chunk;
    o += 8 + len;
  }
  if (!json) throw new Error('the .glb file has no JSON');
  return { json, bin };
}

export function writeGlb(json, bin) {
  const pad = (n) => (4 - (n % 4)) % 4;
  if (bin.length) json.buffers[0].byteLength = bin.length;
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jl = text.length + pad(text.length), bl = bin.length + pad(bin.length);
  const out = new Uint8Array(12 + 8 + jl + (bl ? 8 + bl : 0));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, out.length, true);
  dv.setUint32(12, jl, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jl);
  out.set(text, 20);
  if (bl) {
    dv.setUint32(20 + jl, bl, true);
    dv.setUint32(24 + jl, 0x004e4942, true);
    out.set(bin, 28 + jl);
  }
  return out;
}

/** An accessor's numbers as floats: normalised integers become -1..1 or 0..1. */
export function readAccessor({ json, bin }, index) {
  const a = json.accessors[index];
  const n = WIDTH[a.type], T = COMP[a.componentType];
  const out = new Float32Array(a.count * n);
  if (a.bufferView === undefined) return out;
  const v = json.bufferViews[a.bufferView];
  const size = T.BYTES_PER_ELEMENT;
  const stride = v.byteStride || size * n;
  const base = (v.byteOffset || 0) + (a.byteOffset || 0);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const get = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' }[a.componentType];
  const div = a.normalized ? { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[a.componentType] : 1;
  for (let i = 0; i < a.count; i++) {
    for (let k = 0; k < n; k++) {
      const x = dv[get](base + i * stride + k * size, true) / div;
      out[i * n + k] = a.normalized ? Math.max(-1, x) : x;
    }
  }
  return out;
}

/** Collects typed arrays into one buffer with views and accessors. */
export class BufferBuilder {
  chunks = [];
  length = 0;
  constructor(json, start = new Uint8Array(0)) {
    this.json = json;
    json.bufferViews ??= [];
    json.accessors ??= [];
    this.raw(start);
  }
  raw(u8) {
    const at = this.length;
    this.chunks.push(u8);
    this.length += u8.length;
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) this.chunks.push(new Uint8Array(pad)), (this.length += pad);
    return at;
  }
  view(typed, target) {
    const byteOffset = this.raw(new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength));
    this.json.bufferViews.push({ buffer: 0, byteOffset, byteLength: typed.byteLength, ...(target && { target }) });
    return this.json.bufferViews.length - 1;
  }
  /** min and max are worked out for POSITION and TRANSLATION, which need them. */
  accessor(typed, type, { target, normalized, bounds = false } = {}) {
    const componentType = +Object.keys(COMP).find((k) => COMP[k] === typed.constructor);
    const n = WIDTH[type];
    const a = { bufferView: this.view(typed, target), componentType, count: typed.length / n, type, ...(normalized && { normalized }) };
    if (bounds) {
      a.min = Array(n).fill(Infinity);
      a.max = Array(n).fill(-Infinity);
      for (let i = 0; i < typed.length; i++) {
        a.min[i % n] = Math.min(a.min[i % n], typed[i]);
        a.max[i % n] = Math.max(a.max[i % n], typed[i]);
      }
    }
    this.json.accessors.push(a);
    return this.json.accessors.length - 1;
  }
  bytes() {
    const out = new Uint8Array(this.length);
    let o = 0;
    for (const c of this.chunks) out.set(c, o), (o += c.length);
    return out;
  }
}

/**
 * One model drawn at many places. `src` = { json, bin } of a model whose scene is
 * a single mesh node with no transform (every static model in assets/models is).
 * `items` = [{ x, y, z, yaw, scale }]: metres in a z-up frame, yaw in radians
 * counter-clockwise from +x. `yUp`: the source is an ordinary glTF (y up); the
 * traffic vehicles are z up already. Load with upAxis Z, forwardAxis X.
 * External buffers (the trees' shared .bin) stay external.
 */
export function instancedGlb(src, items, { yUp = true } = {}) {
  const json = structuredClone(src.json);
  const external = (json.buffers || []).length && json.buffers[0].uri;
  if (external) {
    json.buffers.unshift({ byteLength: 0 });
    for (const v of json.bufferViews) v.buffer += 1;
  } else {
    json.buffers = [{ byteLength: 0 }];
  }
  const b = new BufferBuilder(json, external ? undefined : src.bin);
  const n = items.length;
  const t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3);
  const h = Math.SQRT1_2;
  items.forEach((it, i) => {
    t.set([it.x, it.y, it.z], i * 3);
    const c = Math.cos(it.yaw / 2), k = Math.sin(it.yaw / 2);
    // turn about z, after standing a y-up model up (a quarter turn about x)
    r.set(yUp ? [c * h, k * h, k * h, c * h] : [0, 0, k, c], i * 4);
    s.fill(it.scale, i * 3, i * 3 + 3);
  });
  const node = json.nodes[json.scenes[json.scene || 0].nodes[0]];
  node.extensions = {
    ...node.extensions,
    EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: b.accessor(t, 'VEC3', { bounds: true }), ROTATION: b.accessor(r, 'VEC4'), SCALE: b.accessor(s, 'VEC3') } },
  };
  json.extensionsUsed = [...new Set([...(json.extensionsUsed || []), 'EXT_mesh_gpu_instancing'])];
  return writeGlb(json, b.bytes());
}

const toLinear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/**
 * The vehicle models mark paint, glass and lamps with pure key colours that the
 * traffic shader swaps. Parked planner vehicles don't need a shader: swap them in
 * the file instead. Returns a new source; `paint` is a CSS hex colour.
 */
export function paintVehicle(src, paint) {
  const n = parseInt(paint.slice(1), 16);
  const body = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => toLinear(v / 255));
  const KEYS = {
    101: body, // magenta: paint
    100: [0.012, 0.016, 0.022], // red: glass
    '011': [0.75, 0.75, 0.72], // cyan: headlights
    '010': [0.32, 0.012, 0.01], // green: tail lights
    '001': [0.03, 0.06, 0.5], // blue: beacon
    110: [0.8, 0.6, 0.12], // yellow: sign or destination display
  };
  const out = { json: src.json, bin: src.bin.slice() };
  const dv = new DataView(out.bin.buffer);
  for (const mesh of src.json.meshes) {
    for (const p of mesh.primitives) {
      const ai = p.attributes.COLOR_0;
      if (ai === undefined) continue;
      const a = src.json.accessors[ai], v = src.json.bufferViews[a.bufferView];
      const c = readAccessor(src, ai), w = WIDTH[a.type];
      const size = COMP[a.componentType].BYTES_PER_ELEMENT;
      const base = (v.byteOffset || 0) + (a.byteOffset || 0), stride = v.byteStride || size * w;
      for (let i = 0; i < a.count; i++) {
        const rgb = [c[i * w], c[i * w + 1], c[i * w + 2]];
        if (rgb.some((x) => x > 0.01 && x < 0.99)) continue;
        const to = KEYS[rgb.map((x) => (x > 0.5 ? 1 : 0)).join('')];
        if (!to) continue;
        to.forEach((x, k) => {
          const at = base + i * stride + k * size;
          if (a.componentType === 5126) dv.setFloat32(at, x, true);
          else if (a.componentType === 5123) dv.setUint16(at, Math.round(x * 65535), true);
          else dv.setUint8(at, Math.round(x * 255));
        });
      }
    }
  }
  return out;
}

/**
 * A .glb of plain meshes for use in other software: y up, metres, one node per
 * mesh. `meshes` = [{ name, positions, normals, colors: 0-255 rgb + kind, indices, extras }]
 * with positions in a shared z-up east-north-up frame.
 */
export function exportGlb(meshes, extras = {}) {
  const json = {
    asset: { version: '2.0', generator: 'MetaLiverpool planner', extras },
    scene: 0,
    scenes: [{ nodes: meshes.map((_, i) => i) }],
    nodes: meshes.map((m, i) => ({ mesh: i, name: m.name, ...(m.extras && { extras: m.extras }) })),
    meshes: [],
    materials: [{ name: 'massing', pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.9 } }],
    buffers: [{ byteLength: 0 }],
  };
  const b = new BufferBuilder(json);
  const yUp = (v) => {
    const o = new Float32Array(v.length);
    for (let i = 0; i < v.length; i += 3) (o[i] = v[i]), (o[i + 1] = v[i + 2]), (o[i + 2] = -v[i + 1]);
    return o;
  };
  for (const m of meshes) {
    const col = new Float32Array((m.colors.length / 4) * 3);
    for (let i = 0; i < col.length / 3; i++) for (let k = 0; k < 3; k++) col[i * 3 + k] = toLinear(m.colors[i * 4 + k] / 255);
    json.meshes.push({
      name: m.name,
      primitives: [
        {
          attributes: {
            POSITION: b.accessor(yUp(m.positions), 'VEC3', { target: 34962, bounds: true }),
            NORMAL: b.accessor(yUp(m.normals), 'VEC3', { target: 34962 }),
            COLOR_0: b.accessor(col, 'VEC3', { target: 34962 }),
          },
          indices: b.accessor(Uint32Array.from(m.indices), 'SCALAR', { target: 34963 }),
          material: 0,
        },
      ],
    });
  }
  return writeGlb(json, b.bytes());
}
