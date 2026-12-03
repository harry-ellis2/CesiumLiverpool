# MetaHamilton Cesium Viewer

A web-based interactive 3D map viewer built with [CesiumJS](https://cesium.com/cesiumjs/). Explore terrain, buildings, and a variety of geographic layers for Liverpool and Wirral areas.

![Cesium Screenshot](screenshot.png)

---

## Features

- 3D terrain using Cesium World Terrain
- OpenStreetMap imagery
- 3D buildings (OSM Buildings)
- Toggleable GeoJSON layers for:
  - Buildings
  - Education facilities
  - Financial services
  - Healthcare facilities
  - Points of interest
  - Roads and waterways
- Performance mode for lower-spec machines
- Interactive selection highlights for polygons, polylines, and billboards

---

## Installation / Running Locally

1. Clone the repository:

```bash
git clone https://github.com/harry-ellis2/CesiumLiverpool.git
cd meta-hamilton-cesium
```

## Enable GPU rendering (Optional):
If you are using a computer that has integrated graphics (I-GPU) and you also have a dedicated GPU, performance may be increased (at the expense of increased power/battery consumption) by doing the following:

### NVIDIA:
Open NVIDIA control panel > 3D Settings > Manage 3D Settings > Program Settings > Select `chrome.exe` > Select `High performance NVIDIA processor` > Apply

### AMD
Open Radeon Settings > Graphics or System > Switchable Graphics / Graphics Settings > Select `chrome.exe` > Set the profile to High-Performance > Apply

### Intel ARC
Open Intel Graphics Command Center > System > Graphics > Power or App Preferences > Select `chrome.exe` > Set the profile to High-Performance > Apply

### Finally
Naviagte to `chrome://flags/` in your chrome browser and enable the following:
Force High Performance GPU > Enabled
GPU Rasterization > Enabled
Override software rendering list > Enabled

## Start the server
One Node server (`server.js`) serves both the viewer and the 3D tiles (Node.js required):

```
npm start
```

Open a browser and navigate to: http://localhost:8000/

The 3D tiles are read from `Z:\DataFromSkyline\Cesium` and served at `/tiles/`. To use a different folder or port, set `TILES_DIR` / `PORT` first, e.g. in PowerShell:

```
$env:TILES_DIR = "D:\MyTiles"; $env:PORT = 9000; npm start
```

## Sharing with other people (port forwarding)
Because the viewer and tiles come from the same server, only **one port (8000)** needs forwarding. In VS Code: Ports panel > forward `8000` > right-click > Port Visibility > **Public** (private ports return 403 for anyone not signed in as you).

