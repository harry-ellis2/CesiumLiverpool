// Building models: swap a scanned building for a detailed 3D model.
//
// data/models.json lists the models (js/features/models/geom.js checks it).
// Each one has a "Scanned tiles | Model" switch. Model: the GLB is fetched
// (with a progress %), placed on the globe, and once it is ready the scanned
// building under it is cut away above street level (js/features/models/cut.js,
// a ctx.tileShader part), so the scanned pavement stays right up to the walls.
// Scanned: the model, its ground fill and the cut are removed and the tiles are
// exactly as before. Switching the feature off is the same as Scanned for all.
//
// Lighting (js/features/models/shade.js): "Match the scan" (default) draws the
// model unlit with the scan's baked daylight and the tiles' time-of-day tint;
// "Scene sun" uses Cesium's PBR lighting. Both cast shadows when the app's
// shadows are on and add a floodlight at night.
//
// Settings: models.enabled (off by default), models.scanned (comma-separated
// ids the user put back to the scan; every other model shows when enabled),
// models.lighting ('scan' | 'sun').
// Web-slinging treats the shown models as solid (root.solidInFirstPerson):
// webs stick to them and you collide with and land on them, in either lighting.
// Nothing is fetched or drawn while off, apart from data/models.json (4 KB),
// fetched the first time the section is opened.
//
// For scripts and tests: ctx.models.state(), .ready(id), .flyTo(id),
// .setMode(id, 'model' | 'scan').

import { modelMatrix, placement, validateManifest } from './models/geom.js';
import { createCut } from './models/cut.js';
import { createShading, LIGHTING } from './models/shade.js';

const ID = 'models';
const MANIFEST_URL = 'data/models.json';

const STYLE = `
.md-card { border: 1px solid var(--bg-3); border-radius: 6px; padding: 8px; margin: 2px 0 6px; }
.md-head { display: flex; align-items: baseline; gap: 6px; margin-bottom: 6px; }
.md-name { font-weight: 600; flex: 1 1 auto; }
.md-state { color: var(--muted); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.md-seg { display: flex; border: 1px solid var(--bg-3); border-radius: 6px; overflow: hidden; margin-bottom: 6px; }
.md-seg button { flex: 1 1 50%; padding: 5px 4px; font: inherit; font-size: 12px; color: var(--muted); background: transparent; border: 0; cursor: pointer; }
.md-seg button + button { border-left: 1px solid var(--bg-3); }
.md-seg button[aria-pressed="true"] { color: var(--text); background: rgba(99, 91, 255, 0.32); }
.md-seg button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.md-bar { height: 3px; border-radius: 2px; background: var(--bg-3); margin: -2px 0 6px; overflow: hidden; }
.md-bar > i { display: block; height: 100%; width: 0; background: var(--accent); transition: width 0.2s ease; }
.md-row { display: flex; gap: 6px; align-items: center; }
.md-row .btn { width: auto; }
.md-credit { color: var(--muted); font-size: 11px; line-height: 1.35; margin-top: 6px; }
`;


export default {
  id: ID,
  title: 'Building models',

  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env, commands } = ctx;
    const { el } = ui;

    settings.define('models.enabled', false);
    settings.define('models.scanned', ''); // ids shown as the scan
    settings.define('models.lighting', 'scan'); // 'scan' (match the photogrammetry) | 'sun' (Cesium PBR)

    if (!document.getElementById('md-style')) document.head.append(el('style', { id: 'md-style', text: STYLE }));

    const sec = ui.section(ID, 'Building models', { icon: '🏤', group: 'explore', order: 11 });
    sec.toggle('Show building models', 'models.enabled', {
      cost: 'medium',
      hint: 'Swap scanned buildings for detailed 3D models (each about 25 MB to download)',
    });
    sec.note('Detailed models of single buildings. Switch each one between the scanned tiles and the model to compare.');
    const list = el('div', { class: 'md-list' });
    sec.body.append(list);
    sec.select('Model lighting', 'models.lighting', LIGHTING, {
      hint: 'Match the scan: lit like the photogrammetry (its baked daylight, tinted with the time of day). Scene sun: Cesium lighting, for shadow and time-of-day studies.',
    });

    const cut = createCut(ctx);
    const items = new Map(); // id -> item
    let manifest = null; // Promise<models[]>
    let on = false;
    let root = null; // PrimitiveCollection while on
    let offTime = null; // env:time listener while on
    let offSync = null; // preRender listener while on

    // ---- settings helpers ----
    const scannedSet = () => new Set(String(settings.get('models.scanned') || '').split(',').filter(Boolean));
    const wantModel = (id) => on && !scannedSet().has(id);
    function setMode(id, mode) {
      const s = scannedSet();
      if (mode === 'scan') s.add(id);
      else s.delete(id);
      settings.set('models.scanned', [...s].join(','));
      if (mode === 'model' && !settings.get('models.enabled')) settings.set('models.enabled', true);
    }
    // Other features' settings: read only once they exist.
    let appReady = !!ctx.ready;
    const other = (key, fallback) => (appReady ? (settings.get(key) ?? fallback) : fallback);
    const shadowMode = () => (other('lighting.shadows', false) ? Cesium.ShadowMode.ENABLED : Cesium.ShadowMode.DISABLED);

    // ---- manifest and panel ----
    function loadManifest() {
      manifest ??= fetch(MANIFEST_URL)
        .then((r) => {
          if (!r.ok) throw new Error(`${MANIFEST_URL}: HTTP ${r.status}`);
          return r.json();
        })
        .then((json) => {
          const { models, errors } = validateManifest(json);
          for (const e of errors) console.warn(`[${ID}] ${e}`);
          for (const def of models) items.set(def.id, makeItem(def));
          if (!models.length) list.append(el('div', { class: 'note', text: 'No building models are listed in data/models.json.' }));
          return models;
        })
        .catch((err) => {
          console.error(`[${ID}] could not load ${MANIFEST_URL}`, err);
          list.append(el('div', { class: 'note', text: 'The list of building models could not be loaded.' }));
          manifest = null;
          return [];
        });
      return manifest;
    }

    function makeItem(def) {
      const place = placement(def);
      const it = { def, place, model: null, fill: null, gen: 0, phase: 'scan', progress: 0, bytes: null, abort: null };
      const state = el('span', { class: 'md-state' });
      const segScan = el('button', { type: 'button', text: 'Scanned tiles', title: 'Show the photogrammetry as scanned', onclick: () => setMode(def.id, 'scan') });
      const segModel = el('button', { type: 'button', text: 'Model', title: 'Show the 3D model instead of the scan', onclick: () => setMode(def.id, 'model') });
      const bar = el('div', { class: 'md-bar', hidden: true }, el('i'));
      const card = el(
        'div',
        { class: 'md-card', 'data-model': def.id },
        el('div', { class: 'md-head' }, el('span', { class: 'md-name', text: def.name }), state),
        el('div', { class: 'md-seg', role: 'group', 'aria-label': `${def.name}: scanned tiles or model` }, segScan, segModel),
        bar,
        el('div', { class: 'md-row' }, el('button', { class: 'btn small', type: 'button', text: 'Fly to', title: `Fly to the ${def.name}`, onclick: () => flyTo(def.id) })),
        def.credit ? el('div', { class: 'md-credit', text: def.credit }) : null,
      );
      list.append(card);
      it.ui = { state, segScan, segModel, bar };
      return it;
    }

    function paint(it) {
      const { state, segScan, segModel, bar } = it.ui;
      const model = wantModel(it.def.id);
      segScan.setAttribute('aria-pressed', String(!model));
      segModel.setAttribute('aria-pressed', String(model));
      const text =
        it.phase === 'fetch' ? `Loading ${Math.round(it.progress * 100)}%`
        : it.phase === 'prepare' ? 'Preparing…'
        : it.phase === 'error' ? 'Could not load'
        : it.phase === 'model' ? 'Model'
        : on ? 'Scanned' : 'Off';
      state.textContent = text;
      const busy = it.phase === 'fetch' || it.phase === 'prepare';
      bar.hidden = !busy;
      bar.firstChild.style.width = `${Math.round((it.phase === 'prepare' ? 1 : it.progress) * 100)}%`;
    }
    const paintAll = () => items.forEach(paint);

    // ---- loading ----
    async function fetchBytes(url, onProgress, signal) {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      const total = Number(res.headers.get('Content-Length')) || 0;
      if (!res.body || !total) return new Uint8Array(await res.arrayBuffer());
      const out = new Uint8Array(total);
      const reader = res.body.getReader();
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.length > total) throw new Error(`${url}: longer than its Content-Length`);
        out.set(value, got);
        got += value.length;
        onProgress(got / total);
      }
      return got === total ? out : out.subarray(0, got);
    }

    const modelReady = (model) =>
      new Promise((resolve, reject) => {
        if (model.ready) return resolve();
        model.readyEvent.addEventListener(() => resolve());
        model.errorEvent.addEventListener((err) => reject(err));
      });

    // Warm floodlighting at night (the real building is lit from below), so the
    // model reads against the darkened tiles instead of going black.
    let flood = 0;
    const shading = createShading(ctx);
    const lightingMode = () => (settings.get('models.lighting') === 'sun' ? 'sun' : 'scan');
    function updateFlood() {
      const elev = env.sunElevationDeg;
      // 0 by day, up to 0.3 once the sun is well down (softer than daylight, brighter than the dark city)
      const night = Number.isFinite(elev) ? Math.min(1, Math.max(0, (-elev - 1) / 7)) : env.isNight ? 1 : 0;
      const v = 0.3 * night;
      if (v === flood) return;
      flood = v;
      shading.setFlood(v);
      render.request();
    }

    async function showModel(it) {
      if (it.model || it.phase === 'fetch' || it.phase === 'prepare') return;
      const my = ++it.gen;
      const { def } = it;
      it.phase = 'fetch';
      it.progress = 0;
      paint(it);
      render.setAnimating(`${ID}:${def.id}`, true); // model loading advances on rendered frames
      try {
        if (!it.bytes) {
          it.abort = new AbortController();
          let last = 0;
          const bytes = await fetchBytes(
            def.glb,
            (p) => {
              it.progress = p;
              if (p - last > 0.01 || p === 1) {
                last = p;
                paint(it);
              }
            },
            it.abort.signal,
          );
          it.abort = null;
          if (my !== it.gen) return;
          it.bytes = bytes; // kept while the feature is on, so switching back is quick
        }
        it.phase = 'prepare';
        paint(it);
        const model = await Cesium.Model.fromGltfAsync({
          gltf: it.bytes,
          basePath: new URL(def.glb, location.href).href,
          modelMatrix: Cesium.Matrix4.fromArray(modelMatrix(def)),
          upAxis: Cesium.Axis.Y,
          forwardAxis: Cesium.Axis.X,
          shadows: shadowMode(),
          customShader: shading.shaderFor(def, lightingMode()),
          id: { modelId: def.id },
        });
        if (my !== it.gen || !root) {
          model.destroy();
          return;
        }
        applyUnderground(model);
        root.add(model);
        it.model = model;
        await modelReady(model);
        if (my !== it.gen) return;
        it.fill = makeFill(it);
        if (it.fill) root.add(it.fill);
        applyUnderground(model, it.fill);
        it.phase = 'model';
        syncCut();
      } catch (err) {
        if (my !== it.gen || err?.name === 'AbortError') return;
        console.error(`[${ID}] ${def.name} failed`, err);
        ui.toast(`Could not load the ${def.name} model.`, { kind: 'error' });
        dropModel(it);
        it.phase = 'error';
      } finally {
        if (my === it.gen) {
          render.setAnimating(`${ID}:${def.id}`, false);
          paint(it);
          render.request();
        }
      }
    }

    function dropModel(it) {
      it.gen++;
      it.abort?.abort();
      it.abort = null;
      render.setAnimating(`${ID}:${it.def.id}`, false);
      if (it.model && root && !root.isDestroyed()) root.remove(it.model);
      else it.model?.destroy();
      if (it.fill && root && !root.isDestroyed()) root.remove(it.fill);
      else it.fill?.destroy?.();
      it.model = null;
      it.fill = null;
      shading.release(it.def.id);
      it.phase = 'scan';
      it.progress = 0;
    }

    // Seen from the street the model's base sits on the scanned pavement. If the
    // scan's walls stood outside the model's, the gap would show the globe far
    // below; a dark paving slab 15 cm under the street fills it (and is hidden
    // by the scanned ground everywhere else).
    function makeFill(it) {
      const { def, place } = it;
      const h = def.ground - 0.15;
      try {
        return new Cesium.Primitive({
          geometryInstances: new Cesium.GeometryInstance({
            geometry: new Cesium.PolygonGeometry({
              polygonHierarchy: new Cesium.PolygonHierarchy(place.cutLonLat.map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, h))),
              height: h,
              vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT,
            }),
            attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.fromCssColorString('#5d5a55')) },
          }),
          appearance: new Cesium.PerInstanceColorAppearance({ translucent: false, closed: false }),
          shadows: Cesium.ShadowMode.RECEIVE_ONLY,
          asynchronous: false,
          allowPicking: false,
        });
      } catch (err) {
        console.warn(`[${ID}] no ground fill for ${def.name}`, err);
        return null;
      }
    }

    function syncCut() {
      const list = [...items.values()].filter((it) => it.phase === 'model' && it.model).map((it) => ({ ...it.def, cutLonLat: it.place.cutLonLat }));
      cut.set(list);
      render.request();
    }

    // ---- underground x-ray: the model fades with the tiles ----
    let underground = false;
    function applyUnderground(model, fill) {
      if (!model) return;
      const fade = underground ? other('underground.fade', 0.3) : 1;
      model.color = fade < 1 ? Cesium.Color.WHITE.withAlpha(fade) : undefined;
      model.colorBlendMode = Cesium.ColorBlendMode.HIGHLIGHT;
      if (fill) fill.show = !underground;
    }
    function setUnderground() {
      underground = !!other('underground.enabled', false);
      for (const it of items.values()) applyUnderground(it.model, it.fill);
      render.request();
    }
    settings.onChange('underground.enabled', setUnderground);
    settings.onChange('underground.fade', setUnderground);

    // ---- apply ----
    async function apply() {
      const enabled = !!settings.get('models.enabled');
      if (enabled && !on) {
        on = true;
        root = scene.primitives.add(new Cesium.PrimitiveCollection({ destroyPrimitives: true }));
        // Solid in web-slinging mode: its rays hit the models (the scan under them is cut away). ARCHITECTURE rule 4.
        root.solidInFirstPerson = true;
        offTime = events.on('env:time', updateFlood);
        // "Match the scan" follows the tiles' time-of-day tint
        offSync = scene.preRender.addEventListener(() => shading.syncTiles());
        updateFlood();
        setUnderground();
      } else if (!enabled && on) {
        on = false;
        for (const it of items.values()) {
          dropModel(it);
          it.bytes = null;
        }
        cut.clear();
        offTime?.();
        offTime = null;
        offSync?.();
        offSync = null;
        scene.primitives.remove(root); // destroys the models
        root = null;
        paintAll();
        render.request();
        return;
      }
      if (!on) return paintAll();
      await loadManifest();
      if (!on) return;
      for (const it of items.values()) {
        if (wantModel(it.def.id)) showModel(it);
        else if (it.model || it.phase !== 'scan') dropModel(it);
      }
      syncCut();
      paintAll();
    }
    settings.onChange('models.enabled', apply);
    settings.onChange('models.scanned', apply);
    settings.onChange('models.lighting', () => {
      for (const it of items.values()) if (it.model) it.model.customShader = shading.shaderFor(it.def, lightingMode());
      render.request();
    });
    settings.onChange('lighting.shadows', () => {
      const mode = shadowMode();
      for (const it of items.values()) if (it.model) it.model.shadows = mode;
      render.request();
    });
    // The list shows as soon as the section is opened, without switching on.
    sec.root.addEventListener('toggle', () => sec.root.open && loadManifest().then(paintAll));
    if (sec.root.open) loadManifest().then(paintAll);

    // ---- fly to ----
    async function flyTo(id) {
      await loadManifest();
      const it = items.get(id);
      if (!it) return;
      const { def } = it;
      const v = def.view || {};
      const centre = Cesium.Cartesian3.fromDegrees(def.lon, def.lat, def.ground + 30);
      scene.camera.flyToBoundingSphere(new Cesium.BoundingSphere(centre, 60), {
        offset: new Cesium.HeadingPitchRange(Cesium.Math.toRadians(v.heading ?? 0), Cesium.Math.toRadians(v.pitch ?? -20), v.range ?? 250),
        duration: 2,
      });
    }

    // ---- clicks: the model's card ----
    events.on('pick', (picked) => {
      if (!on || !picked) return;
      const id = picked.id?.modelId ?? [...items.values()].find((it) => it.model && picked.primitive === it.model)?.def.id;
      const it = id && items.get(id);
      if (!it?.model) return;
      const { def } = it;
      ui.showInfo({
        title: def.name,
        html:
          `<p>${ui.escape(def.description || '')}</p>` +
          `<p class="note">You are looking at the 3D model. Open <b>Building models</b> to switch back to the scanned tiles.</p>` +
          (def.credit ? `<p class="note">${ui.escape(def.credit)}</p>` : ''),
      });
    });

    events.on('app:ready', () => {
      appReady = true;
      setUnderground();
      for (const it of items.values()) if (it.model) it.model.shadows = shadowMode();
    });

    // ---- palette ----
    commands.add({
      id: 'models.swap',
      title: 'Building models: swap scan and model',
      icon: '🏤',
      keywords: 'royal liver building model scanned tiles photogrammetry compare',
      run: async () => {
        await loadManifest();
        const ids = [...items.keys()];
        if (!ids.length) return;
        const showingModel = on && ids.some((id) => wantModel(id));
        if (showingModel) settings.set('models.scanned', ids.join(','));
        else setMode(ids[0], 'model');
      },
    });

    // ---- for scripts and tests ----
    ctx.models = {
      state: () =>
        [...items.values()].map((it) => ({
          id: it.def.id,
          phase: it.phase,
          progress: it.progress,
          want: wantModel(it.def.id),
          model: !!it.model,
          cut: cut.active,
        })),
      /** Resolves once a model has finished loading (true) or failed / was switched off (false). */
      async ready(id) {
        await loadManifest();
        const it = items.get(id);
        for (let i = 0; it && i < 1200; i++) {
          if (it.phase === 'model') return true;
          if (it.phase === 'error' || !wantModel(id)) return false;
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      },
      flyTo,
      setMode,
      manifest: () => loadManifest(),
    };

    if (settings.get('models.enabled')) apply();
  },
};
