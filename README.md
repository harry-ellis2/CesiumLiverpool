# MetaLiverpool Cesium Viewer

A lightweight web viewer for the MetaLiverpool photogrammetry of Liverpool and the Wirral, built with [CesiumJS](https://cesium.com/cesiumjs/). It brings the main features of the Unreal Engine MetaLiverpool digital twin to any browser and stays usable on low-end laptops.

![Cesium Screenshot](screenshot.png)

---

## Features

Every feature that costs frame rate can be switched off. Each one is tied to the **Low / Medium / High** quality presets, and its panel shows a cost badge (● low, ●● medium, ●●● high). The preset is auto-detected from your graphics card on your first visit.

| Panel section | What it does |
|---|---|
| **Quality** | Preset picker, detected GPU, warning when the browser is rendering in software |
| **3D City** | Load or unload the four Liverpool and Wirral tilesets; optional Cesium World Terrain |
| **Places & Navigation** | 16 landmarks with info cards, photos and Matterport 360° tours; search (postcodes, landmarks, OSM places); Free, Top-down, Orbit and Fly (WASD) camera modes; shareable view links; screenshot |
| **Measure** | Distance, area, vertical height and point readout on the 3D tiles. The point readout gives lat/lon, OS grid reference and approximate height above sea level. |
| **Time & Lighting** | Real sun position for any date and time (UK time, BST aware) or live time; dawn, midday, dusk and night presets; time-lapse; warm and night tinting of the photogrammetry with lit windows at night; optional shadows, HDR, bloom, lens flare and ambient occlusion |
| **Weather** | Live weather from Open-Meteo or sunny, cloudy, rain, snow, fog and storm presets; shader rain and snow, height fog, clouds, lightning (with a reduce-flashing option) |
| **Water** | Animated, wind-driven water with sky reflections on the Mersey, the docks and the lakes; tide offset; auto-calibration to the tiles |
| **Flood Scenarios** | Water-level presets from low water to a 1-in-200-year surge plus 2100 sea-level rise. Depth shading on the city, flooded area, affected landmarks and roads, a tide animation and a click-to-probe depth tool. |
| **Wildlife** | Animated flocks of gulls over the waterfront, docks and parks. They roost at night and drift with the wind. |
| **Traffic** | Simulated cars, taxis, buses and lorries on the major road network. Density follows the time of day, with headlights at night. |
| **City Data** | Deprivation (IMD 2019) by small area (LSOA), draped over the city or extruded in 3D; air-quality sensors as 3D columns with a timeline; MetaLiverpool data-API browser (when configured) |
| **Solar Rooftops** | The dashboard's L8 solar study: installation shortlist, output forecast (live Open-Meteo sunlight) and fault alerts, with tariff and payback controls |
| **Live Transport** | Buses, trains, aircraft, vessels, traffic congestion and incidents from the MetaLiverpool backends (when configured); real aircraft from OpenSky; demo mode |
| **Public Transport Network** | Merseyrail, City Line and freight rail with stations (tunnels dashed), and OSM bus routes and stops with a route and operator filter |
| **Map Layers** | The original OpenStreetMap layers (POIs, roads, rails, waterways, wards) with clustering and info cards |
| **Performance & Quality** | Resolution scale, adaptive resolution, FXAA and MSAA, FPS cap, tile detail and memory, FPS/stats overlay, reset all settings |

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

### Optional: MetaLiverpool data feeds

Copy `.env.example` to `.env` and fill in the backend URLs and tokens you have: the city-data API, live transport, live traffic and marine/AIS. The server reads `.env` on start and forwards browser requests through `/proxy/<name>/`, so tokens never reach the browser. Feeds that aren't configured are greyed out in the UI. **Never commit `.env`**; it is git-ignored.

These work without any configuration:
- live weather (Open-Meteo)
- postcode search (postcodes.io)
- air-quality sensors
- live aircraft (OpenSky, anonymous and rate-limited, off by default)

### URL options

- `?preset=low|medium|high` starts from a quality preset.
- `?set=key:value,key:value` overrides individual settings, for example `?set=weather.mode:rain,lighting.hour:21`.
- `#cam=lon,lat,height,heading,pitch` restores a camera view. The viewer keeps it up to date in the address bar, and the Copy link button uses it.

---

## Getting the best performance

- Choose the **Low** preset on laptops with integrated graphics, and load only the tileset you need.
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
- **Smoke test:** `node tools/smoke.mjs --tiles --wait 15 --query "?preset=high"` drives headless Chrome. It prints console errors and saves a screenshot to `tools/.smoke.png`. The comment at the top of the file lists all its options.

## Data credits

- © OpenStreetMap contributors (ODbL)
- Cesium ion
- Open-Meteo
- postcodes.io
- OpenSky Network
- Ministry of Housing, Communities & Local Government: English Indices of Deprivation 2019
- ONS LSOA 2021 boundaries
- University of Liverpool air-quality sensor network
