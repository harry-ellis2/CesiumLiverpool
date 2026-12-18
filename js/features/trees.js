// Model trees that replace the scanned (photogrammetry) trees.
//
// Data: data/trees.json + data/trees.bin.gz, built by tools/build-trees.mjs from a
// canopy height model of the 3D tiles plus OpenStreetMap trees. Each tree has a
// position, ground height, height, crown radius and species class.
//
// Rendering: trees are grouped into 250 m blocks (and 1 km super-blocks for the
// far LOD). Each block becomes one Cesium Model built in the browser with
// EXT_mesh_gpu_instancing: one node per model variant, one instance per tree.
// Geometry and textures are external files in assets/models/trees/, so every
// block shares the same GPU vertex buffers and textures (Cesium's ResourceCache
// keys them by URL); only the small per-block instance buffers differ. Three LODs
// (full, ~1/3, ~1/10 triangles) are chosen per block by camera distance.
//
// Hiding the scanned trees (ctx.tileShader part 'trees', setting trees.removal):
//  - flatten (default): a vertex step presses photogrammetry vertices that lie in the
//    canopy mask, away from buildings, down onto the ground grid, so the blob becomes
//    a flat leafy patch under the model trees with no hole;
//  - cut: a fragment step discards photogrammetry fragments that are in the canopy
//    mask, more than 2 m above the ground grid and vegetation coloured (ExG / dark
//    crown shadow). Flatten mode still cuts near buildings, where flattening would
//    drag facades down. Where the canopy is cut away there is no mesh underneath, so a
//    low "ground fill" (25 m cells around the canopy, just under the ground grid)
//    shows instead of the globe, and the model trees stand on top of it.
// Both only act within the tree draw distance, so far-off scanned trees stay.

// Tree model shading (also used by tools/tree-preview.html): wind sway in the
// vertex step; per-tree tint, crown normals and mip-aware alpha in the fragment step.
// _SWAY is 0 at the trunk base .. 1 at the crown top; leaf-card vertices carry it + 2
export const TREE_VERTEX_GLSL = `
void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
    float w = vsInput.attributes.sway;
    if (w > 1.5) w -= 2.0;
    float id = float(vsInput.featureIds.instanceFeatureId_0);
    vec3 p = vsOutput.positionMC;
    float ph = fract(id * 0.6180339) * 6.2831 + dot(p.xy, vec2(0.031, 0.023));
    float gust = 0.65 + 0.35 * sin(u_time * 0.45 + p.x * 0.004 + p.y * 0.003);
    float s = sin(u_time * 1.6 + ph) * 0.55 + sin(u_time * 2.7 + ph * 1.7) * 0.25;
    vec2 d = u_wind * w * gust;
    p.xy += d * (0.7 + s);
    p.z -= length(d) * w * 0.15;
    vsOutput.positionMC = p;
}`;
export const TREE_FRAGMENT_GLSL = `
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
    float id = float(fsInput.featureIds.instanceFeatureId_0);
    float r1 = fract(sin(id * 12.9898) * 43758.5453);
    float r2 = fract(sin(id * 78.233 + 1.3) * 24634.6345);
    material.specular = vec3(0.02);
    material.roughness = 0.95;
    if (fsInput.attributes.sway < 1.5) {
        // bark: its own colour, lifted out of the crown's shade by skylight
        material.diffuse *= (0.92 + 0.16 * r2) * u_light;
        material.emissive = material.diffuse * 0.55 * u_light;
        return;
    }
    // leaves: photographic greens, slightly muted and varied per tree
    vec3 c = material.diffuse;
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = mix(vec3(l), c, 0.8);
    vec3 tint = mix(vec3(0.9, 0.98, 0.8), vec3(1.04, 1.0, 0.82), r1) * (0.94 + 0.16 * r2);
    material.diffuse = c * tint * u_light;
    // skylight in the shaded side of the crown (the city mesh has baked, soft lighting)
    material.emissive = material.diffuse * 0.3 * u_light;
    // alpha-tested cards thin out with distance (mips average the alpha below the cutoff):
    // boost alpha with the texture LOD so far crowns keep their coverage
    vec2 uv = fsInput.attributes.texCoord_0 * 1024.0;
    float mip = max(0.0, log2(max(length(dFdx(uv)), length(dFdy(uv)))));
    float a = min(1.0, material.alpha * (1.0 + 0.45 * mip));
    // cards seen edge-on would show as hard lines: let them dissolve
    vec3 pe = fsInput.attributes.positionEC;
    vec3 fn = normalize(cross(dFdx(pe), dFdy(pe)));
    float facing = abs(dot(fn, normalize(-pe)));
    material.alpha = a * smoothstep(0.04, 0.32, facing);
    // double sided with outward "crown" normals: keep them unflipped
    material.normalEC = normalize(fsInput.attributes.normalEC);
}`;
export const TREE_SHADER_UNIFORMS = (Cesium) => ({
  u_time: { type: Cesium.UniformType.FLOAT, value: 0 },
  u_wind: { type: Cesium.UniformType.VEC2, value: new Cesium.Cartesian2(0, 0) },
  u_light: { type: Cesium.UniformType.FLOAT, value: 1 },
});

const BASE = 'assets/models/trees/';
const VARIANTS = [
  // species index (data) -> model files; h = model height, r = crown radius (m), from the .gltf extras
  ['broadleaf_1', 'broadleaf_2', 'broadleaf_3'],
  ['street_1', 'street_2'],
  ['conifer_1', 'conifer_2'],
  ['oak_1', 'oak_2'],
];
const BLOCK = 250; // m, near / mid LOD blocks (must match the build's sort block)
const SUPER = 4; // blocks per super-block side (1 km) for the far LOD
const F_FILL = 4;

export default {
  id: 'trees',
  title: 'Trees',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, events, render, env } = ctx;

    // ---- settings ----
    settings.define('trees.enabled', false, { resetBefore: 3 });
    settings.define('trees.hideScanned', true, { resetBefore: 2 });
    // 'flatten': press the scanned canopy flat onto the ground away from buildings and cut it
    // out near buildings; 'cut': cut it out everywhere (a dark ground fill shows underneath).
    settings.define('trees.removal', 'flatten');
    settings.define('trees.density', 1, { presets: { low: 0.5, medium: 0.8, high: 1, ultra: 1 } });
    settings.define('trees.distance', 2000, { presets: { low: 800, medium: 1500, high: 3000, ultra: 6000 } });
    settings.define('trees.detail', 300, { presets: { low: 120, medium: 250, high: 450, ultra: 900 } });
    settings.define('trees.wind', false, { presets: { low: false, medium: false, high: true, ultra: true } });
    settings.define('trees.shadows', true, { presets: { low: false, medium: false, high: true, ultra: true } });

    // ---- UI ----
    const style = document.createElement('style');
    style.textContent = `.trees-stats { font-variant-numeric: tabular-nums; opacity: .8 }`;
    document.head.append(style);
    const sec = ui.section('trees', 'Trees', { group: 'environment', icon: '🌳', order: 47 });
    sec.note('Realistic model trees (photographic leaves and bark, nine British species) placed where the 3D scan has trees (canopy detection plus OpenStreetMap), replacing the blobby scanned ones.');
    sec.toggle('Model trees', 'trees.enabled', { cost: 'medium', hint: 'Instanced 3D trees with distance-based detail' });
    sec.toggle('Hide scanned trees', 'trees.hideScanned', {
      cost: 'low',
      hint: 'Removes the green tree blobs from the photogrammetry where model trees are drawn.',
    });
    sec.select('Removal method', 'trees.removal', [
      { value: 'flatten', label: 'Flatten (cleanest)' },
      { value: 'cut', label: 'Cut out' },
    ], { cost: 'low', hint: 'Flatten presses scanned crowns onto the ground; near buildings both methods cut them out.' });
    sec.slider('Density', 'trees.density', { min: 0.2, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%`, cost: 'medium', hint: 'Fewer trees = faster. Scattered infill trees go first.' });
    sec.slider('Draw distance', 'trees.distance', { min: 300, max: 8000, step: 100, format: (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)} km` : `${v} m`), cost: 'medium' });
    sec.slider('Full-detail distance', 'trees.detail', { min: 60, max: 1500, step: 10, unit: 'm', cost: 'high', hint: 'Trees nearer than this use the full model; further ones use simpler versions.' });
    sec.toggle('Wind sway', 'trees.wind', { cost: 'medium', hint: 'Branches move with the live wind (renders continuously while trees are near).' });
    sec.toggle('Tree shadows', 'trees.shadows', { cost: 'high', hint: 'Trees cast sun shadows when Time & Lighting shadows are on.' });
    const statsEl = sec.note('');
    statsEl.classList.add('trees-stats');

    // ---- state ----
    let data = null; // decoded trees + grids
    let dataPromise = null;
    const protos = new Map(); // variant name -> { lods: [gltf json x3], h, r }
    let protosPromise = null;
    let blocks = null; // Map key -> block
    let supers = null; // Map key -> super block
    let active = false;
    let removePre = null;
    let removeWind = null;
    let carpet = null; // Map super key -> Primitive
    let lastCam = null;
    let updateQueued = false;
    let lastUpdate = null; // for tests
    let building = 0;
    // Every block model needs its own basePath. A GLB handed to Cesium in memory is keyed in
    // Cesium's ResourceCache by basePath + buffer index, so block models sharing one basePath
    // would share the first one's instance buffer and draw its trees around their own centre
    // (trees in the Sefton Park lake). All other URIs in the models are absolute blob: URLs,
    // so the prototype meshes and textures are still shared.
    let modelSerial = 0;
    const modelBase = () => new URL(`${BASE}block/${++modelSerial}/`, window.location.href).href;
    let generation = 0; // bumps when tree membership changes (density, tilesets): models rebuilt
    const queue = new Set();
    const treeShader = makeTreeShader();

    // ---- data ----
    async function gunzip(buf) {
      const u8 = new Uint8Array(buf);
      if (u8[0] !== 0x1f || u8[1] !== 0x8b) return u8.buffer; // a server already decoded it
      const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
      return new Response(stream).arrayBuffer();
    }
    function loadData() {
      dataPromise ??= (async () => {
        const meta = await (await fetch('data/trees.json')).json();
        const raw = await gunzip(await (await fetch('data/trees.bin.gz')).arrayBuffer());
        const dv = new DataView(raw);
        const n = meta.trees.count;
        const { x0, y0, width, height } = meta.extent;
        const t = {
          n,
          x: new Float64Array(n),
          y: new Float64Array(n),
          z: new Float64Array(n),
          h: new Float32Array(n),
          r: new Float32Array(n),
          sp: new Uint8Array(n),
          flags: new Uint8Array(n),
          rand: new Float32Array(n),
          lon: new Float64Array(n),
          lat: new Float64Array(n),
        };
        const o0 = meta.trees.offset;
        for (let i = 0; i < n; i++) {
          const o = o0 + i * meta.trees.stride;
          t.x[i] = x0 + (dv.getUint16(o, true) / 65535) * width;
          t.y[i] = y0 + (dv.getUint16(o + 2, true) / 65535) * height;
          t.z[i] = dv.getInt16(o + 4, true) / 10;
          t.h[i] = dv.getUint8(o + 6) / 4;
          t.r[i] = dv.getUint8(o + 7) / 10;
          t.sp[i] = Math.min(3, dv.getUint8(o + 8));
          t.flags[i] = dv.getUint8(o + 9);
          t.rand[i] = hash(i);
        }
        // ground grid (row-delta int16 dm) -> Float32 metres
        const g = meta.ground;
        const ground = new Float32Array(g.nx * g.ny);
        for (let j = 0; j < g.ny; j++) {
          let v = 0;
          for (let i = 0; i < g.nx; i++) {
            v += dv.getInt16(g.offset + (j * g.nx + i) * 2, true);
            ground[j * g.nx + i] = v / 10;
          }
        }
        // canopy mask bit planes -> bytes: 128 = canopy, 255 = canopy away from buildings
        const m = meta.mask;
        const mask = new Uint8Array(m.nx * m.ny);
        const planes = m.planes || 1;
        const bits = new Uint8Array(raw, m.offset, m.rowBytes * m.ny * planes);
        for (let j = 0; j < m.ny; j++) {
          const row = j * m.rowBytes, row2 = (m.ny + j) * m.rowBytes;
          for (let i = 0; i < m.nx; i++) {
            const bit = 1 << (i & 7);
            if (bits[row + (i >> 3)] & bit) mask[j * m.nx + i] = planes > 1 && bits[row2 + (i >> 3)] & bit ? 255 : 128;
          }
        }
        const frame = makeFrame(meta);
        for (let i = 0; i < n; i++) {
          const ll = frame.toLonLat(t.x[i], t.y[i]);
          t.lon[i] = ll[0];
          t.lat[i] = ll[1];
        }
        data = { meta, t, ground, mask, frame };
        return data;
      })();
      return dataPromise;
    }

    // Local tangent-plane frame of the build (same as data/flood_dem.json).
    function makeFrame(meta) {
      const { lon, lat } = meta.origin;
      const O = Cesium.Cartesian3.fromDegrees(lon, lat, 0);
      const lr = Cesium.Math.toRadians(lon), pr = Cesium.Math.toRadians(lat);
      const EV = new Cesium.Cartesian3(-Math.sin(lr), Math.cos(lr), 0);
      const NV = new Cesium.Cartesian3(-Math.sin(pr) * Math.cos(lr), -Math.sin(pr) * Math.sin(lr), Math.cos(pr));
      const UV = new Cesium.Cartesian3(Math.cos(pr) * Math.cos(lr), Math.cos(pr) * Math.sin(lr), Math.sin(pr));
      const { inv2N, inv2M } = meta.curvature;
      const RN = 1 / (2 * inv2N), RM = 1 / (2 * inv2M);
      return {
        O, EV, NV, UV, inv2N, inv2M,
        /** local (east, north, ellipsoid height) -> ECEF */
        toWorld(e, n, h, out = new Cesium.Cartesian3()) {
          const u = h - e * e * inv2N - n * n * inv2M;
          out.x = O.x + e * EV.x + n * NV.x + u * UV.x;
          out.y = O.y + e * EV.y + n * NV.y + u * UV.y;
          out.z = O.z + e * EV.z + n * NV.z + u * UV.z;
          return out;
        },
        toLonLat(e, n) {
          return [lr + e / (RN * Math.cos(pr)), pr + n / RM]; // radians, good to a few cm here
        },
        toLocal(p) {
          const dx = p.x - O.x, dy = p.y - O.y, dz = p.z - O.z;
          const e = dx * EV.x + dy * EV.y + dz * EV.z, n = dx * NV.x + dy * NV.y + dz * NV.z, u = dx * UV.x + dy * UV.y + dz * UV.z;
          return [e, n, u + e * e * inv2N + n * n * inv2M];
        },
      };
    }

    function hash(i) {
      let x = (i + 1) * 0x9e3779b1;
      x ^= x >>> 16;
      x = Math.imul(x, 0x85ebca6b);
      x ^= x >>> 13;
      x = Math.imul(x, 0xc2b2ae35);
      x ^= x >>> 16;
      return (x >>> 0) / 4294967296;
    }

    // ---- model prototypes ----
    // The .bin and texture files are fetched once and handed to Cesium as blob:
    // URLs. Cesium's ResourceCache keys buffers and textures by URL, so every block
    // model still shares the same GPU buffers / textures, and block models never
    // queue behind the 3D-tile requests for the browser's few connections per host.
    const blobUrls = new Map();
    async function blobUrl(file) {
      if (!blobUrls.has(file)) {
        blobUrls.set(
          file,
          fetch(BASE + file).then(async (r) => {
            if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
            return URL.createObjectURL(await r.blob());
          }),
        );
      }
      return blobUrls.get(file);
    }
    function loadProtos() {
      protosPromise ??= Promise.all(
        VARIANTS.flat().map(async (name) => {
          const lods = await Promise.all(['', '_lod1', '_lod2'].map(async (s) => (await fetch(`${BASE}${name}${s}.gltf`)).json()));
          for (const g of lods) {
            for (const b of g.buffers) b.uri = await blobUrl(b.uri);
            for (const im of g.images) im.uri = await blobUrl(im.uri);
          }
          protos.set(name, { lods, h: lods[0].extras.height, r: lods[0].extras.crownRadius });
        }),
      );
      return protosPromise;
    }

    // ---- blocks ----
    function buildBlocks() {
      const { t, meta, frame } = data;
      const { x0, y0 } = meta.extent;
      blocks = new Map();
      supers = new Map();
      for (let i = 0; i < t.n; i++) {
        const bx = Math.floor((t.x[i] - x0) / BLOCK), by = Math.floor((t.y[i] - y0) / BLOCK);
        const key = by * 10000 + bx;
        let b = blocks.get(key);
        if (!b) {
          b = { key, bx, by, idx: [], zs: 0, models: [null, null, null], gen: [-1, -1, -1], lod: -1, pending: new Set() };
          blocks.set(key, b);
          const sk = Math.floor(by / SUPER) * 10000 + Math.floor(bx / SUPER);
          let s = supers.get(sk);
          if (!s) {
            s = { key: sk, sx: Math.floor(bx / SUPER), sy: Math.floor(by / SUPER), idx: [], zs: 0, children: [], models: [null], gen: [-1], lod: -1, pending: new Set(), super: true };
            supers.set(sk, s);
          }
          s.children.push(b);
          b.parent = s;
        }
        b.idx.push(i);
        b.zs += t.z[i];
        b.parent.idx.push(i);
        b.parent.zs += t.z[i];
      }
      for (const b of [...blocks.values(), ...supers.values()]) {
        const size = b.super ? BLOCK * SUPER : BLOCK;
        const ix = b.super ? b.sx : b.bx, iy = b.super ? b.sy : b.by;
        const ce = x0 + (ix + 0.5) * size, cn = y0 + (iy + 0.5) * size;
        const cz = b.zs / b.idx.length;
        b.center = frame.toWorld(ce, cn, cz);
        b.local = [ce, cn, cz];
        b.half = size / 2;
        b.idx = Int32Array.from(b.idx);
        b.enu = Cesium.Transforms.eastNorthUpToFixedFrame(b.center);
        b.inv = Cesium.Matrix4.inverseTransformation(b.enu, new Cesium.Matrix4());
      }
    }

    // Trees currently shown (density + loaded tilesets).
    let rects = [];
    let ignoreTilesets = false; // test switch (ctx.trees.ignoreTilesets(true)): show trees everywhere
    function updateRects() {
      if (ignoreTilesets) {
        rects = [Cesium.Rectangle.MAX_VALUE];
        return;
      }
      rects = ctx.tilesets
        .map((ts) => ts.root?.boundingVolume?.rectangle)
        .filter(Boolean)
        .map((r) => Cesium.Rectangle.clone(r));
    }
    function visibleTree(i) {
      const t = data.t;
      const density = settings.get('trees.density');
      const p = t.flags[i] & F_FILL ? 0.35 + 0.65 * t.rand[i] : t.rand[i] * 0.85;
      if (p > density) return false;
      const lon = t.lon[i], lat = t.lat[i];
      for (const r of rects) if (lon >= r.west && lon <= r.east && lat >= r.south && lat <= r.north) return true;
      return false;
    }
    function blockInView(b) {
      // any loaded tileset rectangle overlapping the block?
      const ll = data.frame.toLonLat(b.local[0], b.local[1]);
      const pad = (b.half * 1.5) / 6.37e6;
      for (const r of rects) if (ll[0] >= r.west - pad && ll[0] <= r.east + pad && ll[1] >= r.south - pad && ll[1] <= r.north + pad) return true;
      return false;
    }

    // ---- glTF assembly (EXT_mesh_gpu_instancing, EXT_instance_features) ----
    const scratchP = new Cesium.Cartesian3();
    const scratchL = new Cesium.Cartesian3();
    const qUp = Cesium.Quaternion.fromAxisAngle(Cesium.Cartesian3.UNIT_X, Math.PI / 2); // glTF Y-up tree -> Z-up
    const qHead = new Cesium.Quaternion();
    const qOut = new Cesium.Quaternion();

    function buildGlb(b, lod, all = false) {
      const { t, frame } = data;
      // group shown trees by variant
      const groups = new Map();
      for (const i of b.idx) {
        if (!all && !visibleTree(i)) continue;
        const list = VARIANTS[t.sp[i]];
        const name = list[Math.floor(hash(i + 7919) * list.length) % list.length];
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(i);
      }
      if (!groups.size) return null;
      const gltf = {
        asset: { version: '2.0', generator: 'CesiumLiverpool trees.js' },
        extensionsUsed: ['EXT_mesh_gpu_instancing', 'EXT_instance_features'],
        scene: 0,
        scenes: [{ nodes: [] }],
        nodes: [],
        meshes: [],
        materials: [],
        textures: [],
        images: [],
        samplers: [],
        buffers: [{ byteLength: 0 }], // 0 = GLB binary chunk (instances)
        bufferViews: [],
        accessors: [],
      };
      const chunks = [];
      let binLen = 0;
      const addInst = (typed, type, extra = {}) => {
        const b8 = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
        gltf.bufferViews.push({ buffer: 0, byteOffset: binLen, byteLength: b8.length });
        chunks.push(b8);
        binLen += b8.length;
        const pad = (4 - (binLen % 4)) % 4;
        if (pad) chunks.push(new Uint8Array(pad)), (binLen += pad);
        const n = { SCALAR: 1, VEC3: 3, VEC4: 4 }[type];
        gltf.accessors.push({ bufferView: gltf.bufferViews.length - 1, componentType: typed instanceof Float32Array ? 5126 : 5123, count: typed.length / n, type, ...extra });
        return gltf.accessors.length - 1;
      };
      let total = 0;
      for (const [name, list] of groups) {
        const proto = protos.get(name);
        const src = proto.lods[lod];
        const count = list.length;
        total += count;
        const tr = new Float32Array(count * 3), rot = new Float32Array(count * 4), sc = new Float32Array(count * 3);
        const fid = new Float32Array(count);
        const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
        for (let k = 0; k < count; k++) {
          const i = list[k];
          frame.toWorld(t.x[i], t.y[i], t.z[i] - 0.15, scratchP);
          Cesium.Matrix4.multiplyByPoint(b.inv, scratchP, scratchL);
          tr[k * 3] = scratchL.x;
          tr[k * 3 + 1] = scratchL.y;
          tr[k * 3 + 2] = scratchL.z;
          for (let a = 0; a < 3; a++) (mn[a] = Math.min(mn[a], tr[k * 3 + a])), (mx[a] = Math.max(mx[a], tr[k * 3 + a]));
          const r1 = hash(i + 101), r2 = hash(i + 202);
          Cesium.Quaternion.fromAxisAngle(Cesium.Cartesian3.UNIT_Z, r1 * Math.PI * 2, qHead);
          Cesium.Quaternion.multiply(qHead, qUp, qOut);
          rot.set([qOut.x, qOut.y, qOut.z, qOut.w], k * 4);
          const sH = Math.max(0.35, t.h[i] / proto.h) * (0.95 + 0.1 * r2);
          const wantW = t.r[i] / proto.r;
          const sW = sH * Math.min(1.35, Math.max(0.75, wantW / sH)) * (0.92 + 0.16 * hash(i + 303));
          sc.set([sW, sH, sW], k * 3); // tree-local axes: x, z = width, y = height
          fid[k] = i % 65536;
        }
        const attrs = {
          TRANSLATION: addInst(tr, 'VEC3', { min: mn, max: mx }),
          ROTATION: addInst(rot, 'VEC4'),
          SCALE: addInst(sc, 'VEC3'),
          _FEATURE_ID_0: addInst(fid, 'SCALAR'),
        };
        // copy the prototype mesh, re-indexing its buffers, views, accessors, materials, textures
        const bufBase = gltf.buffers.length, viewBase = gltf.bufferViews.length, accBase = gltf.accessors.length;
        const matBase = gltf.materials.length, texBase = gltf.textures.length, imgBase = gltf.images.length, smpBase = gltf.samplers.length;
        gltf.buffers.push(...src.buffers.map((x) => ({ ...x })));
        gltf.bufferViews.push(...src.bufferViews.map((v) => ({ ...v, buffer: v.buffer + bufBase })));
        gltf.accessors.push(...src.accessors.map((a) => ({ ...a, bufferView: a.bufferView + viewBase })));
        gltf.samplers.push(...src.samplers);
        gltf.images.push(...src.images.map((im) => ({ ...im })));
        gltf.textures.push(...src.textures.map((tx) => ({ sampler: tx.sampler + smpBase, source: tx.source + imgBase })));
        gltf.materials.push(
          ...src.materials.map((m) => {
            const c = JSON.parse(JSON.stringify(m));
            c.pbrMetallicRoughness.baseColorTexture.index += texBase;
            return c;
          }),
        );
        const mesh = src.meshes[0];
        gltf.meshes.push({
          primitives: mesh.primitives.map((p) => ({
            attributes: Object.fromEntries(Object.entries(p.attributes).map(([k, v]) => [k, v + accBase])),
            indices: p.indices + accBase,
            material: p.material + matBase,
          })),
        });
        gltf.nodes.push({
          mesh: gltf.meshes.length - 1,
          extensions: {
            EXT_mesh_gpu_instancing: { attributes: attrs },
            EXT_instance_features: { featureIds: [{ featureCount: 65536, attribute: 0 }] },
          },
        });
        gltf.scenes[0].nodes.push(gltf.nodes.length - 1);
      }
      gltf.buffers[0].byteLength = binLen;
      // GLB container
      const enc = new TextEncoder();
      let json = enc.encode(JSON.stringify(gltf));
      const jpad = (4 - (json.length % 4)) % 4;
      const jsonChunk = new Uint8Array(json.length + jpad).fill(0x20);
      jsonChunk.set(json);
      const totalLen = 12 + 8 + jsonChunk.length + 8 + binLen;
      const out = new Uint8Array(totalLen);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, 0x46546c67, true);
      dv.setUint32(4, 2, true);
      dv.setUint32(8, totalLen, true);
      dv.setUint32(12, jsonChunk.length, true);
      dv.setUint32(16, 0x4e4f534a, true);
      out.set(jsonChunk, 20);
      let o = 20 + jsonChunk.length;
      dv.setUint32(o, binLen, true);
      dv.setUint32(o + 4, 0x004e4942, true);
      o += 8;
      for (const c of chunks) out.set(c, o), (o += c.length);
      return { glb: out, count: total };
    }

    // ---- custom shader for the tree models: per-tree tint, crown normals, wind ----
    function makeTreeShader() {
      return new Cesium.CustomShader({
        mode: Cesium.CustomShaderMode.MODIFY_MATERIAL,
        lightingModel: Cesium.LightingModel.PBR,
        uniforms: TREE_SHADER_UNIFORMS(Cesium),
        vertexShaderText: TREE_VERTEX_GLSL,
        fragmentShaderText: TREE_FRAGMENT_GLSL,
      });
    }

    // ---- block models ----
    function wantShadows() {
      return settings.get('trees.shadows') && settings.get('lighting.shadows');
    }
    async function ensureModel(b, lod) {
      const slot = b.super ? 0 : lod;
      if (b.models[slot] && b.gen[slot] === generation) return b.models[slot];
      if (b.pending.has(slot)) return null;
      b.pending.add(slot);
      building++;
      const gen = generation;
      try {
        const built = buildGlb(b, lod);
        if (!built) {
          b.models[slot]?.destroy?.();
          if (b.models[slot]) scene.primitives.remove(b.models[slot]);
          b.models[slot] = 'empty';
          b.gen[slot] = gen;
          return null;
        }
        const model = await Cesium.Model.fromGltfAsync({
          gltf: built.glb,
          basePath: modelBase(),
          modelMatrix: b.enu,
          upAxis: Cesium.Axis.Z,
          forwardAxis: Cesium.Axis.X,
          customShader: treeShader,
          shadows: wantShadows() && lod < 2 ? Cesium.ShadowMode.ENABLED : Cesium.ShadowMode.DISABLED,
          allowPicking: false,
          releaseGltfJson: true,
          incrementallyLoadTextures: false,
          cull: true,
          show: false,
        });
        if (!active || gen !== generation) {
          model.destroy();
          return null;
        }
        model._treeLod = lod;
        model._treeCount = built.count;
        const old = b.models[slot];
        if (old && old !== 'empty') scene.primitives.remove(old);
        scene.primitives.add(model);
        b.models[slot] = model;
        b.gen[slot] = gen;
        model.errorEvent.addEventListener((err) => console.warn('[trees] block model error', err));
        model.readyEvent.addEventListener(() => {
          applyVisibility();
          render.request();
        });
        return model;
      } catch (err) {
        console.error('[trees] block model failed', err);
        return null;
      } finally {
        b.pending.delete(slot);
        building--;
        if (queue.size) pump();
      }
    }

    function pump() {
      const MAX = 3;
      for (const job of [...queue]) {
        if (building >= MAX) break;
        queue.delete(job);
        ensureModel(job.b, job.lod);
      }
    }

    // Show exactly one ready model per block (fall back to whatever is ready while the wanted LOD builds).
    // Is the model(s) that replace this block's current one ready? (super block <-> its
    // children). Until then the old model stays visible, so switching never leaves a gap.
    const modelReady = (b, slot) => b.models[slot] === 'empty' || (b.models[slot] && b.models[slot].ready && b.gen[slot] === generation);
    function replacementReady(b) {
      if (b.super) return b.lod >= 0 || b.children.every((c) => c.lod < 0 || modelReady(c, c.lod));
      if (b.lod >= 0) return true;
      return b.parent.lod < 0 || modelReady(b.parent, 0);
    }
    function applyVisibility() {
      if (!blocks) return;
      let shown = 0, near = false;
      const each = (b, want) => {
        for (let s = 0; s < b.models.length; s++) {
          const m = b.models[s];
          if (!m || m === 'empty') continue;
          const lod = b.super ? 2 : s;
          let show = false;
          if (want < 0 && m.ready && b.gen[s] === generation && !replacementReady(b)) {
            // hand-over: show the most detailed ready model until the replacement is ready
            show = b.models.findIndex((x) => x && x !== 'empty' && x.ready) === s;
          } else if (want >= 0 && m.ready) {
            if (lod === want) show = true;
            else {
              const wanted = b.models[b.super ? 0 : want];
              const wantedReady = wanted === 'empty' || (wanted && wanted.ready && b.gen[b.super ? 0 : want] === generation);
              // keep the nearest-to-wanted ready LOD until the wanted one is ready
              if (!wantedReady && b.gen[s] === generation) {
                const alt = [want - 1, want + 1, want - 2, want + 2].find((l) => l >= 0 && l < 3 && b.models[l] && b.models[l] !== 'empty' && b.models[l].ready);
                show = alt === lod;
              }
            }
          }
          if (m.show !== show) m.show = show;
          if (show) {
            shown += m._treeCount;
            if (lod < 2) near = true;
          }
        }
      };
      for (const s of supers.values()) {
        each(s, s.lod);
        for (const b of s.children) each(b, s.lod >= 0 ? -1 : b.lod);
      }
      setWind(near);
      statsEl.textContent = `${data.t.n.toLocaleString()} trees in the data; ${shown.toLocaleString()} drawn now.`;
    }

    function update() {
      updateQueued = false;
      if (!active || !blocks) return;
      const cam = scene.camera.positionWC;
      const R0 = settings.get('trees.detail');
      const R1 = R0 * 2.5;
      const RMAX = Math.max(settings.get('trees.distance'), R1);
      const camLocal = data.frame.toLocal(cam);
      lastUpdate = { h: Math.round(camLocal[2]), at: Math.round(performance.now()) };
      const dist = (b) => {
        const dx = Math.max(0, Math.abs(camLocal[0] - b.local[0]) - b.half);
        const dy = Math.max(0, Math.abs(camLocal[1] - b.local[1]) - b.half);
        const dz = camLocal[2] - b.local[2];
        return Math.hypot(dx, dy, dz);
      };
      const jobs = [];
      for (const s of supers.values()) {
        const ds = dist(s);
        const inView = blockInView(s);
        // whole super block beyond the mid range -> one far-LOD model
        if (inView && ds > R1 && ds < RMAX) {
          s.lod = 2;
          for (const b of s.children) b.lod = -1;
          if (!(s.models[0] && s.gen[0] === generation)) jobs.push({ b: s, lod: 2, d: ds });
          continue;
        }
        s.lod = -1;
        for (const b of s.children) {
          const d = dist(b);
          b.lod = !inView || !blockInView(b) || d >= RMAX ? -1 : d < R0 ? 0 : d < R1 ? 1 : 2;
          if (b.lod >= 0 && !(b.models[b.lod] && b.gen[b.lod] === generation)) jobs.push({ b, lod: b.lod, d });
        }
      }
      // free models that are far out of use
      for (const b of [...blocks.values(), ...supers.values()]) {
        for (let s = 0; s < b.models.length; s++) {
          const m = b.models[s];
          if (!m) continue;
          const lod = b.super ? 2 : s;
          const keep = b.lod === lod || (b.lod >= 0 && Math.abs(b.lod - lod) === 1) || (b.lod < 0 && !replacementReady(b));
          if (!keep || b.gen[s] !== generation) {
            if (m !== 'empty') scene.primitives.remove(m);
            b.models[s] = null;
            b.gen[s] = -1;
          }
        }
      }
      jobs.sort((a, b) => a.d - b.d);
      queue.clear();
      for (const j of jobs) queue.add(j);
      pump();
      applyVisibility();
      updateCarpet(RMAX);
      if (shaderOn) {
        ctx.tileShader.setUniform('u_trCam', new Cesium.Cartesian3(camLocal[0], camLocal[1], camLocal[2]));
        ctx.tileShader.setUniform('u_trParams', new Cesium.Cartesian4(2.0, RMAX - 50, 1, 0));
      }
      render.request();
    }
    function queueUpdate() {
      if (updateQueued) return;
      updateQueued = true;
      setTimeout(update, 120);
    }

    // ---- wind ----
    let windT0 = performance.now();
    function setWind(near) {
      const want = active && near && settings.get('trees.wind') && (env.weather?.windSpeedKmh ?? 0) > 2;
      if (want && !removeWind) {
        removeWind = scene.preRender.addEventListener(() => {
          treeShader.setUniform('u_time', (performance.now() - windT0) / 1000);
        });
        updateWindVector();
        render.setAnimating('trees', true);
      } else if (!want && removeWind) {
        removeWind();
        removeWind = null;
        treeShader.setUniform('u_wind', new Cesium.Cartesian2(0, 0));
        render.setAnimating('trees', false);
      }
    }
    function updateWindVector() {
      const w = env.weather || {};
      const kmh = w.windSpeedKmh ?? 0;
      const amp = Math.min(0.9, 0.012 * kmh + 0.00025 * kmh * kmh); // metres of crown-top travel
      const dir = Cesium.Math.toRadians((w.windDirectionDeg ?? 270) + 180); // blowing towards
      treeShader.setUniform('u_wind', new Cesium.Cartesian2(Math.sin(dir) * amp, Math.cos(dir) * amp));
    }
    events.on('env:weather', () => {
      if (removeWind) updateWindVector();
      if (active) applyVisibility();
    });
    events.on('env:time', () => {
      if (!active) return;
      updateCarpetColour();
    });

    // ---- hiding the scanned trees (tileset shader part) ----
    let shaderOn = false;
    let shaderMode = '';
    let groundTex = null, maskTex = null;
    function setRemoval(on) {
      on = on && active && !!data && scene.context.webgl2;
      const mode = on ? settings.get('trees.removal') : '';
      if (mode === shaderMode) return;
      shaderMode = mode;
      shaderOn = on;
      if (!on) {
        ctx.tileShader.remove('trees');
        return;
      }
      const flatten = mode === 'flatten';
      const { meta, ground, mask, frame } = data;
      groundTex ??= new Cesium.TextureUniform({
        typedArray: ground,
        width: meta.ground.nx,
        height: meta.ground.ny,
        pixelFormat: Cesium.PixelFormat.RED,
        pixelDatatype: Cesium.PixelDatatype.FLOAT,
        repeat: false,
        minificationFilter: Cesium.TextureMinificationFilter.NEAREST,
        magnificationFilter: Cesium.TextureMagnificationFilter.NEAREST,
      });
      maskTex ??= new Cesium.TextureUniform({
        typedArray: mask,
        width: meta.mask.nx,
        height: meta.mask.ny,
        pixelFormat: Cesium.PixelFormat.RED,
        pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE,
        repeat: false,
        minificationFilter: Cesium.TextureMinificationFilter.LINEAR,
        magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
      });
      const U = Cesium.UniformType;
      const rot = Cesium.Matrix3.fromRowMajorArray([frame.EV.x, frame.EV.y, frame.EV.z, frame.NV.x, frame.NV.y, frame.NV.z, frame.UV.x, frame.UV.y, frame.UV.z]);
      const camLocal = frame.toLocal(scene.camera.positionWC);
      const RMAX = Math.max(settings.get('trees.distance'), settings.get('trees.detail') * 2.5);
      ctx.tileShader.set('trees', {
        uniforms: {
          u_trGround: { type: U.SAMPLER_2D, value: groundTex },
          u_trMask: { type: U.SAMPLER_2D, value: maskTex },
          u_trOrigin: { type: U.VEC3, value: Cesium.Cartesian3.clone(frame.O) },
          u_trRot: { type: U.MAT3, value: rot },
          u_trGrid: { type: U.VEC4, value: new Cesium.Cartesian4(meta.extent.x0, meta.extent.y0, meta.extent.width, meta.extent.height) },
          u_trGroundSize: { type: U.VEC2, value: new Cesium.Cartesian2(meta.ground.nx, meta.ground.ny) },
          u_trCurv: { type: U.VEC2, value: new Cesium.Cartesian2(frame.inv2N, frame.inv2M) },
          u_trCam: { type: U.VEC3, value: new Cesium.Cartesian3(...camLocal) },
          u_trParams: { type: U.VEC4, value: new Cesium.Cartesian4(2.0, RMAX - 50, 1, 0) },
        },
        declarations: `
float trGround(vec2 en) {
    vec2 g = (en - u_trGrid.xy) / ${meta.ground.cell.toFixed(1)} - 0.5;
    vec2 i = floor(g);
    vec2 f = g - i;
    vec2 inv = 1.0 / u_trGroundSize;
    float a = texture(u_trGround, (i + vec2(0.5, 0.5)) * inv).r;
    float b = texture(u_trGround, (i + vec2(1.5, 0.5)) * inv).r;
    float c = texture(u_trGround, (i + vec2(0.5, 1.5)) * inv).r;
    float d = texture(u_trGround, (i + vec2(1.5, 1.5)) * inv).r;
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}`,
        // Flatten: canopy away from buildings is pressed down onto the ground (no
        // hole to fill); near buildings the fragment cut below still applies.
        ...(flatten
          ? {
              vertexDeclarations: `
float trGround(vec2 en) {
    vec2 g = (en - u_trGrid.xy) / ${meta.ground.cell.toFixed(1)} - 0.5;
    vec2 i = floor(g);
    vec2 f = g - i;
    vec2 inv = 1.0 / u_trGroundSize;
    float a = texture(u_trGround, (i + vec2(0.5, 0.5)) * inv).r;
    float b = texture(u_trGround, (i + vec2(1.5, 0.5)) * inv).r;
    float c = texture(u_trGround, (i + vec2(0.5, 1.5)) * inv).r;
    float d = texture(u_trGround, (i + vec2(1.5, 1.5)) * inv).r;
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}`,
              vertexGlsl: `
    vec3 trW = (czm_model * vec4(vsOutput.positionMC, 1.0)).xyz;
    vec3 trQ = u_trRot * (trW - u_trOrigin);
    vec2 trUVv = (trQ.xy - u_trGrid.xy) / u_trGrid.zw;
    if (trUVv.x > 0.0 && trUVv.y > 0.0 && trUVv.x < 1.0 && trUVv.y < 1.0 && length(trQ.xy - u_trCam.xy) < u_trParams.y) {
        float trF = smoothstep(0.72, 0.97, texture(u_trMask, trUVv).r);
        if (trF > 0.0) {
            float trHv = trQ.z + trQ.x * trQ.x * u_trCurv.x + trQ.y * trQ.y * u_trCurv.y;
            float trAboveV = trHv - (trGround(trQ.xy) + 0.3);
            if (trAboveV > 0.0) {
                vec3 trUp = vec3(u_trRot[0][2], u_trRot[1][2], u_trRot[2][2]);
                vsOutput.positionMC += (czm_inverseModel * vec4(trUp * (-trAboveV * trF), 0.0)).xyz;
            }
        }
    }`,
            }
          : {}),
        glsl: `
    vec3 trP = u_trRot * (fsInput.attributes.positionWC - u_trOrigin);
    vec2 trUV = (trP.xy - u_trGrid.xy) / u_trGrid.zw;
    if (u_trParams.z > 0.5 && trUV.x > 0.0 && trUV.y > 0.0 && trUV.x < 1.0 && trUV.y < 1.0 && length(trP.xy - u_trCam.xy) < u_trParams.y) {
        float trM = texture(u_trMask, trUV).r;
        if (trM > 0.3) {
            float trH = trP.z + trP.x * trP.x * u_trCurv.x + trP.y * trP.y * u_trCurv.y;
            float trAbove = trH - trGround(trP.xy);
            if (trAbove > u_trParams.x) {
                vec3 s = pow(max(material.diffuse, vec3(0.0)), vec3(1.0 / 2.2));
                float sum = s.r + s.g + s.b + 0.001;
                float exg = (2.0 * s.g - s.r - s.b) / sum;
                float lum = sum / 3.0;
                // green foliage, or the dark shadowed inside of a crown
                if (exg > 0.04 || (lum < 0.16 && exg > -0.06) || (trAbove > 5.0 && exg > -0.02 && s.b < s.g * 1.05)) discard;
            }
        }
    }`,
      });
    }

    // ---- ground fill under removed canopy (one Primitive per super block) ----
    const carpetColour = new Cesium.Color(0.15, 0.17, 0.12, 1);
    function carpetFor(s) {
      const { meta, ground, mask, frame } = data;
      const g = meta.ground, m = meta.mask;
      const per = g.cell / m.cell; // mask cells per ground cell
      const size = BLOCK * SUPER;
      const ci0 = Math.floor((s.sx * size) / g.cell), cj0 = Math.floor((s.sy * size) / g.cell);
      const n = size / g.cell;
      const cellOn = (ci, cj) => {
        if (ci < 0 || cj < 0 || ci >= g.nx || cj >= g.ny) return false;
        for (let sj = 0; sj < per; sj++) for (let si = 0; si < per; si++) if (mask[(cj * per + sj) * m.nx + ci * per + si]) return true;
        return false;
      };
      const gAt = (i, j) => ground[Math.max(0, Math.min(g.ny - 1, j)) * g.nx + Math.max(0, Math.min(g.nx - 1, i))];
      const positions = [];
      const indices = [];
      const vmap = new Map();
      const vert = (ci, cj) => {
        const k = cj * 100000 + ci;
        let v = vmap.get(k);
        if (v !== undefined) return v;
        // corner between 4 cell centres
        const h = (gAt(ci - 1, cj - 1) + gAt(ci, cj - 1) + gAt(ci - 1, cj) + gAt(ci, cj)) / 4 - 0.6;
        const p = frame.toWorld(g.x0 + ci * g.cell, g.y0 + cj * g.cell, h);
        v = positions.length / 3;
        positions.push(p.x, p.y, p.z);
        vmap.set(k, v);
        return v;
      };
      for (let cj = cj0; cj < cj0 + n; cj++) {
        for (let ci = ci0; ci < ci0 + n; ci++) {
          let on = false;
          for (let dj = -1; dj <= 1 && !on; dj++) for (let di = -1; di <= 1 && !on; di++) on = cellOn(ci + di, cj + dj);
          if (!on) continue;
          const a = vert(ci, cj), b = vert(ci + 1, cj), c = vert(ci + 1, cj + 1), d = vert(ci, cj + 1);
          indices.push(a, b, c, a, c, d);
        }
      }
      if (!indices.length) return null;
      const pos = new Float64Array(positions);
      const geometry = new Cesium.Geometry({
        attributes: { position: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: pos }) },
        indices: positions.length / 3 > 65535 ? new Uint32Array(indices) : new Uint16Array(indices),
        primitiveType: Cesium.PrimitiveType.TRIANGLES,
        boundingSphere: Cesium.BoundingSphere.fromVertices(pos),
      });
      return new Cesium.Primitive({
        geometryInstances: new Cesium.GeometryInstance({ geometry, id: 'trees-ground', attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(carpetColour) } }),
        appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: false }),
        asynchronous: false,
        allowPicking: false,
        shadows: Cesium.ShadowMode.RECEIVE_ONLY,
      });
    }
    function updateCarpet(RMAX) {
      if (!shaderOn || !supers) {
        clearCarpet();
        return;
      }
      carpet ??= new Map();
      const camLocal = data.frame.toLocal(scene.camera.positionWC);
      for (const s of supers.values()) {
        const dx = Math.max(0, Math.abs(camLocal[0] - s.local[0]) - s.half), dy = Math.max(0, Math.abs(camLocal[1] - s.local[1]) - s.half);
        const want = Math.hypot(dx, dy) < RMAX && blockInView(s);
        const have = carpet.get(s.key);
        if (want && have === undefined) {
          const p = carpetFor(s);
          carpet.set(s.key, p);
          if (p) scene.primitives.add(p);
        } else if (have !== undefined) {
          if (have) have.show = want;
        }
      }
      updateCarpetColour();
    }
    function updateCarpetColour() {
      if (!carpet) return;
      const elev = env.sunElevationDeg ?? 45;
      const day = Cesium.Math.clamp((elev + 4) / 20, 0.08, 1) * (1 - 0.35 * (env.weather?.cloudCover ?? 0));
      const c = Cesium.Color.multiplyByScalar(carpetColour, day, new Cesium.Color());
      c.alpha = 1;
      const attr = Cesium.ColorGeometryInstanceAttribute.toValue(c);
      for (const p of carpet.values()) {
        if (!p || !p.ready) continue;
        try {
          p.getGeometryInstanceAttributes('trees-ground').color = attr;
        } catch {}
      }
      treeShader.setUniform('u_light', 1);
    }
    function clearCarpet() {
      if (!carpet) return;
      for (const p of carpet.values()) if (p) scene.primitives.remove(p);
      carpet = null;
    }

    // ---- on / off ----
    function destroyAll() {
      queue.clear();
      if (blocks) {
        for (const b of [...blocks.values(), ...supers.values()]) {
          for (let s = 0; s < b.models.length; s++) {
            const m = b.models[s];
            if (m && m !== 'empty') scene.primitives.remove(m);
            b.models[s] = null;
            b.gen[s] = -1;
          }
        }
      }
      clearCarpet();
    }
    async function apply() {
      const want = settings.get('trees.enabled');
      if (want && !active) {
        active = true;
        try {
          ui.status('Loading trees…');
          await Promise.all([loadData(), loadProtos()]);
        } catch (err) {
          console.warn('[trees] could not load tree data', err);
          dataPromise = null;
          protosPromise = null;
          ui.toast('Could not load the tree data (data/trees.json).', { kind: 'warn' });
          active = false;
          statsEl.textContent = 'Tree data could not be loaded (see the browser console).';
          return;
        }
        if (!settings.get('trees.enabled')) {
          active = false;
          return;
        }
        if (!blocks) buildBlocks();
        updateRects();
        generation++;
        removePre = scene.preRender.addEventListener(() => {
          const p = scene.camera.positionWC;
          if (!lastCam || Cesium.Cartesian3.distanceSquared(p, lastCam) > 15 * 15) {
            lastCam = Cesium.Cartesian3.clone(p, lastCam);
            queueUpdate();
          }
        });
        setRemoval(settings.get('trees.hideScanned'));
        ui.status('Trees ready');
        update();
      } else if (!want && active) {
        active = false;
        removePre?.();
        removePre = null;
        lastCam = null;
        setWind(false);
        setRemoval(false);
        destroyAll();
        statsEl.textContent = '';
        render.request();
      }
    }

    settings.onChange('trees.enabled', apply);
    settings.onChange('trees.removal', () => setRemoval(settings.get('trees.hideScanned')));
    settings.onChange('trees.hideScanned', (v) => {
      setRemoval(v);
      if (active) update();
      else render.request();
    });
    settings.onChange('trees.density', () => {
      if (!active) return;
      generation++;
      update();
    });
    for (const k of ['trees.distance', 'trees.detail']) settings.onChange(k, () => active && update());
    settings.onChange('trees.wind', () => active && applyVisibility());
    const applyShadows = () => {
      if (!blocks) return;
      for (const b of [...blocks.values(), ...supers.values()]) {
        b.models.forEach((m, s) => {
          if (!m || m === 'empty') return;
          const lod = b.super ? 2 : s;
          m.shadows = wantShadows() && lod < 2 ? Cesium.ShadowMode.ENABLED : Cesium.ShadowMode.DISABLED;
        });
      }
      render.request();
    };
    settings.onChange('trees.shadows', applyShadows);
    settings.onChange('lighting.shadows', applyShadows);
    const onTilesets = () => {
      updateRects();
      if (!active) return;
      generation++;
      clearCarpet();
      update();
    };
    events.on('tileset:added', onTilesets);
    events.on('tileset:removed', onTilesets);

    // debugging / tests
    // Test helper: shows one block (the densest, or the one nearest lon/lat) at a given
    // LOD whether or not a tileset is loaded, and points the camera at it.
    const preview = async ({ lod = 0, lon, lat, heading = 30, pitch = -20, range = 120, tileShader = false } = {}) => {
      await Promise.all([loadData(), loadProtos()]);
      if (!blocks) buildBlocks();
      let list = [...blocks.values()];
      if (lon !== undefined) {
        const p = Cesium.Cartesian3.fromDegrees(lon, lat);
        list.sort((p1, p2) => Cesium.Cartesian3.distance(p1.center, p) - Cesium.Cartesian3.distance(p2.center, p));
      } else list.sort((p1, p2) => p2.idx.length - p1.idx.length);
      const blk = list[0];
      const built = buildGlb(blk, lod, true);
      // tileShader: draw the block with the photogrammetry shader instead (checks that it compiles and what it removes)
      const model = await Cesium.Model.fromGltfAsync({ gltf: built.glb, basePath: modelBase(), modelMatrix: blk.enu, upAxis: Cesium.Axis.Z, forwardAxis: Cesium.Axis.X, customShader: tileShader ? ctx.tileShader.current : treeShader });
      scene.primitives.add(model);
      for (let k = 0; k < 120 && !model.ready; k++) {
        render.request();
        await new Promise((r) => setTimeout(r, 250));
      }
      // look at the tree nearest the block centre
      const t = data.t;
      let best = blk.idx[0], bd = Infinity;
      for (const i of blk.idx) {
        const d = (t.x[i] - blk.local[0]) ** 2 + (t.y[i] - blk.local[1]) ** 2;
        if (d < bd) (bd = d), (best = i);
      }
      const target = data.frame.toWorld(t.x[best], t.y[best], t.z[best] + t.h[best] * 0.4);
      scene.camera.lookAt(target, new Cesium.HeadingPitchRange(Cesium.Math.toRadians(heading), Cesium.Math.toRadians(pitch), range));
      scene.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
      render.request();
      return { trees: built.count, ready: model.ready, tree: { h: t.h[best], r: t.r[best], sp: t.sp[best] } };
    };
    ctx.trees = {
      preview,
      ignoreTilesets(on) {
        ignoreTilesets = !!on;
        onTilesets();
      },
      get data() {
        return data;
      },
      stats() {
        if (!blocks) return { active, loaded: !!data };
        let models = 0, shown = 0, trees = 0, ready = 0, inScene = 0, loaded = 0;
        const lods = [0, 0, 0];
        for (const b of [...blocks.values(), ...supers.values()]) {
          if (b.lod >= 0) lods[b.lod]++;
          for (const m of b.models) {
            if (!m || m === 'empty') continue;
            models++;
            if (m.ready) ready++;
            if (scene.primitives.contains(m)) inScene++;
            if (m._resourcesLoaded) loaded++;
            if (m.show) (shown++, (trees += m._treeCount));
          }
        }
        return { active, removal: shaderOn, blocks: blocks.size, models, ready, inScene, loaded, shown, trees, blockLods: lods, building, queued: queue.size, lastUpdate };
      },
    };

    apply();
  },
};
