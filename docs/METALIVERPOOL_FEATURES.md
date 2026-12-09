# Porting MetaLiverpool features to the Cesium viewer

Branch: `metaliverpool-improvements`

This plan covers which features of the Unreal-based MetaLiverpool project to bring into this CesiumJS viewer, and how. Every feature has to stay usable on low-end machines. Anything that costs frame rate can be switched off and is tied to the Low / Medium / High quality presets. See [ARCHITECTURE.md](ARCHITECTURE.md) for the code structure and the feature-author rules.

## 1. What MetaLiverpool has (survey of the four repos)

| Repo | What it is | What it tells us |
|---|---|---|
| `metaliverpool-frontend-nextjs` | The Pixel Streaming front end for the Unreal app | The full Unreal command set. Time of day (dawn, midday, dusk, night, or live), weather (sunny, cloudy, rain, snow, fog, or live), traffic simulation, camera modes (free, top-down, mobile), building bookmarks with info popups and Matterport 360 tours, data layers (pins, bars, heatmap, polygons) with a timeline, spawnable assets, digital-twin interiors (DIF floors and sensors), a chatbot, and a stats panel. |
| `city-data-framework` | FastAPI + MongoDB data API | Live weather from Open-Meteo (keyless, with CORS), air-quality sensors, LSOA polygons and deprivation (IMD) data, postcode lookup (postcodes.io), solar exposure, crime, and footfall. Static files are in `data/`: `AirQuality.csv`, `lsoa/*.geojson` (EPSG:27700) and `LSOA Data.csv`. |
| `metaliverpool-dashboard` | Next.js analytics dashboard | Live buses, trains, aircraft and vessels, live traffic congestion, vessel density, SUMO simulation, solar, and LSOA anomaly alerts. Also colour scales for congestion, vessel types and status. These all need the MetaLiverpool backends. |
| `metaliverpool-homepage` | Marketing site | Branding: `#25232d`, `#635bff`, `#0fe580` and `#f4f3ff`; Inter and Space Grotesk fonts; the Liver bird logo. Screenshots confirm traffic simulation, crime heatmaps and bars, LSOA choropleths, air-quality sensors and a timeline. |

Nothing in the repos controls water, birds or lighting quality directly. They live inside the Unreal project. We implement them natively in Cesium, as requested.

## 2. Features to implement

Cost: ● low, ●● medium, ●●● high. The defaults columns show whether each feature was on for the Low / Medium / High presets when it was planned. Since December 2026, presets only set quality and every feature is switched on or off by the user (see docs/ARCHITECTURE.md). Everything starts off except the North Liverpool tiles, live time and live weather.

| # | Feature | Unreal equivalent | Cesium approach | Cost | Low / Med / High |
|---|---|---|---|---|---|
| 0 | **Modular app and UI rebuild** | Front-end menu | ES-module features, a branded collapsible side panel, settings persisted in localStorage, an info panel, legends and toasts. Fixes the old performance-mode bug (`tileset` was undefined) and the GeoJSON Select/Deselect buttons, which were wired to the tileset buttons. | – | – |
| 1 | **Quality presets and performance** | (Unreal had none) | GPU auto-detect on first visit, Low / Medium / High presets, resolution scale, FXAA, MSAA, FPS cap, FPS and memory HUD, tile SSE and cache budget, on-demand rendering (idle costs about 0%), and adaptive resolution when the FPS drops | – | auto |
| 2 | **Better lighting / time of day** | `change-time-of-day` (dawn, midday, dusk, night, live hour) | Real sun position from the Cesium clock (Europe/London), an hour slider and presets, a "Live" mode, a dynamic atmosphere, globe and tile lighting, an IBL/exposure tweak at night, a moon and stars at night. Optional shadows, HDR, bloom, ambient occlusion and colour grading. | ● to ●●● | ●/●●/●●● |
| 3 | **Weather** | `change-weather` (sunny, cloudy, rain, snow, fog, live) | Live weather from Open-Meteo (the same source city-data-framework uses), presets, post-process rain and snow shaders (no particles, so cheap), fog density, a cloud layer (`CloudCollection`), lightning flashes, and an overcast tint that feeds the lighting. A weather card shows the current conditions. | ● to ●● | off/on/on |
| 4 | **Better water** | Unreal water | Animated water material (normal-mapped waves, sun specular, sky reflection) on the Mersey, the docks and inland water. Geometry is pre-processed from OSM into `data/water.geojson`. Water level and tide offset, wave strength driven by the wind, and a cheap static-colour fallback. | ●● | simple/animated/animated |
| 5 | **Bird animations** | (wildlife) | Flocks of gulls doing boids-lite flocking over the waterfront and parks. Wing-flap sprite animation in one `BillboardCollection`. The count is adjustable, they roost at night and in heavy rain, and updates are throttled when they are far away. | ●● | off/on/on |
| 6 | **Traffic simulation** | `set-simulation traffic`, `play-pause-traffic`, scrubber | Vehicles animated along major roads (motorway, trunk, primary, secondary) pre-extracted from `Roads_(Lines)` into `data/roads_major.geojson`. One `PointPrimitiveCollection` or instanced boxes, density by hour of day, headlights at night, play/pause and speed controls. Colours follow the dashboard's vehicle palette. | ●● | off/off/on |
| 7 | **Places, bookmarks and navigation** | `change-location`, `set-camera-view`, building info popups, Matterport tours, postcode search | The eight MetaLiverpool landmarks with fly-to, the info text from `buildingInfo.ts` and Matterport links. Free, top-down and orbit camera modes, postcode search (postcodes.io) and place search (OSM data), help panel with controls, shareable camera links (URL hash), screenshot button. | ● | on |
| 8 | **City data layers** | `load-dataset` pins, bars, heatmap and polygon; timeline | LSOA deprivation (IMD 2019) as a choropleth with an optional 3D extrusion. Data comes from city-data-framework `data/lsoa`, reprojected to WGS84 in `data/lsoa_imd.geojson`. Air-quality sensors (live readings through `/proxy/airquality`) as coloured columns with a date/time slider. A connector for the MetaLiverpool data API (`/index/` dataset browser, pins and polygons), used when `META_LIVERPOOL_API_URL` is set. | ● to ●● | on |
| 9 | **Live transport** | Dashboard travel and vessel pages | Buses, trains, aircraft and vessels from the MetaLiverpool transport and marine APIs through the server proxy, polled every 5 to 30 s with dead-reckoning between updates. Congestion-coloured road segments. Hidden unless the APIs are configured in `.env`. | ●● | on (if configured) |
| 10 | **OSM layers** (existing) | – | Kept, with point clustering, cheap point markers, an info panel and a cost warning on the 43 MB roads layer | ● to ●●● | – |

### Added in a second round

| # | Feature | Source | Cesium approach | Cost |
|---|---|---|---|---|
| 11 | **Bus and rail overlays** | Dashboard travel page (route and rail geometry) | Rail lines from OSM `resources/` and bus routes from Overpass, pre-built into `data/transit_*.geojson`. Drawn as batched GroundPolylinePrimitives with tunnels dashed; stations and stops with labels. Uses the MetaLiverpool API rail geometry when configured. | ● to ●● |
| 12 | **Solar rooftop analysis** | Dashboard /solar (124 homes in L8) | Data converted from the dashboard repo. Shortlist, forecast (live Open-Meteo sunlight) and alert modes, roof markers and kWh columns, tariff and payback controls. | ● |
| 13 | **Measurement tools** | (new) | Distance, area, vertical and point tools using `scene.pickPosition`. OSGB36 grid references. Takes the mouse with `ctx.tool`. | 0 when idle |
| 14 | **Flood scenarios** | (new, builds on water) | A full-screen depth-reconstruction overlay tints ground below the flood level. A 25 m ground grid baked from the tiles drives a flood-fill from the Mersey and the stats. Tide, surge and UKCP18 presets. | ●● |

### Added in a third round

| # | Feature | Cesium approach | Cost |
|---|---|---|---|
| 15 | **Ultra quality preset** | A fourth preset; settings without an `ultra` value fall back to `high`. Tile SSE 2 with a 4 GB cache and sibling loading, MSAA 8, 4096 shadows, HDR with PBR Neutral tone mapping, custom ambient occlusion (Cesium's built-in AO plus bloom renders black in 1.134), haze, colour grade, grain, per-pixel sky, maximum model counts. | ●●● |
| 16 | **Relit photogrammetry and lit windows** | The tiles are `KHR_materials_unlit`, so realism comes from the shared tileset `CustomShader` (`ctx.tileShader`): sun and sky relighting from normals, wet and snowy surfaces, cloud shadows, and procedural windows on facades only (floor grid aligned to each facade, per-window colour and schedule, distance fade, shopfronts at street level). | ● to ●●● |
| 17 | **Ocean water** | A camera-following tessellated grid displaced by 16 wind-driven waves near the camera, clipped to a shoreline mask, blending into normal-mapped water further out. Sun glitter, whitecaps, quay foam, rain ripples, night light streaks and optional screen-space waterfront reflections. | ●●● |
| 18 | **Trees** (Medium and up) | `tools/build-trees.mjs` reads every tile into a 2.5 m height map, detects canopy (raised, rough, not an OSM building), merges OSM trees and rows, fills larger canopy gaps, drops trees in water and writes about 145,000 positions plus a canopy mask. The nine tree models (plane, lime, sycamore, cherry, birch, spruce, Scots pine, two oaks) are generated by `tools/build-tree-models.mjs`: branching skeletons inside species crown shapes, bark tubes and photographic leafy-twig cards (ambientCG CC0, `tools/build-tree-textures.py`); the shader tells leaf cards from bark by `_SWAY` > 1 and dissolves cards seen edge-on. Models are instanced per species and per 250 m block (1 km super-blocks far away) with three LODs. The scanned trees are hidden through a `ctx.tileShader` vertex part that presses the canopy flat onto the ground inside the mask (or cuts it out). Each block model gets its own `basePath`, because Cesium caches an in-memory GLB's buffers by `basePath`. | ●● |
| 19 | **3D traffic** | Fixed pools of CC0 vehicle models handed between simulated vehicles near the camera, with sprites for far ones. Per-vehicle paint, key-coloured light parts that glow at night. | ●● to ●●● |
| 20 | **Street life** | Instanced street lamps loaded in 250 m cells with night glow and light pools, scheduled ferries and ships with wakes, moored boats and animated pedestrians (CC0 models). | ● to ●●● |
| 21 | **Top-right search** | Restores the toolbar magnifier: local postcodes, landmarks and OSM places first, then Cesium ion geocoding for anywhere. | 0 |

### Easter egg

| # | Feature | Cesium approach | Cost |
|---|---|---|---|
| 22 | **Web-slinging** (Konami code) | `js/features/webswing.js` only listens for the code; the game in `js/features/webswing/` loads on first use. Physics runs in ECEF metres at 120 Hz: a soft position-based rope constraint (a little stretch), a yank that shortens the web when it catches, ground avoidance that keeps the bottom of the arc above the street, a small swing assist, and a release fling with a bonus for letting go on the upswing. The in-game menu (Esc) sets these through presets and sliders; `js/features/webswing/tuning.js` maps them onto the tuning table, and the default Arcade preset is the original tuning. These follow published swing-design notes (Insomniac's GDC talks on Marvel's Spider-Man, Jamie Fristrom on Spider-Man 2 and Energy Hook). The web anchor is the depth-buffer point under the reticle (`scene.pickPosition`, read in `postRender` while the camera still matches that frame's depth), so it lands exactly where you aim. Collision casts `scene.pickFromRay` against the 3D tiles only, with every other primitive hidden during the casts: one motion ray, one ground ray near the ground, and a long probe every 0.18 s. The arms are a three.js viewmodel on a transparent canvas over Cesium's, matched to Cesium's field of view and sun. The web is drawn by Cesium (glow polylines, splat decals on the wall, sparks) so buildings hide it, and the first metres near the hand are drawn by three.js so they have real perspective thickness. The sound is all Web Audio synthesis. | ●● while active, 0 otherwise |

## 3. Not ported, and why

| Unreal / front-end feature | Reason |
|---|---|
| Spawnable assets (police car, yacht, cones, ...), with gizmos | Needs an editing UI. CC0 models of police cars, ambulances and boats now ship with traffic and street life (#19, #20), so this is a possible follow-up. |
| DIF / St George's Hall interiors, scans and Gaussian splats | Interior scans aren't in this repo's data. Matterport 360 tours are linked from the landmark cards instead. Cesium 1.134 can show 3D Tiles Gaussian splats if the scans are exported to that format. |
| Chatbot / metahuman | Needs an LLM API key and a server-side agent. Out of scope for a static viewer. |
| Crowd and wind simulation | Disabled ("TBI") in the Unreal front end itself |
| Footfall and crime datasets | They exist only in MongoDB behind the city-data API. The generic city-data connector (#8) loads them when the API is configured. |

## 4. Implementation plan

**Status:** all items in section 2 are implemented on this branch (see the README for the user-facing summary).

Each feature is a separate module in `js/features/`, so they can be built in parallel without conflicts. `js/core` is shared and frozen while the features are built.

1. Core refactor: `main.js`, settings, UI, render, events, server proxy and `/cesium/`. **Done first, by hand.**
2. Feature modules, built in parallel, one owner per file: performance, lighting, weather, water, birds, traffic, navigation, datasets, live.
3. Data preparation scripts in `tools/` write small files to `data/`. `resources/` is git-ignored, so derived data must live in `data/`.
4. Integration pass: headless smoke test of every feature on every preset, check that each feature is idle when off, and update the README.

## 5. Known issues

- **HDR and draped layers.** HDR combined with draped layers (transit, city data, live congestion) turns the whole view black (seen in SwiftShader). HDR is on only in Ultra, and it pauses itself, with a note in the panel, while a draped layer is shown.
- **Software rendering.** Headless smoke tests (SwiftShader) never load the photogrammetry at full textured detail, so fine placement (vehicles on roads, boats against quays, lamp arms over roads) has to be checked in a real browser with a GPU.
- **Post-process order.** The weather stage is re-added when conditions change, so fog can apply before or after the flood tint.
- **Measure heights.** The Liver Building measures about 90 m against the official 98 m. The photogrammetry doesn't fully capture the Liver Bird tips.

## 6. Performance budget

- **Low preset target:** a steady 30 fps on integrated graphics with one tileset loaded. Only cheap features are on: static water colour, no shadows, AO, bloom, birds or traffic, a 0.75 resolution scale, a 30 fps cap and coarser tiles.
- **Idle cost:** with nothing animating, the scene only renders when the camera moves.
- Every feature has to be switchable independently of the presets.
