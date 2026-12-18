// Liverpool 3D tilesets (Skyline photogrammetry export), terrain toggle and
// tileset streaming-quality settings.
//
// Loaded tilesets are pushed to ctx.tilesets and announced with
// events 'tileset:added' / 'tileset:removed', so other features (lighting,
// water calibration...) can configure them.

const TILESET_DEFS = [
  { id: 'ne', name: 'North Liverpool', url: 'tiles/NE_Liverpool/tileset.json', on: true }, // the only area loaded by default
  { id: 'se', name: 'South Liverpool', url: 'tiles/SE_Liverpool/tileset.json' },
  { id: 'nw', name: 'North Wirral', url: 'tiles/NW_Liverpool/tileset.json' },
  { id: 'sw', name: 'South Wirral', url: 'tiles/SW_Liverpool/tileset.json' },
];

export default {
  id: 'tilesets',
  title: '3D City',

  async init(ctx) {
    const { Cesium, viewer, settings, ui, events, render } = ctx;

    // ---- settings ----
    for (const d of TILESET_DEFS) settings.define(`tiles.${d.id}`, !!d.on, { resetBefore: 3 });
    settings.define('terrain.enabled', false);
    // Screen-space error: higher = coarser tiles, fewer downloads, faster.
    settings.define('tiles.sse', 16, { presets: { low: 32, medium: 16, high: 8, ultra: 2 } });
    // GPU memory budget for tiles in MB.
    settings.define('tiles.cacheMB', 512, { presets: { low: 256, medium: 512, high: 1024, ultra: 4096 } });
    // Skip intermediate LODs: loads faster and uses less memory, at the cost of some popping.
    settings.define('tiles.skipLod', false, { presets: { low: true, medium: false, high: false, ultra: false } });
    // Foveated loading: prioritise tiles at the centre of the screen (Ultra loads the edges at full detail too).
    settings.define('tiles.foveated', true, { presets: { low: true, medium: true, high: true, ultra: false } });
    // Load sibling tiles too, so detail is already there when the camera turns.
    settings.define('tiles.loadSiblings', false, { presets: { low: false, medium: false, high: false, ultra: true } });
    // Lower detail towards the horizon (Ultra keeps full detail into the distance).
    settings.define('tiles.dynamicSse', true, { presets: { low: true, medium: true, high: true, ultra: false } });
    settings.define('tiles.loadWhileMoving', true, { presets: { low: false, medium: true, high: true } });

    const loaded = new Map(); // id -> tileset
    const loading = new Set(); // ids with a fromUrl() in flight

    function applyQuality(tileset) {
      tileset.maximumScreenSpaceError = settings.get('tiles.sse');
      tileset.cacheBytes = settings.get('tiles.cacheMB') * 1024 * 1024;
      tileset.maximumCacheOverflowBytes = tileset.cacheBytes / 2;
      tileset.skipLevelOfDetail = settings.get('tiles.skipLod');
      tileset.baseScreenSpaceError = 1024;
      tileset.skipScreenSpaceErrorFactor = 16;
      tileset.skipLevels = 1;
      tileset.immediatelyLoadDesiredLevelOfDetail = false;
      tileset.loadSiblings = !!settings.get('tiles.loadSiblings');
      tileset.foveatedScreenSpaceError = settings.get('tiles.foveated');
      tileset.cullRequestsWhileMoving = !settings.get('tiles.loadWhileMoving');
      tileset.dynamicScreenSpaceError = !!settings.get('tiles.dynamicSse');
      tileset.preferLeaves = false;
    }
    for (const key of ['tiles.sse', 'tiles.cacheMB', 'tiles.skipLod', 'tiles.foveated', 'tiles.loadWhileMoving', 'tiles.loadSiblings', 'tiles.dynamicSse']) {
      settings.onChange(key, () => {
        for (const ts of loaded.values()) applyQuality(ts);
        render.request();
      });
    }

    // ---- UI ----
    const sec = ui.section('city', '3D City', { group: 'explore', icon: '🏙️', open: true, order: 10 });
    sec.note('Photogrammetry tiles of Liverpool and the Wirral. Load only the areas you need.');

    const rows = new Map();
    for (const d of TILESET_DEFS) {
      const { row, input } = sec.toggle(d.name, `tiles.${d.id}`, { cost: 'medium' });
      const spinner = ui.el('span', { class: 'spinner', style: 'display:none' });
      row.append(spinner);
      rows.set(d.id, { input, spinner });
    }
    sec.buttons([
      { label: 'Load all', onClick: () => TILESET_DEFS.forEach((d) => settings.set(`tiles.${d.id}`, true)) },
      { label: 'Unload all', onClick: () => TILESET_DEFS.forEach((d) => settings.set(`tiles.${d.id}`, false)) },
    ]);
    sec.toggle('3D terrain (outside the city model)', 'terrain.enabled', {
      cost: 'low',
      hint: 'Cesium World Terrain. Leave off when viewing the 3D tiles so they are not clipped by terrain.',
    });

    const perf = ui.section('performance', 'Performance & Quality', { group: 'system', icon: '⚙️', order: 90 });
    perf.heading('3D tile streaming');
    perf.slider('Tile detail (screen-space error)', 'tiles.sse', {
      min: 2,
      max: 64,
      step: 1,
      format: (v) => `${v}px`,
      hint: 'Lower = sharper but slower. 16 is Cesium’s default.',
    });
    perf.slider('Tile memory budget', 'tiles.cacheMB', { min: 128, max: 8192, step: 128, unit: 'MB' });
    perf.toggle('Skip levels of detail (faster loading)', 'tiles.skipLod');
    perf.toggle('Load tiles while camera moves', 'tiles.loadWhileMoving', { cost: 'low' });
    perf.toggle('Prioritise the screen centre (foveated)', 'tiles.foveated', { hint: 'Load the middle of the view first; off = full detail to the edges straight away' });
    perf.toggle('Preload neighbouring tiles', 'tiles.loadSiblings', { cost: 'medium', hint: 'Also load the tiles next to the visible ones, so turning the camera shows detail at once' });
    perf.toggle('Less detail towards the horizon', 'tiles.dynamicSse', { hint: 'Coarser tiles far away (Cesium dynamic screen-space error). Off = full detail into the distance, many more tiles.' });

    // ---- loading ----
    async function setTileset(def, on) {
      const r = rows.get(def.id);
      if (on && !loaded.has(def.id)) {
        // "Load all / Unload all / Load all" while a load is in flight must not
        // start a second load (the first would leak, un-removable).
        if (loading.has(def.id)) return;
        loading.add(def.id);
        r.spinner.style.display = 'inline-block';
        r.input.disabled = true;
        ui.status(`Loading ${def.name}…`);
        try {
          const ts = await Cesium.Cesium3DTileset.fromUrl(def.url, { showCreditsOnScreen: false });
          if (!settings.get(`tiles.${def.id}`)) {
            ts.destroy(); // unticked while loading
            return;
          }
          applyQuality(ts);
          viewer.scene.primitives.add(ts);
          loaded.set(def.id, ts);
          ctx.tilesets.push(ts);
          events.emit('tileset:added', ts, def);
          ui.status(`Loaded ${def.name}`);
        } catch (err) {
          console.error('Error loading 3D tileset', def.url, err);
          ui.status(`Failed to load ${def.name}`);
          ui.toast(`Could not load ${def.name}. Is the tiles folder available to the server?`, { kind: 'error' });
          settings.set(`tiles.${def.id}`, false);
        } finally {
          loading.delete(def.id);
          r.spinner.style.display = 'none';
          r.input.disabled = false;
        }
      } else if (!on && loaded.has(def.id)) {
        const ts = loaded.get(def.id);
        loaded.delete(def.id);
        ctx.tilesets.splice(ctx.tilesets.indexOf(ts), 1);
        events.emit('tileset:removed', ts, def);
        viewer.scene.primitives.remove(ts); // also destroys it
        ui.status(`Unloaded ${def.name}`);
      }
      render.request();
    }
    for (const d of TILESET_DEFS) {
      settings.onChange(`tiles.${d.id}`, (v) => setTileset(d, v));
      if (settings.get(`tiles.${d.id}`)) setTileset(d, true); // restore last session
    }

    // ---- terrain ----
    let worldTerrain = null;
    async function setTerrain(on) {
      if (on) {
        try {
          worldTerrain ??= await Cesium.createWorldTerrainAsync();
          if (settings.get('terrain.enabled')) viewer.terrainProvider = worldTerrain;
        } catch (err) {
          console.error('World terrain failed', err);
          ui.toast('Could not load Cesium World Terrain', { kind: 'error' });
          settings.set('terrain.enabled', false);
        }
      } else {
        viewer.terrainProvider = new Cesium.EllipsoidTerrainProvider();
      }
      render.request();
    }
    settings.onChange('terrain.enabled', setTerrain);
    if (settings.get('terrain.enabled')) setTerrain(true);

    // ---- picking: show 3D tile feature properties, if any ----
    events.on('pick', (picked) => {
      if (!(picked instanceof Cesium.Cesium3DTileFeature)) return;
      const props = {};
      for (const name of picked.getPropertyIds()) props[name] = picked.getProperty(name);
      if (Object.keys(props).length) ui.showInfo({ title: 'Building', html: ui.propertiesTable(props) });
    });
  },
};
