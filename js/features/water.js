// Better water: animated water on the Mersey, the docks and inland lakes.
//
// Geometry comes from data/water.geojson (built by tools/build-water.mjs from
// OSM: the Mersey estuary is rebuilt from the coastline, docks / lakes / canals
// carry water heights sampled from the photogrammetry). It is drawn as two
// batched Primitives: the tidal estuary (follows the tide slider) and still
// water (docks, lakes, canals). Each polygon sits a little above the
// photogrammetry's own water surface, so the 3D tiles (quaysides, ships,
// bridges) still occlude it through the normal depth test.
//
// Quality ('water.quality'):
//   off       nothing is created
//   simple    flat colour with a sky reflection; static, no textures (cheap)
//   animated  normal-mapped waves moving with the wind, Fresnel sky reflection
//             and sun glints; renders every frame only while waves are close
//             enough to be seen

import { fetchJson } from '../core/geo.js';

const DATA_URL = 'data/water.geojson';

// Origin of the local metric texture coordinates (Pier Head area).
const ORIGIN = { lon: -3.0, lat: 53.4 };

// How far above the sampled photogrammetry water surface to draw our water.
// The photographed water is not flat (the river surface varies by about
// +-0.3 m), so lift ours just enough to keep it on top; quaysides are 3+ m higher.
const LIFT = { tidal: 0.6, still: 0.5 };

// Areas covered by each Liverpool / Wirral 3D tileset (west, south, east, north).
// Water is only shown where a tileset is loaded: elsewhere the globe is at 0 m
// and water at ~55 m would float in the air.
const TILE_REGIONS = {
  ne: [-3.0595, 53.3882, -2.8784, 53.4831],
  nw: [-3.0967, 53.3739, -2.9964, 53.4481],
  se: [-2.9962, 53.3203, -2.8137, 53.4149],
  sw: [-3.0653, 53.3218, -2.939, 53.3921],
};

// Known open-water points used by "Auto-calibrate" (inside the 3D tiles).
const CALIBRATION_POINTS = {
  river: [
    [-3.0005, 53.4045], // Pier Head
    [-3.014, 53.406], // off Seacombe
    [-3.004, 53.386], // off Toxteth
    [-2.98, 53.364], // off Otterspool
  ],
  still: [
    [-2.9925, 53.4003], // Albert Dock
    [-2.9915, 53.4025], // Canning Dock
  ],
};

// Animated waves are only worth rendering every frame when the camera is this
// close to some visible water.
const ANIMATE_MAX_HEIGHT = 20000;
const ANIMATE_MAX_DISTANCE = 6000;

// ---------------------------------------------------------------------------
// Shaders (Cesium material fabric). st = metres east/north of ORIGIN.

const COMMON_GLSL = /* glsl */ `
vec3 waterSky(vec3 R, vec3 up) {
  float rz = clamp(dot(R, up), 0.0, 1.0);
  return mix(skyHorizon.rgb, skyZenith.rgb, pow(rz, 0.55));
}
`;

const ANIMATED_GLSL = /* glsl */ `
${COMMON_GLSL}
czm_material czm_getMaterial(czm_materialInput materialInput)
{
  czm_material m = czm_getDefaultMaterial(materialInput);
  vec3 up = normalize(materialInput.normalEC);
  vec3 east = normalize(czm_viewRotation * eastWC);
  vec3 north = normalize(cross(up, east));
  east = cross(north, up);
  vec3 toEye = normalize(materialInput.positionToEyeEC);
  float dist = length(materialInput.positionToEyeEC);

  // Texture space aligned with the wind: x points downwind.
  vec2 d = windDir;
  vec2 q = vec2(-d.y, d.x);
  vec2 w = vec2(dot(materialInput.st, d), dot(materialInput.st, q));
  float t = time * waveSpeed;

  // Three scrolling layers of the normal map at different scales.
  vec3 n0 = texture(normalMap, (w - vec2(0.9 * t, 0.15 * t)) / 31.0).xyz * 2.0 - 1.0;
  vec3 n1 = texture(normalMap, (w - vec2(1.4 * t, -0.3 * t)) / 11.0 + 0.37).xyz * 2.0 - 1.0;
  vec3 n2 = texture(normalMap, (w - vec2(0.5 * t, 0.05 * t)) / 97.0 + 0.71).xyz * 2.0 - 1.0;
  vec2 slope = n0.xy * 0.45 + n1.xy * 0.3 + n2.xy * 0.5;

  // Calm the surface with distance (mipmaps average far waves out anyway).
  slope *= waveStrength * mix(1.0, 0.35, smoothstep(400.0, 8000.0, dist));
  vec2 slopeEN = slope.x * d + slope.y * q;
  vec3 N = normalize(east * slopeEN.x + north * slopeEN.y + up);

  vec3 L = normalize(czm_lightDirectionEC);
  float sunUp = smoothstep(-0.02, 0.1, dot(L, up));

  float cosI = clamp(dot(N, toEye), 0.0, 1.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - cosI, 5.0);
  vec3 sky = waterSky(reflect(-toEye, N), up);

  // Murky water body, a little lighter on wave faces turned to the sun.
  // (plus a little diffuse skylight scattered back out of the water).
  vec3 body = waterColor.rgb * daylight * (0.8 + 0.35 * sunUp * clamp(dot(N, L), 0.0, 1.0)) + skyZenith.rgb * 0.06;
  vec3 color = mix(body, sky, fresnel * 0.75);

  // Sun glints: a sharp highlight plus a broad sheen.
  vec3 H = normalize(L + toEye);
  float nh = max(dot(N, H), 0.0);
  float spec = pow(nh, 400.0) * 2.5 + pow(nh, 48.0) * 0.12;
  color += czm_lightColor * spec * sunGlint * sunUp;

  m.diffuse = vec3(0.0);
  m.emission = color;
  m.alpha = opacity;
  return m;
}
`;

const SIMPLE_GLSL = /* glsl */ `
${COMMON_GLSL}
czm_material czm_getMaterial(czm_materialInput materialInput)
{
  czm_material m = czm_getDefaultMaterial(materialInput);
  vec3 up = normalize(materialInput.normalEC);
  vec3 toEye = normalize(materialInput.positionToEyeEC);
  float cosI = clamp(dot(up, toEye), 0.0, 1.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - cosI, 5.0);
  vec3 body = waterColor.rgb * daylight + skyZenith.rgb * 0.06;
  vec3 color = mix(body, waterSky(reflect(-toEye, up), up), fresnel * 0.75);
  m.diffuse = vec3(0.0);
  m.emission = color;
  m.alpha = opacity;
  return m;
}
`;

// Water body colours (sRGB): the Mersey is a silty grey-green, the
// impounded docks and park lakes darker and greener.
const RIVER_COLOR = [0.12, 0.17, 0.16];
const STILL_COLOR = [0.08, 0.13, 0.12];

export default {
  id: 'water',
  title: 'Water',

  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env } = ctx;

    // ---- settings ----
    settings.define('water.quality', 'animated', { presets: { low: 'simple', medium: 'animated', high: 'animated' } });
    settings.define('water.tide', 0); // metres, tidal (Mersey) water only
    settings.define('water.opacity', 1);
    settings.define('water.waves', 1); // multiplier on the wind-driven wave strength
    settings.define('water.withoutTiles', false);
    // Offsets found by "Auto-calibrate" (metres).
    settings.define('water.calibRiver', 0);
    settings.define('water.calibStill', 0);

    // ---- UI ----
    const sec = ui.section('water', 'Water', { icon: '🌊', order: 40 });
    sec.select(
      'Water',
      'water.quality',
      [
        { value: 'off', label: 'Off (photogrammetry only)' },
        { value: 'simple', label: 'Simple (static colour)' },
        { value: 'animated', label: 'Animated waves' },
      ],
      { cost: 'medium', hint: 'Animated water redraws the scene every frame while waves are in view' },
    );
    sec.slider('Tide (Mersey level)', 'water.tide', {
      min: -5,
      max: 5,
      step: 0.1,
      format: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} m`,
      hint: 'Raise or lower the river relative to the level in the photogrammetry',
    });
    sec.slider('Wave strength', 'water.waves', { min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%`, hint: 'On top of the live wind speed' });
    sec.slider('Opacity', 'water.opacity', { min: 0.2, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%`, hint: 'Lower it to see the photogrammetry underneath' });
    sec.toggle('Show without 3D tiles', 'water.withoutTiles', { hint: 'Water normally only appears where a Liverpool tileset is loaded' });
    const calibBtn = sec.button('Auto-calibrate to 3D tiles', () => calibrate(), {
      hint: 'Sample the photogrammetry water level at the Pier Head and the Albert Dock and match it',
      small: true,
    });
    const note = sec.note('');

    // ---- state ----
    let data = null; // parsed GeoJSON features with derived info
    let prims = null; // { tidal, still } Primitives
    let normalTexture = null; // mipmapped waterNormals.jpg
    let normalImage = null;
    const materials = { animated: null, simple: null }; // each { tidal, still }
    let removePreRender = null;
    let removeCameraListeners = null;
    let animating = false;
    let calibrating = false;
    const startTime = performance.now();

    const originUp = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(Cesium.Cartesian3.fromDegrees(ORIGIN.lon, ORIGIN.lat));
    const eastWC = Cesium.Cartesian3.normalize(Cesium.Cartesian3.cross(Cesium.Cartesian3.UNIT_Z, originUp, new Cesium.Cartesian3()), new Cesium.Cartesian3());
    const KX = Cesium.Math.toRadians(1) * 6378137 * Math.cos(Cesium.Math.toRadians(ORIGIN.lat)) / Math.sqrt(1 - 0.00669438 * Math.sin(Cesium.Math.toRadians(ORIGIN.lat)) ** 2);
    const KY = Cesium.Math.toRadians(1) * 6371008.8;
    const toST = ([lon, lat]) => new Cesium.Cartesian2((lon - ORIGIN.lon) * KX, (lat - ORIGIN.lat) * KY);

    const setNote = (text) => (note.firstChild.textContent = text);

    // ---- data ----
    async function loadData() {
      if (data) return data;
      const gj = await fetchJson(DATA_URL);
      data = gj.features.map((f) => {
        const p = f.properties;
        const outer = f.geometry.coordinates[0];
        let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
        for (const [x, y] of outer) (w = Math.min(w, x)), (s = Math.min(s, y)), (e = Math.max(e, x)), (n = Math.max(n, y));
        const height = p.h + (p.tidal ? LIFT.tidal : LIFT.still);
        const sphere = Cesium.BoundingSphere.fromPoints(outer.map(([x, y]) => Cesium.Cartesian3.fromDegrees(x, y, height)));
        return { id: p.id, kind: p.kind, tidal: !!p.tidal, h: p.h, name: p.name, rings: f.geometry.coordinates, center: [(w + e) / 2, (s + n) / 2], sphere, visible: true };
      });
      return data;
    }

    function makeInstance(f) {
      const toHierarchy = (rings, fn) =>
        new Cesium.PolygonHierarchy(
          rings[0].slice(0, -1).map(fn),
          rings.slice(1).map((r) => new Cesium.PolygonHierarchy(r.slice(0, -1).map(fn))),
        );
      return new Cesium.GeometryInstance({
        id: f.id,
        geometry: new Cesium.PolygonGeometry({
          polygonHierarchy: toHierarchy(f.rings, ([x, y]) => Cesium.Cartesian3.fromDegrees(x, y)),
          textureCoordinates: toHierarchy(f.rings, toST),
          height: f.h + (f.tidal ? LIFT.tidal : LIFT.still),
          vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat,
          // Subdivide large polygons (the estuary) so they follow the Earth's curvature.
          granularity: Cesium.Math.toRadians(0.01),
        }),
        attributes: { show: new Cesium.ShowGeometryInstanceAttribute(f.visible) },
      });
    }

    // ---- materials ----
    async function ensureNormalTexture() {
      if (normalTexture) return;
      normalImage ??= await Cesium.Resource.fetchImage({ url: Cesium.buildModuleUrl('Assets/Textures/waterNormals.jpg') });
      // Material image uniforms get no mipmaps and clamp at the edges; build a
      // repeating, mipmapped texture ourselves so distant waves don't shimmer.
      normalTexture = new Cesium.Texture({
        context: scene.context,
        source: normalImage,
        sampler: new Cesium.Sampler({
          wrapS: Cesium.TextureWrap.REPEAT,
          wrapT: Cesium.TextureWrap.REPEAT,
          minificationFilter: Cesium.TextureMinificationFilter.LINEAR_MIPMAP_LINEAR,
          magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
          maximumAnisotropy: Math.min(4, scene.context.maximumTextureFilterAnisotropy || 1),
        }),
      });
      normalTexture.generateMipmap();
    }

    function makeMaterial(mode, rgb) {
      const uniforms = {
        waterColor: new Cesium.Color(rgb[0], rgb[1], rgb[2], 1),
        skyZenith: new Cesium.Color(0.3, 0.45, 0.65, 1),
        skyHorizon: new Cesium.Color(0.7, 0.77, 0.84, 1),
        daylight: 1,
        opacity: 1,
      };
      if (mode === 'animated') {
        Object.assign(uniforms, {
          normalMap: Cesium.Material.DefaultImageId,
          eastWC: Cesium.Cartesian3.clone(eastWC),
          windDir: new Cesium.Cartesian2(1, 0),
          time: 0,
          waveSpeed: 1,
          waveStrength: 1,
          sunGlint: 1,
        });
      }
      const material = new Cesium.Material({
        fabric: { uniforms, source: mode === 'animated' ? ANIMATED_GLSL : SIMPLE_GLSL },
        translucent: (m) => m.uniforms.opacity < 0.999,
      });
      // A Texture can only be assigned after construction (see Material uniform types).
      if (mode === 'animated') material.uniforms.normalMap = normalTexture;
      return material;
    }

    async function getMaterials(mode) {
      if (!materials[mode]) {
        if (mode === 'animated') await ensureNormalTexture();
        materials[mode] = { tidal: makeMaterial(mode, RIVER_COLOR), still: makeMaterial(mode, STILL_COLOR) };
        updateUniforms();
      }
      return materials[mode];
    }

    function makeAppearance(material) {
      return new Cesium.MaterialAppearance({
        material,
        materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
        flat: true, // all shading is done in the material
        translucent: settings.get('water.opacity') < 0.999,
        faceForward: false,
      });
    }

    // ---- environment -> uniforms ----
    function updateUniforms() {
      const weather = env.weather || {};
      const wind = Number.isFinite(weather.windSpeedKmh) ? weather.windSpeedKmh : 10;
      const cloud = Number.isFinite(weather.cloudCover) ? weather.cloudCover : 0.2;
      const elev = Number.isFinite(env.sunElevationDeg) ? env.sunElevationDeg : 45;
      // 0 at night, 1 in daylight, smooth through dusk.
      const day = Cesium.Math.clamp((elev + 6) / 16, 0, 1);
      const daylight = 0.12 + 0.88 * day;
      const strength = Cesium.Math.clamp(0.35 + wind / 25, 0.35, 2.2) * settings.get('water.waves');
      const speed = 0.5 + Math.min(wind, 80) / 30;
      const toDir = Cesium.Math.toRadians(((weather.windDirectionDeg ?? 270) + 180) % 360);
      // Sky colour reflected by the water: blue by day, greyer when overcast, dark at night.
      const lerp = (a, b, t) => a + (b - a) * t;
      const mixc = (dayC, greyC, nightC) => {
        const c = dayC.map((v, i) => lerp(v, greyC[i], cloud * 0.85));
        return c.map((v, i) => lerp(nightC[i], v, day));
      };
      const zenith = mixc([0.24, 0.42, 0.66], [0.5, 0.53, 0.56], [0.015, 0.02, 0.04]);
      const horizon = mixc([0.6, 0.7, 0.8], [0.66, 0.68, 0.7], [0.04, 0.05, 0.07]);
      const opacity = settings.get('water.opacity');

      for (const set of Object.values(materials)) {
        if (!set) continue;
        for (const m of [set.tidal, set.still]) {
          const u = m.uniforms;
          u.daylight = daylight;
          u.opacity = opacity;
          u.skyZenith = new Cesium.Color(...zenith, 1);
          u.skyHorizon = new Cesium.Color(...horizon, 1);
          if ('waveStrength' in u) {
            u.waveStrength = m === set.still ? strength * 0.55 : strength; // docks are sheltered
            u.waveSpeed = speed;
            u.windDir = new Cesium.Cartesian2(Math.sin(toDir), Math.cos(toDir));
            u.sunGlint = 1 - cloud * 0.85;
          }
        }
      }
      render.request();
    }

    // ---- primitives ----
    function applyOffsets() {
      if (!prims) return;
      const offset = (dz) => Cesium.Matrix4.fromTranslation(Cesium.Cartesian3.multiplyByScalar(originUp, dz, new Cesium.Cartesian3()));
      prims.tidal.modelMatrix = offset(settings.get('water.calibRiver') + settings.get('water.tide'));
      prims.still.modelMatrix = offset(settings.get('water.calibStill'));
      render.request();
    }

    function tilesetRects() {
      // Region of each loaded tileset, from its root bounding region.
      return ctx.tilesets
        .map((ts) => {
          const r = ts.root?.boundingVolume?.rectangle;
          return r ? [r.west, r.south, r.east, r.north].map(Cesium.Math.toDegrees) : null;
        })
        .filter(Boolean);
    }

    // Decide which polygons are visible (only over loaded tilesets).
    function updateVisibility() {
      if (!data) return;
      const all = settings.get('water.withoutTiles');
      const rects = tilesetRects();
      const anyTiles = ctx.tilesets.length > 0;
      for (const f of data) {
        if (all) f.visible = true;
        else if (f.tidal) f.visible = anyTiles;
        else f.visible = rects.some(([w, s, e, n]) => f.center[0] >= w && f.center[0] <= e && f.center[1] >= s && f.center[1] <= n);
      }
      if (!prims) return;
      const anyVisible = (tidal) => data.some((f) => f.tidal === tidal && f.visible);
      prims.tidal.show = !calibrating && anyVisible(true);
      prims.still.show = !calibrating && anyVisible(false);
      applyInstanceShow();
      if (!anyTiles && !all) setNote('Load a 3D City area to see the water (or tick “Show without 3D tiles”).');
      else setNote('');
      updateAnimating();
      render.request();
    }

    function applyInstanceShow() {
      if (!prims || !data) return;
      for (const f of data) {
        const p = f.tidal ? prims.tidal : prims.still;
        if (!p.ready) continue; // applied again once ready
        const attrs = p.getGeometryInstanceAttributes(f.id);
        if (attrs) attrs.show = Cesium.ShowGeometryInstanceAttribute.toValue(f.visible, attrs.show);
      }
    }

    async function build(mode) {
      const features = await loadData();
      const mats = await getMaterials(mode);
      if (settings.get('water.quality') !== mode) return; // changed while loading
      destroyPrimitives();
      updateVisibility();
      const make = (list, material) =>
        scene.primitives.add(
          new Cesium.Primitive({
            geometryInstances: list.map(makeInstance),
            appearance: makeAppearance(material),
            // Our texture coordinates are metres, far outside the 0..1 range
            // that vertex compression assumes.
            compressVertices: false,
            allowPicking: false, // clicks go through to the 3D tiles
            asynchronous: true,
            shadows: Cesium.ShadowMode.DISABLED,
          }),
        );
      prims = {
        tidal: make(features.filter((f) => f.tidal), mats.tidal),
        still: make(features.filter((f) => !f.tidal), mats.still),
      };
      applyOffsets();
      updateVisibility();
      // Per-instance show attributes can only be set once the async geometry is ready.
      const removeReady = scene.postRender.addEventListener(() => {
        if (!prims) return removeReady();
        if (prims.tidal.ready && prims.still.ready) {
          removeReady();
          applyInstanceShow();
          render.request();
        }
      });
      watchCamera(true);
    }

    function destroyPrimitives() {
      if (!prims) return;
      scene.primitives.remove(prims.tidal);
      scene.primitives.remove(prims.still);
      prims = null;
    }

    function setAppearance(mode) {
      if (!prims || !materials[mode]) return;
      prims.tidal.appearance = makeAppearance(materials[mode].tidal);
      prims.still.appearance = makeAppearance(materials[mode].still);
      render.request();
    }

    // ---- animation: only while animated water is near and in view ----
    function wavesInView() {
      if (!prims || settings.get('water.quality') !== 'animated') return false;
      const camera = scene.camera;
      if (camera.positionCartographic.height > ANIMATE_MAX_HEIGHT) return false;
      const cull = camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
      for (const f of data) {
        if (!f.visible) continue;
        const show = f.tidal ? prims.tidal.show : prims.still.show;
        if (!show) continue;
        const dist = Cesium.Cartesian3.distance(camera.positionWC, f.sphere.center) - f.sphere.radius;
        if (dist > ANIMATE_MAX_DISTANCE) continue;
        if (cull.computeVisibility(f.sphere) !== Cesium.Intersect.OUTSIDE) return true;
      }
      return false;
    }

    function updateAnimating() {
      const on = wavesInView();
      if (on === animating) return;
      animating = on;
      render.setAnimating('water', on);
      if (on && !removePreRender) {
        removePreRender = scene.preRender.addEventListener(() => {
          const t = (performance.now() - startTime) / 1000;
          const set = materials.animated;
          if (set) set.tidal.uniforms.time = set.still.uniforms.time = t;
        });
      } else if (!on && removePreRender) {
        removePreRender();
        removePreRender = null;
      }
    }

    function watchCamera(on) {
      if (on && !removeCameraListeners) {
        const a = scene.camera.changed.addEventListener(updateAnimating);
        const b = scene.camera.moveEnd.addEventListener(updateAnimating);
        removeCameraListeners = () => (a(), b());
      } else if (!on && removeCameraListeners) {
        removeCameraListeners();
        removeCameraListeners = null;
      }
    }

    // ---- quality switching ----
    let applying = Promise.resolve();
    function applyQuality(mode) {
      applying = applying.then(async () => {
        try {
          if (mode === 'off') {
            watchCamera(false);
            destroyPrimitives();
            animating = true; // force the update below to switch everything off
            updateAnimating();
            // Free the GPU texture too: "off" must cost nothing.
            materials.animated = materials.simple = null;
            normalTexture?.destroy();
            normalTexture = null;
            setNote('');
            render.request();
          } else if (prims && materials[mode]) {
            setAppearance(mode);
            updateAnimating();
          } else if (prims) {
            await getMaterials(mode);
            if (settings.get('water.quality') === mode) setAppearance(mode);
            updateAnimating();
          } else {
            await build(mode);
          }
        } catch (err) {
          console.error('[water] failed', err);
          ui.toast(`Water could not be shown: ${err.message}`, { kind: 'error' });
          setNote('Water data could not be loaded (data/water.geojson).');
        }
      });
      return applying;
    }

    // ---- calibration ----
    function featureAt([lon, lat], tidal) {
      const inRing = (ring) => {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, yi] = ring[i];
          const [xj, yj] = ring[j];
          if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
      };
      return data?.find((f) => f.tidal === tidal && inRing(f.rings[0]));
    }

    async function calibrate() {
      if (!ctx.tilesets.length) {
        ui.toast('Load the Liverpool 3D tiles first (3D City section).', { kind: 'warn' });
        return;
      }
      await loadData();
      calibBtn.disabled = true;
      ui.status('Calibrating water level…');
      try {
        // Hide our water while sampling: the primitives are not pickable, so
        // sampleHeight's objectsToExclude cannot skip them.
        calibrating = true;
        updateVisibility();
        const offsetFor = async (points, tidal) => {
          const carto = points.map(([lon, lat]) => Cesium.Cartographic.fromDegrees(lon, lat));
          const res = await scene.sampleHeightMostDetailed(carto);
          const deltas = [];
          res.forEach((c, i) => {
            const f = featureAt(points[i], tidal);
            if (f && Number.isFinite(c.height) && Math.abs(c.height - f.h) < 6) deltas.push(c.height - f.h);
          });
          if (!deltas.length) return null;
          deltas.sort((a, b) => a - b);
          return Math.round(deltas[Math.floor(deltas.length / 2)] * 100) / 100;
        };
        const river = await offsetFor(CALIBRATION_POINTS.river, true);
        const still = await offsetFor(CALIBRATION_POINTS.still, false);
        if (river !== null) settings.set('water.calibRiver', river);
        if (still !== null) settings.set('water.calibStill', still);
        if (river === null && still === null) {
          ui.toast('No water found in the loaded tiles at the calibration points (Pier Head / Albert Dock). Load North Liverpool.', { kind: 'warn', timeout: 6000 });
        } else {
          const fmt = (v) => (v === null ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(2)} m`);
          ui.toast(`Water calibrated: river ${fmt(river)}, docks ${fmt(still)}`, { kind: 'success' });
        }
      } catch (err) {
        console.error('[water] calibration failed', err);
        ui.toast('Water calibration failed (see console).', { kind: 'error' });
      } finally {
        calibrating = false;
        updateVisibility();
        calibBtn.disabled = false;
        ui.status('Ready.');
      }
    }

    // ---- wiring ----
    settings.onChange('water.quality', applyQuality);
    for (const k of ['water.tide', 'water.calibRiver', 'water.calibStill']) settings.onChange(k, applyOffsets);
    settings.onChange('water.waves', updateUniforms);
    settings.onChange('water.withoutTiles', updateVisibility);
    let wasTranslucent = settings.get('water.opacity') < 0.999;
    settings.onChange('water.opacity', (v) => {
      updateUniforms();
      // Opaque water is cheaper and sorts correctly; switch render state only when crossing 1.
      if (v < 0.999 !== wasTranslucent) {
        wasTranslucent = v < 0.999;
        const mode = settings.get('water.quality');
        if (mode !== 'off') setAppearance(mode);
      }
    });
    events.on('env:weather', updateUniforms);
    events.on('env:time', updateUniforms);
    events.on('tileset:added', updateVisibility);
    events.on('tileset:removed', updateVisibility);

    applyQuality(settings.get('water.quality'));
  },
};
