// Street life: ambient 3D models that make the city feel lived in.
//
//   - Mersey Ferries running the Pier Head - Seacombe - Woodside triangle,
//     plus shipping in the channel (a container ship with its tug, the Isle
//     of Man and Belfast ro-pax ferries leaving and arriving), with foam wakes
//     and navigation lights at night;
//   - boats moored along the walls of the South Docks and the marina;
//   - street lamps along the roads (instanced per 250 m cell, only near the
//     camera) that light up at dusk: glowing heads plus soft light pools draped
//     over the photogrammetry;
//   - benches and Royal Mail pillar boxes at their OpenStreetMap positions;
//   - animated pedestrians on the walkways of the Pier Head, the Albert Dock,
//     Liverpool ONE, Bold Street and Lime Street (fewer at night and in rain).
//
// Placement data (positions, baked ground heights, moorings, berths, the
// shipping channel) is built offline by tools/build-streetlife.mjs into
// data/streetlife.json. Models are CC0 (assets/models/streetlife/CREDITS.md),
// normalised so +X is forward, +Y up, base at 0 and sizes in metres.
//
// Cost control: nothing is loaded until an element is switched on; content
// only exists where a Liverpool tileset is loaded and near the camera;
// static props are GPU-instanced (one draw per model per cell); the scene
// renders continuously only while moving boats or walkers are close to the
// camera. Switching an element off destroys its primitives.

import { fetchJson } from '../core/geo.js';

const DATA_URL = 'data/streetlife.json';
const MODEL_DIR = 'assets/models/streetlife/';

// Local equirectangular metres (must match tools/build-streetlife.mjs).
const MX = 111320 * Math.cos((53.4 * Math.PI) / 180);
const MY = 111320;

const CELL = 250; // m, prop cell size
const PEOPLE_RADIUS = 260; // m around the camera focus
const PEOPLE_MAX_HEIGHT = 700; // m camera height above ground
const MOORED_RADIUS = 2200; // m
const BOB_RADIUS = 900; // m, moored boats bob (and force rendering) only this close
const VESSEL_MAX_DIST = 12000; // m
const GROUND_GUESS = 60; // m, typical ellipsoid height of the city's ground

/** Boat models: draft (m below the waterline), bobbing amplitude scale, picking label. */
const BOATS = {
  ferry: { draft: 2.2, bob: 0.35, label: 'Mersey Ferry' },
  cargo: { draft: 6.5, bob: 0.12, label: 'Container ship' },
  tug: { draft: 2.4, bob: 0.5, label: 'Tug' },
  'yacht-a': { draft: 0.55, bob: 1, label: 'Yacht' },
  'yacht-b': { draft: 0.55, bob: 1, label: 'Yacht' },
  'motorboat-a': { draft: 0.45, bob: 1, label: 'Motor cruiser' },
  'motorboat-b': { draft: 0.45, bob: 1, label: 'Motor cruiser' },
  'motorboat-c': { draft: 0.45, bob: 1, label: 'Motor cruiser' },
  narrowboat: { draft: 0.45, bob: 0.5, label: 'Narrowboat' },
  rowboat: { draft: 0.22, bob: 1.2, label: 'Rowing boat' },
  rib: { draft: 0.3, bob: 1.2, label: 'RIB' },
};
const MOOR_MODELS = {
  narrow: ['narrowboat'],
  motor: ['motorboat-a', 'motorboat-b', 'motorboat-c'],
  yacht: ['yacht-a', 'yacht-b'],
  row: ['rowboat'],
  rib: ['rib'],
};
const BOAT_LEN = { ferry: 48, cargo: 150, tug: 28 };

/** Pedestrian models (normalised height in metres). The first two are the cheapest. */
const PEOPLE = ['man', 'woman', 'casual', 'business', 'woman-b', 'woman-c'];

/** Street lamp size classes: model scale (1 = 10 m column), light pool radius (m). */
const LAMP_KIND = [
  { scale: 1, pool: 11 },
  { scale: 0.72, pool: 8.5 },
  { scale: 0.6, pool: 7 },
];
const LAMP_HEAD = { x: 3.0, z: 9.45 }; // lamp head in model space at scale 1 (m)

const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const wrapPi = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const lerpAngle = (a, b, t) => a + wrapPi(b - a) * t;

/** Seeded random generator (stable placements between reloads). */
function rng(seed) {
  let s = seed % 2147483647 || 1;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

// ---------------------------------------------------------------------------
// Routes: polylines in local metres with arc-length lookup.
class Route {
  constructor(pts) {
    this.x = pts.map((p) => p[0]);
    this.y = pts.map((p) => p[1]);
    this.s = [0];
    for (let i = 1; i < pts.length; i++) this.s.push(this.s[i - 1] + Math.hypot(this.x[i] - this.x[i - 1], this.y[i] - this.y[i - 1]));
    this.length = this.s[this.s.length - 1];
  }
  /** { x, y, a } at distance s; a = direction of travel (radians, CCW from east). */
  at(s, out = {}) {
    const n = this.s.length;
    s = Math.max(0, Math.min(this.length, s));
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.s[mid] <= s) lo = mid;
      else hi = mid;
    }
    const seg = this.s[hi] - this.s[lo] || 1;
    const t = (s - this.s[lo]) / seg;
    out.x = lerp(this.x[lo], this.x[hi], t);
    out.y = lerp(this.y[lo], this.y[hi], t);
    out.a = Math.atan2(this.y[hi] - this.y[lo], this.x[hi] - this.x[lo]);
    return out;
  }
}
/** Sample a cubic Bezier every ~8 m. */
function bezier(p0, p1, p2, p3) {
  const approx = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) + Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) + Math.hypot(p3[0] - p2[0], p3[1] - p2[1]);
  const n = Math.max(8, Math.ceil(approx / 8));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const b = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
    out.push([b[0] * p0[0] + b[1] * p1[0] + b[2] * p2[0] + b[3] * p3[0], b[0] * p0[1] + b[1] * p1[1] + b[2] * p2[1] + b[3] * p3[1]]);
  }
  return out;
}
/** Catmull-Rom through points, sampled every ~10 m. */
function catmull(pts) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    const n = Math.max(2, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / 10));
    for (let k = 0; k < n; k++) {
      const t = k / n, t2 = t * t, t3 = t2 * t;
      const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

// ---------------------------------------------------------------------------
// Minimal GLB reading / writing (for instanced cells built in the browser).
function parseGlb(ab) {
  const dv = new DataView(ab);
  const jl = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(ab, 20, jl)));
  const bo = 20 + jl;
  const bin = new Uint8Array(ab, bo + 8, dv.getUint32(bo, true));
  return { json, bin };
}
function writeGlb(json, bin) {
  const enc = new TextEncoder().encode(JSON.stringify(json));
  const jLen = Math.ceil(enc.length / 4) * 4;
  const bLen = Math.ceil(bin.length / 4) * 4;
  const out = new Uint8Array(12 + 8 + jLen + 8 + bLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, out.length, true);
  dv.setUint32(12, jLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(enc, 20);
  for (let i = enc.length; i < jLen; i++) out[20 + i] = 0x20;
  dv.setUint32(20 + jLen, bLen, true);
  dv.setUint32(24 + jLen, 0x004e4942, true);
  out.set(bin, 28 + jLen);
  return out;
}
/**
 * A copy of a single-node GLB drawn once per instance with EXT_mesh_gpu_instancing.
 * Instances are { e, n, u, yaw, s } in metres in the cell's east/north/up frame;
 * yaw is the direction the model's +X faces (radians, CCW from east).
 */
function instancedGlb(base, instances, { emissive } = {}) {
  const json = structuredClone(base.json);
  const n = instances.length;
  const T = new Float32Array(n * 3), R = new Float32Array(n * 4), S = new Float32Array(n * 3);
  instances.forEach((it, i) => {
    // glTF is Y-up: (east, up, -north). Rotation about +Y by yaw.
    T.set([it.e, it.u, -it.n], i * 3);
    R.set([0, Math.sin(it.yaw / 2), 0, Math.cos(it.yaw / 2)], i * 4);
    S.set([it.s, it.s, it.s], i * 3);
  });
  const baseLen = Math.ceil(base.bin.length / 4) * 4;
  const bin = new Uint8Array(baseLen + T.byteLength + R.byteLength + S.byteLength);
  bin.set(base.bin, 0);
  let off = baseLen;
  const add = (arr, type) => {
    bin.set(new Uint8Array(arr.buffer), off);
    json.bufferViews.push({ buffer: 0, byteOffset: off, byteLength: arr.byteLength });
    off += arr.byteLength;
    json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType: 5126, count: n, type });
    return json.accessors.length - 1;
  };
  const attributes = { TRANSLATION: add(T, 'VEC3'), ROTATION: add(R, 'VEC4'), SCALE: add(S, 'VEC3') };
  json.buffers = [{ byteLength: bin.length }];
  json.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes } };
  json.extensionsUsed = [...new Set([...(json.extensionsUsed || []), 'EXT_mesh_gpu_instancing'])];
  json.extensionsRequired = [...new Set([...(json.extensionsRequired || []), 'EXT_mesh_gpu_instancing'])];
  if (emissive) for (const m of json.materials || []) if (m.name === 'lens') m.emissiveFactor = emissive;
  return writeGlb(json, bin);
}

// ---------------------------------------------------------------------------
// Canvas textures
function glowImage() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,250,235,1)');
  grad.addColorStop(0.12, 'rgba(255,236,200,0.95)');
  grad.addColorStop(0.35, 'rgba(255,200,140,0.35)');
  grad.addColorStop(1, 'rgba(255,170,90,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return c.toDataURL();
}
function navLightImage() {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.25, 'rgba(255,255,255,0.8)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 32, 32);
  return c.toDataURL();
}
/** Top-down foam wake: u across (0..1), v along from the stern (0) to the end (1). */
function wakeImage() {
  const W = 128, H = 256;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  const img = g.createImageData(W, H);
  const rnd = rng(1234);
  const W0 = 0.06; // half-width at the stern, in units of the full width
  for (let j = 0; j < H; j++) {
    const v = j / (H - 1);
    const half = W0 + (0.5 - W0) * v; // half-width of the trapezoid at this row
    const fade = Math.pow(1 - v, 1.4);
    for (let i = 0; i < W; i++) {
      const u = i / (W - 1);
      const y = (u - 0.5) * 2 * half; // lateral position, units of full width
      // Turbulent wash behind the hull, widening slowly.
      const ww = 0.035 + 0.06 * v;
      const wash = Math.exp(-((y / ww) ** 2)) * Math.pow(1 - v, 2.2) * 1.1;
      // Kelvin arms along the edges.
      const edge = Math.abs(Math.abs(y) - half * 0.94);
      const arm = Math.exp(-((edge / (0.012 + 0.02 * v)) ** 2)) * fade * 0.55;
      const noise = 0.65 + 0.7 * rnd();
      const a = Math.min(1, Math.max(wash, arm) * noise);
      const k = (j * W + i) * 4;
      img.data[k] = 236;
      img.data[k + 1] = 244;
      img.data[k + 2] = 244;
      img.data[k + 3] = Math.round(a * 255 * (u < 0.01 || u > 0.99 ? 0 : 1));
    }
  }
  g.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
}
/** glTF (Z-up) for a wake: trapezoid from the stern (x = 0) back to x = -1, width 1 at the end. */
function wakeGltf(dataUrl) {
  const W0 = 0.06;
  const pos = new Float32Array([0, -W0, 0, 0, W0, 0, -1, -0.5, 0, -1, 0.5, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
  const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const idx = new Uint16Array([0, 2, 1, 1, 2, 3]);
  const bytes = new Uint8Array(pos.byteLength + uv.byteLength + nrm.byteLength + idx.byteLength);
  bytes.set(new Uint8Array(pos.buffer), 0);
  bytes.set(new Uint8Array(uv.buffer), 48);
  bytes.set(new Uint8Array(nrm.buffer), 80);
  bytes.set(new Uint8Array(idx.buffer), 128);
  let b64 = '';
  for (const b of bytes) b64 += String.fromCharCode(b);
  return {
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_materials_unlit'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1, NORMAL: 2 }, indices: 3, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1 }, alphaMode: 'BLEND', doubleSided: true, extensions: { KHR_materials_unlit: {} } }],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }],
    images: [{ uri: dataUrl }],
    buffers: [{ byteLength: bytes.length, uri: `data:application/octet-stream;base64,${btoa(b64)}` }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48, target: 34962 },
      { buffer: 0, byteOffset: 48, byteLength: 32, target: 34962 },
      { buffer: 0, byteOffset: 80, byteLength: 48, target: 34962 },
      { buffer: 0, byteOffset: 128, byteLength: 12, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-1, -0.5, 0], max: [0, 0.5, 0] },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5126, count: 4, type: 'VEC3' },
      { bufferView: 3, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
  };
}

const POOL_GLSL = /* glsl */ `
czm_material czm_getMaterial(czm_materialInput materialInput)
{
  czm_material m = czm_getDefaultMaterial(materialInput);
  float d = length(materialInput.st - vec2(0.5)) * 2.0;
  float a = pow(clamp(1.0 - d, 0.0, 1.0), 1.7);
  m.diffuse = vec3(0.0);
  m.emission = color.rgb * (0.6 + 0.8 * a);
  m.alpha = a * color.a;
  return m;
}
`;

export default {
  id: 'streetlife',
  title: 'Street life',

  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env } = ctx;
    const { Cartesian3, Matrix4, Matrix3, Transforms } = Cesium;

    // ---- settings ----
    settings.define('streetlife.ferries', false, { resetBefore: 3 });
    settings.define('streetlife.shipping', false, { resetBefore: 3 });
    settings.define('streetlife.wakes', false, { presets: { low: false, medium: false, high: true } });
    settings.define('streetlife.moored', false, { resetBefore: 3 });
    settings.define('streetlife.mooredCount', 60, { presets: { low: 15, medium: 30, high: 60, ultra: 200 } });
    settings.define('streetlife.lamps', false, { resetBefore: 3 });
    settings.define('streetlife.lampRange', 600, { presets: { low: 400, medium: 500, high: 900, ultra: 1600 } });
    settings.define('streetlife.lampGlow', false, { presets: { low: false, medium: true, high: true } });
    settings.define('streetlife.lampPools', false, { presets: { low: false, medium: false, high: true } });
    settings.define('streetlife.furniture', false, { resetBefore: 3 });
    settings.define('streetlife.people', false, { resetBefore: 3 });
    settings.define('streetlife.peopleCount', 50, { presets: { low: 10, medium: 25, high: 50, ultra: 150 } });

    // ---- UI ----
    const sec = ui.section('streetlife', 'Street life', { group: 'life', icon: '🚢', order: 52 });
    sec.note('Ambient 3D models around the waterfront and city centre. Only shown where the 3D City is loaded, near the camera.');
    sec.heading('On the water');
    sec.toggle('Mersey Ferries', 'streetlife.ferries', { cost: 'low', hint: 'Pier Head – Seacombe – Woodside, on a loop' });
    sec.toggle('Shipping in the channel', 'streetlife.shipping', { cost: 'low', hint: 'Container ship and tug, Isle of Man and Belfast ferries' });
    sec.toggle('Wakes', 'streetlife.wakes', { cost: 'low', hint: 'Foam trails behind moving vessels' });
    sec.toggle('Moored boats in the docks', 'streetlife.moored', { cost: 'medium', hint: 'Narrowboats, cruisers and yachts along the dock walls' });
    sec.slider('Moored boats (max)', 'streetlife.mooredCount', { min: 0, max: 300, step: 10, cost: 'medium' });
    sec.heading('Streets');
    sec.toggle('Street lamps', 'streetlife.lamps', { cost: 'medium', hint: 'Lamp columns along the roads near the camera (instanced)' });
    sec.slider('Lamp distance', 'streetlife.lampRange', { min: 250, max: 2500, step: 50, unit: ' m', cost: 'medium' });
    sec.toggle('Lamps glow at night', 'streetlife.lampGlow', { cost: 'low', hint: 'Glowing lamp heads from dusk to dawn' });
    sec.toggle('Light pools on the ground', 'streetlife.lampPools', { cost: 'medium', hint: 'Soft pools of light draped over the 3D city at night' });
    sec.toggle('Benches and post boxes', 'streetlife.furniture', { cost: 'medium', hint: 'At their OpenStreetMap positions' });
    sec.toggle('Pedestrians', 'streetlife.people', { cost: 'high', hint: 'Animated people at the Pier Head, Albert Dock, Liverpool ONE, Bold Street and Lime Street. Fewer at night and in the rain.' });
    sec.slider('Pedestrians (max)', 'streetlife.peopleCount', { min: 0, max: 250, step: 5, cost: 'high' });
    const statusNote = sec.note('');
    const setStatus = (t) => (statusNote.firstChild.textContent = t);

    // ---- shared state ----
    const keys = new Set(settings.keys());
    const sget = (k, d) => (keys.has(k) || settings.keys().includes(k) ? (keys.add(k), settings.get(k)) : d);
    const ellipsoid = scene.globe.ellipsoid;
    const groundEllipsoid = new Cesium.Ellipsoid(6378137 + GROUND_GUESS, 6378137 + GROUND_GUESS, 6356752.314245 + GROUND_GUESS);
    let data = null;
    let dataPromise = null;
    let origin = [-3.0, 53.4];
    const toLonLat = (x, y) => [origin[0] + x / MX, origin[1] + y / MY];
    const toXY = (lon, lat) => [(lon - origin[0]) * MX, (lat - origin[1]) * MY];

    const root = scene.primitives.add(new Cesium.PrimitiveCollection({ destroyPrimitives: true }));
    const groundRoot = scene.groundPrimitives.add(new Cesium.PrimitiveCollection({ destroyPrimitives: true }));
    const shadowMode = () => (sget('lighting.shadows', false) ? Cesium.ShadowMode.ENABLED : Cesium.ShadowMode.DISABLED);
    const glbCache = new Map(); // name -> Promise<{json, bin}>

    function loadData() {
      dataPromise ??= fetchJson(DATA_URL).then((d) => {
        data = d;
        origin = d.origin;
        return d;
      });
      return dataPromise;
    }
    function modelUrl(name) {
      return `${MODEL_DIR}${name}.glb`;
    }
    async function createModel(name, opts = {}) {
      const model = await Cesium.Model.fromGltfAsync({
        url: modelUrl(name),
        forwardAxis: Cesium.Axis.X,
        shadows: shadowMode(),
        ...opts,
      });
      return model;
    }

    // ---- tileset coverage ----
    let rects = [];
    function updateRects() {
      rects = ctx.tilesets
        .map((ts) => {
          const r = ts.root?.boundingVolume?.rectangle;
          return r ? [r.west, r.south, r.east, r.north].map(Cesium.Math.toDegrees) : null;
        })
        .filter(Boolean);
    }
    const covered = (lon, lat) => rects.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n);
    const coveredXY = (x, y) => {
      const [lon, lat] = toLonLat(x, y);
      return covered(lon, lat);
    };

    // ---- camera ----
    const cam = { x: 0, y: 0, fx: 0, fy: 0, height: 1e9, pos: new Cartesian3() };
    const scratchC2 = new Cesium.Cartesian2();
    const scratchC3 = new Cartesian3();
    function updateCamera() {
      const c = scene.camera.positionCartographic;
      const lon = Cesium.Math.toDegrees(c.longitude), lat = Cesium.Math.toDegrees(c.latitude);
      [cam.x, cam.y] = toXY(lon, lat);
      cam.height = c.height - GROUND_GUESS;
      Cartesian3.clone(scene.camera.positionWC, cam.pos);
      scratchC2.x = scene.canvas.clientWidth / 2;
      scratchC2.y = scene.canvas.clientHeight / 2;
      const hit = scene.camera.pickEllipsoid(scratchC2, groundEllipsoid, scratchC3);
      cam.fx = cam.x;
      cam.fy = cam.y;
      if (hit) {
        const h = Cesium.Cartographic.fromCartesian(hit);
        const [x, y] = toXY(Cesium.Math.toDegrees(h.longitude), Cesium.Math.toDegrees(h.latitude));
        const d = Math.hypot(x - cam.x, y - cam.y);
        const max = Math.max(300, Math.min(1500, cam.height * 3));
        const k = d > max ? max / d : 1;
        cam.fx = cam.x + (x - cam.x) * k;
        cam.fy = cam.y + (y - cam.y) * k;
      }
    }

    // ---- water level (matches js/features/water.js) ----
    function waterLevel(tidal, baseH) {
      const q = sget('water.quality', 'off');
      const num = (k) => Number(sget(k, 0)) || 0;
      if (q === 'off') return baseH + 0.05;
      return tidal ? baseH + 0.6 + num('water.calibRiver') + num('water.tide') : baseH + 0.5 + num('water.calibStill');
    }

    // ---- frame / matrices ----
    const scratchEnu = new Matrix4();
    const scratchRot = new Matrix3();
    const scratchRot2 = new Matrix3();
    const scratchM4 = new Matrix4();
    const scratchPos = new Cartesian3();
    /** modelMatrix for local metres (x, y), height h, yaw (CCW from east), pitch, roll, uniform scale. */
    function placeMatrix(x, y, h, yaw, pitch, roll, scale, result) {
      // A NaN anywhere would give the model a NaN bounding volume, which breaks
      // Cesium's frustum set-up ("Invalid array length") and stops rendering.
      if (!Number.isFinite(x + y + h + yaw + pitch + roll + scale)) return false;
      const lon = origin[0] + x / MX, lat = origin[1] + y / MY;
      Cartesian3.fromDegrees(lon, lat, h, ellipsoid, scratchPos);
      Transforms.eastNorthUpToFixedFrame(scratchPos, ellipsoid, scratchEnu);
      Matrix3.fromRotationZ(yaw, scratchRot);
      if (pitch || roll) {
        Matrix3.multiply(scratchRot, Matrix3.fromRotationY(pitch, scratchRot2), scratchRot);
        Matrix3.multiply(scratchRot, Matrix3.fromRotationX(roll, scratchRot2), scratchRot);
      }
      Matrix4.fromRotationTranslation(scratchRot, Cartesian3.ZERO, scratchM4);
      Matrix4.multiply(scratchEnu, scratchM4, result);
      if (scale !== 1) Matrix4.multiplyByUniformScale(result, scale, result);
      return true;
    }

    // ---- environment ----
    const lampsLit = () => env.isNight || (Number.isFinite(env.sunElevationDeg) && env.sunElevationDeg < 1.5);
    const raining = () => {
      const w = env.weather || {};
      return (w.precipitation ?? 0) > 0.3 || /rain|drizzle|shower|thunder|storm/i.test(`${w.type || ''} ${w.description || ''}`);
    };
    const windFactor = () => {
      const w = env.weather?.windSpeedKmh;
      return Number.isFinite(w) ? Math.min(2.2, 0.5 + w / 25) : 1;
    };
    const now = () => Date.now() / 1000;

    // =======================================================================
    // Vessels (ferries and shipping)
    // =======================================================================
    let vessels = []; // { id, group, model, wake, lights, def, state }
    let wakeGltfJson = null;
    let wakeSerial = 0;
    let navLight = null;
    let vesselLights = null; // BillboardCollection

    /** Timeline of legs: [{ route, T, dwell, hideDuringDwell }]; returns the state at time t. */
    function legState(legs, cycle, t, out) {
      let tt = ((t % cycle) + cycle) % cycle;
      for (let i = 0; i < legs.length; i++) {
        const L = legs[i];
        if (tt < L.T) {
          const u = tt / L.T;
          // Trapezoidal speed: accelerate / slow down over up to 90 s at each end.
          const r = Math.min(0.3, 90 / L.T);
          const vmax = 1 / (1 - r);
          const f = u < r ? (vmax * u * u) / (2 * r) : u < 1 - r ? vmax * (u - r / 2) : 1 - (vmax * (1 - u) * (1 - u)) / (2 * r);
          const s = L.route.length * f;
          L.route.at(L.reverse ? L.route.length - s : s, out);
          if (L.reverse) out.a = wrapPi(out.a + Math.PI);
          out.speed = (L.route.length / L.T) * vmax * (u < r ? u / r : u > 1 - r ? (1 - u) / r : 1);
          out.hidden = false;
          // Turn gently away from the previous heading over the first part of the leg.
          if (u < 0.12 && L.startHeading !== undefined) out.a = lerpAngle(L.startHeading, out.a, smooth(u / 0.12));
          return out;
        }
        tt -= L.T;
        if (tt < L.dwell) {
          L.route.at(L.reverse ? 0 : L.route.length, out);
          if (L.reverse) out.a = wrapPi(out.a + Math.PI);
          out.a = L.endHeading ?? out.a;
          out.speed = 0;
          out.hidden = !!L.hideDuringDwell;
          return out;
        }
        tt -= L.dwell;
      }
      return out;
    }

    function berthXY(b) {
      return [b.x / 10, b.y / 10];
    }
    const bearingToVec = (deg) => [Math.sin((deg * Math.PI) / 180), Math.cos((deg * Math.PI) / 180)];

    /** Ferry triangle legs from the berths in the data. */
    function ferryLegs() {
      const B = data.berths;
      if (!B?.pierhead || !B.seacombe || !B.woodside) return null;
      const order = ['pierhead', 'seacombe', 'woodside'];
      const legs = [];
      for (let i = 0; i < 3; i++) {
        const a = B[order[i]], b = B[order[(i + 1) % 3]];
        const A = berthXY(a), Bp = berthXY(b);
        const outA = bearingToVec(a.out), outB = bearingToVec(b.out);
        let tA = bearingToVec(a.hd), tB = bearingToVec(b.hd);
        const AB = [Bp[0] - A[0], Bp[1] - A[1]];
        if (tA[0] * AB[0] + tA[1] * AB[1] < 0) tA = [-tA[0], -tA[1]];
        if (tB[0] * AB[0] + tB[1] * AB[1] < 0) tB = [-tB[0], -tB[1]];
        const pts = bezier(A, [A[0] + tA[0] * 200 + outA[0] * 110, A[1] + tA[1] * 200 + outA[1] * 110], [Bp[0] - tB[0] * 230 + outB[0] * 90, Bp[1] - tB[1] * 230 + outB[1] * 90], Bp);
        const route = new Route(pts);
        legs.push({ route, T: route.length / 2.6, dwell: 150 });
      }
      // Heading at each berth = arrival heading; next leg turns from it.
      for (let i = 0; i < 3; i++) {
        const L = legs[i];
        const end = L.route.at(L.route.length - 1);
        L.endHeading = end.a;
        legs[(i + 1) % 3].startHeading = end.a;
      }
      return legs;
    }

    /** Out-and-back legs along a route (ships leaving a berth for the sea, or transiting). */
    function shuttleLegs(route, speed, dwellStart, dwellEnd, { hideStart = false, hideEnd = false } = {}) {
      const T = route.length / speed;
      const end = route.at(route.length - 1);
      const start = route.at(1);
      return [
        { route, T, dwell: dwellEnd, hideDuringDwell: hideEnd, endHeading: end.a, startHeading: wrapPi(start.a + (hideStart ? 0 : Math.PI)) },
        { route, T, reverse: true, dwell: dwellStart, hideDuringDwell: hideStart, endHeading: wrapPi(start.a + Math.PI), startHeading: wrapPi(end.a + (hideEnd ? 0 : Math.PI)) },
      ];
    }
    const cycleOf = (legs) => legs.reduce((a, l) => a + l.T + l.dwell, 0);

    function berthToChannel(berth) {
      const B = berthXY(berth);
      const out = bearingToVec(berth.out);
      const ch = data.routes.channel.map(([x, y]) => [x / 10, y / 10]);
      // First channel point to the north of the berth.
      let i = ch.findIndex((p) => p[1] > B[1] + 600);
      if (i < 0) i = ch.length - 1;
      let t = bearingToVec(berth.hd);
      if (t[1] < 0) t = [-t[0], -t[1]]; // northwards along the shore
      const pts = [B, [B[0] + t[0] * 120 + out[0] * 40, B[1] + t[1] * 120 + out[1] * 40], [B[0] + t[0] * 350 + out[0] * 220, B[1] + t[1] * 350 + out[1] * 220], ...ch.slice(i)];
      return new Route(catmull(pts));
    }

    function vesselDefs() {
      const defs = [];
      if (settings.get('streetlife.ferries')) {
        const legs = ferryLegs();
        if (legs) {
          const cycle = cycleOf(legs);
          defs.push({ id: 'ferry1', model: 'ferry', scale: 1, legs, cycle, phase: 0, name: 'Mersey Ferry “Snowdrop”', info: 'Commuter service between the Pier Head, Seacombe and Woodside.' });
          defs.push({ id: 'ferry2', model: 'ferry', scale: 1, legs, cycle, phase: cycle * 0.5, name: 'Mersey Ferry “Royal Iris of the Mersey”', info: 'Commuter service between the Pier Head, Seacombe and Woodside.' });
        }
      }
      if (settings.get('streetlife.shipping') && data.routes?.channel?.length > 1) {
        const ch = new Route(catmull(data.routes.channel.map(([x, y]) => [x / 10, y / 10])));
        const legs = shuttleLegs(ch, 5, 900, 900, { hideStart: true, hideEnd: true });
        const cycle = cycleOf(legs);
        defs.push({ id: 'cargo', model: 'cargo', scale: 1, legs, cycle, phase: 1200, name: 'Container ship', info: 'Bound to and from the Manchester Ship Canal and Garston.' });
        defs.push({ id: 'tug', model: 'tug', scale: 1, legs, cycle, phase: 1200, follow: -125, side: 18, name: 'Tug', info: 'Escorting the container ship.' });
        const ch2 = shuttleLegs(ch, 6, 1500, 600, { hideStart: true, hideEnd: true });
        defs.push({ id: 'cargo2', model: 'cargo', scale: 0.8, legs: ch2, cycle: cycleOf(ch2), phase: 4000, name: 'Feeder container ship', info: 'Coastal feeder service.' });
        if (data.berths?.iom) {
          const r = berthToChannel(data.berths.iom);
          const legs2 = shuttleLegs(r, 6, 1800, 1500, { hideEnd: true });
          defs.push({ id: 'iom', model: 'ferry', scale: 2.75, legs: legs2, cycle: cycleOf(legs2), phase: 900, name: 'Isle of Man Steam Packet “Manxman”', info: 'Ro-pax ferry to Douglas from the Isle of Man Ferry Terminal.' });
        }
        if (data.berths?.twelvequays) {
          const r = berthToChannel(data.berths.twelvequays);
          const legs3 = shuttleLegs(r, 6.5, 2400, 1800, { hideEnd: true });
          defs.push({ id: 'stena', model: 'ferry', scale: 3.9, legs: legs3, cycle: cycleOf(legs3), phase: 2600, name: 'Stena Line ferry', info: 'Overnight ro-pax ferry to Belfast from Twelve Quays, Birkenhead.' });
        }
      }
      return defs;
    }

    async function rebuildVessels() {
      destroyVessels();
      if (!settings.get('streetlife.ferries') && !settings.get('streetlife.shipping')) return;
      await loadData();
      const defs = vesselDefs();
      const gen = ++vesselGen;
      for (const def of defs) {
        const v = { def, model: null, wake: null, lights: null, st: { x: 0, y: 0, a: 0, speed: 0, hidden: true }, phase: Math.random() * 10 };
        vessels.push(v);
        createModel(def.model, { id: { streetlife: 'vessel', def }, show: false })
          .then((m) => {
            if (gen !== vesselGen) return m.destroy();
            v.model = root.add(m);
            render.request();
          })
          .catch((err) => console.warn('[streetlife] vessel model failed', err));
      }
      ensureWakes();
      ensureVesselLights();
      updateLoop();
    }
    let vesselGen = 0;
    function destroyVessels() {
      vesselGen++;
      for (const v of vessels) {
        if (v.model) root.remove(v.model);
        if (v.wake) root.remove(v.wake);
      }
      vessels = [];
      if (vesselLights) root.remove(vesselLights);
      vesselLights = null;
    }

    function ensureWakes() {
      const on = settings.get('streetlife.wakes');
      for (const v of vessels) {
        if (on && !v.wake && !v.wakeLoading) {
          v.wakeLoading = true;
          wakeGltfJson ??= wakeGltf(wakeImage());
          const gen = vesselGen;
          Cesium.Model.fromGltfAsync({ gltf: structuredClone(wakeGltfJson), basePath: new URL(`${MODEL_DIR}wake/${++wakeSerial}/`, location.href).href, upAxis: Cesium.Axis.Z, forwardAxis: Cesium.Axis.X, shadows: Cesium.ShadowMode.DISABLED, allowPicking: false, show: false })
            .then((m) => {
              v.wakeLoading = false;
              if (gen !== vesselGen || !settings.get('streetlife.wakes')) return m.destroy();
              m.streetlifeNoShadow = true;
              v.wake = root.add(m);
            })
            .catch((err) => console.warn('[streetlife] wake failed', err));
        } else if (!on && v.wake) {
          root.remove(v.wake);
          v.wake = null;
        }
      }
    }

    // Navigation lights: masthead (white), port (red, left), starboard (green, right), stern (white).
    // Offsets in model metres at scale 1: [x forward, y left, z up] as fractions of the length.
    const NAV = [
      { f: [0.15, 0, 0.0], up: 1.05, color: new Cesium.Color(1, 1, 0.92, 1) },
      { f: [0.05, 0.12, 0], up: 0.7, color: new Cesium.Color(1, 0.12, 0.08, 1) },
      { f: [0.05, -0.12, 0], up: 0.7, color: new Cesium.Color(0.1, 1, 0.35, 1) },
      { f: [-0.48, 0, 0], up: 0.55, color: new Cesium.Color(1, 1, 0.92, 1) },
    ];
    function ensureVesselLights() {
      if (vesselLights || !vessels.length) return;
      navLight ??= navLightImage();
      vesselLights = root.add(new Cesium.BillboardCollection());
      vesselLights.keepInFirstPerson = true;
      for (const v of vessels) {
        v.lights = NAV.map((n) =>
          vesselLights.add({
            image: navLight,
            color: n.color,
            width: 14,
            height: 14,
            show: false,
            scaleByDistance: new Cesium.NearFarScalar(100, 1.6, 6000, 0.35),
          }),
        );
      }
    }

    const vesselMatrix = new Matrix4();
    const wakeMatrix = new Matrix4();
    const scratchOff = new Cartesian3();
    function updateVessels(t, dt) {
      if (!vessels.length) return false;
      const lit = lampsLit();
      let animating = false;
      const wind = windFactor();
      for (const v of vessels) {
        const d = v.def;
        const st = legState(d.legs, d.cycle, t + d.phase, v.st);
        let { x, y, a } = st;
        if (d.follow) {
          // Escort: same route, some distance astern and to one side.
          const back = Math.cos(a), side = Math.sin(a);
          x += back * d.follow - side * d.side;
          y += side * d.follow + back * d.side;
        }
        const L = (BOAT_LEN[d.model] || 30) * d.scale;
        const dist = Math.hypot(x - cam.x, y - cam.y);
        const visible = !st.hidden && coveredXY(x, y) && dist < VESSEL_MAX_DIST && cam.height < 9000;
        if (v.model) v.model.show = visible;
        if (v.wake) v.wake.show = visible && st.speed > 0.4;
        if (v.lights) for (const b of v.lights) b.show = visible && lit;
        if (!visible) continue;
        // Only keep rendering while the motion is big enough on screen to notice:
        // a 48 m ferry 2 km away moves well under a pixel a second.
        if (st.speed > 0.05 && dist < 40 * L) animating = true;
        else if (dist < 12 * L) animating = true; // bobbing at the berth
        const boat = BOATS[d.model];
        const w = waterLevel(true, data.riverH ?? 53.5);
        const amp = boat.bob * wind * (1 / Math.sqrt(d.scale));
        const tt = t + v.phase;
        const heave = Math.sin(tt * 0.9) * 0.12 * amp + Math.sin(tt * 1.7 + 1) * 0.05 * amp;
        const roll = Math.sin(tt * 0.7 + 0.5) * 0.018 * amp;
        const pitch = Math.sin(tt * 0.55 + 2) * 0.008 * amp;
        if (!placeMatrix(x, y, w - boat.draft * d.scale + heave, a, pitch, roll, d.scale, vesselMatrix)) {
          if (v.model) v.model.show = false;
          if (v.wake) v.wake.show = false;
          continue;
        }
        if (v.model) Matrix4.clone(vesselMatrix, v.model.modelMatrix); // modelMatrix is a plain field: copy, never share
        if (v.wake && v.wake.show) {
          // Wake from the stern, length and opacity with speed.
          const sp = Math.min(1, st.speed / 5);
          const len = L * (1.5 + 2.5 * sp);
          if (!placeMatrix(x - Math.cos(a) * L * 0.46, y - Math.sin(a) * L * 0.46, w + 0.12, a, 0, 0, 1, wakeMatrix) || !Number.isFinite(len)) {
            v.wake.show = false;
            continue;
          }
          Matrix4.multiplyByScale(wakeMatrix, Cartesian3.fromElements(len, Math.max(L * 0.35, len * 0.62), 1, scratchOff), wakeMatrix);
          Matrix4.clone(wakeMatrix, v.wake.modelMatrix); // modelMatrix is a plain field: copy, never share
          v.wake.color = Cesium.Color.WHITE.withAlpha(0.25 + 0.6 * sp, v.wakeColor ?? (v.wakeColor = new Cesium.Color()));
        }
        if (v.lights && lit) {
          const H = (d.model === 'cargo' ? 30 : d.model === 'tug' ? 11 : 13) * d.scale;
          NAV.forEach((n, i) => {
            const lx = n.f[0] * L, ly = n.f[1] * L * (d.model === 'cargo' ? 1 : 0.9);
            Matrix4.multiplyByPoint(vesselMatrix, Cartesian3.fromElements(lx / d.scale, ly / d.scale, (H * n.up) / d.scale, scratchOff), scratchOff);
            v.lights[i].position = scratchOff;
          });
        }
      }
      return animating;
    }

    // =======================================================================
    // Moored boats
    // =======================================================================
    let moored = []; // { m: mooring, model, name, loading, phase, rnd }
    let mooredGen = 0;
    function setupMoored() {
      destroyMoored();
      if (!settings.get('streetlife.moored')) return;
      loadData().then(() => {
        if (!settings.get('streetlife.moored')) return;
        const max = settings.get('streetlife.mooredCount');
        // Deterministic subset spread over all docks.
        const r = rng(4242);
        const list = data.moorings.filter((m) => Number.isFinite(m.h) && Number.isFinite(m.x) && Number.isFinite(m.y)).map((m) => ({ m, k: r() })).sort((a, b) => a.k - b.k).slice(0, max);
        const r2 = rng(99);
        moored = list.map(({ m }) => {
          const opts = MOOR_MODELS[m.k] || MOOR_MODELS.motor;
          return { m, name: opts[Math.floor(r2() * opts.length)], model: null, loading: false, phase: r2() * 100, x: m.x / 10, y: m.y / 10 };
        });
        updateLoop();
        render.request();
      });
    }
    function destroyMoored() {
      mooredGen++;
      for (const b of moored) if (b.model) root.remove(b.model);
      moored = [];
    }
    const mooredMatrix = new Matrix4();
    function updateMoored(t) {
      if (!moored.length) return false;
      let animating = false;
      const wind = windFactor();
      for (const b of moored) {
        const dist = Math.hypot(b.x - cam.x, b.y - cam.y);
        const want = dist < MOORED_RADIUS && cam.height < 3000 && coveredXY(b.x, b.y);
        if (want && !b.model && !b.loading) {
          b.loading = true;
          const gen = mooredGen;
          createModel(b.name, { id: { streetlife: 'moored', b } })
            .then((m) => {
              b.loading = false;
              if (gen !== mooredGen) return m.destroy();
              b.model = root.add(m);
              b.dirty = true;
              render.request();
            })
            .catch((err) => {
              b.loading = false;
              console.warn('[streetlife] boat failed', err);
            });
        } else if (!want && b.model && dist > MOORED_RADIUS * 1.3) {
          root.remove(b.model);
          b.model = null;
        }
        if (!b.model) continue;
        b.model.show = want;
        if (!want) continue;
        const bob = dist < BOB_RADIUS;
        if (bob) animating = true;
        if (!bob && !b.dirty && !b.levelChanged) continue;
        b.dirty = false;
        const boat = BOATS[b.name];
        const tt = t + b.phase;
        const amp = bob ? boat.bob * wind * 0.6 : 0;
        const heave = Math.sin(tt * 1.1) * 0.06 * amp;
        const roll = Math.sin(tt * 0.9 + b.phase) * 0.025 * amp;
        const pitch = Math.sin(tt * 0.7 + 1.3) * 0.01 * amp;
        const yaw = Math.PI / 2 - (b.m.hd * Math.PI) / 180;
        if (!placeMatrix(b.x, b.y, waterLevel(false, b.m.h / 100) - boat.draft + heave, yaw, pitch, roll, 1, mooredMatrix)) {
          b.model.show = false;
          continue;
        }
        Matrix4.clone(mooredMatrix, b.model.modelMatrix); // modelMatrix is a plain field: copy, never share
      }
      return animating;
    }
    function waterLevelChanged() {
      for (const b of moored) b.dirty = true;
      render.request();
    }

    // =======================================================================
    // Instanced props: lamps, benches, post boxes (per 250 m cell)
    // =======================================================================
    let cells = null; // Map key -> cell
    let cellSerial = 0;
    let glowImg = null;
    let poolMaterial = null;
    function decodeProps() {
      if (cells) return;
      cells = new Map();
      for (const [kind, arr] of Object.entries(data.props || {})) {
        const v = [0, 0, 0, 0, 0];
        for (let i = 0; i + 4 < arr.length; i += 5) {
          for (let k = 0; k < 5; k++) v[k] += arr[i + k];
          const x = v[0] / 10, y = v[1] / 10;
          const ix = Math.floor(x / CELL), iy = Math.floor(y / CELL);
          const key = `${ix},${iy}`;
          let c = cells.get(key);
          if (!c) {
            c = { key, cx: (ix + 0.5) * CELL, cy: (iy + 0.5) * CELL, items: { lamp: [], bench: [], postbox: [] }, built: {}, gen: {} };
            cells.set(key, c);
          }
          c.items[kind]?.push({ x, y, h: v[2] / 10, hd: v[3], k: v[4] });
        }
      }
      for (const c of cells.values()) {
        const all = [...c.items.lamp, ...c.items.bench, ...c.items.postbox];
        c.h0 = all.reduce((a, it) => a + it.h, 0) / Math.max(1, all.length);
        c.covered = coveredXY(c.cx, c.cy);
      }
    }
    function baseGlb(name) {
      if (!glbCache.has(name)) glbCache.set(name, Cesium.Resource.fetchArrayBuffer({ url: modelUrl(name) }).then(parseGlb));
      return glbCache.get(name);
    }
    /** Which layers each cell should have right now. */
    function wantedLayers() {
      const lit = lampsLit();
      return {
        lamp: settings.get('streetlife.lamps'),
        glow: settings.get('streetlife.lamps') && settings.get('streetlife.lampGlow') && lit,
        pool: settings.get('streetlife.lamps') && settings.get('streetlife.lampPools') && lit && Cesium.GroundPrimitive.isSupported(scene),
        bench: settings.get('streetlife.furniture'),
        postbox: settings.get('streetlife.furniture'),
      };
    }
    function cellMatrix(c) {
      const [lon, lat] = toLonLat(c.cx, c.cy);
      return Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(lon, lat, c.h0, ellipsoid), ellipsoid, new Matrix4());
    }
    function headXY(it) {
      const k = LAMP_KIND[it.k] || LAMP_KIND[0];
      const a = (it.hd * Math.PI) / 180;
      return { x: it.x + Math.sin(a) * LAMP_HEAD.x * k.scale, y: it.y + Math.cos(a) * LAMP_HEAD.x * k.scale, z: it.h + LAMP_HEAD.z * k.scale, k };
    }
    async function buildLayer(c, layer, litNow) {
      const gen = (c.gen[layer] = (c.gen[layer] || 0) + 1);
      const stale = () => c.gen[layer] !== gen;
      let prim = null;
      if (layer === 'lamp' || layer === 'bench' || layer === 'postbox') {
        const items = c.items[layer];
        if (!items.length) return;
        const base = await baseGlb(layer);
        if (stale()) return;
        const inst = items.map((it) => ({
          e: it.x - c.cx,
          n: it.y - c.cy,
          u: it.h - c.h0,
          yaw: Math.PI / 2 - (it.hd * Math.PI) / 180,
          s: layer === 'lamp' ? (LAMP_KIND[it.k] || LAMP_KIND[0]).scale : 1,
        }));
        const glb = instancedGlb(base, inst, { emissive: layer === 'lamp' && litNow ? [1, 0.86, 0.62] : null });
        // Cesium caches glTF loads by base path: give every built cell its own.
        const basePath = new URL(`${MODEL_DIR}cells/${layer}/${c.key}/${gen}-${++cellSerial}/`, location.href).href;
        const model = await Cesium.Model.fromGltfAsync({ gltf: glb, basePath, modelMatrix: cellMatrix(c), forwardAxis: Cesium.Axis.X, shadows: shadowMode(), allowPicking: false });
        if (stale()) return model.destroy();
        prim = root.add(model);
        c.litBuilt = litNow;
      } else if (layer === 'glow') {
        if (!c.items.lamp.length) return;
        glowImg ??= glowImage();
        prim = new Cesium.BillboardCollection();
        prim.keepInFirstPerson = true; // lamp glows stay visible in web-slinging mode
        for (const it of c.items.lamp) {
          const hp = headXY(it);
          const [lon, lat] = toLonLat(hp.x, hp.y);
          prim.add({
            position: Cartesian3.fromDegrees(lon, lat, hp.z - 0.3),
            image: glowImg,
            // Sized in metres so the halo shrinks with distance like the lamp itself.
            width: 7 * hp.k.scale,
            height: 7 * hp.k.scale,
            sizeInMeters: true,
            color: new Cesium.Color(1, 0.93, 0.8, 0.95),
          });
        }
        root.add(prim);
      } else if (layer === 'pool') {
        if (!c.items.lamp.length) return;
        poolMaterial ??= new Cesium.Material({
          fabric: { uniforms: { color: new Cesium.Color(1.0, 0.82, 0.55, 0.42) }, source: POOL_GLSL },
          translucent: true,
        });
        const instances = c.items.lamp.map((it) => {
          const hp = headXY(it);
          const [lon, lat] = toLonLat(hp.x, hp.y);
          return new Cesium.GeometryInstance({
            geometry: new Cesium.EllipseGeometry({
              center: Cartesian3.fromDegrees(lon, lat),
              semiMajorAxis: hp.k.pool,
              semiMinorAxis: hp.k.pool,
              vertexFormat: Cesium.EllipsoidSurfaceAppearance.VERTEX_FORMAT,
            }),
          });
        });
        prim = groundRoot.add(
          new Cesium.GroundPrimitive({
            geometryInstances: instances,
            appearance: new Cesium.EllipsoidSurfaceAppearance({ material: poolMaterial, aboveGround: false, flat: true }),
            classificationType: Cesium.ClassificationType.BOTH,
            asynchronous: true,
            allowPicking: false,
          }),
        );
      }
      if (stale()) {
        removeLayerPrim(layer, prim);
        return;
      }
      c.built[layer] = prim;
      render.request();
    }
    function removeLayerPrim(layer, prim) {
      if (!prim) return;
      if (layer === 'pool') groundRoot.remove(prim);
      else root.remove(prim);
    }
    function dropLayer(c, layer) {
      c.gen[layer] = (c.gen[layer] || 0) + 1;
      removeLayerPrim(layer, c.built[layer]);
      delete c.built[layer];
    }
    let propsTimer = 0;
    let propsDirty = true;
    let activeCells = new Set();
    function updateProps(force) {
      if (!data || !cells) return;
      const want = wantedLayers();
      const anyWanted = Object.values(want).some(Boolean);
      const range = settings.get('streetlife.lampRange');
      const furnRange = Math.min(range, 900);
      const next = new Set();
      if (anyWanted && cam.height < Math.max(1500, range * 1.2)) {
        const r = range + CELL;
        const ix0 = Math.floor((cam.fx - r) / CELL), ix1 = Math.floor((cam.fx + r) / CELL);
        const iy0 = Math.floor((cam.fy - r) / CELL), iy1 = Math.floor((cam.fy + r) / CELL);
        for (let ix = ix0; ix <= ix1; ix++) {
          for (let iy = iy0; iy <= iy1; iy++) {
            const c = cells.get(`${ix},${iy}`);
            if (!c || !c.covered) continue;
            const d = Math.hypot(c.cx - cam.fx, c.cy - cam.fy);
            if (d <= range + CELL * 0.71) next.add(c);
            c.dist = d;
          }
        }
      }
      const lit = lampsLit();
      for (const c of activeCells) if (!next.has(c)) for (const layer of Object.keys(c.built).concat(Object.keys(c.gen))) dropLayer(c, layer);
      for (const c of next) {
        for (const [layer, on] of Object.entries(want)) {
          const inRange = layer === 'bench' || layer === 'postbox' ? c.dist <= furnRange + CELL * 0.71 : true;
          if (on && inRange) {
            // Lamps are rebuilt when day/night flips so the lens glows.
            if (layer === 'lamp' && c.built.lamp && c.litBuilt !== lit && settings.get('streetlife.lampGlow')) {
              const old = c.built.lamp;
              c.pending ??= {};
              c.pending.lamp = true;
              buildLayer(c, 'lamp', lit).then(() => {
                if (c.built.lamp !== old) root.remove(old);
                c.pending.lamp = false;
              });
              continue;
            }
            if (!c.built[layer] && !c.pending?.[layer]) {
              c.pending ??= {};
              c.pending[layer] = true;
              buildLayer(c, layer, lit)
                .catch((err) => console.warn(`[streetlife] ${layer} cell failed`, err))
                .finally(() => (c.pending[layer] = false));
            }
          } else if (c.built[layer] || c.pending?.[layer]) {
            dropLayer(c, layer);
            if (c.pending) c.pending[layer] = false;
          }
        }
      }
      activeCells = next;
    }
    function dropAllProps() {
      if (!cells) return;
      for (const c of cells.values()) for (const layer of new Set([...Object.keys(c.built), ...Object.keys(c.gen)])) dropLayer(c, layer);
      activeCells = new Set();
    }

    // =======================================================================
    // Pedestrians
    // =======================================================================
    let walks = null; // [{ area, x, y, h, s, len }]
    let ends = null; // Map gridKey -> [{ w, atEnd }]
    let people = []; // agents
    let peopleGen = 0;
    function decodeWalks() {
      if (walks) return;
      walks = data.walks.map((w) => {
        const n = w.p.length / 3;
        const x = new Float32Array(n), y = new Float32Array(n), h = new Float32Array(n), s = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          x[i] = w.p[i * 3] / 10;
          y[i] = w.p[i * 3 + 1] / 10;
          h[i] = w.p[i * 3 + 2] / 10;
          if (i) s[i] = s[i - 1] + Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]);
        }
        let cx = 0, cy = 0;
        for (let i = 0; i < n; i++) (cx += x[i]), (cy += y[i]);
        return { area: w.a, x, y, h, s, len: s[n - 1], cx: cx / n, cy: cy / n };
      });
      ends = new Map();
      const key = (x, y) => `${Math.round(x / 3)},${Math.round(y / 3)}`;
      walks.forEach((w, i) => {
        for (const atEnd of [false, true]) {
          const j = atEnd ? w.x.length - 1 : 0;
          const k = key(w.x[j], w.y[j]);
          if (!ends.has(k)) ends.set(k, []);
          ends.get(k).push({ w: i, atEnd });
        }
      });
    }
    function setupPeople() {
      destroyPeople();
      if (!settings.get('streetlife.people')) return;
      const gen = peopleGen;
      loadData().then(() => {
        if (gen !== peopleGen || !settings.get('streetlife.people')) return;
        decodeWalks();
        const n = settings.get('streetlife.peopleCount');
        const r = rng(777);
        const heavy = settings.get('quality.preset') === 'ultra' || n > 80;
        for (let i = 0; i < n; i++) {
          // Mostly the cheaper single-mesh models unless at ultra.
          const type = heavy ? PEOPLE[i % PEOPLE.length] : PEOPLE[r() < 0.7 ? i % 2 : 2 + (i % 4)];
          const p = { i, type, model: null, walk: null, active: false, r: rng(1000 + i), phase: r(), anim: null };
          people.push(p);
          createModel(type, { id: { streetlife: 'person' }, show: false, allowPicking: false })
            .then((m) => {
              if (gen !== peopleGen) return m.destroy();
              p.model = root.add(m);
              m.activeAnimations.animateWhilePaused = true;
              render.request();
            })
            .catch((err) => console.warn('[streetlife] person failed', err));
        }
        updateLoop();
      });
    }
    function destroyPeople() {
      peopleGen++;
      for (const p of people) if (p.model) root.remove(p.model);
      people = [];
    }
    function setAnim(p, name) {
      if (p.anim === name || !p.model?.ready) return;
      p.model.activeAnimations.removeAll();
      p.model.activeAnimations.add({
        name,
        loop: Cesium.ModelAnimationLoop.REPEAT,
        animationTime: () => p.phase,
      });
      p.anim = name;
    }
    function spawn(p, near) {
      // Pick a walkway near the focus, weighted by length.
      let total = 0;
      for (const w of near) total += w.len;
      let r = p.r() * total;
      let w = near[0];
      for (const c of near) if ((r -= c.len) <= 0) {
        w = c;
        break;
      }
      p.walk = w;
      p.s = p.r() * w.len;
      p.dir = p.r() < 0.5 ? 1 : -1;
      p.speed = 1.15 + p.r() * 0.45;
      p.offset = (p.r() - 0.5) * (w.area === 'boldstreet' || w.area === 'liverpoolone' ? 5 : 2.6);
      p.idle = p.r() < 0.12 ? 4 + p.r() * 20 : 0; // some people stand around
      p.scale = 0.93 + p.r() * 0.12;
    }
    const personMatrix = new Matrix4();
    let nearWalks = [];
    let nearAt = { x: 1e9, y: 1e9 };
    function updatePeople(dt) {
      if (!people.length || !walks) return false;
      const ok = cam.height < PEOPLE_MAX_HEIGHT;
      if (ok && Math.hypot(cam.fx - nearAt.x, cam.fy - nearAt.y) > 40) {
        nearAt = { x: cam.fx, y: cam.fy };
        nearWalks = walks.filter((w) => Math.hypot(w.cx - cam.fx, w.cy - cam.fy) < PEOPLE_RADIUS && coveredXY(w.cx, w.cy));
      }
      const factor = (lampsLit() ? 0.35 : 1) * (raining() ? 0.4 : 1);
      const wantN = ok && nearWalks.length ? Math.round(people.length * factor) : 0;
      let any = false;
      for (const p of people) {
        const want = p.i < wantN;
        if (!want) {
          if (p.active && p.model) p.model.show = false;
          p.active = false;
          continue;
        }
        if (!p.model?.ready) continue;
        if (!p.active || !p.walk || Math.hypot(p.walk.cx - cam.fx, p.walk.cy - cam.fy) > PEOPLE_RADIUS * 1.35) {
          spawn(p, nearWalks);
          p.active = true;
        }
        any = true;
        const w = p.walk;
        if (p.idle > 0) {
          p.idle -= dt;
          setAnim(p, 'idle');
          p.phase += dt * 0.35;
        } else {
          setAnim(p, 'walk');
          p.s += p.dir * p.speed * dt;
          p.phase += (dt * p.speed) / 1.5;
          if (p.s < 0 || p.s > w.len) {
            // Junction: continue onto a connected walkway, sometimes pause.
            const atEnd = p.s > w.len;
            const j = atEnd ? w.x.length - 1 : 0;
            const opts = (ends.get(`${Math.round(w.x[j] / 3)},${Math.round(w.y[j] / 3)}`) || []).filter((o) => walks[o.w] !== w);
            if (opts.length && p.r() < 0.85) {
              const o = opts[Math.floor(p.r() * opts.length)];
              p.walk = walks[o.w];
              p.s = o.atEnd ? p.walk.len : 0;
              p.dir = o.atEnd ? -1 : 1;
            } else {
              p.dir = -p.dir;
              p.s = Math.max(0, Math.min(w.len, p.s));
            }
            if (p.r() < 0.08) p.idle = 2 + p.r() * 8;
          }
        }
        // Position along the walkway with a lateral offset.
        const ww = p.walk;
        const n = ww.s.length;
        let i = 1;
        while (i < n - 1 && ww.s[i] < p.s) i++;
        const seg = ww.s[i] - ww.s[i - 1] || 1;
        const t = Math.max(0, Math.min(1, (p.s - ww.s[i - 1]) / seg));
        const dx = (ww.x[i] - ww.x[i - 1]) / seg, dy = (ww.y[i] - ww.y[i - 1]) / seg;
        const x = lerp(ww.x[i - 1], ww.x[i], t) - dy * p.offset;
        const y = lerp(ww.y[i - 1], ww.y[i], t) + dx * p.offset;
        const h = lerp(ww.h[i - 1], ww.h[i], t) + 0.03;
        const yaw = Math.atan2(dy, dx) + (p.dir < 0 ? Math.PI : 0);
        p.yaw = p.yaw === undefined ? yaw : lerpAngle(p.yaw, yaw, Math.min(1, dt * 4));
        if (!placeMatrix(x, y, h, p.yaw, 0, 0, p.scale, personMatrix)) {
          p.model.show = false;
          p.active = false;
          continue;
        }
        Matrix4.clone(personMatrix, p.model.modelMatrix); // modelMatrix is a plain field: copy, never share
        p.model.show = true;
      }
      return any;
    }

    // =======================================================================
    // Main loop
    // =======================================================================
    let removePreRender = null;
    let removeCamera = null;
    let lastT = now();
    let lastCamAt = 0;
    let lastStatusAt = 0;
    const anyOn = () =>
      ['ferries', 'shipping', 'moored', 'lamps', 'furniture', 'people'].some((k) => settings.get(`streetlife.${k}`));
    function onPreRender() {
      const t = now();
      const dt = Math.min(0.25, Math.max(0, t - lastT));
      lastT = t;
      const pt = performance.now();
      if (pt - lastCamAt > 250) {
        lastCamAt = pt;
        updateCamera();
        if (propsDirty || pt - propsTimer > 600) {
          propsTimer = pt;
          propsDirty = false;
          updateProps();
        }
      }
      let animating = false;
      if (data) {
        animating = updateVessels(t, dt) || animating;
        animating = updateMoored(t) || animating;
        animating = updatePeople(dt) || animating;
      }
      render.setAnimating('streetlife', animating);
      if (pt - lastStatusAt > 1000) {
        lastStatusAt = pt;
        const nV = vessels.filter((v) => v.model?.show).length;
        const nM = moored.filter((b) => b.model?.show).length;
        const nP = people.filter((p) => p.active && p.model?.show).length;
        let nL = 0;
        for (const c of activeCells) if (c.built.lamp) nL += c.items.lamp.length;
        const parts = [];
        if (nV) parts.push(`${nV} vessel${nV > 1 ? 's' : ''}`);
        if (nM) parts.push(`${nM} moored boats`);
        if (nL) parts.push(`${nL} lamps`);
        if (nP) parts.push(`${nP} people`);
        setStatus(!ctx.tilesets.length && anyOn() ? 'Load a 3D City area to see street life.' : parts.length ? `In view: ${parts.join(', ')}.` : '');
      }
    }
    function updateLoop() {
      const on = anyOn();
      if (on && !removePreRender) {
        removePreRender = scene.preRender.addEventListener(onPreRender);
        const a = scene.camera.moveEnd.addEventListener(() => {
          propsDirty = true;
          render.request();
        });
        removeCamera = a;
        lastCamAt = 0;
        render.request();
      } else if (!on && removePreRender) {
        removePreRender();
        removePreRender = null;
        removeCamera?.();
        removeCamera = null;
        render.setAnimating('streetlife', false);
        setStatus('');
      }
    }

    async function applyProps() {
      if (settings.get('streetlife.lamps') || settings.get('streetlife.furniture')) {
        await loadData();
        decodeProps();
        propsDirty = true;
        lastCamAt = 0;
      } else {
        dropAllProps();
      }
      updateLoop();
      render.request();
    }
    function refreshLit() {
      propsDirty = true;
      lastCamAt = 0;
      render.request();
    }

    // ---- wiring ----
    const safe = (fn) => (...a) => Promise.resolve(fn(...a)).catch((err) => {
      console.error('[streetlife]', err);
      ui.toast(`Street life: ${err.message}`, { kind: 'error' });
    });
    settings.onChange('streetlife.ferries', safe(rebuildVessels));
    settings.onChange('streetlife.shipping', safe(rebuildVessels));
    settings.onChange('streetlife.wakes', () => {
      ensureWakes();
      render.request();
    });
    settings.onChange('streetlife.moored', safe(setupMoored));
    settings.onChange('streetlife.mooredCount', safe(setupMoored));
    for (const k of ['streetlife.lamps', 'streetlife.furniture']) settings.onChange(k, safe(applyProps));
    for (const k of ['streetlife.lampGlow', 'streetlife.lampPools', 'streetlife.lampRange']) settings.onChange(k, refreshLit);
    settings.onChange('streetlife.people', safe(setupPeople));
    settings.onChange('streetlife.peopleCount', safe(setupPeople));
    for (const k of ['water.tide', 'water.calibRiver', 'water.calibStill', 'water.quality']) settings.onChange(k, waterLevelChanged);
    settings.onChange('lighting.shadows', () => {
      const mode = shadowMode();
      for (let i = 0; i < root.length; i++) {
        const p = root.get(i);
        if (p instanceof Cesium.Model && !p.streetlifeNoShadow) p.shadows = mode;
      }
      render.request();
    });
    let wasLit = lampsLit();
    events.on('env:time', () => {
      const lit = lampsLit();
      if (lit !== wasLit) {
        wasLit = lit;
        refreshLit();
      }
    });
    events.on('env:weather', () => render.request());
    const onTiles = () => {
      updateRects();
      if (cells) for (const c of cells.values()) c.covered = coveredXY(c.cx, c.cy);
      nearAt = { x: 1e9, y: 1e9 };
      propsDirty = true;
      render.request();
    };
    events.on('tileset:added', onTiles);
    events.on('tileset:removed', onTiles);
    updateRects();

    // Click a vessel or boat for a short description.
    events.on('pick', (picked) => {
      const id = picked?.id ?? picked?.primitive?.id;
      if (!id?.streetlife) return;
      if (id.streetlife === 'vessel') {
        const st = vessels.find((v) => v.def === id.def)?.st;
        const kn = st ? (st.speed * 1.944).toFixed(0) : 0;
        ui.showInfo({ title: id.def.name, html: `<p>${ui.escape(id.def.info)}</p><p>${st && st.speed > 0.3 ? `Under way at about ${kn} knots.` : 'Alongside.'}</p>` });
      } else if (id.streetlife === 'moored') {
        ui.showInfo({ title: BOATS[id.b.name]?.label || 'Boat', html: '<p>Moored in the docks.</p>' });
      }
    });

    // Debug / test hook.
    ctx.streetlife = {
      /** Test only: pretend the whole area has tiles loaded (for runs without the tile drive). */
      forceCoverage() {
        rects = [[-3.2, 53.3, -2.8, 53.5]];
        onTiles();
        rects = [[-3.2, 53.3, -2.8, 53.5]];
        if (cells) for (const c of cells.values()) c.covered = true;
      },
      stats: () => ({
        vessels: vessels.map((v) => ({ id: v.def.id, show: !!v.model?.show, x: Math.round(v.st.x), y: Math.round(v.st.y), speed: +v.st.speed.toFixed(2), hidden: v.st.hidden })),
        moored: moored.filter((b) => b.model?.show).length,
        mooredTotal: moored.length,
        people: people.filter((p) => p.active && p.model?.show).length,
        cells: activeCells.size,
        lamps: [...activeCells].reduce((a, c) => a + (c.built.lamp ? c.items.lamp.length : 0), 0),
        glows: [...activeCells].filter((c) => c.built.glow).length,
        pools: [...activeCells].filter((c) => c.built.pool).length,
        lit: lampsLit(),
        animating: render.isAnimating('streetlife'),
      }),
    };

    // ---- initial state ----
    if (settings.get('streetlife.ferries') || settings.get('streetlife.shipping')) safe(rebuildVessels)();
    if (settings.get('streetlife.moored')) safe(setupMoored)();
    if (settings.get('streetlife.lamps') || settings.get('streetlife.furniture')) safe(applyProps)();
    if (settings.get('streetlife.people')) safe(setupPeople)();
    updateLoop();
  },
};
