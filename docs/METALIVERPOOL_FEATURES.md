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

Cost: ● low, ●● medium, ●●● high. The defaults columns show whether each feature is on for the Low / Medium / High presets.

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

## 3. Not ported, and why

| Unreal / front-end feature | Reason |
|---|---|
| Spawnable assets (police car, yacht, cones, ...), with gizmos | Needs licensed glTF models and an editing UI. A possible follow-up once models are available. |
| DIF / St George's Hall interiors, scans and Gaussian splats | Interior scans aren't in this repo's data. Matterport 360 tours are linked from the landmark cards instead. Cesium 1.134 can show 3D Tiles Gaussian splats if the scans are exported to that format. |
| Chatbot / metahuman | Needs an LLM API key and a server-side agent. Out of scope for a static viewer. |
| Crowd and wind simulation | Disabled ("TBI") in the Unreal front end itself |
| Footfall, crime and solar datasets | They exist only in MongoDB behind the city-data API. The generic city-data connector (#8) loads them when the API is configured. |

## 4. Implementation plan

**Status:** all items in section 2 are implemented on this branch (see the README for the user-facing summary).

Each feature is a separate module in `js/features/`, so they can be built in parallel without conflicts. `js/core` is shared and frozen while the features are built.

1. Core refactor: `main.js`, settings, UI, render, events, server proxy and `/cesium/`. **Done first, by hand.**
2. Feature modules, built in parallel, one owner per file: performance, lighting, weather, water, birds, traffic, navigation, datasets, live.
3. Data preparation scripts in `tools/` write small files to `data/`. `resources/` is git-ignored, so derived data must live in `data/`.
4. Integration pass: headless smoke test of every feature on every preset, check that each feature is idle when off, and update the README.

## 5. Performance budget

- **Low preset target:** a steady 30 fps on integrated graphics with one tileset loaded. Only cheap features are on: static water colour, no shadows, AO, bloom, birds or traffic, a 0.75 resolution scale, a 30 fps cap and coarser tiles.
- **Idle cost:** with nothing animating, the scene only renders when the camera moves.
- Every feature has to be switchable independently of the presets.
