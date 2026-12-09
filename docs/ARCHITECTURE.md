# Architecture and feature-author guide

The viewer is plain ES modules: no build step and no bundler. `server.js` serves the app, the 3D tiles (`/tiles/`), CesiumJS from `node_modules/cesium` (`/cesium/`), and an allow-listed API proxy (`/proxy/<name>/`).

```
index.html            loads Cesium (global `Cesium`), css/app.css, js/main.js
js/main.js            creates the Viewer, builds `ctx`, loads every feature in js/features/index.js
js/core/settings.js   settings store (localStorage + URL overrides + quality presets)
js/core/ui.js         side panel sections, controls bound to settings, info panel, legends, toasts
js/core/render.js     on-demand rendering + "who is animating" registry, FPS cap
js/core/events.js     pub/sub bus
js/core/geo.js        Liverpool constants, fetchJson
js/features/*.js      one file per feature (default export { id, title, async init(ctx) })
data/                 small, tracked, pre-processed data the features use (resources/ is git-ignored)
assets/               images/textures/models used by features
tools/                build scripts for data/, and tools/smoke.mjs (headless test)
```

## Writing a feature

```js
// js/features/example.js
export default {
  id: 'example',
  title: 'Example',
  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, events, render, env } = ctx;

    settings.define('example.enabled', true); // features: no presets
    settings.define('example.count', 100, { presets: { low: 30, medium: 100, high: 300 } }); // quality: presets
    const sec = ui.section('example', 'Example', { icon: '✨', order: 50 });
    sec.toggle('Show example', 'example.enabled', { cost: 'medium', hint: 'What it does' });

    function apply(on) {
      // create or destroy primitives here...
      render.setAnimating('example', on); // only if it changes every frame
      render.request();
    }
    settings.onChange('example.enabled', apply);
    apply(settings.get('example.enabled'));
  },
};
```

### Rules

1. **Performance first.** The viewer must stay usable on weak laptops with integrated graphics.
   - Anything that costs frame rate needs a setting and a toggle, with a `cost` badge (`low`, `medium` or `high`).
   - **Presets are for quality, not features.** Whether a feature is shown is the user's choice: its on/off setting has no preset values. Settings for how well it is drawn (counts, ranges, detail, effects) get preset values (`low`, `medium`, `high`, and optionally `ultra`). Don't let Low switch a feature off by setting a count to 0: give it a small count instead.
   - **Features start off.** A new feature's on/off setting defaults to off. Only the North Liverpool tiles, live time of day and live weather are on for a first visit.
   - A setting that is both a switch and a quality level (`water.quality`: `off` / `simple` / ...) passes `{ off: 'off' }`, so presets change its quality but never switch it on.
   - If an existing setting stops being preset-driven, define it with `{ resetBefore: N }` and bump `STORAGE_VERSION` in `js/core/settings.js` to N, so values that a preset stored earlier are dropped once.
   - **Ultra** is the "everything maxed" preset for high-end GPUs. A setting without an `ultra` value uses its `high` value under Ultra, so only give one when Ultra should go further (more models, longer ranges, extra effects).
   - When a feature is off it must cost nothing. Destroy or hide its primitives, remove its `preRender` listeners and post-process stages, and call `render.setAnimating(id, false)`.
   - Prefer `PointPrimitiveCollection`, `BillboardCollection` and `Primitive` with instancing over thousands of `Entity` objects. Update positions in place.
   - The scene uses **request render mode**. Static changes call `render.request()`. Per-frame animation calls `render.setAnimating(id, true)` only while it is visible.
2. **Fault isolation.** `init` runs inside try/catch. Don't throw for missing optional data. Show a toast or a note in the section and carry on.
3. **No cross-feature imports.** Communicate through `ctx.env`, `ctx.events` and settings.
4. **Markers vs. ambient life in first person.** The web-slinging mode (Konami code, `js/features/webswing/`) hides every `BillboardCollection`, `LabelCollection` and `PointPrimitiveCollection`, plus all data sources and entities, just before each frame, because map pins and labels would float in the player's face. A collection that is part of the world rather than a marker (birds, traffic sprites, lamp glows) sets `collection.keepInFirstPerson = true` to stay visible. Web mode also hides everything except the 3D tilesets while it casts collision rays, so nothing else is solid.
5. **No secrets in the browser.** Call keyed or CORS-less APIs through `/proxy/<name>/...` (see `server.js` `PROXIES`). `GET /config.json` says which proxies are configured.

### `ctx`

| key | what |
|---|---|
| `Cesium`, `viewer`, `scene` | Cesium global, the Viewer, `viewer.scene` |
| `settings` | `define(key, default, {presets, resetBefore, off})`, `get`, `set`, `onChange(key, fn)`, `applyPreset(p)` |
| `ui` | `section(id, title, {icon, order, open})` returns `.toggle/.slider/.select/.button/.buttons/.note/.heading/.body`. Also `status`, `toast`, `showInfo({title, html})`, `hideInfo`, `legend(id, {title, items})`, `removeLegend`, `escape`, `propertiesTable`, `el` |
| `events` | `on(name, fn)` returns an unsubscribe function; `emit(name, ...args)` |
| `render` | `request()`, `setAnimating(id, bool)` |
| `tilesets` | array of loaded Liverpool `Cesium3DTileset`s; also see the `tileset:added` and `tileset:removed` events |
| `env` | shared environment state (below) |
| `tool` | exclusive mouse tool: `claim(id, onRelease)`, `release(id)`, `active`. While a tool is active the global click does not emit `pick`. Event `tool:changed`. |
| `tileShader` | shared photogrammetry `CustomShader` (below) |

### Tileset shader (`ctx.tileShader`)

A tileset has only one `customShader`, and `lighting.js` owns it (time-of-day tint, relighting, lit windows). Other features add pieces to it instead of replacing it:

```js
ctx.tileShader.set('trees', {
  uniforms: { u_strength: { type: Cesium.UniformType.FLOAT, value: 1 } },
  declarations: 'float helper(vec3 p) { ... }', // GLSL before fragmentMain
  glsl: 'if (...) discard;',                   // runs at the start of fragmentMain
  vertexDeclarations: '...', vertexGlsl: '...', // optional; inside vertexMain
});
ctx.tileShader.setUniform('u_strength', 0.5);  // per-frame changes, no rebuild
ctx.tileShader.remove('trees');
```

Lighting rebuilds the shader only when the GLSL or uniform types change, adds a vertex shader only while some part has `vertexGlsl`, and destroys the old shader (freeing its textures) once the tiles have moved to the new one. See the comment in `js/main.js`.

### Shared environment state (`ctx.env`)

| field | owner | event |
|---|---|---|
| `hour` (local decimal hour), `isNight`, `sunElevationDeg` | lighting | `env:time` |
| `weather` `{ type, description, cloudCover, precipitation, fog, windSpeedKmh, windDirectionDeg, lightning }` | weather | `env:weather` (also `weather:lightning` on each strike) |

The owner updates the field and then emits the event. Other features read it, for example: birds roost at night and in heavy rain, water waves follow the wind, traffic switches its headlights on at night, and lighting dims when the sky is overcast.

### Section order

| order | section |
|---|---|
| 5 | Quality preset (performance) |
| 10 | 3D City (tilesets) |
| 20 | Places and navigation |
| 25 | Measure |
| 30 | Time and lighting |
| 35 | Weather |
| 40 | Water |
| 42 | Flood |
| 45 | Wildlife (birds) |
| 47 | Trees |
| 50 | Traffic |
| 52 | Street life (boats, street lamps, pedestrians, furniture) |
| 55 | City data (datasets) |
| 56 | Solar |
| 58 | Live transport |
| 59 | Public transport network (transit) |
| 60 | Map layers (OSM) |
| 90 | Performance and quality (advanced) |
| 95 | Help |

### Global events

`tileset:added`, `tileset:removed`, `pick` (fired with `picked` and `screenPosition` on every left click), `app:ready` (also sets `ctx.ready = true`), `info:hidden` (info card closed), `tool:changed`, `env:time`, `env:weather`, `weather:lightning`, `weather:flash` (lightning flash intensity, used by lighting to light the city), `tileshader:changed`.

`render.isAnimating(id)` and `render.animatingIds()` report which features are forcing continuous rendering. Use them in tests to check that a feature is idle when it's switched off.

## Testing

```
node tools/smoke.mjs --tiles --fly "-2.995,53.395,900,0,-25" --wait 15 --shot tools/.smoke.png \
  --query "?preset=high&set=water.enabled:true" --eval "app.tilesets.length"
```

This starts the server on a free port if needed and drives headless Chrome (SwiftShader) over the DevTools protocol. It prints console output and exceptions, runs the `--eval` expressions, saves a screenshot and exits non-zero on errors. `?preset=` and `?set=key:value,...` override settings for that page load.

Tips:
- **Software rendering never refines the photogrammetry to full textured detail**, however long you wait. Use smoke tests for errors, idle cost and layout; judge fine placement (models on roads, boats against quays) in a real browser with a GPU.
- Wrap runs in a hard timeout (`timeout 300 node tools/smoke.mjs ...`): a GPU-level failure can freeze headless Chrome indefinitely.
- On a slow network raise `--ready` (seconds to wait for the app, default 60), and point the test at a server with a tile cache: `PORT=8300 TILES_CACHE_DIR=... node server.js`, then `PORT=8300 node tools/smoke.mjs ...`.
