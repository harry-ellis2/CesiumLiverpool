// Draws a planner scheme. Nothing here runs while the view is idle:
//  - buildings and cleared ground are batched into one Primitive;
//  - placed models are grouped by kind, one instanced Model per kind and colour;
//  - cleared sites cut a hole in the photogrammetry with a ctx.tileShader part
//    (a texture of polygon edges, tested per fragment inside the sites' bounding
//    box). Cesium's ClippingPolygonCollection was the other choice, but it pads
//    every polygon to at least 12 km, so its 4096-pixel distance texture has
//    about 3 m to a pixel: too coarse for a clean edge. The shader part is exact,
//    follows tilesets loaded later and leaves with the planner. Its only
//    per-frame cost is one camera uniform, on frames that render anyway, while a
//    cleared site is showing.
// While something is dragged it moves to a "live" copy so that only it is redrawn.

import { ASSETS } from './assets.js';
import { instancedGlb, paintVehicle, parseGlb } from './glb.js';
import { buildingMesh, KIND, offsetLonLat, rayBox, siteMesh, toEN, yawOf } from './shapes.js';
import { groundUnder, SURFACES } from './state.js';

const SURFACE_KIND = { grass: KIND.GRASS, paving: KIND.PAVING, earth: KIND.EARTH };

const SOLID_VS = `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec4 color;
in vec2 st;
in float batchId;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec4 v_paint;
out vec2 v_st;
void main() {
    vec4 p = czm_computePosition();
    v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
    v_normalEC = czm_normal * normal;
    v_paint = color;
    v_st = st;
    gl_Position = czm_modelViewProjectionRelativeToEye * p;
}`;

// v_paint.a * 255 = KIND (shapes.js). Walls: v_st = metres along the wall from its
// middle, and storeys above the base.
const SOLID_FS = `
in vec3 v_positionEC;
in vec3 v_normalEC;
in vec4 v_paint;
in vec2 v_st;
uniform float u_night;
uniform float u_windows;
float pl_hash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}
float pl_noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(pl_hash(i), pl_hash(i + vec2(1, 0)), f.x), mix(pl_hash(i + vec2(0, 1)), pl_hash(i + vec2(1, 1)), f.x), f.y);
}
// 1 inside [a, b], softened over w
float pl_band(float x, float a, float b, float w) {
    return smoothstep(a - w, a + w, x) * (1.0 - smoothstep(b - w, b + w, x));
}
void main() {
    vec3 n = normalize(v_normalEC);
    vec3 c = czm_gammaCorrect(v_paint.rgb);
    int kind = int(v_paint.a * 255.0 + 0.5);
    vec3 glow = vec3(0.0);
    vec2 px = fwidth(v_st);
    if (kind >= ${KIND.HOMES} && kind <= ${KIND.RETAIL}) {
        float f = fract(v_st.y);
        float bay = kind == ${KIND.HOMES} ? 3.6 : kind == ${KIND.OFFICE} ? 1.5 : 4.5;
        float u = v_st.x / bay + 0.5;
        float fu = fract(u);
        float wu = px.x / bay * 0.75, wf = px.y * 0.75;
        float glass = kind == ${KIND.HOMES}
            ? pl_band(fu, 0.27, 0.73, wu) * pl_band(f, 0.3, 0.8, wf)
            : kind == ${KIND.OFFICE} ? pl_band(fu, 0.05, 0.95, wu) * pl_band(f, 0.24, 0.9, wf)
            : pl_band(fu, 0.05, 0.95, wu) * pl_band(f, 0.08, 0.82, wf);
        float mean = kind == ${KIND.HOMES} ? 0.23 : kind == ${KIND.OFFICE} ? 0.6 : 0.66;
        // too small to see: settle on the average instead of shimmering
        glass = mix(glass, mean, smoothstep(0.35, 0.9, max(px.x / bay, px.y))) * u_windows;
        float r = pl_hash(floor(vec2(u, v_st.y)) + 7.0);
        vec3 pane = czm_gammaCorrect(mix(vec3(0.27, 0.33, 0.39), vec3(0.45, 0.54, 0.61), 0.5 * r + 0.5 * f));
        c = mix(c, pane, glass * 0.85);
        glow = vec3(1.0, 0.78, 0.48) * glass * step(0.62, r) * u_night * 0.75;
        // a line at every floor
        float d = min(f, 1.0 - f);
        float line = (1.0 - smoothstep(0.035, 0.035 + px.y * 1.2, d)) * (1.0 - smoothstep(0.3, 0.8, px.y));
        c *= 1.0 - 0.5 * line;
    } else if (kind == ${KIND.TILES}) {
        c *= 0.94 + 0.12 * pl_noise(v_st * vec2(3.0, 9.0));
    } else if (kind == ${KIND.GRASS}) {
        c *= 0.8 + 0.12 * pl_noise(v_st * 0.09) + 0.1 * pl_noise(v_st * 0.4) + 0.2 * pl_noise(v_st * 1.9) * (1.0 - smoothstep(0.3, 1.0, px.x));
    } else if (kind == ${KIND.EARTH}) {
        c *= 0.76 + 0.3 * pl_noise(v_st * 0.35) + 0.2 * pl_noise(v_st * 2.5) * (1.0 - smoothstep(0.2, 0.8, px.x));
    } else if (kind == ${KIND.PAVING}) {
        vec2 q = fract(v_st / 1.2), w = px / 1.2;
        float joint = 1.0 - pl_band(q.x, 0.03, 0.97, w.x) * pl_band(q.y, 0.03, 0.97, w.y);
        c *= 0.95 + 0.07 * pl_noise(v_st * 0.4) - 0.16 * joint * (1.0 - smoothstep(0.15, 0.5, max(w.x, w.y)));
    }
    // sky light from above plus the sun, in the colours the lighting feature sets
    vec3 up = normalize(czm_normal3D * normalize(czm_viewerPositionWC));
    float sun = max(dot(n, czm_lightDirectionEC), 0.0);
    float sky = 0.5 + 0.5 * dot(n, up);
    vec3 light = czm_lightColor * (0.4 + 0.16 * sky + 0.56 * sun);
    out_FragColor = vec4(c * light + glow, 1.0);
}`;

const TREE_FS = `
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
    material.specular = vec3(0.02);
    material.roughness = 0.95;
    // some skylight in the shade, so crowns match the city's soft baked lighting
    material.emissive = material.diffuse * 0.3 * u_light;
    material.diffuse *= u_light;
    // leaf cards thin out in the smaller mips: put the coverage back
    vec2 uv = fsInput.attributes.texCoord_0 * 1024.0;
    float mip = max(0.0, log2(max(length(dFdx(uv)), length(dFdy(uv)))));
    material.alpha = min(1.0, material.alpha * (1.0 + 0.45 * mip));
    material.normalEC = normalize(fsInput.attributes.normalEC);
}`;

// Hide the photogrammetry inside the cleared sites. The position is rebuilt from
// eye space plus the camera offset because world coordinates are only good to
// about half a metre in 32-bit floats. Even-odd test; an empty texel ends a polygon.
const EDGE_W = 128;
const CLEAR_GLSL = `
    vec3 plP = u_plCam + u_plRot * (czm_inverseViewRotation * fsInput.attributes.positionEC);
    if (plP.x > u_plBox.x && plP.y > u_plBox.y && plP.x < u_plBox.z && plP.y < u_plBox.w) {
        bool plIn = false;
        int plN = int(u_plCount);
        for (int i = 0; i < 4096; i++) {
            if (i >= plN) break;
            vec4 e = texelFetch(u_plEdges, ivec2(i % ${EDGE_W}, i / ${EDGE_W}), 0);
            if (e == vec4(0.0)) {
                if (plIn) discard;
            } else if ((e.y > plP.y) != (e.w > plP.y) && plP.x < (e.z - e.x) * (plP.y - e.y) / (e.w - e.y) + e.x) plIn = !plIn;
        }
    }`;

/** Daylight for the models: 1 by day, falling to 0.25 at night. */
const daylight = (env) => Math.min(1, Math.max(0.25, 0.25 + (0.75 * ((env.sunElevationDeg ?? 45) + 6)) / 12));

export function createRenderer(ctx) {
  const { Cesium, scene, settings, events, render, env } = ctx;
  const { Cartesian3, Matrix3, Matrix4, Transforms } = Cesium;

  let on = false;
  let root = null; // everything drawn, removed as one
  let objects = [];
  let terrain = null;
  let live = new Set(); // ids being dragged
  let liveLayer = null; // { solid, models: [{ model, base }] }
  let solid = null;
  let solidList = [];
  let siteList = [];
  const groups = new Map(); // key -> { key, list, model, gen }
  const owners = new Map(); // Model -> group key
  let trash = []; // models to drop once their replacements are ready
  let pending = 0;
  let pump = 0;
  let serial = 0;
  let offs = [];
  let appearance = null;
  let treeShader = null;
  const sources = new Map(); // 'asset|lod' -> Promise<{ json, bin }>

  /** Local (x, y, z) of an object -> world. */
  function matrixOf(o, up = 0, result = new Matrix4()) {
    Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(o.lon, o.lat, o.h + o.raise + up), undefined, result);
    return Matrix4.multiplyByMatrix3(result, Matrix3.fromRotationZ(yawOf(o.rot)), result);
  }

  // ---- buildings and ground ----

  function meshOf(o, ground = terrain) {
    const g = groundUnder(o, ground);
    if (o.type === 'site') {
      const z = g ? (x, y) => {
        const v = ground.ground(...offsetLonLat(o.lon, o.lat, ...toEN([x, y], o.rot)));
        return Number.isFinite(v) ? v - g.mean : 0;
      } : () => 0;
      return siteMesh(o.ring, SURFACE_KIND[o.surface], SURFACES[o.surface][1], z);
    }
    // walls carry on down to the lowest ground under the building
    const below = o.raise > 0.05 ? 0 : g ? Math.min(20, Math.max(1.5, o.h + o.raise - g.min + 1)) : 3;
    return buildingMesh(o, { below });
  }

  function makeSolid(list) {
    if (!list.length) return null;
    const p = new Cartesian3();
    const instances = list.map((o) => {
      const mesh = meshOf(o);
      const m = matrixOf(o);
      const r = Matrix4.getMatrix3(m, new Matrix3());
      const n = mesh.positions.length / 3;
      const pos = new Float64Array(n * 3), nrm = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        Cartesian3.unpack(mesh.positions, i * 3, p);
        Cartesian3.pack(Matrix4.multiplyByPoint(m, p, p), pos, i * 3);
        Cartesian3.unpack(mesh.normals, i * 3, p);
        Cartesian3.pack(Matrix3.multiplyByVector(r, p, p), nrm, i * 3);
      }
      const attr = (componentDatatype, componentsPerAttribute, values, normalize = false) => new Cesium.GeometryAttribute({ componentDatatype, componentsPerAttribute, values, normalize });
      return new Cesium.GeometryInstance({
        id: { planner: o.id },
        geometry: new Cesium.Geometry({
          attributes: {
            position: attr(Cesium.ComponentDatatype.DOUBLE, 3, pos),
            normal: attr(Cesium.ComponentDatatype.FLOAT, 3, nrm),
            color: attr(Cesium.ComponentDatatype.UNSIGNED_BYTE, 4, new Uint8Array(mesh.colors), true),
            st: attr(Cesium.ComponentDatatype.FLOAT, 2, new Float32Array(mesh.st)),
          },
          indices: Cesium.IndexDatatype.createTypedArray(n, mesh.indices),
          primitiveType: Cesium.PrimitiveType.TRIANGLES,
          boundingSphere: Cesium.BoundingSphere.fromVertices(pos),
        }),
      });
    });
    if (!appearance) {
      appearance = new Cesium.Appearance({
        translucent: false,
        closed: false, // gables and podium joins leave the odd back face in view
        vertexShaderSource: SOLID_VS,
        fragmentShaderSource: SOLID_FS,
        renderState: Cesium.Appearance.getDefaultRenderState(false, false),
      });
      appearance.uniforms = { u_night: 0, u_windows: 1 };
      applyLook();
    }
    return new Cesium.Primitive({
      geometryInstances: instances,
      appearance,
      asynchronous: false,
      compressVertices: false,
      shadows: Cesium.ShadowMode.ENABLED, // free while the sun's shadow map is off
    });
  }

  function applyLook() {
    if (appearance) {
      appearance.uniforms.u_night = Math.min(1, Math.max(0, 1 - ((env.sunElevationDeg ?? 45) + 5) / 8));
      appearance.uniforms.u_windows = settings.get('planner.windows') ? 1 : 0;
    }
    treeShader?.setUniform('u_light', daylight(env));
    render.request();
  }

  // ---- models ----

  const keyOf = (o) => `${o.asset}|${o.colour || ''}`;

  async function sourceOf(asset, lod, colour) {
    const a = ASSETS[asset];
    const id = a.tree ? `${asset}|${lod}` : asset;
    if (!sources.has(id)) {
      const url = new URL(a.tree ? `${a.file}${lod ? `_lod${lod}` : ''}.gltf` : a.file, location.href).href;
      const p = fetch(url)
        .then(async (r) => {
          if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
          if (!a.tree) return parseGlb(await r.arrayBuffer());
          const json = await r.json();
          // full addresses, so every group shares the same buffers and textures
          for (const b of [...json.buffers, ...json.images]) b.uri = new URL(b.uri, url).href;
          return { json, bin: new Uint8Array(0) };
        })
        .catch((err) => {
          sources.delete(id); // a later edit can try again
          throw err;
        });
      sources.set(id, p);
    }
    const src = await sources.get(id);
    return a.paint ? paintVehicle(src, colour || a.paint) : src;
  }

  async function makeModel(list) {
    const a = ASSETS[list[0].asset];
    const lod = Math.min(2, settings.get('planner.treeDetail') + (list.length > 60 ? 1 : 0));
    const src = await sourceOf(list[0].asset, lod, list[0].colour);
    const base = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(list[0].lon, list[0].lat, list[0].h));
    const inv = Matrix4.inverseTransformation(base, new Matrix4());
    const p = new Cartesian3();
    const items = list.map((o) => {
      Matrix4.multiplyByPoint(inv, Cartesian3.fromDegrees(o.lon, o.lat, o.h + o.raise - (a.sink || 0) * o.scale, undefined, p), p);
      return { x: p.x, y: p.y, z: p.z, yaw: yawOf(o.rot), scale: o.scale };
    });
    if (a.tree) {
      treeShader ??= new Cesium.CustomShader({
        lightingModel: Cesium.LightingModel.PBR,
        uniforms: { u_light: { type: Cesium.UniformType.FLOAT, value: daylight(env) } },
        fragmentShaderText: TREE_FS,
      });
    }
    const model = await Cesium.Model.fromGltfAsync({
      gltf: instancedGlb(src, items, { yUp: !a.zUp }),
      basePath: new URL(`assets/models/planner/group/${++serial}/`, location.href).href, // models sharing a base path share cached buffers
      modelMatrix: base,
      upAxis: Cesium.Axis.Z,
      forwardAxis: Cesium.Axis.X,
      customShader: a.tree ? treeShader : undefined,
      shadows: Cesium.ShadowMode.ENABLED,
      environmentMapOptions: { enabled: false }, // one per model would re-render the sky for each kind
      incrementallyLoadTextures: false,
      releaseGltfJson: true,
    });
    return { model, base };
  }

  /** Count a load, and keep frames coming until it's ready (models finish loading while rendering). */
  function wait(promise) {
    pending++;
    pump ||= setInterval(() => render.request(), 60);
    return promise.finally(() => {
      if (--pending) return;
      clearInterval(pump);
      pump = 0;
      flush();
      render.request();
    });
  }
  function flush() {
    for (const m of trash) {
      owners.delete(m);
      if (root && !root.isDestroyed()) root.remove(m);
    }
    trash = [];
  }
  const ready = (model) =>
    new Promise((resolve) => {
      if (model.ready) return resolve();
      const t = setTimeout(resolve, 20000);
      const done = () => (clearTimeout(t), resolve());
      model.readyEvent.addEventListener(done);
      model.errorEvent.addEventListener((err) => (console.warn('[planner] model error', err), done()));
    });

  function buildGroup(g) {
    const gen = ++serial;
    g.gen = gen;
    const layer = root;
    wait(
      (async () => {
        const { model } = await makeModel(g.list);
        if (g.gen !== gen || root !== layer || !layer) return model.destroy();
        owners.set(model, g.key);
        layer.add(model);
        if (g.model) trash.push(g.model);
        g.model = model;
        await ready(model);
      })().catch((err) => {
        console.error(`[planner] could not draw ${ASSETS[g.list[0]?.asset]?.label}`, err);
        ctx.ui.toast(`Could not load the model for ${ASSETS[g.list[0]?.asset]?.label ?? 'an object'}.`, { kind: 'error' });
      }),
    );
  }

  // ---- cleared sites ----

  let site = null; // { origin, rot, cam, off } while the shader part is in place
  function setSites(list) {
    if (!list.length) {
      if (site) {
        site.off();
        site = null;
        ctx.tileShader.remove('planner');
      }
      return;
    }
    const enu = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(list[0].lon, list[0].lat, list[0].h));
    const origin = Matrix4.getTranslation(enu, new Cartesian3());
    const rot = Matrix3.transpose(Matrix4.getMatrix3(enu, new Matrix3()), new Matrix3());
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    const texels = [];
    const p = new Cartesian3();
    for (const o of list) {
      const m = matrixOf(o);
      const ring = o.ring.map(([x, y]) => {
        Matrix4.multiplyByPoint(m, Cartesian3.fromElements(x, y, 0, p), p);
        Matrix3.multiplyByVector(rot, Cartesian3.subtract(p, origin, p), p);
        box[0] = Math.min(box[0], p.x);
        box[1] = Math.min(box[1], p.y);
        box[2] = Math.max(box[2], p.x);
        box[3] = Math.max(box[3], p.y);
        return [p.x, p.y];
      });
      ring.forEach((a, i) => texels.push(...a, ...ring[(i + 1) % ring.length]));
      texels.push(0, 0, 0, 0);
    }
    const count = Math.min(4096, texels.length / 4);
    const h = Math.ceil(count / EDGE_W);
    const data = new Float32Array(EDGE_W * h * 4);
    data.set(texels.slice(0, data.length));
    const camera = () => Matrix3.multiplyByVector(rot, Cartesian3.subtract(scene.camera.positionWC, origin, new Cartesian3()), new Cartesian3());
    const U = Cesium.UniformType;
    const uniforms = {
      u_plEdges: {
        type: U.SAMPLER_2D,
        value: new Cesium.TextureUniform({
          typedArray: data,
          width: EDGE_W,
          height: h,
          pixelFormat: Cesium.PixelFormat.RGBA,
          pixelDatatype: Cesium.PixelDatatype.FLOAT,
          repeat: false,
          minificationFilter: Cesium.TextureMinificationFilter.NEAREST,
          magnificationFilter: Cesium.TextureMagnificationFilter.NEAREST,
        }),
      },
      u_plCount: { type: U.FLOAT, value: count },
      u_plBox: { type: U.VEC4, value: new Cesium.Cartesian4(...box) },
      u_plRot: { type: U.MAT3, value: rot },
      u_plCam: { type: U.VEC3, value: camera() },
    };
    site?.off();
    ctx.tileShader.set('planner', { uniforms, glsl: CLEAR_GLSL });
    // straight to the live shader: ctx.tileShader.setUniform would ask for another frame, for ever
    const off = scene.preRender.addEventListener(() => {
      const c = camera();
      uniforms.u_plCam.value = c;
      ctx.tileShader.current?.setUniform('u_plCam', c);
    });
    site = { off };
  }

  // ---- keeping the picture up to date ----

  const same = (a, b) => a.length === b.length && a.every((o, i) => o === b[i]);

  function sync(force = false) {
    if (!on) return;
    const still = objects.filter((o) => !live.has(o.id));
    const solids = still.filter((o) => o.type !== 'prop');
    if (force || !same(solids, solidList)) {
      const next = makeSolid(solids);
      if (solid) root.remove(solid);
      solid = next;
      if (solid) root.add(solid);
      solidList = solids;
    }
    // a dragged site keeps its hole where it was until it's dropped
    const sites = objects.filter((o) => o.type === 'site');
    if (force || !same(sites, siteList)) {
      setSites(sites);
      siteList = sites;
    }
    const want = new Map();
    for (const o of still) {
      if (o.type !== 'prop') continue;
      const k = keyOf(o);
      if (!want.has(k)) want.set(k, []);
      want.get(k).push(o);
    }
    for (const [k, g] of groups) {
      if (want.has(k)) continue;
      g.gen = -1;
      if (g.model) trash.push(g.model);
      groups.delete(k);
    }
    for (const [k, list] of want) {
      let g = groups.get(k);
      if (g && !force && same(g.list, list)) continue;
      if (!g) groups.set(k, (g = { key: k, list, model: null, gen: 0 }));
      g.list = list;
      buildGroup(g);
    }
    if (!pending) flush();
    render.request();
  }

  function dropLive() {
    if (!liveLayer) return;
    if (liveLayer.solid) root.remove(liveLayer.solid);
    for (const { model } of liveLayer.models) trash.push(model); // after the settled copies are ready
    liveLayer = null;
  }

  return {
    get pending() {
      return pending;
    },
    matrixOf,
    start(t) {
      terrain = t;
      if (on) return;
      on = true;
      root = scene.primitives.add(new Cesium.PrimitiveCollection());
      offs = [
        events.on('env:time', applyLook),
        settings.onChange('planner.windows', applyLook),
        settings.onChange('planner.treeDetail', () => {
          for (const g of groups.values()) if (ASSETS[g.list[0].asset].tree) buildGroup(g);
        }),
      ];
      sync(true);
    },
    stop() {
      if (!on) return;
      on = false;
      offs.forEach((f) => f());
      offs = [];
      setSites([]);
      live = new Set();
      liveLayer = null;
      for (const g of groups.values()) g.gen = -1;
      groups.clear();
      owners.clear();
      trash = [];
      solid = null;
      solidList = [];
      siteList = [];
      scene.primitives.remove(root); // destroys it all
      root = null;
      treeShader?.destroy();
      treeShader = null;
      sources.clear();
      render.request();
    },
    /** Show these objects (an immutable list; unchanged objects are recognised by reference). */
    show(list) {
      objects = list;
      sync();
    },
    /** Start dragging `list`: they leave the batches and follow drag(). */
    lift(list) {
      dropLive();
      live = new Set(list.map((o) => o.id));
      const layer = (liveLayer = { solid: null, models: [] });
      const byKey = new Map();
      for (const o of list) {
        if (o.type !== 'prop') continue;
        if (!byKey.has(keyOf(o))) byKey.set(keyOf(o), []);
        byKey.get(keyOf(o)).push(o);
      }
      for (const l of byKey.values()) {
        const at = root;
        wait(
          (async () => {
            const { model, base } = await makeModel(l);
            if (liveLayer !== layer || root !== at) return model.destroy();
            at.add(model);
            layer.models.push({ model, base });
            if (layer.delta) model.modelMatrix = Matrix4.multiplyTransformation(layer.delta, base, new Matrix4());
            await ready(model);
          })().catch((err) => console.error('[planner] drag copy failed', err)),
        );
      }
      const solids = list.filter((o) => o.type !== 'prop');
      if (solids.length) root.add((layer.solid = makeSolid(solids)));
      sync();
    },
    /**
     * Redraw the dragged objects: `list` is how they'd be if dropped now, and
     * `t` = { centre: [lon, lat], h, e, n, u, deg, k } the same change as one
     * rigid move, which is all the models need.
     */
    drag(list, t) {
      if (!liveLayer) return;
      const solids = list.filter((o) => o.type !== 'prop');
      if (solids.length) {
        const next = makeSolid(solids);
        if (liveLayer.solid) root.remove(liveLayer.solid);
        root.add((liveLayer.solid = next));
      }
      const c = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(...t.centre, t.h));
      const local = Matrix4.fromTranslationQuaternionRotationScale(
        new Cartesian3(t.e || 0, t.n || 0, t.u || 0),
        Cesium.Quaternion.fromAxisAngle(Cartesian3.UNIT_Z, (-(t.deg || 0) * Math.PI) / 180),
        new Cartesian3(t.k || 1, t.k || 1, t.k || 1),
      );
      const d = Matrix4.multiply(Matrix4.multiply(c, local, new Matrix4()), Matrix4.inverseTransformation(c, new Matrix4()), new Matrix4());
      liveLayer.delta = d;
      for (const { model, base } of liveLayer.models) model.modelMatrix = Matrix4.multiply(d, base, new Matrix4());
      render.request();
    },
    /** Put the dragged objects down: `list` is the full new scheme. */
    drop(list) {
      live = new Set();
      objects = list;
      dropLive();
      sync();
    },
    /** Id of the planner object under a click, from scene.pick()'s result, or null. */
    idAt(picked, win) {
      if (picked?.id?.planner) return picked.id.planner;
      const g = groups.get(owners.get(picked?.primitive));
      if (!g) return null;
      // an instanced model is picked as a whole: find which copy the ray goes through
      const ray = scene.camera.getPickRay(win);
      if (!ray) return null;
      let best = null, bt = Infinity;
      for (const o of g.list) {
        const a = ASSETS[o.asset];
        const inv = Matrix4.inverseTransformation(matrixOf(o, -(a.sink || 0) * o.scale), new Matrix4());
        const s = Matrix4.multiplyByPoint(inv, ray.origin, new Cartesian3()), d = Matrix4.multiplyByPointAsVector(inv, ray.direction, new Cartesian3());
        const b = a.box.map((v) => v * o.scale * 1.1);
        const t = rayBox({ o: [s.x, s.y, s.z], d: [d.x, d.y, d.z] }, b.slice(0, 3), b.slice(3));
        if (t !== null && t < bt) (bt = t), (best = o.id);
      }
      return best;
    },
    meshOf,
    counts: () => ({ primitives: root?.length ?? 0, groups: groups.size, solids: solidList.length, sites: siteList.length, pending, trash: trash.length }),
  };
}
