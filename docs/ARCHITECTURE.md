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
js/core/terrain.js    5 m city surface model (ctx.terrain); no Cesium, so workers and Node can use it
js/core/charts.js     SVG charts (ctx.charts)
js/core/sketch.js     click-on-the-map input: points, lines, polygons, circles (ctx.sketch)
js/core/commands.js   actions for the command palette and keyboard shortcuts (ctx.commands)
js/features/*.js      one file per feature (default export { id, title, async init(ctx) })
js/features/<id>/     a feature's helper modules and workers, loaded by that feature only
tests/                unit tests for the pure modules (npm test)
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

Then add it to `FEATURES` in `js/features/index.js`: `{ id: 'example', path: './features/example.js', sections: [s('example', 'Example', '✨', 'system', 50)] }`. The `sections` metadata must match every `ui.section(...)` call the feature makes (id, title, icon, group, order; `system` and 100 if left out), because the panel shows those sections greyed out before the modules load. A feature with no section gives `sections: []` and a `title` (shown in the loading bar). A feature that only adds rows to another feature's section (tilesets in performance's) doesn't list it. `tests/loading.test.mjs` checks all of this.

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
3. **No cross-feature imports.** Communicate through `ctx.env`, `ctx.events` and settings. Two exceptions are allowed:
   - `js/features/citydata/` is a shared helper library, not a feature: fetching with retries (`net.js`), markers and draped areas (`map.js`), panel pieces (`panel.js`), and the pure view geometry (`view.js`: the visible part of the canvas, ground hits, the view's footprint, lon/lat boxes; `nearby/geo.js` re-exports it). `map.js` `viewBox(ctx, maxRadius)` centres on the middle of the visible map (the side panel left out), picking the 3D tiles, then the globe, then the ellipsoid; its box is the visible ground footprint within `maxRadius`, and it also returns `range` (camera to that middle point). Only crime uses `viewBox`. Crime, food, counts, heritage, tides and nearby use it, so a change there affects all six.
   - Tours imports photo mode's helpers (`tours/editor.js` and `tours/record.js` use `../photo/controls.js`, `frame.js` and `framing.js`). Changing those files can break tour recording and the path editor.
4. **Markers vs. ambient life in first person.** The web-slinging mode (Konami code, `js/features/webswing/`) hides every `BillboardCollection`, `LabelCollection` and `PointPrimitiveCollection`, plus all data sources and entities, just before each frame, because map pins and labels would float in the player's face. A collection that is part of the world rather than a marker (birds, traffic sprites, lamp glows) sets `collection.keepInFirstPerson = true` to stay visible. Web mode also hides everything except the 3D tilesets while it casts collision rays, so nothing else is solid, unless a primitive sets `primitive.solidInFirstPerson = true`: it stays visible to the rays, and its Models are made double-sided for the casts. Building models sets it on its collection, so a shown model is solid (webs stick to it, you collide with it and land on it). Web anchors come from the rendered depth (`scene.pickPosition`), so they land on anything drawn. Driving uses the 5 m surface model (`ctx.terrain`), baked from the scan, so its walls are the scanned building's, which match a model's footprint to within a cell.
5. **Tileset styles.** Only the underground x-ray sets `tileset.style` (a translucent `Cesium3DTileStyle`). It saves each tileset's old style and puts it back when switched off. A future feature that styles tilesets has to coordinate with it, or the two will overwrite each other; prefer a `ctx.tileShader` part.
6. **Borrowing the user's settings.** The settings store saves every `set()` to localStorage, so a feature that changes someone else's settings for a while (tours, the planner's shadow check, Present in saved views, the Sky show's Night time button) also keeps the original values under its own localStorage key and puts them back on the next `app:ready` if the page was closed before it could. Copy `js/features/tours/light.js`.
7. **A mode that takes the whole keyboard** (driving, web-slinging) sets `ctx.keyboardOwner = '<id>'` while active (and drive also exposes `ctx.drive.active`). The palette's shortcuts stay quiet while it is set, and also while `ctx.tool.active` or a sketch is running.
8. **No secrets in the browser.** Call keyed or CORS-less APIs through `/proxy/<name>/...` (see `server.js` `PROXIES`). `GET /config.json` says which proxies are configured.

### `ctx`

| key | what |
|---|---|
| `Cesium`, `viewer`, `scene` | Cesium global, the Viewer, `viewer.scene` |
| `settings` | `define(key, default, {presets, resetBefore, off})`, `get`, `set`, `onChange(key, fn)`, `applyPreset(p)` |
| `ui` | `section(id, title, {icon, order, open, group})` returns `.toggle/.slider/.select/.button/.buttons/.note/.heading/.body` and `.reveal()` (open it and scroll to it). `group` is one of `explore, tools, environment, life, travel, data, play, system` (headings in the panel; `system` if left out). Also `window(id, {title, width, position, onClose})` for a draggable floating window (`position`: `left`, `right`, `bottom`, `centre`; windows opened at the same place are stepped down and across), `sections()` (every section with its switches, used by the palette and saved views), `status`, `toast`, `showInfo({title, html})`, `hideInfo`, `legend(id, {title, items})`, `removeLegend`, `escape`, `propertiesTable`, `el`. `loading` is the startup progress bar and the greyed placeholder sections (start, step, feature, loaded, failedOne, finish); only `js/main.js` calls it. The **Filter features** box at the top of the panel hides rows that don't match. |
| `events` | `on(name, fn)` returns an unsubscribe function; `emit(name, ...args)` |
| `render` | `request()`, `setAnimating(id, bool)` |
| `tilesets` | array of loaded Liverpool `Cesium3DTileset`s; also see the `tileset:added` and `tileset:removed` events |
| `env` | shared environment state (below) |
| `tool` | exclusive mouse tool: `claim(id, onRelease)`, `release(id)`, `active`. While a tool is active the global click does not emit `pick`. Event `tool:changed`. |
| `tileShader` | shared photogrammetry `CustomShader` (below) |
| `terrain` | `const t = await ctx.terrain.load()`: the 5 m city surface model from `data/surface.*`. `t.ground/above/surface/kind(lon, lat)`, `t.frame.toLocal/toLonLat`, `groundXY/aboveXY/surfaceXY/kindXY(x, y)` on the local plane, `t.odn(h)` (ellipsoid height to above sea level, roughly), `t.buffers()` to post to a worker, where `createTerrain(data)` rebuilds it. Heights are WGS84 ellipsoid metres, like the tiles; NaN outside the model. Use it for heights in bulk instead of `sampleHeight` or `pickFromRay`. Ground is a 25 m grid; heights of buildings are what the photogrammetry shows, so tall towers read low (West Tower about 126 m against 140 m). |
| `charts` | SVG charts: `line, bars, columns, scatter, stat(s), table, spark, regression`; colours `COLORS`, `sequential(t)`, `diverging(t)`. Use these, not hand-made charts; the house rules are in the header of `js/core/charts.js`. |
| `sketch` | `await ctx.sketch.draw(id, { type: 'point' \| 'line' \| 'polygon' \| 'circle', hint, max })` returns the points or `null` if cancelled. It claims `ctx.tool`, shows a hint bar and a preview. Use it for every click-on-the-map interaction that doesn't need dragging. `cancel(id)`, `active`, `pickAt(windowPosition)`. |
| `commands` | `add({ id, title, icon, hint, keywords, keys, when, run })`, `remove(id)`, `run(id)`. Register a feature's 1-4 main actions; the command palette lists them. `keys` is a single letter or Shift+letter; check the shortcuts list (<kbd>?</kbd>) for clashes first. `isTyping(e)` is exported for key handlers. |
| `keyboardOwner` | id of a mode that has the whole keyboard (`'drive'`), else unset. See rule 7. |
| `drive` | `active` while driving; `start()`, `stop()`, `state()` for tests. Other features read only `active`. |

Most features also put a small API on `ctx.<id>` (`app.<id>` in the browser console) for tests, for example `app.routing.plan(stops)` or `app.skyshow.start('drones')`. These are for tests and the console; features must not call each other's.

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

Parts in use: `trees`, `buildings`, `underground`, `planner` (cleared sites) and `models`. The `models` part (`js/features/models/cut.js`, uniforms `u_md*`) hides the scan under each shown building model: fragments inside the footprint's convex hull grown by `margin` (1.5 m) and more than `cutAbove` (0.6 m) above street level are discarded, so the scanned pavement stays up to the walls. Cesium's clipping polygons aren't used because they would cut the street away too. The models feature also reads the tile shader's tint uniforms (`u_tint`, `u_brightness`, `u_saturation`, `u_dir`, from `ctx.tileShader.current`) every frame while it is on, so its "Match the scan" lighting follows the time of day (`syncTiles` in `js/features/models/shade.js`); renaming them in `lighting.js` silently freezes the models' tint at daylight.

### Additive glow (fireworks)

Points that should add up into light (`ONE, ONE` blending) must not go in the translucent pass: order-independent translucency averages them instead. The fireworks (`js/features/skyshow/fireworks.js`) issue their own `DrawCommand` in `Cesium.Pass.GAUSSIAN_SPLATS`, which runs after everything opaque (tiles, water) and outside OIT, with depth test on and depth writes off; they fall back to `Pass.TRANSLUCENT` if a Cesium version lacks that pass. Copy it for any other additive effect.

### Shared environment state (`ctx.env`)

| field | owner | event |
|---|---|---|
| `hour` (local decimal hour), `isNight`, `sunElevationDeg` | lighting | `env:time` |
| `weather` `{ type, description, cloudCover, precipitation, fog, windSpeedKmh, windDirectionDeg, lightning }` | weather | `env:weather` (also `weather:lightning` on each strike) |

The owner updates the field and then emits the event. Other features read it, for example: birds roost at night and in heavy rain, water waves follow the wind, traffic switches its headlights on at night, and lighting dims when the sky is overcast.

### Section order

Sections are listed by group, then by `order` inside the group. Pick an unused order inside the right group, and copy it into the feature's `sections` in `js/features/index.js` (see "Writing a feature").

| group | order | section (feature) |
|---|---|---|
| explore | 5 | Quality preset (performance) |
| explore | 10 | 3D City (tilesets) |
| explore | 11 | Building models (models) |
| explore | 12 | Underground |
| explore | 13 | Liverpool through time (history) |
| explore | 20 | Places and navigation |
| explore | 21 | Saved views (snapshots) |
| explore | 22 | Tours |
| explore | 23 | Photo mode |
| explore | 24 | Nearby on Wikipedia |
| tools | 25 | Measure |
| tools | 26 | Site analysis |
| tools | 27 | Planner |
| tools | 28 | My data and notes (mydata) |
| environment | 30 | Time and lighting |
| environment | 35 | Weather |
| environment | 37 | Wind flow |
| environment | 40 | Water |
| environment | 42 | Flood |
| environment | 43 | Tides and rivers |
| environment | 45 | Wildlife (birds) |
| environment | 47 | Trees |
| environment | 48 | Sound |
| life | 50 | Traffic |
| life | 52 | Street life (boats, street lamps, pedestrians, furniture) |
| travel | 58 | Live transport |
| travel | 59 | Public transport network (transit) |
| travel | 61 | Route planner |
| travel | 64 | Traffic counts |
| data | 53 | Building explorer |
| data | 54 | Census and neighbourhoods |
| data | 55 | City data (datasets) |
| data | 56 | Solar |
| data | 57 | Heritage and land |
| data | 60 | Map layers (OSM) |
| data | 62 | Street crime |
| data | 63 | Food hygiene |
| play | 70 | Drive |
| play | 71 | Landmark hunt (quiz) |
| play | 72 | Sky show |
| system | 85 | Map display (mapui) |
| system | 90 | Performance and quality (advanced) |
| system | 95 | Help |

The command palette (Ctrl+K) has no section; it lists every section, switch and command.

### Building models (`data/models.json`)

To add a model, put a Y-up GLB (metres, origin at the base) in `assets/models/buildings/` and add an entry to `models` in `data/models.json`: `id` (lower-case, digits, dashes), `name`, `glb` (path from index.html), `lon`/`lat` of the glTF origin, `ground` (its ellipsoid height, like the tiles), `heading` (compass bearing of the glTF +x axis), `scale`, `footprint` (a `[lon, lat]` ring, e.g. the OSM outline), and optionally `margin` (0-20 m, default 1.5), `cutAbove` (0-10 m, default 0.6), `clip` (an explicit cut ring instead of the grown footprint), `credit`, `description`, `view` (`{ heading, pitch, range }` for Fly to), `bakedSun` (`{ azimuth, elevation }` in degrees, the capture-day sun for "Match the scan"; elevation above 0 and at most 90; default `{ azimuth: 145, elevation: 55 }`, fitted to the Pier Head scan's shadows) and `look` (an object overriding any of the "Match the scan" defaults in `LOOK` in `js/features/models/shade.js`: `albedoSat` 0.2, `albedoTint` [0.95, 1.0, 1.04], `albedoGain` 1.3, `roofFloor` 0.22, `sky` 0.1, `sun` 1.75, `sunColor` [1.0, 0.92, 0.7], `baseShade` 0.22; only its being an object is checked). `validateManifest` in `js/features/models/geom.js` drops bad entries with a console warning; `tests/models.test.mjs` checks the shipped file and that its GLBs exist. Check the fit in a real browser with a GPU (headless never shows the scan at full detail).

### Saved views and "Turn off every feature"

`js/features/snapshots/state.js` works out which panel switches are features: every `sec.toggle` that presets don't set, except the 3D City areas and the groups in `NOT_IN_VIEWS`. Beside an `<id>.enabled` switch, the feature's other switches count as its options. **A new feature with a switch that is on by default and no `<id>.enabled` beside it must be added to `OPTIONS` there**, or the clean slate will switch it off. A feature switched by a list with an "off" entry goes in `SELECTS`.

### Global events

`tileset:added`, `tileset:removed`, `pick` (fired with `picked`, `screenPosition` and `{ shift, ctrl }` on every left click, including Shift+click and Ctrl+click; most listeners ignore the third argument), `sketch:start`, `commands:changed`, `app:ready` (also sets `ctx.ready = true`), `info:hidden` (info card closed), `tool:changed`, `env:time`, `env:weather`, `weather:lightning`, `weather:flash` (lightning flash intensity, used by lighting to light the city), `tileshader:changed`.

`render.isAnimating(id)` and `render.animatingIds()` report which features are forcing continuous rendering. Use them in tests to check that a feature is idle when it's switched off.

## Testing

`npm test` runs the unit tests in `tests/` (Node's `node:test`, no packages). Put a feature's maths, parsing and formats in a module with no Cesium or DOM so it can be tested there, and test real answers rather than that functions exist.

```
node tools/smoke.mjs --tiles --fly "-2.995,53.395,900,0,-25" --wait 15 --shot tools/.smoke.png \
  --query "?preset=high&set=water.enabled:true" --eval "app.tilesets.length"
```

This starts the server on a free port if needed and drives headless Chrome (SwiftShader) over the DevTools protocol. It prints console output and exceptions, runs the `--eval` expressions, saves a screenshot and exits non-zero on errors. `?preset=` and `?set=key:value,...` override settings for that page load.

Tips:
- **Software rendering never refines the photogrammetry to full textured detail**, however long you wait. Use smoke tests for errors, idle cost and layout; judge fine placement (models on roads, boats against quays) in a real browser with a GPU.
- Wrap runs in a hard timeout (`timeout 300 node tools/smoke.mjs ...`): a GPU-level failure can freeze headless Chrome indefinitely.
- On a slow network raise `--ready` (seconds to wait for the app, default 60), and point the test at a server with a tile cache: `PORT=8300 TILES_CACHE_DIR=... node server.js`, then `PORT=8300 node tools/smoke.mjs ...`.
