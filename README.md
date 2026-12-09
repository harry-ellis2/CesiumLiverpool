# MetaLiverpool Cesium Viewer

A lightweight web viewer for the MetaLiverpool photogrammetry of Liverpool and the Wirral, built with [CesiumJS](https://cesium.com/cesiumjs/). It brings the main features of the Unreal Engine MetaLiverpool digital twin to any browser and stays usable on low-end laptops.

![Cesium Screenshot](screenshot.png)

---

## Features

Every feature can be switched on or off on its own, and its panel shows a cost badge (● low, ●● medium, ●●● high). The **Low / Medium / High / Ultra** quality presets only set how well things are drawn (resolution, anti-aliasing, tile detail, shadows and effects, model counts and ranges); they never turn a feature on or off. The preset is auto-detected from your graphics card on your first visit. **Ultra** turns everything up to the maximum for high-end GPUs: the most detailed tiles, ocean water with real waves, relit photogrammetry, HDR and post-processing, 3D clouds, and the highest model counts.

| Panel section | What it does |
|---|---|
| **Quality** | Preset picker, detected GPU, warning when the browser is rendering in software |
| **3D City** | Load or unload the four Liverpool and Wirral tilesets; optional Cesium World Terrain |
| **Places & Navigation** | 16 landmarks with info cards, photos and Matterport 360° tours; search (postcodes, landmarks, OSM places) in the panel and from the 🔍 button at the top right, which also finds places worldwide (Cesium ion) and flies there; Free, Top-down, Orbit and Fly (WASD) camera modes; shareable view links; screenshot |
| **Measure** | Distance, area, vertical height and point readout on the 3D tiles. The point readout gives lat/lon, OS grid reference and approximate height above sea level. |
| **Time & Lighting** | Real sun position for any date and time (UK time, BST aware) or live time; dawn, midday, dusk and night presets; time-lapse; warm and night tinting of the photogrammetry; lit windows at night (facades only, varied colours, offices and homes switching off at different times); optional shadows, HDR with tone mapping, bloom, lens flare and ambient occlusion. Ultra adds sun and sky relighting, wet streets and settled snow, drifting cloud shadows, rooms behind the windows, street-light pools, haze, colour grading and film grain. |
| **Weather** | Live weather from Open-Meteo or sunny, cloudy, rain, snow, fog and storm presets; shader rain and snow, height fog, clouds, lightning (with a reduce-flashing option). Ultra adds layered 3D clouds lit by lightning and denser rain and snow. |
| **Water** | Animated, wind-driven water with sky reflections on the Mersey, the docks and the lakes; tide offset; auto-calibration to the tiles. Ultra's **Ocean** quality adds real displaced waves, sun glitter, whitecaps, quayside foam, rain ripples and waterfront reflections. |
| **Flood Scenarios** | Water-level presets from low water to a 1-in-200-year surge plus 2100 sea-level rise. Depth shading on the city, flooded area, affected landmarks and roads, a tide animation and a click-to-probe depth tool. |
| **Wildlife** | Animated flocks of gulls over the waterfront, docks and parks. They roost at night and drift with the wind. |
| **Trees** | CC0 tree models (broadleaf, street, conifer, oak) at about 145,000 positions found in the scan and in OpenStreetMap, instanced in 250 m blocks with distance LOD, wind sway and shadows; the blobby scanned trees are pressed flat onto the ground where model trees stand (Medium preset and up) |
| **Traffic** | Simulated cars, taxis, buses and lorries on the major road network. Vehicles near the camera are 3D models (black cabs, double-deckers in local liveries, vans, lorries, ambulances, police cars), and distant ones are sprites. Density follows the time of day, with headlights, tail lights and beacons at night. |
| **Street life** | Mersey ferries on the Pier Head, Seacombe and Woodside triangle, cargo ships, tugs and the Isle of Man and Stena ferries with wakes and night navigation lights; boats moored in the docks; street lamps that glow at night with light pools; pedestrians in busy areas; benches and post boxes |
| **City Data** | Deprivation (IMD 2019) by small area (LSOA), draped over the city or extruded in 3D; air-quality sensors as 3D columns with a timeline; MetaLiverpool data-API browser (when configured) |
| **Solar Rooftops** | The dashboard's L8 solar study: installation shortlist, output forecast (live Open-Meteo sunlight) and fault alerts, with tariff and payback controls |
| **Live Transport** | Buses, trains, aircraft, vessels, traffic congestion and incidents from the MetaLiverpool backends (when configured); real aircraft from OpenSky; demo mode |
| **Public Transport Network** | Merseyrail, City Line and freight rail with stations (tunnels dashed), and OSM bus routes and stops with a route and operator filter |
| **Map Layers** | The original OpenStreetMap layers (POIs, roads, rails, waterways, wards) with clustering and info cards |
| **Performance & Quality** | Resolution scale, adaptive resolution, FXAA and MSAA, FPS cap, tile detail and memory, FPS/stats overlay, reset all settings |

**Secret: web-slinging.** Type the Konami code (<kbd>↑</kbd> <kbd>↑</kbd> <kbd>↓</kbd> <kbd>↓</kbd> <kbd>←</kbd> <kbd>→</kbd> <kbd>←</kbd> <kbd>→</kbd> <kbd>B</kbd> <kbd>A</kbd>) anywhere in the viewer to swoop onto the roof of the Royal Liver Building and swing through the city in first person, with armoured web-launcher arms. Hold the left or right mouse button to fire a web from that hand: it sticks exactly where the reticle is (the reticle turns green when the point is within 220 m). Release to let go and fling forward. <kbd>WASD</kbd> runs and pumps the swing, <kbd>Space</kbd> jumps (hold to charge a super jump) or, held on a web, reels you in (the pull builds up), <kbd>Shift</kbd> sprints or lets the web out, <kbd>E</kbd> zips to the reticle and launches you over the ledge, <kbd>C</kbd> dives, holding <kbd>Q</kbd> slows time, <kbd>R</kbd> respawns, and <kbd>Esc</kbd> opens the menu: mouse sensitivity, field of view and volume, swing physics presets (Arcade, the original; Balanced; Realistic) with sliders for gravity, swing power, release boost, momentum loss and top speed, and the reel-in option and speed. Type the code again to fly back out. It needs the 3D city tiles and loads North and South Liverpool if neither is on.

When nothing is moving the viewer only redraws when the camera moves, so it uses almost no GPU while idle.

See [docs/METALIVERPOOL_FEATURES.md](docs/METALIVERPOOL_FEATURES.md) for how each Unreal feature was mapped to Cesium, and for what wasn't ported.

---

## Running locally

Node.js is required.

```
npm install
npm start
```

Open http://localhost:8000/.

One Node server (`server.js`) serves:
- the viewer
- CesiumJS (from `node_modules/cesium`, so no CDN is needed)
- the 3D tiles, read from `Z:\DataFromSkyline\Cesium` and served at `/tiles/`
- a small API proxy

To use a different tiles folder or port, set `TILES_DIR` or `PORT`, for example in PowerShell:

```
$env:TILES_DIR = "D:\MyTiles"; $env:PORT = 9000; npm start
```

**Working over a VPN?** Reading tiles from the `Z:` network drive is slow off campus. Set `TILES_CACHE_DIR` to a local folder: tiles are copied there the first time they're viewed and served locally after that. Only viewed tiles are copied, never the whole export, and the least recently used ones are deleted to stay under `TILES_CACHE_MAX_GB` (default 10).

```
$env:TILES_CACHE_DIR = "$env:LOCALAPPDATA\CesiumLiverpool\tile-cache"; npm start
```

### Optional: MetaLiverpool data feeds

Copy `.env.example` to `.env` and fill in the backend URLs and tokens you have: the city-data API, live transport, live traffic and marine/AIS. The server reads `.env` on start and forwards browser requests through `/proxy/<name>/`, so tokens never reach the browser. Feeds that aren't configured are greyed out in the UI. **Never commit `.env`**; it is git-ignored.

These work without any configuration:
- live weather (Open-Meteo)
- postcode search (postcodes.io)
- air-quality sensors
- live aircraft (OpenSky, anonymous and rate-limited, off by default)

### URL options

- `?preset=low|medium|high|ultra` starts from a quality preset.
- `?set=key:value,key:value` overrides individual settings, for example `?set=weather.mode:rain,lighting.hour:21`.
- `#cam=lon,lat,height,heading,pitch` restores a camera view. The viewer keeps it up to date in the address bar, and the Copy link button uses it.

---

## Getting the best performance

- Choose the **Low** preset on laptops with integrated graphics, and load only the tileset you need.
- Keep **Ultra** for powerful desktop GPUs. It downloads the most detailed tiles (up to a 4 GB tile cache), draws up to 1,500 vehicle models and adds several full-screen effects.
- Turn on the stats overlay (HUD) in **Performance & Quality** to see your frame rate, and switch off anything with a ●●● badge first.

### Enable GPU rendering

If your computer has integrated graphics (I-GPU) and also a dedicated GPU, you can get better performance (at the cost of more power and battery use) by doing the following:

#### NVIDIA
Open NVIDIA Control Panel > 3D Settings > Manage 3D Settings > Program Settings > select `chrome.exe` > select `High performance NVIDIA processor` > Apply

#### AMD
Open Radeon Settings > Graphics or System > Switchable Graphics / Graphics Settings > select `chrome.exe` > set the profile to High-Performance > Apply

#### Intel ARC
Open Intel Graphics Command Center > System > Graphics > Power or App Preferences > select `chrome.exe` > set the profile to High-Performance > Apply

#### Finally
Go to `chrome://flags/` in Chrome and enable the following:
- Force High Performance GPU > Enabled
- GPU Rasterization > Enabled
- Override software rendering list > Enabled

---

## Sharing with other people (port forwarding)

The viewer and the tiles come from the same server, so only **one port (8000)** needs forwarding. In VS Code: Ports panel > forward `8000` > right-click > Port Visibility > **Public**. Private ports return 403 for anyone not signed in as you.

---

## Development

- **Structure:** plain ES modules with no build step. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains the module layout, the `ctx` API and the rules for writing a feature, including the performance rules.
- **Data build scripts:** these rebuild the small files in `data/` from the raw sources. `resources/` is git-ignored, so the derived files are committed.
  - `node tools/build-water.mjs` builds `data/water.geojson` (it fetches the Mersey coastline from Overpass once)
  - `node tools/build-roads.mjs` builds `data/roads_major.geojson` from `resources/Roads_(Lines).geojson`
  - `node tools/build-transit.mjs` builds `data/transit_*.geojson` (rail from `resources/`, bus routes and stations from Overpass)
  - `node tools/build-solar.mjs` builds `data/solar_*.json` from the metaliverpool-dashboard repo
  - `node tools/build-flood.mjs` builds `data/flood_dem.*`, a 25 m ground grid read from the 3D tiles on disk
  - Road, transit, solar and flood heights are read straight from the tiles under `TILES_DIR`.
  - `node tools/build-lsoa.mjs` builds `data/lsoa_imd.geojson` from the city-data-framework LSOA files (needs `npm install` for proj4)
  - `node --max-old-space-size=4096 tools/build-trees.mjs` builds `data/trees.*`: tree positions and the canopy mask used to hide the scanned trees, from OSM plus a height map read from the tiles (slow over a VPN; it caches its downloads and resumes)
  - `python tools/build-tree-textures.py <folder>` then `node tools/build-tree-models.mjs` build the realistic tree models in `assets/models/trees/` (ambientCG leaf and bark photos, procedural branching; see its `CREDITS.md`). `tools/tree-preview.html` shows them on plain grass with the viewer's tree shader
  - `node tools/build-streetlife.mjs` builds `data/streetlife.json` (street lamps, benches, post boxes, moorings, ferry berths) from the OSM exports in `resources/`, with heights from the tiles
  - `node tools/build-water-textures.mjs` generates `assets/water/foam.png`
  - `node tools/build-vehicles.mjs <folder>` builds the vehicle models in `assets/models/vehicles/` (see its `CREDITS.md` for the source downloads)
- **three.js:** only the web-slinging arms use it. `server.js` serves `node_modules/three` at `/vendor/three/`, mapped by the import map in `index.html`, and it is loaded the first time the Konami code is entered.
- **3D models:** all CC0. The sources are listed in `CREDITS.md` in each `assets/models/*` folder (Quaternius and Kenney packs, ambientCG photo textures, plus models generated in code).
- **Smoke test:** `node tools/smoke.mjs --tiles --wait 15 --query "?preset=high"` drives headless Chrome. It prints console errors and saves a screenshot to `tools/.smoke.png`. The comment at the top of the file lists all its options; `--snap file.png` takes extra screenshots part-way through an `--eval` sequence. If you already have the viewer running on port 8000, set `PORT` to another port so the test starts its own server with your current code. Software rendering never shows the tiles at full detail, so check visual details in a real browser.

## Data credits

- © OpenStreetMap contributors (ODbL)
- Cesium ion
- Open-Meteo
- postcodes.io
- OpenSky Network
- Ministry of Housing, Communities & Local Government: English Indices of Deprivation 2019
- ONS LSOA 2021 boundaries
- University of Liverpool air-quality sensor network
- 3D models: Quaternius and Kenney (CC0 1.0), via poly.pizza and kenney.nl; tree textures: ambientCG (CC0 1.0)
