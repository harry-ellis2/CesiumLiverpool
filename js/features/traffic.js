// Traffic simulation: vehicles driving along the major-road graph in
// data/roads_major.geojson (built by tools/build-roads.mjs from OSM).
// Port of the Unreal "set-simulation traffic", "play-pause-traffic" and
// simulation-speed controls; density follows the time of day (env.hour), so
// the lighting hour slider doubles as the traffic time scrubber.
//
// Kept cheap for weak GPUs:
//  - every vehicle is one billboard in ONE BillboardCollection, with a
//    canvas-drawn top-down sprite aligned to its heading (alignedAxis) and
//    squashed to fake ground perspective from oblique views. Far away the
//    sprite is held at a few pixels, so it reads as a coloured dot;
//  - only vehicles within 0.7–3 km (by camera height) of the camera focus exist. Vehicles that
//    fall outside are recycled near the camera, so work per frame is bounded
//    by the `traffic.count` setting;
//  - road-surface heights are baked into the data from the 3D tiles (see
//    tools/build-roads.mjs), so nothing is sampled or ray-picked at run time.
//    Sampling in the browser (sampleHeightMostDetailed) had to download the
//    most detailed tiles and took seconds per batch on weak GPUs;
//  - when off, the collection, preRender listener and animation flag are gone.

import { fetchJson } from '../core/geo.js';

const DATA_URL = 'data/roads_major.geojson';

const SIM_RADIUS = 3000; // m, max radius around the camera focus where vehicles live
const MIN_SIM_RADIUS = 700; // m, radius when the camera is low (keeps traffic dense in view)
const MAX_CAMERA_HEIGHT = 8000; // m; higher than this traffic is hidden and idle
const CELL = 400; // m, spatial grid cell for edges
const DENSIFY = 30; // m, max spacing of height samples along a road
const LIFT = 0.6; // m above the sampled road surface
const LANE_W = 3.3; // m
const MIN_PX = 8; // far vehicles are kept at least this long on screen
const MAX_SPAWN_PER_FRAME = 25;
const MAX_STEP = 0.25; // s, largest simulation sub-step

// Local equirectangular metres around the tiles area (fine at city scale).
const LON0 = -3.2;
const LAT0 = 53.3;
const MY = 111320;
const MX = 111320 * Math.cos((53.4 * Math.PI) / 180);

/** Road classes: default speed limit (km/h; the OSM data has no maxspeed) and how busy they are. */
const ROAD = {
  motorway: { label: 'Motorway', kmh: 100, weight: 2.5 },
  trunk: { label: 'Trunk road', kmh: 64, weight: 2.2 },
  primary: { label: 'A road', kmh: 48, weight: 1.6 },
  secondary: { label: 'B road', kmh: 48, weight: 1.1 },
  tertiary: { label: 'Minor road', kmh: 32, weight: 0.7 },
  motorway_link: { label: 'Slip road', kmh: 64, weight: 0.6 },
  trunk_link: { label: 'Slip road', kmh: 48, weight: 0.6 },
  primary_link: { label: 'Link road', kmh: 40, weight: 0.6 },
  secondary_link: { label: 'Link road', kmh: 40, weight: 0.5 },
  tertiary_link: { label: 'Link road', kmh: 32, weight: 0.4 },
};

/** Vehicle types. Colours follow the MetaLiverpool dashboard palette. Sizes in metres. */
const TYPES = {
  car: { label: 'Car', color: '#2e9bff', L: 4.5, W: 1.9, speed: 1 },
  taxi: { label: 'Taxi', color: '#ff9e1b', L: 4.6, W: 1.9, speed: 1 },
  van: { label: 'Van (LGV)', color: '#8fd14f', L: 5.6, W: 2.05, speed: 0.95 },
  hgv: { label: 'Lorry (HGV)', color: '#b07cff', L: 13, W: 2.5, speed: 0.85 },
  bus: { label: 'Bus', color: '#17becf', L: 12, W: 2.55, speed: 0.85 },
  emergency: { label: 'Emergency vehicle', color: '#facc15', L: 5.8, W: 2.1, speed: 1.15 },
};

/** Traffic density (0..1) by local hour: quiet at night, peaks 7–9 and 16–18. */
const DENSITY = [
  [0, 0.12], [5, 0.1], [6, 0.35], [7, 0.85], [8, 1], [9, 0.8], [10, 0.6], [12, 0.68],
  [14, 0.65], [16, 0.9], [17, 1], [18, 0.85], [19, 0.6], [21, 0.4], [23, 0.18], [24, 0.12],
];
function densityAt(hour) {
  const h = ((hour % 24) + 24) % 24;
  for (let i = 1; i < DENSITY.length; i++) {
    const [h1, d1] = DENSITY[i];
    const [h0, d0] = DENSITY[i - 1];
    if (h <= h1) return d0 + ((d1 - d0) * (h - h0)) / (h1 - h0);
  }
  return DENSITY[0][1];
}

/** Pick a vehicle type, biased by road class and hour. */
function pickType(roadClass, hour) {
  const fast = roadClass.startsWith('motorway') || roadClass.startsWith('trunk');
  const night = hour < 5 || hour > 22;
  const w = {
    car: 0.66,
    taxi: night ? 0.2 : fast ? 0.05 : 0.1,
    van: 0.11,
    hgv: fast ? 0.12 : roadClass.startsWith('tertiary') ? 0.01 : night ? 0.07 : 0.04,
    bus: fast ? 0.02 : night ? 0.03 : 0.07,
    emergency: 0.01,
  };
  let r = Math.random() * Object.values(w).reduce((a, b) => a + b, 0);
  for (const [k, v] of Object.entries(w)) if ((r -= v) <= 0) return k;
  return 'car';
}

// ---------------------------------------------------------------------------
// Sprites: top-down vehicles drawn on canvases, front at the top (the
// billboard's alignedAxis maps image-up to the direction of travel).
// ---------------------------------------------------------------------------
const PX = 10; // canvas pixels per metre

function shade(hex, f) {
  // f > 0 lightens towards white, f < 0 darkens towards black.
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(f >= 0 ? v + (255 - v) * f : v * (1 + f)));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function rrect(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

/** Draw the vehicle body (no lights) with its top-left corner at (x, y). */
function drawBody(g, type, x, y, w, h, flash) {
  const t = TYPES[type];
  const glass = '#172030';
  g.lineWidth = 1.5;
  g.strokeStyle = 'rgba(0,0,0,0.6)';
  if (type === 'hgv') {
    // Trailer, then cab at the front.
    const cabH = h * 0.18;
    rrect(g, x, y + cabH + h * 0.02, w, h - cabH - h * 0.02, 3);
    g.fillStyle = '#e7e9ee';
    g.fill();
    g.stroke();
    g.fillStyle = t.color;
    g.fillRect(x + 2, y + cabH + h * 0.04, w * 0.14, h - cabH - h * 0.08);
    g.fillRect(x + w - 2 - w * 0.14, y + cabH + h * 0.04, w * 0.14, h - cabH - h * 0.08);
    rrect(g, x, y, w, cabH, 4);
    g.fillStyle = t.color;
    g.fill();
    g.stroke();
    g.fillStyle = glass;
    g.fillRect(x + w * 0.1, y + cabH * 0.12, w * 0.8, cabH * 0.25);
    return;
  }
  rrect(g, x, y, w, h, type === 'bus' ? 5 : w * 0.32);
  g.fillStyle = t.color;
  g.fill();
  g.stroke();
  g.fillStyle = glass;
  if (type === 'bus') {
    g.fillRect(x + w * 0.08, y + h * 0.015, w * 0.84, h * 0.05); // windscreen
    g.fillRect(x + 1.5, y + h * 0.1, w * 0.12, h * 0.85); // side windows
    g.fillRect(x + w - 1.5 - w * 0.12, y + h * 0.1, w * 0.12, h * 0.85);
    g.fillStyle = shade(t.color, 0.35);
    g.fillRect(x + w * 0.2, y + h * 0.1, w * 0.6, h * 0.85); // roof
    g.fillStyle = '#9aa3ad';
    g.fillRect(x + w * 0.3, y + h * 0.3, w * 0.4, h * 0.1); // AC units
    g.fillRect(x + w * 0.3, y + h * 0.65, w * 0.4, h * 0.08);
    return;
  }
  const cab = type === 'van' ? 0.12 : 0.2; // windscreen start
  // Windscreen (trapezoid).
  g.beginPath();
  g.moveTo(x + w * 0.16, y + h * cab);
  g.lineTo(x + w * 0.84, y + h * cab);
  g.lineTo(x + w * 0.9, y + h * (cab + 0.14));
  g.lineTo(x + w * 0.1, y + h * (cab + 0.14));
  g.closePath();
  g.fill();
  // Roof.
  g.fillStyle = shade(t.color, 0.28);
  const roofTop = y + h * (cab + 0.15);
  const roofBot = type === 'van' ? y + h * 0.96 : y + h * 0.72;
  rrect(g, x + w * 0.12, roofTop, w * 0.76, roofBot - roofTop, 3);
  g.fill();
  if (type !== 'van') {
    g.fillStyle = glass; // rear window
    g.fillRect(x + w * 0.14, y + h * 0.73, w * 0.72, h * 0.1);
  }
  if (type === 'taxi') {
    g.fillStyle = '#fff4cc';
    g.fillRect(x + w * 0.32, y + h * 0.42, w * 0.36, h * 0.08);
  }
  if (type === 'emergency') {
    // Battenburg side panels and a blue/red light bar that alternates.
    for (let i = 0; i < 6; i++) {
      g.fillStyle = i % 2 ? '#1e4fd8' : '#facc15';
      g.fillRect(x + 1, y + h * (0.12 + i * 0.13), w * 0.1, h * 0.13);
      g.fillStyle = i % 2 ? '#facc15' : '#1e4fd8';
      g.fillRect(x + w - 1 - w * 0.1, y + h * (0.12 + i * 0.13), w * 0.1, h * 0.13);
    }
    g.fillStyle = flash ? '#3b82ff' : '#ff3b3b';
    g.fillRect(x + w * 0.16, y + h * 0.38, w * 0.34, h * 0.07);
    g.fillStyle = flash ? '#ff3b3b' : '#3b82ff';
    g.fillRect(x + w * 0.5, y + h * 0.38, w * 0.34, h * 0.07);
  }
}

/**
 * Build one sprite. Night sprites have a darker body, headlight beams in
 * front and red tail-light glows behind, so the canvas has margins; the body
 * stays centred so the billboard position is still the vehicle centre.
 */
function makeSprite(type, night, flash) {
  const t = TYPES[type];
  const beam = night ? Math.min(7, 2.5 + t.L * 0.4) : 0.15; // m margin front and back
  const side = night ? 0.9 : 0.15; // m margin each side
  const wM = t.W + 2 * side;
  const hM = t.L + 2 * beam;
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(wM * PX);
  canvas.height = Math.ceil(hM * PX);
  const g = canvas.getContext('2d');
  const x = side * PX;
  const y = beam * PX;
  const w = t.W * PX;
  const h = t.L * PX;

  drawBody(g, type, x, y, w, h, flash);
  if (night) {
    // Darken the body only (source-atop keeps the transparent margins clear).
    g.globalCompositeOperation = 'source-atop';
    g.fillStyle = 'rgba(5,8,20,0.5)';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.globalCompositeOperation = 'source-over';
    // Headlight beams.
    const beamLen = beam * PX;
    for (const fx of [0.22, 0.78]) {
      const cx = x + w * fx;
      const grad = g.createLinearGradient(0, y, 0, y - beamLen);
      grad.addColorStop(0, 'rgba(255,248,215,0.85)');
      grad.addColorStop(1, 'rgba(255,248,215,0)');
      g.fillStyle = grad;
      g.beginPath();
      g.moveTo(cx - w * 0.1, y);
      g.lineTo(cx + w * 0.1, y);
      g.lineTo(cx + w * 0.42, y - beamLen);
      g.lineTo(cx - w * 0.42, y - beamLen);
      g.closePath();
      g.fill();
      g.fillStyle = '#fffbe8';
      g.beginPath();
      g.arc(cx, y + 2, Math.max(2, w * 0.09), 0, Math.PI * 2);
      g.fill();
    }
    // Tail lights with a soft red glow.
    for (const fx of [0.18, 0.82]) {
      const cx = x + w * fx;
      const cy = y + h - 1;
      const glow = g.createRadialGradient(cx, cy, 0, cx, cy, w * 0.45);
      glow.addColorStop(0, 'rgba(255,40,30,0.8)');
      glow.addColorStop(1, 'rgba(255,40,30,0)');
      g.fillStyle = glow;
      g.fillRect(cx - w * 0.45, cy - w * 0.45, w * 0.9, w * 0.9);
      g.fillStyle = '#ff2a1f';
      g.fillRect(cx - w * 0.09, cy - 2, w * 0.18, 3);
    }
    if (type === 'emergency') {
      const glow = g.createRadialGradient(x + w / 2, y + h * 0.42, 0, x + w / 2, y + h * 0.42, w);
      glow.addColorStop(0, flash ? 'rgba(60,130,255,0.7)' : 'rgba(255,60,60,0.7)');
      glow.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = glow;
      g.fillRect(0, 0, canvas.width, canvas.height);
    }
  }
  return { id: `traffic-${type}-${night ? 'n' : 'd'}${flash ? 1 : 0}`, canvas, wM, hM };
}

// ---------------------------------------------------------------------------
// Road graph
// ---------------------------------------------------------------------------

/** Turn the GeoJSON into edges (densified polylines) + node adjacency. */
function buildGraph(geojson) {
  const edges = [];
  let maxNode = 0;
  const grid = new Map(); // cellKey -> edge indices
  for (const f of geojson.features) {
    const p = f.properties;
    const c = f.geometry?.coordinates;
    if (!c || c.length < 2) continue;
    const road = ROAD[p.k] || ROAD.tertiary;
    // Densify so heights are sampled at most DENSIFY metres apart.
    const lon = [c[0][0]];
    const lat = [c[0][1]];
    for (let i = 1; i < c.length; i++) {
      const [x0, y0] = c[i - 1];
      const [x1, y1] = c[i];
      const d = Math.hypot((x1 - x0) * MX, (y1 - y0) * MY);
      const n = Math.ceil(d / DENSIFY);
      for (let j = 1; j < n; j++) {
        lon.push(x0 + ((x1 - x0) * j) / n);
        lat.push(y0 + ((y1 - y0) * j) / n);
      }
      lon.push(x1);
      lat.push(y1);
    }
    const n = lon.length;
    const x = new Float32Array(n);
    const y = new Float32Array(n);
    const s = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = (lon[i] - LON0) * MX;
      y[i] = (lat[i] - LAT0) * MY;
      if (i) s[i] = s[i - 1] + Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]);
    }
    const oneway = !!p.o;
    const lanesDir = p.l ? (oneway ? p.l : Math.max(1, Math.floor(p.l / 2))) : p.k === 'motorway' ? 3 : oneway && p.k === 'trunk' ? 2 : 1;
    const e = {
      id: edges.length,
      a: p.a,
      b: p.b,
      k: p.k,
      name: p.n || '',
      oneway,
      lanes: Math.min(lanesDir, 4),
      tunnel: !!p.t,
      bridge: !!p.br,
      limit: road.kmh / 3.6, // m/s
      weight: road.weight,
      lon: Float64Array.from(lon),
      lat: Float64Array.from(lat),
      x,
      y,
      s,
      len: s[n - 1],
      // Heading (radians, local x/y) of the first and last segments, a -> b.
      hStart: Math.atan2(y[1] - y[0], x[1] - x[0]),
      hEnd: Math.atan2(y[n - 1] - y[n - 2], x[n - 1] - x[n - 2]),
      baked: bakedHeights(p.h, s), // road-surface height per vertex, or null
      epoch: -1, // ground epoch pos/fwd/left were built for
      drawable: false,
      pos: null, // Float64Array xyz per vertex (ECEF)
      fwd: null, // Float32Array unit direction per segment (ECEF)
      left: null, // Float32Array unit left vector per segment (ECEF)
    };
    edges.push(e);
    maxNode = Math.max(maxNode, e.a, e.b);
    const cells = new Set();
    for (let i = 0; i < n; i++) cells.add(cellKey(Math.floor(x[i] / CELL), Math.floor(y[i] / CELL)));
    for (const k of cells) {
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(e.id);
    }
  }
  // Outgoing moves from each node: { e, dir } where dir +1 runs a -> b.
  const out = Array.from({ length: maxNode + 1 }, () => []);
  const degree = new Uint8Array(maxNode + 1);
  for (const e of edges) {
    out[e.a].push({ e, dir: 1 });
    if (!e.oneway) out[e.b].push({ e, dir: -1 });
    degree[e.a]++;
    degree[e.b]++;
  }
  return { edges, grid, out, degree };
}

const cellKey = (ix, iy) => ix * 4096 + iy;

/**
 * Baked heights (decimetres at n+1 evenly spaced points along the edge) ->
 * metres at each densified vertex (cumulative distances s).
 */
function bakedHeights(h, s) {
  if (!Array.isArray(h) || h.length < 2) return null;
  const len = s[s.length - 1] || 1;
  const n = h.length - 1;
  const out = new Float32Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const t = (s[i] / len) * n;
    const j = Math.min(n - 1, Math.floor(t));
    out[i] = (h[j] + (h[j + 1] - h[j]) * (t - j)) / 10;
  }
  return out;
}

export default {
  id: 'traffic',
  title: 'Traffic',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, events, render, env } = ctx;
    const { Cartesian3, Cartographic } = Cesium;

    settings.define('traffic.enabled', false, { presets: { low: false, medium: false, high: true } });
    settings.define('traffic.count', 400, { presets: { low: 0, medium: 150, high: 400 } });
    settings.define('traffic.speed', 1);
    settings.define('traffic.playing', true);

    const sec = ui.section('traffic', 'Traffic', { icon: '🚗', order: 50 });
    sec.toggle('Traffic simulation', 'traffic.enabled', {
      cost: 'medium',
      hint: 'Simulated vehicles on the major roads near the camera',
    });
    sec.toggle('Play', 'traffic.playing', { hint: 'Pause or resume the simulation' });
    sec.slider('Max vehicles', 'traffic.count', { min: 0, max: 1000, step: 10, cost: 'medium', hint: 'At rush hour. Fewer at quiet times.' });
    sec.slider('Simulation speed', 'traffic.speed', { min: 0.25, max: 4, step: 0.25, format: (v) => `${v}×` });
    const statsRow = sec.note('Density follows the time of day (rush hours 7–9 and 16–18). Use the Time & Lighting hour slider to scrub through the day.');
    const statsEl = statsRow.firstChild;
    const defaultNote = statsEl.textContent;

    // ---- state ----
    let graph = null; // built on first enable
    let loading = null;
    let collection = null;
    let removePreRender = null;
    let vehicles = []; // pool of slots { active, b, ... }
    let active = 0;
    let focus = { x: 0, y: 0, radius: SIM_RADIUS, ecef: new Cartesian3() };
    let near = { edges: [], cum: [], total: 0 }; // spawn candidates near the focus
    let nearDirty = true;
    let lastNearAt = 0;
    let lastNearFocus = { x: 1e9, y: 1e9, radius: 0 };
    let lastFrame = 0;
    let lastFocusAt = 0;
    let lastStatsAt = 0;
    let flash = false;
    let lastFlashAt = 0;
    let night = !!env.isNight;
    let hidden = false; // camera too high
    let selected = null;
    const sprites = new Map();
    const scratch = { p: new Cartesian3(), f: new Cartesian3(), l: new Cartesian3(), v: new Cartesian3(), eye: new Cartesian3() };

    function sprite(type, isNight, isFlash) {
      const k = `${type}${isNight ? 'n' : 'd'}${isFlash ? 1 : 0}`;
      if (!sprites.has(k)) sprites.set(k, makeSprite(type, isNight, isFlash));
      return sprites.get(k);
    }

    // ---- ground ----
    // Road-surface heights are baked into the data from the 3D tiles by
    // tools/build-roads.mjs, so nothing is sampled at run time. They are used
    // where a loaded tileset covers the road; elsewhere vehicles sit on the bare
    // globe (0 m), or are hidden when world terrain is on (heights unknown).

    let groundEpoch = 0; // bumped when tilesets or terrain change
    const scratchCarto = new Cartographic();
    const flatGlobe = () => viewer.terrainProvider instanceof Cesium.EllipsoidTerrainProvider;

    function coveredByTiles(lon, lat) {
      Cartographic.fromDegrees(lon, lat, 0, scratchCarto);
      for (const ts of ctx.tilesets) {
        if (!ts.show) continue;
        const rect = ts.root?.boundingVolume?.rectangle;
        if (!rect || Cesium.Rectangle.contains(rect, scratchCarto)) return true;
      }
      return false;
    }

    /** Build an edge's ECEF vertices and per-segment frames for the current ground (lazily, near the camera). */
    function prepareEdge(e) {
      e.epoch = groundEpoch;
      e.drawable = false;
      if (e.tunnel) return; // vehicles in the Mersey tunnels are hidden
      const mid = e.lon.length >> 1;
      let h = null; // null = bare globe at 0 m
      if (e.baked && coveredByTiles(e.lon[mid], e.lat[mid])) h = e.baked;
      else if (!flatGlobe()) return;
      const n = e.lon.length;
      const pos = (e.pos ??= new Float64Array(n * 3));
      for (let i = 0; i < n; i++) {
        Cartesian3.fromDegrees(e.lon[i], e.lat[i], (h ? h[i] : 0) + LIFT, undefined, scratch.p);
        pos[i * 3] = scratch.p.x;
        pos[i * 3 + 1] = scratch.p.y;
        pos[i * 3 + 2] = scratch.p.z;
      }
      const fwd = (e.fwd ??= new Float32Array((n - 1) * 3));
      const left = (e.left ??= new Float32Array((n - 1) * 3));
      const { f, l, v: up } = scratch;
      for (let i = 0; i < n - 1; i++) {
        const j = i * 3;
        Cartesian3.fromElements(pos[j + 3] - pos[j], pos[j + 4] - pos[j + 1], pos[j + 5] - pos[j + 2], f);
        if (Cartesian3.magnitudeSquared(f) < 1e-6) Cartesian3.fromElements(0, 0, 1, f);
        Cartesian3.normalize(f, f);
        Cartesian3.normalize(Cartesian3.fromElements(pos[j], pos[j + 1], pos[j + 2], up), up);
        Cartesian3.normalize(Cartesian3.cross(up, f, l), l);
        fwd[j] = f.x;
        fwd[j + 1] = f.y;
        fwd[j + 2] = f.z;
        left[j] = l.x;
        left[j + 1] = l.y;
        left[j + 2] = l.z;
      }
      e.drawable = true;
    }

    function resetGround() {
      groundEpoch++;
      nearDirty = true;
      render.request();
    }
    events.on('tileset:added', resetGround);
    events.on('tileset:removed', resetGround);
    scene.globe.terrainProviderChanged.addEventListener(resetGround);

    // ---- camera focus + nearby edges ----

    const centre = new Cesium.Cartesian2();
    function updateFocus() {
      const cam = scene.camera;
      const cc = cam.positionCartographic;
      const camX = (Cesium.Math.toDegrees(cc.longitude) - LON0) * MX;
      const camY = (Cesium.Math.toDegrees(cc.latitude) - LAT0) * MY;
      centre.x = scene.canvas.clientWidth / 2;
      centre.y = scene.canvas.clientHeight / 2;
      const hit = cam.pickEllipsoid(centre, scene.globe.ellipsoid, scratch.v);
      let x = camX;
      let y = camY;
      if (hit) {
        const c = Cartographic.fromCartesian(hit);
        x = (Cesium.Math.toDegrees(c.longitude) - LON0) * MX;
        y = (Cesium.Math.toDegrees(c.latitude) - LAT0) * MY;
        // Looking towards the horizon: keep the focus within a couple of km of the camera.
        const d = Math.hypot(x - camX, y - camY);
        const maxD = 2500;
        if (d > maxD) {
          x = camX + ((x - camX) * maxD) / d;
          y = camY + ((y - camY) * maxD) / d;
        }
      }
      focus.x = x;
      focus.y = y;
      Cartesian3.fromDegrees(LON0 + x / MX, LAT0 + y / MY, 60, undefined, focus.ecef);
      // Simulate a smaller area when the camera is low, so the same vehicle budget looks busier.
      focus.radius = Math.min(SIM_RADIUS, Math.max(MIN_SIM_RADIUS, (cc.height - 50) * 4));
      hidden = cc.height > MAX_CAMERA_HEIGHT;
    }

    /** Rebuild the list of edges near the focus and the spawn weights. */
    function refreshNear() {
      const r = Math.ceil(focus.radius / CELL);
      const cx = Math.floor(focus.x / CELL);
      const cy = Math.floor(focus.y / CELL);
      const seen = new Set();
      const list = [];
      for (let ix = cx - r; ix <= cx + r; ix++) {
        for (let iy = cy - r; iy <= cy + r; iy++) {
          const ids = graph.grid.get(cellKey(ix, iy));
          if (!ids) continue;
          for (const id of ids) {
            if (seen.has(id)) continue;
            seen.add(id);
            const e = graph.edges[id];
            // Distance from the focus to the nearest vertex of the edge.
            let d2 = Infinity;
            for (let i = 0; i < e.x.length; i++) d2 = Math.min(d2, (e.x[i] - focus.x) ** 2 + (e.y[i] - focus.y) ** 2);
            e.focusDist = Math.sqrt(d2);
            if (e.focusDist <= focus.radius) list.push(e);
          }
        }
      }
      list.sort((a, b) => a.focusDist - b.focusDist);
      for (const e of list) if (e.epoch !== groundEpoch) prepareEdge(e);
      const spawnable = list.filter((e) => e.drawable);
      const cum = new Float64Array(spawnable.length);
      let total = 0;
      // Spawn weight: road length x class, falling off with distance so the view looks busy.
      const r0 = focus.radius * 0.4;
      spawnable.forEach((e, i) => (cum[i] = total += (e.len * e.weight) / (1 + (e.focusDist / r0) ** 2)));
      near = { edges: spawnable, cum, total };
      nearDirty = false;
      lastNearFocus = { x: focus.x, y: focus.y, radius: focus.radius };
      lastNearAt = performance.now();
    }

    // ---- vehicles ----

    /** Choose where to go from the end of (e, dir): prefer going straight on and bigger roads. */
    function chooseNext(e, dir) {
      const node = dir > 0 ? e.b : e.a;
      const arrive = dir > 0 ? e.hEnd : e.hStart + Math.PI;
      const opts = graph.out[node];
      let total = 0;
      const w = [];
      for (const o of opts) {
        if (o.e === e) {
          w.push(0); // no U-turns
          continue;
        }
        const leave = o.dir > 0 ? o.e.hStart : o.e.hEnd + Math.PI;
        let turn = Math.abs(leave - arrive) % (2 * Math.PI);
        if (turn > Math.PI) turn = 2 * Math.PI - turn;
        const wt = o.e.weight * (turn < 0.5 ? 3 : turn < 2.2 ? 1 : 0.15);
        w.push(wt);
        total += wt;
      }
      if (total <= 0) return null;
      let r = Math.random() * total;
      for (let i = 0; i < opts.length; i++) if ((r -= w[i]) <= 0 && w[i] > 0) return opts[i];
      return null;
    }

    function laneOffset(e, lane) {
      // UK: drive on the left. Two-way roads: lanes left of the centre line.
      // One-way carriageways are drawn along their middle.
      return e.oneway ? ((e.lanes - 1) / 2 - lane) * LANE_W : (lane + 0.5) * LANE_W;
    }

    function enterEdge(v, move) {
      v.e = move.e;
      v.dir = move.dir;
      v.lane = Math.min(v.lane, move.e.lanes - 1);
      v.offset = laneOffset(move.e, v.lane);
      v.v0 = move.e.limit * v.drive * TYPES[v.type].speed;
      v.next = chooseNext(v.e, v.dir);
    }

    function spawn() {
      if (!near.total) return false;
      // Weighted random edge near the focus.
      const r = Math.random() * near.total;
      let lo = 0;
      let hi = near.cum.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (near.cum[mid] < r) lo = mid + 1;
        else hi = mid;
      }
      const e = near.edges[lo];
      let v = vehicles.find((s) => !s.active);
      if (!v) {
        if (vehicles.length >= settings.get('traffic.count')) return false;
        v = { b: collection.add({ position: focus.ecef, sizeInMeters: true, show: false }), color: new Cesium.Color(1, 1, 1, 0) };
        v.b.id = v;
        vehicles.push(v);
      }
      v.active = true;
      v.type = pickType(e.k, env.hour ?? 12);
      v.drive = 0.85 + Math.random() * 0.25; // how keen the driver is
      v.lane = Math.floor(Math.random() * e.lanes);
      v.alpha = 0;
      v.dying = false;
      v.seg = 0;
      v.spriteKey = '';
      enterEdge(v, { e, dir: e.oneway || Math.random() < 0.5 ? 1 : -1 });
      v.s = Math.random() * e.len;
      v.v = v.v0 * 0.8;
      active++;
      return true;
    }

    function despawn(v) {
      if (!v.active) return;
      v.active = false;
      v.b.show = false;
      active--;
      if (selected === v) selected = null;
    }

    /** Resize the pool when the max-vehicles setting drops. */
    function trimPool(max) {
      while (vehicles.length > max) {
        const v = vehicles.pop();
        despawn(v);
        collection?.remove(v.b);
      }
    }

    const buckets = new Map(); // directed edge + lane -> vehicles, sorted by s
    const firstOn = new Map(); // directed edge -> rearmost vehicle on it

    /** Advance the simulation by dt seconds (already multiplied by the speed setting). */
    function simulate(dt, rush) {
      buckets.clear();
      firstOn.clear();
      for (const v of vehicles) {
        if (!v.active) continue;
        const de = v.e.id * 2 + (v.dir > 0 ? 1 : 0);
        const key = de * 8 + v.lane;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(v);
        const f = firstOn.get(de);
        if (!f || v.s < f.s) firstOn.set(de, v);
      }
      for (const list of buckets.values()) {
        if (list.length > 1) list.sort((a, b) => a.s - b.s);
        for (let i = 0; i < list.length; i++) {
          const v = list[i];
          const e = v.e;
          const halfL = TYPES[v.type].L / 2;
          // Gap to the vehicle ahead: same lane on this edge, else the rearmost one on the next edge.
          let gap = Infinity;
          const ahead = list[i + 1];
          if (ahead) gap = ahead.s - v.s - halfL - TYPES[ahead.type].L / 2;
          else if (v.next) {
            const f = firstOn.get(v.next.e.id * 2 + (v.next.dir > 0 ? 1 : 0));
            if (f && f !== v) gap = e.len - v.s + f.s - halfL - TYPES[f.type].L / 2;
          }
          // Desired speed: limit, rush-hour congestion, slowing for junctions and the car ahead.
          let target = v.v0 * rush;
          const rem = e.len - v.s;
          const endNode = v.dir > 0 ? e.b : e.a;
          if (graph.degree[endNode] > 2 && rem < 60) target = Math.min(target, 4 + rem * 0.3);
          if (gap < Infinity) target = Math.min(target, Math.max(0, (gap - 2.5) / 1.3));
          if (v.v < target) v.v = Math.min(target, v.v + 2.2 * dt);
          else v.v = Math.max(target, v.v - 7 * dt);
          v.s += v.v * dt;
          // Onto the next edge (possibly several if dt is large and edges tiny).
          while (v.s >= v.e.len) {
            v.s -= v.e.len;
            if (!v.next) {
              v.dying = true; // dead end in our graph: the vehicle turns off onto a minor road
              v.s = v.e.len;
              break;
            }
            enterEdge(v, v.next);
            v.seg = 0;
          }
        }
      }
    }

    /** Position, orient and size every billboard for the current camera. */
    function updateBillboards(dtReal) {
      const cam = scene.camera.positionWC;
      const fovy = scene.camera.frustum.fovy || 1;
      const pxPerM = scene.canvas.clientHeight / (2 * Math.tan(fovy / 2)); // at 1 m distance
      const { p, f, l, v: view } = scratch;
      const r2 = (focus.radius * 1.15) ** 2;
      for (const v of vehicles) {
        if (!v.active) continue;
        const e = v.e;
        // Fade in after spawning, fade out when leaving the network.
        if (v.dying) {
          v.alpha -= dtReal * 2.5;
          if (v.alpha <= 0) {
            despawn(v);
            continue;
          }
        } else if (v.alpha < 1) v.alpha = Math.min(1, v.alpha + dtReal * 2);
        if (e.epoch !== groundEpoch) prepareEdge(e);
        if (!e.drawable) {
          v.b.show = false;
          continue;
        }
        // Segment containing the distance along the edge (a -> b).
        const along = v.dir > 0 ? v.s : e.len - v.s;
        const s = e.s;
        let i = Math.min(v.seg, s.length - 2);
        while (i > 0 && s[i] > along) i--;
        while (i < s.length - 2 && s[i + 1] < along) i++;
        v.seg = i;
        const t = Math.max(0, Math.min(1, (along - s[i]) / (s[i + 1] - s[i] || 1)));
        const P = e.pos;
        const j = i * 3;
        const d = v.dir;
        f.x = e.fwd[j] * d;
        f.y = e.fwd[j + 1] * d;
        f.z = e.fwd[j + 2] * d;
        l.x = e.left[j] * d;
        l.y = e.left[j + 1] * d;
        l.z = e.left[j + 2] * d;
        p.x = P[j] + (P[j + 3] - P[j]) * t + l.x * v.offset;
        p.y = P[j + 1] + (P[j + 4] - P[j + 1]) * t + l.y * v.offset;
        p.z = P[j + 2] + (P[j + 5] - P[j + 2]) * t + l.z * v.offset;
        if (Cartesian3.distanceSquared(p, focus.ecef) > r2) {
          despawn(v); // drifted out of the simulated area: recycle near the camera
          continue;
        }
        // Sprite variant (day/night, emergency lights flashing).
        const spr = sprite(v.type, night, v.type === 'emergency' && flash);
        if (v.spriteKey !== spr.id) {
          v.b.setImage(spr.id, spr.canvas);
          v.spriteKey = spr.id;
          v.sprite = spr;
        }
        // Fake ground perspective: shrink each axis by how much it points at the camera.
        Cartesian3.subtract(p, cam, view);
        const dist = Cartesian3.magnitude(view) || 1;
        Cartesian3.divideByScalar(view, dist, view);
        const df = Cartesian3.dot(view, f);
        const dl = Cartesian3.dot(view, l);
        const kf = Math.max(0.3, Math.sqrt(Math.max(0, 1 - df * df)));
        const kl = Math.max(0.3, Math.sqrt(Math.max(0, 1 - dl * dl)));
        // Keep far vehicles a few pixels long so they read as dots.
        const px = (TYPES[v.type].L * pxPerM) / dist;
        const grow = px < MIN_PX ? Math.min(8, MIN_PX / px) : 1;
        const b = v.b;
        b.position = p;
        b.alignedAxis = f;
        // Pull the sprite towards the camera a little (more when far away) so the
        // coarser tile LODs streamed at a distance don't swallow it; buildings still occlude.
        scratch.eye.z = -Math.min(25, Math.max(3, dist * 0.015));
        b.eyeOffset = scratch.eye;
        b.width = spr.wM * kl * grow;
        b.height = spr.hM * kf * grow;
        if (v.alpha < 1 || b.color.alpha !== 1) {
          v.color.alpha = v.alpha;
          b.color = v.color;
        }
        b.show = true;
      }
    }

    // ---- per-frame driver ----

    function tick() {
      const now = performance.now();
      const dtReal = lastFrame ? Math.min(0.1, (now - lastFrame) / 1000) : 0;
      lastFrame = now;
      if (!graph || !collection) return;

      if (now - lastFocusAt > 250) {
        updateFocus();
        lastFocusAt = now;
      }
      collection.show = !hidden;
      const playing = settings.get('traffic.playing');
      if (hidden) {
        render.setAnimating('traffic', false);
        return;
      }

      const moved = Math.hypot(focus.x - lastNearFocus.x, focus.y - lastNearFocus.y);
      const resized = Math.abs(focus.radius - lastNearFocus.radius) > 0.2 * lastNearFocus.radius;
      if (moved > 150 || resized || (nearDirty && now - lastNearAt > 500) || now - lastNearAt > 3000) refreshNear();
      // Only redraw every frame while there is something to move (not over open sea).
      render.setAnimating('traffic', playing && (active > 0 || near.total > 0));

      const hour = env.hour ?? 12;
      const density = densityAt(hour);
      const target = Math.round(settings.get('traffic.count') * density);
      for (let n = 0; n < MAX_SPAWN_PER_FRAME && active < target; n++) if (!spawn()) break;
      // Too many (evening thinning out or count lowered): let the extras turn off.
      let dying = 0;
      for (const v of vehicles) if (v.active && v.dying) dying++;
      if (active - dying > target) {
        let extra = active - dying - target;
        for (const v of vehicles) {
          if (extra <= 0) break;
          if (v.active && !v.dying) {
            v.dying = true;
            extra--;
          }
        }
      }

      if (now - lastFlashAt > 300) {
        flash = !flash;
        lastFlashAt = now;
      }
      if (playing && dtReal > 0) {
        // Rush hour: traffic is slower.
        const rush = 1 - 0.3 * Math.max(0, density - 0.7) / 0.3;
        let dt = dtReal * settings.get('traffic.speed');
        while (dt > 1e-4) {
          const step = Math.min(MAX_STEP, dt);
          simulate(step, rush);
          dt -= step;
        }
      }
      updateBillboards(playing ? dtReal : 1); // paused: no fades, show/remove at once

      if (now - lastStatsAt > 1000) {
        lastStatsAt = now;
        const hh = Math.floor(hour);
        const mm = String(Math.floor((hour - hh) * 60)).padStart(2, '0');
        statsEl.textContent = `${active} vehicles · ${Math.round(density * 100)}% density at ${hh}:${mm}`;
        if (selected) updateCard();
      }
    }

    // ---- info card ----

    function cardHtml(v) {
      const road = ROAD[v.e.k] || ROAD.tertiary;
      const rows = [
        ['Road', v.e.name || '(unnamed)'],
        ['Road type', road.label + (v.e.oneway ? ', one-way' : '')],
        ['Speed', `<span data-traffic-speed>${Math.round(v.v * 3.6)} km/h</span>`],
        ['Limit (assumed)', `${road.kmh} km/h`],
      ];
      return (
        `<table class="props">${rows.map(([k, val]) => `<tr><th>${k}</th><td>${k === 'Speed' ? val : ui.escape(val)}</td></tr>`).join('')}</table>` +
        '<p class="muted">Simulated vehicle, not live data.</p>'
      );
    }
    let cardBody = null; // info-panel body showing the selected vehicle
    function updateCard() {
      // The card is gone once the panel is closed or shows something else.
      const el = cardBody?.isConnected ? cardBody.querySelector('[data-traffic-speed]') : null;
      if (!el || !selected?.active) {
        selected = null;
        return;
      }
      el.textContent = `${Math.round(selected.v * 3.6)} km/h`;
    }
    events.on('pick', (picked) => {
      if (!collection || !picked || picked.collection !== collection || !picked.id?.active) return;
      selected = picked.id;
      cardBody = ui.showInfo({ title: TYPES[selected.type].label, html: cardHtml(selected) });
    });

    // ---- on / off ----

    async function loadGraph() {
      loading ??= fetchJson(DATA_URL).then((json) => {
        graph = buildGraph(json);
        console.info(`[traffic] road graph: ${graph.edges.length} edges`);
      });
      return loading;
    }

    function onTime() {
      night = !!env.isNight;
      render.request();
    }
    let offTime = null;

    async function apply(on) {
      if (on) {
        if (settings.get('traffic.count') === 0) settings.set('traffic.count', 100);
        try {
          await loadGraph();
        } catch (err) {
          console.error('[traffic] could not load road data', err);
          ui.toast('Traffic: could not load the road network (data/roads_major.geojson).', { kind: 'error' });
          loading = null;
          settings.set('traffic.enabled', false);
          return;
        }
        if (!settings.get('traffic.enabled') || collection) return; // toggled off while loading
        collection = scene.primitives.add(new Cesium.BillboardCollection());
        lastFrame = 0;
        lastFocusAt = 0;
        nearDirty = true;
        night = !!env.isNight;
        offTime = events.on('env:time', onTime);
        removePreRender = scene.preRender.addEventListener(tick);
        ui.legend('traffic', {
          title: 'Traffic',
          items: ['car', 'taxi', 'bus', 'van', 'hgv', 'emergency'].map((t) => ({ color: TYPES[t].color, label: TYPES[t].label })),
        });
      } else {
        removePreRender?.();
        removePreRender = null;
        offTime?.();
        offTime = null;
        if (collection) scene.primitives.remove(collection); // destroys it
        collection = null;
        vehicles = [];
        active = 0;
        selected = null;
        ui.removeLegend('traffic');
        statsEl.textContent = defaultNote;
      }
      render.setAnimating('traffic', false); // tick() turns it back on when needed
      render.request();
    }

    settings.onChange('traffic.enabled', apply);
    settings.onChange('traffic.count', (n) => {
      trimPool(n);
      render.request();
    });
    settings.onChange('traffic.playing', (p) => {
      if (!p) render.setAnimating('traffic', false);
      lastFrame = 0;
      render.request();
    });
    if (settings.get('traffic.enabled')) apply(true);
  },
};
