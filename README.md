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
| **Building models** | Swap a scanned building for a detailed 3D model, starting with the Royal Liver Building (about 25 MB, downloaded only when shown). Each model has a Scanned tiles / Model switch, a loading percentage, Fly to and its credit. The scan is cut away above street level, so the scanned pavement meets the model's walls; floodlit at night; click it for its card. **Model lighting:** *Match the scan* (default) lights it like the photogrammetry, with the capture day's sun baked in and the tiles' time-of-day tint, so it darkens with them at dusk; *Scene sun (PBR)* uses Cesium's lighting, for shadow and time-of-day studies. It casts and receives shadows when shadows are on. |
| **Underground** | Fades the city to show the Mersey road tunnels, the Merseyrail tunnels and underground stations, and the old freight tunnels, with sourced notes. Depths are approximate. |
| **Liverpool through time** | A year slider (1230 to 2026) shows ten lost landmarks (the castle, the Old Dock, the Custom House, St Peter's Church, St John's Market and more) as simplified blocks where they stood, each with dates, a short note and its sources |
| **Places & Navigation** | 16 landmarks with info cards, photos and Matterport 360° tours; search (postcodes, landmarks, OSM places) in the panel and from the 🔍 button at the top right, which also finds places worldwide (Cesium ion) and flies there; Free, Top-down, Orbit and Fly (WASD) camera modes; shareable view links; screenshot |
| **Saved views** | Save the camera with the features, time and weather that are on (<kbd>Shift</kbd>+<kbd>S</kbd>); open, rename, reorder, import and export them, share one as a link, present them as a slide show or compare two side by side. **Turn off every feature** gives a clean slate, with undo. |
| **Tours** | Seven guided tours (60 stops) with text and their own time of day; a camera path editor; video recording, live or frame by frame (WebM, or MP4 in Safari) |
| **Photo mode** | High-resolution stills at exact sizes (<kbd>Shift</kbd>+<kbd>F</kbd>): lenses, framing guides, depth of field, miniature (tilt-shift), black and white, vignette and colour controls. Map credits are drawn into every picture and video. |
| **Nearby on Wikipedia** | Wikipedia articles near the view as pins and a list; click one for its summary and its Wikipedia picture with credit. A separate switch (off by default) shows Wikimedia Commons photos that have no article, with their author and licence. A search range (fit the view, or up to 10 km around what is under the middle of the screen, beside the panel) and a limit of 5 to 500 results of each kind; "Fit the view" spreads the results over everything in view rather than bunching them round one point. The panel lists 50 articles at a time. It says when it is searching, found nothing or couldn't reach Wikipedia. It searches only once the camera has settled. |
| **Measure** | Distance, area, vertical height and point readout on the 3D tiles. The point readout gives lat/lon, OS grid reference and approximate height above sea level. |
| **Site analysis** | Elevation profile (<kbd>Shift</kbd>+<kbd>P</kbd>), line of sight (<kbd>Shift</kbd>+<kbd>L</kbd>), viewshed (<kbd>Shift</kbd>+<kbd>V</kbd>), where a point can be seen from, sun hours for a circle (<kbd>Shift</kbd>+<kbd>U</kbd>) or a drawn area, sun at a spot, and the skyline. Worked out in a worker on the 5 m surface model, with buildings and trees as solid blocks, so the results are estimates. |
| **Planner** | Draw buildings (<kbd>Shift</kbd>+<kbd>B</kbd>) with flat, hipped or gabled roofs and windows; place trees, vehicles, people and street furniture; clear the ground under a site; drag to move, turn and reshape, Shift/Ctrl+click to select several, undo; schemes saved in this browser; proposed or existing city; a shadow check on 21 March; floor area, homes and jobs (estimates from editable assumptions); GeoJSON and glTF export |
| **My data & notes** | Drop or import GeoJSON, TopoJSON, KML/KMZ, GPX, CSV (coordinates, OS grid references or postcodes), WKT and zipped shapefiles; colour by value, raise into blocks, filter, label, table and statistics; notes on the map (<kbd>Shift</kbd>+<kbd>N</kbd>) that can be shared as a link; export. Everything stays in this browser. |
| **Time & Lighting** | Real sun position for any date and time (UK time, BST aware) or live time; dawn, midday, dusk and night presets; time-lapse; warm and night tinting of the photogrammetry; lit windows at night (facades only, varied colours, offices and homes switching off at different times); optional shadows, HDR with tone mapping, bloom, lens flare and ambient occlusion. Ultra adds sun and sky relighting, wet streets and settled snow, drifting cloud shadows, rooms behind the windows, street-light pools, haze, colour grading and film grain. |
| **Weather** | Live weather from Open-Meteo or sunny, cloudy, rain, snow, fog and storm presets; shader rain and snow, height fog, clouds, lightning (with a reduce-flashing option). Ultra adds layered 3D clouds lit by lightning and denser rain and snow. |
| **Wind flow** | Streamlines of the wind bending round the buildings in view (potential flow on the 5 m surface model, worked out in a worker): the live or preset wind from Weather, or your own direction and speed (Wind: Custom). A wind rose for the middle of the view shows five years of hourly wind (Open-Meteo archive) in 16 directions and five speed bands, with the wind now marked; click a wedge to show that wind. An illustration, not a wind study. |
| **Water** | Animated, wind-driven water with sky reflections on the Mersey, the docks and the lakes; tide offset; auto-calibration to the tiles. Ultra's **Ocean** quality adds real displaced waves, sun glitter, whitecaps, quayside foam, rain ripples and waterfront reflections. |
| **Flood Scenarios** | Water-level presets from low water to a 1-in-200-year surge plus 2100 sea-level rise. Depth shading on the city, flooded area, affected landmarks and roads, a tide animation and a click-to-probe depth tool. |
| **Tides and rivers** | The Liverpool tide gauge, six river gauges and two rain gauges (Environment Agency) with the latest reading and its time, recent charts and the flood warnings in force; a model forecast of high and low water (Open-Meteo, not a tide table) |
| **Wildlife** | Animated flocks of gulls over the waterfront, docks and parks. They roost at night and drift with the wind. |
| **Sound** | Ambient gulls, water, traffic, wind and rain made in the browser, mixed from the view, height, time and weather. Starts after a click; silent when the tab is hidden. |
| **Trees** | CC0 tree models (broadleaf, street, conifer, oak) at about 145,000 positions found in the scan and in OpenStreetMap, instanced in 250 m blocks with distance LOD, wind sway and shadows; the blobby scanned trees are pressed flat onto the ground where model trees stand (Medium preset and up) |
| **Traffic** | Simulated cars, taxis, buses and lorries on the major road network. Vehicles near the camera are 3D models (black cabs, double-deckers in local liveries, vans, lorries, ambulances, police cars), and distant ones are sprites. Density follows the time of day, with headlights, tail lights and beacons at night. |
| **Street life** | Mersey ferries on the Pier Head, Seacombe and Woodside triangle, cargo ships, tugs and the Isle of Man and Stena ferries with wakes and night navigation lights; boats moored in the docks; street lamps that glow at night with light pools; pedestrians in busy areas; benches and post boxes |
| **Building explorer** | About 250,000 OpenStreetMap buildings: click one for its name, use, height and build date where recorded; colour by height (nine bands, blue through red to crimson, 0 to 50+ m) or use; a tallest list that flies to each. Heights are estimates from the 5 m surface model (see "Known limits" in docs/METALIVERPOOL_FEATURES.md). |
| **Census & neighbourhoods** | Census 2021 (44 figures), deprivation (IMD) and median house prices for 511 small areas, draped or raised; area profiles, compare up to three areas, relationships between two figures, find areas by conditions, a ranked table, and an estimated profile of a drawn area; CSV export |
| **City Data** | Deprivation (IMD 2019) by small area (LSOA), draped over the city or extruded in 3D; air-quality sensors as 3D columns with a timeline; MetaLiverpool data-API browser (when configured) |
| **Solar Rooftops** | The dashboard's L8 solar study: installation shortlist, output forecast (live Open-Meteo sunlight) and fault alerts, with tariff and payback controls |
| **Heritage and land** | Listed buildings, conservation areas and brownfield land (planning.data.gov.uk) as three layers; click for the name, grade or status and a link to the official record |
| **Street crime** | Street-level crime from data.police.uk by month and category, with counts on the map and a chart by category for the area in view. Locations are approximate ("on or near" a street). |
| **Food hygiene** | Food hygiene ratings (FSA) coloured by rating, filtered by rating and business type, searchable by name, with the scores and inspection date on click. "Awaiting inspection" and "exempt" are shown as such, not as low scores. |
| **Live Transport** | Buses, trains, aircraft, vessels, traffic congestion and incidents from the MetaLiverpool backends (when configured); real aircraft from OpenSky; demo mode |
| **Public Transport Network** | Merseyrail, City Line and freight rail with stations (tunnels dashed), and OSM bus routes and stops with a route and operator filter |
| **Route planner** | Walking, cycling and driving routes on OpenStreetMap streets (<kbd>Shift</kbd>+<kbd>R</kbd>) with directions, a height profile, fly-along and GPX download; travel-time areas with the number of people living inside. Worked out in the browser. |
| **Traffic counts** | About 600 Department for Transport count points sized by average daily traffic; click for a chart by vehicle type from 2000 to 2025, with each year marked as counted or estimated. Road traffic, not people on foot. |
| **Map Layers** | The original OpenStreetMap layers (POIs, roads, rails, waterways, wards) with clustering and info cards |
| **Drive** | Drive a car (hatchback, saloon, SUV, black cab, police car or van) through the city with a chase camera: <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> or the arrows, <kbd>Space</kbd> handbrake, <kbd>R</kbd> back on the road, <kbd>Esc</kbd> to stop. Buildings are walls and the ground comes from the surface model; bridges are guessed from the banks either side. |
| **Landmark hunt** | A landmark's name and a fact: click where it is on the map, then see the answer, a line to your guess, how far out you were and a picture of it (from Wikipedia, else Wikimedia Commons; shown only after the guess or a skip). Five landmarks, up to 1,000 points each by distance; a hint circle halves the points. The best score is kept in this browser. |
| **Sky show** | A scripted fireworks display (about 80 s: peonies, chrysanthemums, willows, palms, rings, crossettes, crackle, strobes, comets and a finale) from three barges off the Pier Head, with bursts that light the waterfront; a drone light show over the river in front of the Three Graces (LIVERPOOL, the Three Graces, a flapping Liver Bird, a Mersey ferry, the Victoria Building, the University of Liverpool and the Virtual Engineering Centre). Each has its own Start/Stop and a View from the river; a 🌙 Night time button sets the clock to 10 pm and back. A reduced-motion option and never more than three flashes a second |
| **Map display** | Compass, scale bar, coordinates (with OS grid reference) and an overview map |
| **Performance & Quality** | Resolution scale, adaptive resolution, FXAA and MSAA, FPS cap, tile detail and memory, FPS/stats overlay, reset all settings |

While the viewer starts, a progress bar at the top of the panel counts the features as they load, and each section shows greyed out until its feature is ready (marked "couldn't load" if it fails).

**Command palette.** <kbd>Ctrl</kbd>+<kbd>K</kbd> or <kbd>/</kbd> (or the toolbar button) searches every section, switch, command, landmark and preset; <kbd>?</kbd> lists the keyboard shortcuts and <kbd>Shift</kbd>+<kbd>H</kbd> hides the panel. The **Filter features** box at the top of the panel narrows the panel itself.

Most of these features were checked only in headless Chrome with software rendering, not on a real GPU; each one's notes in `.handoff/b2-*.md` say what was and wasn't verified.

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
- street crime (data.police.uk), food hygiene ratings (FSA), river, rain and tide gauges and flood warnings (Environment Agency), tide forecast (Open-Meteo marine), wind history for the wind rose (Open-Meteo archive), Wikipedia and Wikimedia Commons (nearby articles and photos, landmark hunt pictures). These are fetched straight from the browser only while their feature is on, and send nothing about the user.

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
- **Shared core:** besides settings, UI, rendering and events, `js/core/` has a 5 m surface model of the city (`ctx.terrain`, from `data/surface.*`, used for heights in bulk, in workers too), SVG charts (`ctx.charts`), click-on-the-map drawing (`ctx.sketch`) and the command registry behind the palette and shortcuts (`ctx.commands`). Features don't import each other, with two exceptions: `js/features/citydata/` is a helper library shared by crime, food, counts, heritage, tides and nearby, and tours uses photo mode's drawing helpers (`js/features/photo/controls.js`, `frame.js`, `framing.js`), so changing those can break tour recording. The underground x-ray replaces each tileset's `style` while it is on and puts it back afterwards; a new feature that styles tilesets must work with it. Details in docs/ARCHITECTURE.md.
- **Data files:** everything a feature needs at run time is in `data/` (small JSON and GeoJSON, plus gzipped binary grids for the surface model, buildings and the street network) or fetched live from the keyless services listed above. Nothing is downloaded until its feature is switched on.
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
  - `node --max-old-space-size=4096 tools/build-surface.mjs` builds `data/surface.*`, the 5 m city surface model behind `ctx.terrain` (ground, height of what stands on it, and what that is). It needs the height map and OSM outlines that `build-trees.mjs` leaves in its cache folder, so run that first on a new machine.
  - `node tools/build-buildings.mjs` builds `data/buildings.*` from OpenStreetMap (Overpass, cached in the temp folder; `--refresh` downloads again)
  - `node --max-old-space-size=4096 tools/build-routes.mjs` builds `data/routes.bin.gz`, the street network for the route planner (Overpass, cached; `--refresh`)
  - `node tools/build-census.mjs` builds `data/census.json` from ONS Census 2021, the IMD and Land Registry prices (large downloads, cached; it stops without writing if a check against published figures fails)
  - `node tools/build-counts.mjs` builds `data/counts.json` (DfT traffic counts); `node tools/build-heritage.mjs` builds `data/heritage.json` (planning.data.gov.uk)
  - `node tools/build-tides.mjs` builds `data/tides.json`, the list of Environment Agency gauges (readings are fetched live)
  - `node tools/build-underground.mjs` builds `data/underground.json` from the Overpass answers cached by the transit and route builds (`--refresh` downloads the tunnels); the notes and sources are in the script
  - `node tools/build-planner-models.mjs` builds the still people and simple furniture in `assets/models/planner/`
  - `data/history.json` and `data/tours.json` are written by hand; `node --test tests/history.test.mjs tests/tours.test.mjs` checks them after an edit
  - `data/models.json` (the building models) is written by hand too; `node --test tests/models.test.mjs` checks it. docs/ARCHITECTURE.md lists its fields
- **three.js:** only the web-slinging arms use it. `server.js` serves `node_modules/three` at `/vendor/three/`, mapped by the import map in `index.html`, and it is loaded the first time the Konami code is entered.
- **3D models:** the Royal Liver Building in `assets/models/buildings/` is the project's own model (credited in `data/models.json`); the others are all CC0. The sources are listed in `CREDITS.md` in each `assets/models/*` folder (Quaternius and Kenney packs, ambientCG photo textures, plus models generated in code).
- **Unit tests:** `npm test` runs every `tests/*.test.mjs` with Node's built-in test runner (no extra packages). They cover the pure modules: geometry, parsing, data formats and the data files themselves.
- **Smoke test:** `node tools/smoke.mjs --tiles --wait 15 --query "?preset=high"` drives headless Chrome. It prints console errors and saves a screenshot to `tools/.smoke.png`. The comment at the top of the file lists all its options; `--snap file.png` takes extra screenshots part-way through an `--eval` sequence. If you already have the viewer running on port 8000, set `PORT` to another port so the test starts its own server with your current code. Software rendering never shows the tiles at full detail, so check visual details in a real browser.

## Data credits

- © OpenStreetMap contributors (ODbL)
- Cesium ion
- Open-Meteo (forecast, marine and historical archive)
- postcodes.io
- OpenSky Network
- Ministry of Housing, Communities & Local Government: English Indices of Deprivation 2019
- ONS LSOA 2021 boundaries; ONS Census 2021; HM Land Registry Price Paid Data
- data.police.uk (Open Government Licence)
- Food Standards Agency food hygiene ratings
- Department for Transport road traffic statistics
- planning.data.gov.uk (listed buildings from Historic England, conservation areas and brownfield land from local planning authorities)
- Environment Agency flood and river level data (real-time data API, beta)
- Wikipedia and Wikimedia Commons (each picture is shown with its author and licence, or a link to them)
- University of Liverpool air-quality sensor network
- 3D models: Quaternius and Kenney (CC0 1.0), via poly.pizza and kenney.nl; tree textures: ambientCG (CC0 1.0)
