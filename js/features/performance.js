// Quality presets and performance tools.
//
// - "Quality" section (top of the panel): the Low / Medium / High preset picker
//   and the detected GPU.
// - "Performance & Quality" section (shared with tilesets.js, which adds the
//   3D-tile options): resolution scale, browser-recommended resolution, FXAA,
//   MSAA, max FPS, globe detail and cache, an FPS / stats HUD, adaptive
//   resolution and "reset all settings".
// - WebGL context loss: tells the user what happened and suggests Low.
//
// The FPS measurement (scene.preRender/postRender listeners plus a 500 ms
// timer) only exists while the HUD or adaptive resolution is on, and never
// requests renders itself, so an idle on-demand scene stays idle.

const TICK_MS = 500; // HUD refresh / adaptive-resolution evaluation period
const GAP_MS = 1000; // a longer gap between frames is a pause (idle), not a slow frame

// Adaptive resolution tuning.
const LOW_FPS = 24; // step down when below this...
const LOW_HOLD_MS = 3000; // ...for this long
const RECOVER_FPS = 50; // step back up when above this (or 90% of the FPS cap)...
const RECOVER_HOLD_MS = 5000; // ...for this long
const MAX_RECOVER_HOLD_MS = 60000;
const STEP = 0.1;
const MIN_SCALE = 0.5;
// The reduced resolution only applies while the scene renders continuously
// (camera moving, something animating). After this long without that, a still
// view goes back to full resolution: redrawing it now and then costs nothing.
// It drops again as soon as the camera moves.
const IDLE_RESTORE_MS = 1000;

const SOFTWARE_GPU = /swiftshader|llvmpipe|software|basic render/i;

export default {
  id: 'performance',
  title: 'Performance & Quality',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, events, render } = ctx;
    const camera = viewer.camera;

    // ---- settings ----
    settings.define('perf.resolutionScale', 1, { presets: { low: 1, medium: 1, high: 1, ultra: 1 } });
    // Render at CSS pixels instead of device pixels (big saving on high-DPI screens).
    settings.define('perf.browserResolution', true, { presets: { low: true, medium: true, high: false, ultra: false } });
    settings.define('perf.fxaa', true, { presets: { low: true, medium: true, high: true, ultra: true } });
    // Ultra asks for 8x; the applier clamps to what the GPU supports (often 4x).
    settings.define('perf.msaa', 1, { presets: { low: 1, medium: 1, high: 4, ultra: 8 } });
    // Globe imagery detail: higher screen-space error = coarser, fewer tiles.
    settings.define('perf.globeSse', 2, { presets: { low: 4, medium: 2, high: 1.5, ultra: 1 } });
    settings.define('perf.globeCache', 100, { presets: { low: 50, medium: 100, high: 200, ultra: 1000 } });
    // Preload neighbouring globe tiles (smoother panning over the map, more downloads).
    // Off in every preset: the extra imagery requests starve the 3D city tiles
    // of download slots (with it on, Ultra stayed at coarse tiles in testing).
    settings.define('perf.globePreload', false, { presets: { low: false, medium: false, high: false, ultra: false } });
    settings.define('perf.hud', false);
    settings.define('perf.adaptiveRes', true, { presets: { low: true, medium: true, high: false, ultra: false } });

    // ---- applying settings to Cesium ----
    // Adaptive resolution lowers this cap; Infinity means "use the user's scale".
    let adaptiveScale = Infinity;

    function applyResolution() {
      viewer.resolutionScale = Math.min(settings.get('perf.resolutionScale'), adaptiveScale);
      render.request();
    }

    const msaaMax = scene.msaaSupported ? Cesium.ContextLimits?.maximumSamples || 4 : 1;
    const appliers = {
      'perf.resolutionScale': () => {
        // A deliberate choice by the user resets any adaptive reduction.
        adaptiveScale = Infinity;
        resetAdaptive();
        applyResolution();
      },
      'perf.browserResolution': (v) => (viewer.useBrowserRecommendedResolution = !!v),
      'perf.fxaa': (v) => (scene.postProcessStages.fxaa.enabled = !!v),
      'perf.msaa': (v) => (scene.msaaSamples = Math.max(1, Math.min(Number(v) || 1, msaaMax))),
      'perf.globeSse': (v) => (scene.globe.maximumScreenSpaceError = Number(v)),
      'perf.globeCache': (v) => (scene.globe.tileCacheSize = Number(v)),
      'perf.globePreload': (v) => (scene.globe.preloadSiblings = !!v),
    };
    for (const [key, apply] of Object.entries(appliers)) {
      settings.onChange(key, (v) => {
        apply(v);
        render.request();
      });
    }

    // ---- adaptive resolution / HUD state (declared before the first apply) ----
    let lowMs = 0;
    let highMs = 0;
    let idleMs = 0;
    let lastStepUp = -Infinity;
    let recoverHoldMs = RECOVER_HOLD_MS;
    let adaptiveToastShown = false;

    function resetAdaptive() {
      lowMs = 0;
      highMs = 0;
      recoverHoldMs = RECOVER_HOLD_MS;
    }

    for (const [key, apply] of Object.entries(appliers)) apply(settings.get(key));
    // Ancestors make zooming out smooth (siblings: perf.globePreload).
    scene.globe.preloadAncestors = true;

    // ---- "Quality" section ----
    const gpu = detectGpu(scene);
    const q = ui.section('quality', 'Quality', { group: 'explore', icon: '🎚️', order: 5, open: true });
    const { select: presetSelect } = q.select('Quality preset', 'quality.preset', [
      { value: 'low', label: 'Low (laptops, integrated GPU)' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High (gaming GPU)' },
      { value: 'ultra', label: 'Ultra (everything maxed, high-end GPU)' },
    ]);
    // The select's own handler has already stored quality.preset; applyPreset
    // sets it again to the same value, which is a no-op, so there is no loop.
    // Listening to the element (not the setting) means presets are only
    // re-applied when the user picks one here.
    presetSelect.addEventListener('change', () => {
      settings.applyPreset(presetSelect.value);
      ui.toast(`Applied the ${presetSelect.value} quality preset`, { kind: 'success' });
    });
    q.note(
      'Presets only change graphics quality (resolution, detail, effects, how many cars, birds or people) to suit your graphics card; ' +
        'they never switch features on or off, and you can still fine-tune any option afterwards. ' +
        'Badges show what an option costs in frame rate: ' +
        '<span class="cost cost-low">●</span> low, <span class="cost cost-medium">●●</span> medium, <span class="cost cost-high">●●●</span> high.',
      { html: true },
    );
    const gpuNote = q.note(`GPU: ${gpu.short}`);
    gpuNote.title = gpu.full;
    if (SOFTWARE_GPU.test(gpu.full)) {
      q.note('Software rendering detected: enable hardware acceleration in your browser settings (see the README) for a much faster viewer.');
    }

    // ---- "Performance & Quality" section ----
    const perf = ui.section('performance', 'Performance & Quality', { group: 'system', icon: '⚙️', order: 90 });
    perf.heading('Rendering');
    perf.slider('Resolution scale', 'perf.resolutionScale', {
      min: 0.5,
      max: 1.5,
      step: 0.05,
      format: (v) => `${Math.round(v * 100)}%`,
      cost: 'high',
      hint: 'Fraction of the screen resolution to render at. 75% is much faster and still looks fine on most screens.',
    });
    perf.toggle('Use browser recommended resolution', 'perf.browserResolution', {
      hint: `Render at CSS pixels and ignore the display's pixel ratio (${window.devicePixelRatio || 1}×). Much faster on high-DPI screens; turn off for the sharpest image.`,
    });
    perf.toggle('FXAA anti-aliasing', 'perf.fxaa', { cost: 'low', hint: 'Cheap post-process edge smoothing' });
    if (scene.msaaSupported) {
      const opts = [{ value: 1, label: 'Off' }];
      for (const n of [2, 4, 8]) if (n <= msaaMax) opts.push({ value: n, label: `${n}×` });
      numberSelect(perf, 'MSAA anti-aliasing', 'perf.msaa', opts, {
        cost: 'high',
        hint: 'Multisample anti-aliasing: smooth edges, but expensive on integrated graphics',
      });
    }
    numberSelect(
      perf,
      'Max frame rate',
      'render.maxFps',
      [
        { value: 30, label: '30 fps' },
        { value: 45, label: '45 fps' },
        { value: 60, label: '60 fps' },
        { value: 0, label: 'Uncapped' },
      ],
      { hint: 'A lower cap keeps laptops cooler and quieter while animating' },
    );

    perf.heading('Globe (map imagery)');
    perf.slider('Globe detail (screen-space error)', 'perf.globeSse', {
      min: 1,
      max: 8,
      step: 0.5,
      format: (v) => `${v}px`,
      hint: 'Lower = sharper map imagery but more tiles to download and draw. 2 is Cesium’s default.',
    });
    perf.slider('Globe tile cache', 'perf.globeCache', { min: 25, max: 1000, step: 25, unit: 'tiles' });
    perf.toggle('Preload neighbouring map tiles', 'perf.globePreload', { cost: 'low', hint: 'Smoother panning over the map, but the extra downloads slow down loading of the 3D city' });

    perf.heading('Monitoring');
    perf.toggle('Show FPS / stats overlay', 'perf.hud', { hint: 'Frame rate, frame time, resolution and tile loading' });
    perf.toggle('Adaptive resolution', 'perf.adaptiveRes', {
      hint: 'Lower the resolution automatically while the frame rate stays below 24 fps, and restore it when there is headroom',
    });
    // Added once every feature has contributed its options, so it sits at the bottom.
    events.on('app:ready', () => {
      perf.button('Reset all settings', () => {
        if (confirm('Reset every setting to its default and reload the page?')) settings.reset();
      }, { hint: 'Forget all saved choices (quality preset, layers, options) and reload' });
    });

    // ---- frame measurement (only while the HUD or adaptive resolution needs it) ----
    let frames = 0; // frames rendered this tick
    let intervals = 0; // frame-to-frame intervals shorter than GAP_MS
    let busyMs = 0; // sum of those intervals
    let worstMs = 0;
    let cpuMs = 0; // time spent inside scene.render for rendered frames
    let lastFrame = 0;
    let preRenderAt = 0;
    let lastTick = 0;
    let cameraMoving = false;

    const onPreRender = () => {
      preRenderAt = performance.now();
    };
    const onPostRender = () => {
      const now = performance.now();
      cpuMs += now - preRenderAt;
      const dt = now - lastFrame;
      lastFrame = now;
      frames++;
      if (dt < GAP_MS) {
        intervals++;
        busyMs += dt;
        if (dt > worstMs) worstMs = dt;
      }
    };
    const onMoveStart = () => {
      cameraMoving = true;
      // back to the motion resolution straight away (it was lifted while still)
      if (settings.get('perf.adaptiveRes') && adaptiveScale !== Infinity) applyResolution();
    };
    const onMoveEnd = () => (cameraMoving = false);

    let unsubscribers = [];
    let timer = null;

    function updateMeasuring() {
      const need = !!(settings.get('perf.hud') || settings.get('perf.adaptiveRes'));
      if (need === (timer !== null)) return;
      if (need) {
        unsubscribers = [
          scene.preRender.addEventListener(onPreRender),
          scene.postRender.addEventListener(onPostRender),
          camera.moveStart.addEventListener(onMoveStart),
          camera.moveEnd.addEventListener(onMoveEnd),
        ];
        frames = intervals = busyMs = worstMs = cpuMs = 0;
        lastTick = performance.now();
        timer = setInterval(tick, TICK_MS);
      } else {
        for (const off of unsubscribers) off();
        unsubscribers = [];
        clearInterval(timer);
        timer = null;
        cameraMoving = false;
      }
    }

    function tick() {
      const now = performance.now();
      const windowMs = now - lastTick;
      lastTick = now;
      const fps = busyMs > 0 ? (intervals * 1000) / busyMs : 0;
      // "Continuously rendering": animating features switched request-render
      // mode off, or the user is moving the camera (which redraws every frame).
      // Sparse on-demand redraws (a tile arriving) say nothing about the GPU.
      const continuous = (!scene.requestRenderMode || cameraMoving) && busyMs > windowMs * 0.6;

      if (settings.get('perf.adaptiveRes')) adapt(continuous, fps, windowMs, now);
      if (hudEl) updateHud(continuous, fps, windowMs);

      frames = intervals = busyMs = worstMs = cpuMs = 0;
    }

    // ---- adaptive resolution ----
    function adapt(continuous, fps, windowMs, now) {
      const userScale = settings.get('perf.resolutionScale');
      if (!continuous) {
        lowMs = highMs = 0;
        idleMs += windowMs;
        if (idleMs >= IDLE_RESTORE_MS && viewer.resolutionScale < userScale) {
          viewer.resolutionScale = userScale;
          render.request();
        }
        return;
      }
      idleMs = 0;
      if (viewer.resolutionScale !== Math.min(userScale, adaptiveScale)) applyResolution();
      const cap = settings.get('render.maxFps');
      // With an FPS cap of 30 or 45 we can never reach 50, so recover at 90% of the cap.
      const recoverFps = cap > 0 ? Math.min(RECOVER_FPS, cap * 0.9) : RECOVER_FPS;
      if (fps < LOW_FPS) {
        lowMs += windowMs;
        highMs = 0;
      } else if (fps > recoverFps) {
        highMs += windowMs;
        lowMs = 0;
      } else {
        lowMs = highMs = 0;
      }

      const current = viewer.resolutionScale;
      if (lowMs >= LOW_HOLD_MS && current > MIN_SCALE + 1e-6) {
        // Dropping again soon after stepping up means the step up was too
        // much; wait longer before the next attempt to avoid see-sawing.
        recoverHoldMs = now - lastStepUp < 15000 ? Math.min(recoverHoldMs * 2, MAX_RECOVER_HOLD_MS) : RECOVER_HOLD_MS;
        adaptiveScale = Math.max(MIN_SCALE, Math.round((current - STEP) * 100) / 100);
        lowMs = 0;
        applyResolution();
        if (!adaptiveToastShown) {
          adaptiveToastShown = true;
          ui.toast('Low frame rate: lowering the resolution automatically. Turn off “Adaptive resolution” in Performance & Quality to stop this.', {
            kind: 'warn',
            timeout: 7000,
          });
        }
      } else if (highMs >= recoverHoldMs && adaptiveScale < userScale) {
        adaptiveScale = Math.round((adaptiveScale + STEP) * 100) / 100;
        if (adaptiveScale >= userScale) adaptiveScale = Infinity;
        lastStepUp = now;
        highMs = 0;
        applyResolution();
      }
    }

    settings.onChange('perf.adaptiveRes', (on) => {
      if (!on && adaptiveScale !== Infinity) {
        adaptiveScale = Infinity;
        applyResolution();
      }
      resetAdaptive();
      updateMeasuring();
    });

    // ---- HUD ----
    let hudEl = null;

    function setHud(on) {
      if (on && !hudEl) {
        hudEl = ui.el('div', { class: 'hud perf-hud', style: 'white-space:pre', text: 'measuring…' });
        (document.getElementById('app-ui') || document.body).append(hudEl);
      } else if (!on && hudEl) {
        hudEl.remove();
        hudEl = null;
      }
      updateMeasuring();
    }

    function updateHud(continuous, fps, windowMs) {
      let line1;
      if (frames === 0) {
        line1 = scene.requestRenderMode ? 'idle (on-demand)' : 'no frames';
      } else if (!continuous && scene.requestRenderMode) {
        line1 = `on-demand · ${((frames * 1000) / windowMs).toFixed(1)} redraws/s`;
      } else {
        line1 = `${fps.toFixed(0)} fps · ${(1000 / fps).toFixed(1)} ms/frame (worst ${worstMs.toFixed(0)})`;
      }
      if (frames > 0) line1 += ` · cpu ${(cpuMs / frames).toFixed(1)} ms`;

      const capped = adaptiveScale !== Infinity ? ' (adaptive)' : '';
      const line2 = `res ${Math.round(viewer.resolutionScale * 100)}%${capped} · ${scene.drawingBufferWidth}×${scene.drawingBufferHeight}px`;

      let pending = 0;
      let bytes = 0;
      for (const ts of ctx.tilesets) {
        const s = ts._statistics; // private, but the only source of per-tileset request counts
        if (s) pending += s.numberOfPendingRequests + s.numberOfTilesProcessing;
        bytes += ts.totalMemoryUsageInBytes || 0;
      }
      let line3 = `tilesets ${ctx.tilesets.length} · ${pending} pending · ${Math.round(bytes / 1048576)} MB`;
      if (!scene.globe.tilesLoaded) line3 += ' · globe loading';

      hudEl.textContent = `${line1}\n${line2}\n${line3}`;
    }

    settings.onChange('perf.hud', setHud);
    setHud(settings.get('perf.hud'));
    updateMeasuring();

    // ---- WebGL context loss ----
    // Cesium cannot rebuild its GPU resources, so the only recovery is a reload.
    scene.canvas.addEventListener('webglcontextlost', () => {
      console.warn('[performance] WebGL context lost');
      ui.status('Graphics context lost. Reload the page; choose the Low preset if it happens again.');
      ui.toast('The graphics card stopped rendering (WebGL context lost), usually because it ran out of memory. Reload the page, and pick the Low quality preset if it happens again.', {
        kind: 'error',
        timeout: 15000,
      });
    });

    // ---- helpers ----

    /**
     * A select bound to a numeric setting. ui.select stores option values as
     * strings, which would turn e.g. render.maxFps into "30".
     */
    function numberSelect(sec, label, key, options, { cost, hint } = {}) {
      const select = ui.el(
        'select',
        { title: hint },
        options.map((o) => ui.el('option', { value: String(o.value), text: o.label })),
      );
      const sync = (v) => {
        // Values set from the URL may not be in the list; show them anyway.
        if (![...select.options].some((o) => o.value === String(v))) {
          select.append(ui.el('option', { value: String(v), text: String(v) }));
        }
        select.value = String(v);
      };
      sync(settings.get(key));
      select.addEventListener('change', () => settings.set(key, Number(select.value)));
      settings.onChange(key, sync);
      const badge = cost
        ? ui.el('span', {
            class: `cost cost-${cost}`,
            title: `Performance impact: ${cost[0].toUpperCase()}${cost.slice(1)} cost`,
            text: cost === 'high' ? '●●●' : cost === 'medium' ? '●●' : '●',
          })
        : null;
      sec.body.append(ui.el('div', { class: 'row' }, ui.el('label', { class: 'select' }, ui.el('span', { class: 'label', text: label }), select), badge));
      return select;
    }
  },
};

/** The GPU's renderer string, from Cesium's own context (no extra WebGL context if possible). */
function detectGpu(scene) {
  let full = 'unknown';
  try {
    let gl = scene.context?._gl;
    let tmp = null;
    if (!gl) {
      tmp = document.createElement('canvas');
      gl = tmp.getContext('webgl2') || tmp.getContext('webgl');
    }
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      full = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || 'unknown');
      if (tmp) gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    /* some browsers block the query; not important */
  }
  // "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)" -> "Intel, Intel(R) UHD Graphics 620, D3D11"
  const short = full
    .replace(/^ANGLE \((.*)\)$/, '$1')
    .replace(/\s*(Direct3D\d*|vs_\d_\d|ps_\d_\d|\(0x[0-9a-f]+\))/gi, '')
    .trim();
  return { full, short: short || full };
}
