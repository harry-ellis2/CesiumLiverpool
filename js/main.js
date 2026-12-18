// Entry point: creates the Cesium viewer, then loads each feature module.
//
// Every feature lives in js/features/<name>.js and default-exports
//   { id: 'water', title: 'Water', async init(ctx) { ... } }
// ctx is described in docs/ARCHITECTURE.md. Features are loaded with dynamic
// import() one by one, so a broken feature logs an error and is skipped
// instead of taking the whole viewer down.

import { settings, hasStoredPreset } from './core/settings.js';
import { events } from './core/events.js';
import { render } from './core/render.js';
import { ui } from './core/ui.js';
import { FEATURES, featureLabel } from './features/index.js';
import { LIVERPOOL } from './core/geo.js';
import { terrain } from './core/terrain.js';
import { charts } from './core/charts.js';
import { commands } from './core/commands.js';
import { createSketch } from './core/sketch.js';

const Cesium = window.Cesium;

Cesium.Ion.defaultAccessToken =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJqdGkiOiIzMmFhMjEwNy0wMzg2LTQ2YjctYTQzYS01NDRjYTIzOGQzZWEiLCJpZCI6MzUwMzY5LCJpYXQiOjE3NjA1MzY2OTd9.qE1UEvuWZ8zE-L18UevG-KvhGx8HDR6nCJCuJpYAQBA';

/**
 * First visit only: guess a quality preset from the GPU. Software renderers and
 * integrated graphics start on "low", everything else on "medium". Users can
 * change it at any time and the choice is remembered.
 */
function detectPreset() {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return 'low';
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)).toLowerCase();
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    if (/swiftshader|llvmpipe|software|basic render|microsoft basic/.test(renderer)) return 'low';
    if (/intel|uhd|iris|mali|adreno|powervr|apple gpu/.test(renderer) && !/arc/.test(renderer)) return 'low';
    if (/rtx|radeon rx [67]|rx 7|rx 6|arc a7/.test(renderer)) return 'high';
    return 'medium';
  } catch {
    return 'medium';
  }
}

/**
 * Resolve once the browser has had a chance to paint. rAF never fires in a
 * background tab, so don't wait more than 50 ms for it.
 */
function nextPaint() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve));
    setTimeout(resolve, 50);
  });
}

async function main() {
  if (!hasStoredPreset) {
    const preset = detectPreset();
    settings.set('quality.preset', preset);
    console.info(`[quality] first visit, auto-selected "${preset}" preset`);
  }

  ui.init();
  // Every feature's panel section, greyed out until it loads, and a progress bar.
  // Let the browser paint them before the (slow) viewer is created.
  ui.loading.start(FEATURES, { steps: 1, label: 'Starting the 3D viewer…' });
  await nextPaint();

  const viewer = new Cesium.Viewer('cesiumContainer', {
    terrainProvider: new Cesium.EllipsoidTerrainProvider(),
    timeline: false,
    animation: false,
    shouldAnimate: false,
    baseLayerPicker: true,
    geocoder: false, // replaced by our own postcode/place search
    selectionIndicator: false,
    infoBox: false, // replaced by our info panel
    navigationHelpButton: false,
    sceneModePicker: false,
    fullscreenButton: true,
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity,
    msaaSamples: 1,
  });
  viewer.scene.globe.depthTestAgainstTerrain = true;
  // Roads, trees, street lamps, moorings, transit and map layers all come from
  // OpenStreetMap (ODbL), so credit it once for the whole app ("Data attribution").
  viewer.creditDisplay.addStaticCredit(
    new Cesium.Credit('<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>'),
  );
  viewer.scene.debugShowFramesPerSecond = false;

  render.init(viewer);
  ui.loading.step();

  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(LIVERPOOL.lon, LIVERPOOL.lat - 0.05, 3500),
    orientation: { heading: 0, pitch: Cesium.Math.toRadians(-35), roll: 0 },
  });

  // Picking: one handler for the whole app. Features listen to the 'pick'
  // event and check whether the picked object is theirs. While an interactive
  // tool (measure, flood probe...) holds the mouse via ctx.tool.claim(), clicks
  // go only to that tool, so they don't also open info cards.
  // Cesium's default double-click zooms to and tracks whatever is under the
  // cursor (locking the camera to it); nothing here relies on that and it
  // surprises users, so turn it off.
  viewer.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  // Cesium reports a Shift+click or Ctrl+click only to an action registered
  // with that modifier, so register all three. Listeners get the modifier as a
  // third argument, { shift, ctrl } (both false for a plain click); most ignore
  // it and treat every click alike.
  const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  const onClick = (mods) => (click) => {
    if (ctx.tool.active) return;
    const picked = viewer.scene.pick(click.position);
    events.emit('pick', picked, click.position, mods);
    if (!Cesium.defined(picked)) ui.hideInfo();
  };
  const KEY = Cesium.KeyboardEventModifier;
  handler.setInputAction(onClick({ shift: false, ctrl: false }), Cesium.ScreenSpaceEventType.LEFT_CLICK);
  handler.setInputAction(onClick({ shift: true, ctrl: false }), Cesium.ScreenSpaceEventType.LEFT_CLICK, KEY.SHIFT);
  handler.setInputAction(onClick({ shift: false, ctrl: true }), Cesium.ScreenSpaceEventType.LEFT_CLICK, KEY.CTRL);

  const ctx = {
    /**
     * Exclusive mouse tool. claim(id, onRelease) makes `id` the active tool;
     * any previous holder's onRelease() is called first so only one tool is
     * ever active. release(id) gives it back. Tools register their own
     * ScreenSpaceEventHandler while active and destroy it on release.
     */
    tool: {
      active: null,
      _onRelease: null,
      claim(id, onRelease) {
        if (this.active && this.active !== id) {
          const prev = this._onRelease;
          this.active = null;
          this._onRelease = null;
          try {
            prev?.();
          } catch (err) {
            console.error('tool release failed', err);
          }
        }
        this.active = id;
        this._onRelease = onRelease || null;
        events.emit('tool:changed', id);
      },
      release(id) {
        if (this.active !== id) return;
        this.active = null;
        this._onRelease = null;
        events.emit('tool:changed', null);
      },
    },
    /**
     * Extra pieces for the photogrammetry tileset CustomShader, which
     * lighting.js owns and rebuilds whenever parts change. A part is
     *   { uniforms: { u_name: { type: Cesium.UniformType.X, value } },
     *     declarations: 'GLSL functions placed before fragmentMain',
     *     glsl: 'GLSL run at the start of fragmentMain (may change material, read fsInput, discard)',
     *     vertexDeclarations: 'GLSL functions placed before vertexMain' (optional),
     *     vertexGlsl: 'GLSL run inside vertexMain (may change vsOutput.positionMC, read vsInput)' (optional) }
     * A vertex shader is only added while some part has vertexGlsl.
     * Use setUniform() for per-frame changes (no rebuild). set() with the same
     * GLSL and uniform names/types does not rebuild either (changed uniform
     * values, textures included, are pushed with setUniform). After a rebuild
     * lighting.js destroys the old CustomShader once the tiles have moved to
     * the new one, which frees its texture uniforms.
     */
    tileShader: {
      parts: new Map(),
      current: null, // the live Cesium.CustomShader (set by lighting.js), or null
      set(id, part) {
        this.parts.set(id, { id, ...part });
        events.emit('tileshader:changed');
      },
      remove(id) {
        if (this.parts.delete(id)) events.emit('tileshader:changed');
      },
      setUniform(name, value) {
        for (const p of this.parts.values()) if (p.uniforms?.[name]) p.uniforms[name].value = value;
        this.current?.setUniform(name, value);
        render.request();
      },
    },
    Cesium,
    viewer,
    scene: viewer.scene,
    settings,
    events,
    render,
    ui,
    /** City surface model: await ctx.terrain.load() (js/core/terrain.js). */
    terrain,
    /** SVG charts (js/core/charts.js). */
    charts,
    /** Actions for the command palette and shortcuts (js/core/commands.js). */
    commands,
    /** Loaded Liverpool 3D tilesets (kept up to date by the tilesets feature). */
    tilesets: [],
    /**
     * Shared environment state. Owners write it and emit an event; anyone may read it.
     * Owned by lighting ('env:time'):   hour, isNight, sunElevationDeg
     * Owned by weather  ('env:weather'): weather
     */
    env: {
      hour: 12, // local (Europe/London) decimal hour
      isNight: false,
      sunElevationDeg: 45,
      weather: {
        type: 'sunny', // 'sunny' | 'cloudy' | 'rain' | 'snow' | 'fog' | 'storm'
        cloudCover: 0.1, // 0..1
        precipitation: 0, // 0..1 intensity
        fog: 0, // 0..1
        windSpeedKmh: 10,
        windDirectionDeg: 270, // direction wind blows FROM, meteorological
        lightning: false,
      },
    },
  };
  /** Click-on-the-map input: points, lines, polygons, circles (js/core/sketch.js). */
  ctx.sketch = createSketch(ctx);
  window.app = ctx; // handy for debugging in the browser console

  const failed = [];
  for (const [i, entry] of FEATURES.entries()) {
    const { id, path } = entry;
    ui.status(`Loading ${id}…`);
    ui.loading.feature(featureLabel(entry), i, FEATURES.length);
    try {
      const mod = await import(path);
      const feature = mod.default;
      if (!feature || typeof feature.init !== 'function') throw new Error('module has no default { init }');
      await feature.init(ctx);
      ui.loading.loaded(entry);
    } catch (err) {
      failed.push(id);
      ui.loading.failedOne(entry, err);
      console.error(`[feature:${id}] failed to initialise`, err);
    }
  }
  ui.loading.finish();

  if (failed.length) {
    ui.status(`Ready (some features failed: ${failed.join(', ')})`);
    ui.toast(`Some features failed to load: ${failed.join(', ')}. See the browser console.`, { kind: 'warn', timeout: 6000 });
  } else {
    ui.status('Ready.');
  }
  render.request();
  ctx.ready = true;
  events.emit('app:ready', ctx);
  console.info('[app] ready');
}

main().catch((err) => {
  console.error('[app] fatal', err);
  const s = document.querySelector('.status');
  if (s) s.textContent = `Failed to start: ${err.message}`;
});
