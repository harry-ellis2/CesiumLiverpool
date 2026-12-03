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

    settings.define('example.enabled', false, { presets: { low: false, medium: true, high: true } });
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
   - Anything that costs frame rate needs a setting and a toggle, with a `cost` badge (`low`, `medium` or `high`) and preset values (`low`, `medium`, `high`).
   - When a feature is off it must cost nothing. Destroy or hide its primitives, remove its `preRender` listeners and post-process stages, and call `render.setAnimating(id, false)`.
   - Prefer `PointPrimitiveCollection`, `BillboardCollection` and `Primitive` with instancing over thousands of `Entity` objects. Update positions in place.
   - The scene uses **request render mode**. Static changes call `render.request()`. Per-frame animation calls `render.setAnimating(id, true)` only while it is visible.
2. **Fault isolation.** `init` runs inside try/catch. Don't throw for missing optional data. Show a toast or a note in the section and carry on.
3. **No cross-feature imports.** Communicate through `ctx.env`, `ctx.events` and settings.
4. **No secrets in the browser.** Call keyed or CORS-less APIs through `/proxy/<name>/...` (see `server.js` `PROXIES`). `GET /config.json` says which proxies are configured.

### `ctx`

| key | what |
|---|---|
| `Cesium`, `viewer`, `scene` | Cesium global, the Viewer, `viewer.scene` |
| `settings` | `define(key, default, {presets})`, `get`, `set`, `onChange(key, fn)`, `applyPreset(p)` |
| `ui` | `section(id, title, {icon, order, open})` returns `.toggle/.slider/.select/.button/.buttons/.note/.heading/.body`. Also `status`, `toast`, `showInfo({title, html})`, `hideInfo`, `legend(id, {title, items})`, `removeLegend`, `escape`, `propertiesTable`, `el` |
| `events` | `on(name, fn)` returns an unsubscribe function; `emit(name, ...args)` |
| `render` | `request()`, `setAnimating(id, bool)` |
| `tilesets` | array of loaded Liverpool `Cesium3DTileset`s; also see the `tileset:added` and `tileset:removed` events |
| `env` | shared environment state (below) |
| `tool` | exclusive mouse tool: `claim(id, onRelease)`, `release(id)`, `active`. While a tool is active the global click does not emit `pick`. Event `tool:changed`. |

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
| 50 | Traffic |
| 55 | City data (datasets) |
| 56 | Solar |
| 58 | Live transport |
| 59 | Public transport network (transit) |
| 60 | Map layers (OSM) |
| 90 | Performance and quality (advanced) |
| 95 | Help |

### Global events

`tileset:added`, `tileset:removed`, `pick` (fired with `picked` and `screenPosition` on every left click), `app:ready` (also sets `ctx.ready = true`), `info:hidden` (info card closed), `tool:changed`, `env:time`, `env:weather`, `weather:lightning`.

`render.isAnimating(id)` and `render.animatingIds()` report which features are forcing continuous rendering. Use them in tests to check that a feature is idle when it's switched off.

## Testing

```
node tools/smoke.mjs --tiles --fly "-2.995,53.395,900,0,-25" --wait 15 --shot tools/.smoke.png \
  --query "?preset=high&set=water.enabled:true" --eval "app.tilesets.length"
```

This starts the server on a free port if needed and drives headless Chrome (SwiftShader) over the DevTools protocol. It prints console output and exceptions, runs the `--eval` expressions, saves a screenshot and exits non-zero on errors. `?preset=` and `?set=key:value,...` override settings for that page load.
