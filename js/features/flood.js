// Flood scenarios: tides, storm surges and sea-level rise on the Mersey.
//
// What it does
//   * A water level (metres above Ordnance Datum Newlyn) chosen from a slider
//     or from scenario presets for the Liverpool tide gauge (below).
//   * Visualisation: ONE full-screen PostProcessStage. It rebuilds each
//     pixel's position from the depth texture (in a local east/north/up frame,
//     so float precision is fine), compares its height with the flood level and
//     tints submerged surfaces by depth (light cyan -> navy) with a crisp
//     waterline. It works on the 3D tiles and anything else in the scene
//     without touching tileset shaders (lighting.js owns customShader).
//   * Connectivity: data/flood_dem.bin (tools/build-flood.mjs) is a 25 m
//     ground-height grid baked from the tiles. When the level changes, a flood
//     fill from the Mersey finds the low ground actually connected to the
//     river; the result is uploaded as a small mask texture so inland hollows
//     below the level stay dry. The same pass computes the statistics shown in
//     the panel (area, depths, landmarks, km of major road).
//   * "Play tide" sweeps low water -> scenario -> low water over 20 s.
//   * Probe: click a point to read the ground height and water depth there.
//
// Cost: nothing at all when off (no stage, no texture, no listeners). When on,
// one cheap full-screen pass; the scene only renders continuously while the
// tide is playing or, on the High preset, while animated ripples are visible.
//
// Heights: the 3D tiles use WGS84 ellipsoid heights. Ordnance Datum Newlyn is
// ~51.8 m above the ellipsoid here (OSGM15 geoid-ellipsoid separation around
// Liverpool is roughly 51.6-51.9 m; the river in the photogrammetry, at
// ~53.5 m ellipsoid, then sits at ~1.7 m ODN, a plausible mid-tide). Treat
// all conversions as approximate (+-0.2 m).

import { fetchJson } from '../core/geo.js';

const DEM_JSON = 'data/flood_dem.json';
const DEM_BIN = 'data/flood_dem.bin';
const PLACES = 'data/places.json';
const ROADS = 'data/roads_major.geojson';

/** Ellipsoid height = ODN height + ODN_TO_ELLIPSOID (approximate, see above). */
const ODN_TO_ELLIPSOID = 51.8;

// ---- scenarios (metres above ODN, all approximate) ----
// Liverpool (Gladstone Dock) tide gauge. Chart Datum there is ~4.93 m below
// ODN; Admiralty Tide Tables / NTSLF give, relative to Chart Datum, roughly:
// LAT 0, MLWS 0.9, MSL 5.2, MHWS 9.3, HAT 10.3 m.
// Extreme level: Environment Agency Coastal Flood Boundary dataset (2018) puts
// the 1-in-200-year (0.5 % AEP) still water level on the Liverpool waterfront
// at around 6.0-6.2 m ODN (surge + tide, no waves).
// Sea-level rise: UKCP18 marine projections for Liverpool, relative to
// 1981-2000: 2050 about +0.2 m (RCP2.6, 50th pct) to +0.35 m (RCP8.5, 95th
// pct); 2100 about +0.45 m (RCP2.6, 50th) to +1.1 m (RCP8.5, 95th).
const EXTREME_200 = 6.1;
const LOW_WATER = -4.0; // MLWS
const MHWS = 4.4;
const SCENARIOS = [
  { id: 'mlws', label: 'Low water (MLWS)', level: LOW_WATER, info: 'Mean Low Water Springs ≈ −4.0 m ODN (0.9 m above Chart Datum). The photogrammetry still shows the river at its capture level.' },
  { id: 'msl', label: 'Mean sea level (today)', level: 0.2, info: 'Mean sea level at Liverpool ≈ +0.2 m ODN. Below the river level in the 3D capture, so nothing floods.' },
  { id: 'capture', label: 'Level in the 3D capture', level: 1.7, info: 'The Mersey in the photogrammetry is at ≈ 53.5 m ellipsoid ≈ +1.7 m ODN (mid-tide).' },
  { id: 'mhws', label: 'Mean High Water Springs', level: MHWS, info: 'MHWS ≈ +4.4 m ODN (≈ 9.3 m above Chart Datum): an ordinary spring high tide.' },
  { id: 'hat', label: 'Highest Astronomical Tide', level: 5.4, info: 'HAT ≈ +5.4 m ODN (≈ 10.3 m above Chart Datum): the highest tide without weather effects.' },
  { id: 'extreme', label: '1-in-200-year surge', level: EXTREME_200, info: '0.5 % annual chance extreme still water level ≈ +6.1 m ODN (Environment Agency Coastal Flood Boundary dataset, order of magnitude; no waves).' },
  { id: '2050lo', label: '1-in-200 + 2050 low SLR', level: EXTREME_200 + 0.2, info: '1-in-200-year level + UKCP18 sea-level rise by 2050, low emissions (RCP2.6 median ≈ +0.2 m).' },
  { id: '2050hi', label: '1-in-200 + 2050 high SLR', level: EXTREME_200 + 0.35, info: '1-in-200-year level + UKCP18 sea-level rise by 2050, high emissions (RCP8.5 95th percentile ≈ +0.35 m).' },
  { id: '2100lo', label: '1-in-200 + 2100 low SLR', level: EXTREME_200 + 0.45, info: '1-in-200-year level + UKCP18 sea-level rise by 2100, low emissions (RCP2.6 median ≈ +0.45 m).' },
  { id: '2100hi', label: '1-in-200 + 2100 high SLR', level: EXTREME_200 + 1.1, info: '1-in-200-year level + UKCP18 sea-level rise by 2100, high emissions (RCP8.5 95th percentile ≈ +1.1 m).' },
  { id: 'custom', label: 'Custom level', level: null, info: 'Set any level with the slider.' },
];
const scenarioById = Object.fromEntries(SCENARIOS.map((s) => [s.id, s]));

const TIDE_SECONDS = 20;
const RECOMPUTE_DEBOUNCE_MS = 150;
const PLAY_RECOMPUTE_MS = 250;
const RIPPLE_MAX_HEIGHT = 15000; // camera height above which ripples aren't worth animating

const SHADER = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform sampler2D u_mask;      // connected flood extent, 1 texel per DEM cell: 1 = land (dilated), ~0.45 = river / docks
uniform mat4 u_eyeToLocal;     // eye -> east/north/up metres at the DEM origin
uniform vec4 u_grid;           // x0, y0, 1/width, 1/height (m)
uniform vec2 u_curv;           // 1/2N, 1/2M: height = up + e^2/2N + n^2/2M
uniform float u_level;         // water level, ellipsoid height (m)
uniform float u_opacity;
uniform float u_light;         // 0.3 at night .. 1 by day
uniform float u_time;
in vec2 v_textureCoordinates;

const float MAX_DEPTH = 20.0;  // deeper than this = not ground (e.g. the globe at 0 m)

vec3 depthColor(float d) {
  vec3 c = mix(vec3(0.62, 0.93, 0.98), vec3(0.22, 0.68, 0.92), smoothstep(0.0, 0.5, d));
  c = mix(c, vec3(0.07, 0.34, 0.70), smoothstep(0.5, 2.0, d));
  return mix(c, vec3(0.02, 0.09, 0.32), smoothstep(2.0, 5.0, d));
}

void main() {
  vec4 color = texture(colorTexture, v_textureCoordinates);
  float raw = texture(depthTexture, v_textureCoordinates).r;
  vec3 p = vec3(0.0);
  float depth = -100.0;
  if (raw < 1.0) {
    vec4 eye = czm_windowToEyeCoordinates(gl_FragCoord.xy, raw);
    p = (u_eyeToLocal * vec4(eye.xyz / eye.w, 1.0)).xyz;
    depth = u_level - (p.z + p.x * p.x * u_curv.x + p.y * p.y * u_curv.y);
  }
  // Depth change per pixel: keeps the waterline a constant ~1.5 px wide.
  float aa = clamp(fwidth(depth), 0.01, 1.0);
  out_FragColor = color;
  if (raw >= 1.0 || depth < -2.0 * aa || depth > MAX_DEPTH) return;

  vec2 uv = (p.xy - u_grid.xy) * u_grid.zw;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return;
  float mv = texture(u_mask, uv).r;
  float m = smoothstep(0.15, 0.35, mv);
  if (m <= 0.0) return;
  // Permanent water (the Mersey, docks) gets a lighter tint than flooded land.
  float landTint = mix(0.2, 1.0, smoothstep(0.5, 0.9, mv));

  float d = max(depth, 0.0);
  vec3 water = depthColor(d);

  // Sky sheen on the (virtual) water surface: Fresnel on the view angle.
  vec3 cam = u_eyeToLocal[3].xyz;
  vec3 dir = normalize(p - cam);
  vec3 n = vec3(0.0, 0.0, 1.0);
#ifdef RIPPLES
  // Where the view ray meets the water plane, so ripples don't smear over walls.
  float zl = u_level - (p.x * p.x * u_curv.x + p.y * p.y * u_curv.y);
  float t = dir.z < -1e-3 ? (zl - cam.z) / dir.z : length(p - cam);
  vec2 s = cam.xy + dir.xy * t;
  float fade = 1.0 - smoothstep(250.0, 2500.0, t);
  vec2 g = vec2(
    cos(s.x * 0.31 + u_time * 1.3) + 0.6 * cos((s.x + s.y) * 0.73 + u_time * 2.1) + 0.3 * cos((s.x - 0.4 * s.y) * 1.9 - u_time * 2.9),
    cos(s.y * 0.27 - u_time * 1.1) + 0.6 * cos((s.x + s.y) * 0.73 + u_time * 2.1) + 0.3 * cos((s.y + 0.3 * s.x) * 1.7 + u_time * 2.5));
  n = normalize(vec3(-g * 0.06 * fade, 1.0));
#endif
  float cosI = clamp(dot(n, -dir), 0.0, 1.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - cosI, 5.0);
  vec3 sky = mix(vec3(0.62, 0.72, 0.82), vec3(0.35, 0.5, 0.7), cosI);
  water = mix(water, sky, fresnel * 0.6) * u_light;

  float wet = smoothstep(-aa, aa, depth);
  float alpha = mix(0.5, 0.88, smoothstep(0.0, 4.0, d)) * u_opacity * landTint;
  vec3 c = mix(color.rgb, water, alpha * wet * m);
  float line = 1.0 - smoothstep(0.0, 1.5 * aa, abs(depth));
  c = mix(c, vec3(0.88, 0.98, 1.0) * u_light, line * m * landTint * 0.85 * u_opacity);
  out_FragColor = vec4(c, color.a);
}
`;

const CSS = `
.flood-stats { font-size: 12px; line-height: 1.45; margin-top: 2px; }
.flood-stats .flood-kpis { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; margin: 4px 0 6px; }
.flood-stats .flood-kpi { background: var(--bg-3); border-radius: 6px; padding: 4px 6px; }
.flood-stats .flood-kpi b { display: block; font-size: 14px; color: var(--text); }
.flood-stats .flood-kpi span { color: var(--muted); font-size: 11px; }
.flood-stats ul { margin: 2px 0 4px; padding-left: 16px; }
.flood-stats li { margin: 1px 0; }
.flood-stats .flood-link { background: none; border: 0; padding: 0; color: var(--text); cursor: pointer; text-decoration: underline dotted; font: inherit; }
.flood-stats .flood-muted { color: var(--muted); }
.flood-level { font-size: 11.5px; color: var(--muted); margin-top: -2px; }
.flood-level b { color: var(--text); }
.flood-btn-on { background: var(--primary) !important; }
`;

export default {
  id: 'flood',
  title: 'Flood scenarios',

  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env } = ctx;
    const el = ui.el;

    if (!document.getElementById('flood-style')) document.head.append(el('style', { id: 'flood-style', text: CSS }));

    // ---- settings ----
    settings.define('flood.enabled', false, { resetBefore: 2 });
    settings.define('flood.scenario', 'extreme');
    settings.define('flood.level', EXTREME_200); // m ODN
    settings.define('flood.animate', false, { presets: { low: false, medium: false, high: true } });
    settings.define('flood.opacity', 0.85);

    // ---- UI ----
    const sec = ui.section('flood', 'Flood scenarios', { group: 'environment', icon: '🚨', order: 42 });
    sec.toggle('Show flood scenario', 'flood.enabled', { cost: 'low', hint: 'Tint ground below the chosen water level that is connected to the Mersey' });
    sec.select('Scenario', 'flood.scenario', SCENARIOS.map((s) => ({ value: s.id, label: s.level === null ? s.label : `${s.label} (${fmtODN(s.level)})` })));
    sec.slider('Water level', 'flood.level', {
      min: -5,
      max: 10,
      step: 0.1,
      format: (v) => `${v.toFixed(1)} m ODN`,
      hint: 'Still water level in metres above Ordnance Datum Newlyn',
    });
    const levelLine = el('div', { class: 'flood-level' });
    sec.body.append(levelLine);
    const infoNote = sec.note('');
    const [playBtn, probeBtn] = sec.buttons([
      { label: '▶ Play tide', onClick: () => (playing ? stopPlay() : startPlay()), hint: `Sweep from low water to the chosen level and back over ${TIDE_SECONDS} s` },
      { label: '📍 Probe depth', onClick: () => (probing ? stopProbe() : startProbe()), hint: 'Click a point to read the ground height and water depth (Esc to stop)' },
    ]);
    sec.toggle('Animated ripples', 'flood.animate', { cost: 'medium', hint: 'Moving ripples on the flood water (redraws every frame while flood water is in view)' });
    sec.slider('Opacity', 'flood.opacity', { min: 0.2, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%` });
    const statsEl = el('div', { class: 'flood-stats' });
    sec.body.append(statsEl);
    sec.note(
      'Levels are approximate: tide levels for Liverpool (Gladstone Dock), ' +
        'the extreme from the Environment Agency Coastal Flood Boundary dataset, sea-level rise from UKCP18. ' +
        `ODN ≈ ellipsoid − ${ODN_TO_ELLIPSOID} m. Ground heights are a 25 m grid from the 3D model; defences, drains and lock gates are not modelled. Not for flood-risk decisions.`,
    );

    const setNote = (text) => (infoNote.firstChild.textContent = text);

    function fmtODN(v) {
      return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)} m`;
    }

    // ---- state ----
    let dem = null; // { nx, ny, cell, x0, y0, h: Float32Array, flags: Uint8Array, ... }
    let loading = null;
    let places = [];
    let roadSamples = null; // { cell: Int32Array, h: Float32Array, w: Float32Array, name: [] }
    let stage = null;
    let maskTexture = null;
    let maskBytes = null;
    let flooded = null;
    let queue = null;
    let floodedCells = 0;
    let lastComputed = NaN;
    let currentLevel = settings.get('flood.level'); // m ODN; differs from the setting while the tide plays
    let light = 1;
    let time = 0;
    let unsubs = []; // listeners that only exist while enabled
    let removePreRender = null;
    let debounce = null;
    let playing = null; // { start, from, to, lastCompute }
    let probing = false;
    let probeHandler = null;
    let probePoints = null;
    let animating = false;

    // Local east/north/up frame of the DEM (same as tools/build-flood.mjs).
    let worldToLocal = null;
    const eyeToLocal = new Cesium.Matrix4();

    const uniforms = {
      u_mask: () => maskTexture,
      u_eyeToLocal: () => Cesium.Matrix4.multiply(worldToLocal, scene.camera.inverseViewMatrix, eyeToLocal),
      u_grid: () => grid,
      u_curv: () => curv,
      u_level: () => currentLevel + ODN_TO_ELLIPSOID,
      u_opacity: () => settings.get('flood.opacity'),
      u_light: () => light,
      u_time: () => time,
    };
    let grid = new Cesium.Cartesian4();
    let curv = new Cesium.Cartesian2();

    // ---- data ----
    function loadAll() {
      loading ??= (async () => {
        const [header, buf] = await Promise.all([
          fetchJson(DEM_JSON),
          fetch(DEM_BIN).then((r) => {
            if (!r.ok) throw new Error(`${DEM_BIN}: HTTP ${r.status}`);
            return r.arrayBuffer();
          }),
        ]);
        const n = header.nx * header.ny;
        const raw = new Int16Array(buf);
        if (raw.length !== n) throw new Error(`${DEM_BIN}: expected ${n} cells, got ${raw.length}`);
        const h = new Float32Array(n);
        const flags = new Uint8Array(n);
        for (let c = 0; c < n; c++) {
          const v = raw[c];
          if (v === header.nodata) h[c] = NaN;
          else {
            h[c] = (v >> 2) / 10;
            flags[c] = v & 3;
          }
        }
        const origin = Cesium.Cartesian3.fromDegrees(header.origin.lon, header.origin.lat, header.origin.height || 0);
        worldToLocal = Cesium.Matrix4.inverseTransformation(Cesium.Transforms.eastNorthUpToFixedFrame(origin), new Cesium.Matrix4());
        grid = new Cesium.Cartesian4(header.x0, header.y0, 1 / (header.nx * header.cell), 1 / (header.ny * header.cell));
        curv = new Cesium.Cartesian2(header.curvature.inv2N, header.curvature.inv2M);
        dem = { ...header, h, flags, wet: null };
        flooded = new Uint8Array(n);
        queue = new Int32Array(n);
        maskBytes = new Uint8Array(n);
        // "Normally wet": mapped water plus the foreshore / mudflats that an
        // ordinary spring tide (MHWS) already reaches. Excluded from the
        // flooded-land statistics and drawn with the lighter water tint.
        floodFill(MHWS + ODN_TO_ELLIPSOID);
        dem.wet = Uint8Array.from(flooded, (v, c) => (v || flags[c] ? 1 : 0));

        // Landmarks and roads are optional extras.
        const [pl, roads] = await Promise.all([fetchJson(PLACES).catch(() => null), fetchJson(ROADS).catch(() => null)]);
        places = (pl?.places || [])
          .map((p) => ({ id: p.id, name: p.short || p.name, lon: p.lon, lat: p.lat, cell: cellOf(p.lon, p.lat), camera: p.camera }))
          .filter((p) => p.cell >= 0);
        if (roads) roadSamples = buildRoadSamples(roads);
      })();
      return loading;
    }

    const scratch = new Cesium.Cartesian3();
    /** Local east/north (m) of a lon/lat. */
    function localXY(lon, lat) {
      const w = Cesium.Cartesian3.fromDegrees(lon, lat, 0, Cesium.Ellipsoid.WGS84, scratch);
      const p = Cesium.Matrix4.multiplyByPoint(worldToLocal, w, scratch);
      return [p.x, p.y];
    }
    /** DEM cell index of a lon/lat, or -1 outside the grid. */
    function cellOf(lon, lat) {
      const [x, y] = localXY(lon, lat);
      const i = Math.floor((x - dem.x0) / dem.cell);
      const j = Math.floor((y - dem.y0) / dem.cell);
      return i < 0 || j < 0 || i >= dem.nx || j >= dem.ny ? -1 : j * dem.nx + i;
    }

    /** Points every ~40 m along the major roads, with baked road heights where present. */
    function buildRoadSamples(gj) {
      const cells = [], hs = [], ws = [], names = [];
      const R = 6371008.8;
      const mPerLon = (Math.PI / 180) * R * Math.cos((53.4 * Math.PI) / 180);
      const mPerLat = (Math.PI / 180) * R;
      for (const f of gj.features) {
        const p = f.properties || {};
        if (p.t) continue; // tunnels: never shown, and their portals aren't in the DEM
        const coords = f.geometry?.coordinates;
        if (!coords || coords.length < 2) continue;
        const seg = [];
        let len = 0;
        for (let i = 1; i < coords.length; i++) {
          const d = Math.hypot((coords[i][0] - coords[i - 1][0]) * mPerLon, (coords[i][1] - coords[i - 1][1]) * mPerLat);
          seg.push(d);
          len += d;
        }
        if (len <= 0) continue;
        const n = Array.isArray(p.h) && p.h.length > 1 ? p.h.length - 1 : Math.max(1, Math.ceil(len / 40));
        const step = len / n;
        let si = 0, acc = 0;
        for (let j = 0; j <= n; j++) {
          const d = j * step;
          while (si < seg.length - 1 && acc + seg[si] < d) acc += seg[si++];
          const t = seg[si] > 0 ? Math.min(1, (d - acc) / seg[si]) : 0;
          const lon = coords[si][0] + (coords[si + 1][0] - coords[si][0]) * t;
          const lat = coords[si][1] + (coords[si + 1][1] - coords[si][1]) * t;
          const c = cellOf(lon, lat);
          if (c < 0) continue;
          cells.push(c);
          hs.push(Array.isArray(p.h) && p.h.length === n + 1 ? p.h[j] / 10 : NaN);
          ws.push(j === 0 || j === n ? step / 2 : step);
          names.push(p.n || '');
        }
      }
      return { cell: Int32Array.from(cells), h: Float32Array.from(hs), w: Float32Array.from(ws), name: names };
    }

    // ---- flood fill + statistics ----
    /** Cells connected to the Mersey below ellipsoid height L -> flooded[]; returns the count. */
    function floodFill(L) {
      const { nx, ny, h, flags } = dem;
      const n = nx * ny;
      flooded.fill(0);
      let qh = 0, qt = 0;
      for (let c = 0; c < n; c++) {
        if (flags[c] & 1 && h[c] < L) {
          flooded[c] = 1;
          queue[qt++] = c;
        }
      }
      while (qh < qt) {
        const c = queue[qh++];
        const i = c % nx;
        const tryCell = (d) => {
          if (!flooded[d] && h[d] < L) {
            flooded[d] = 1;
            queue[qt++] = d;
          }
        };
        if (i > 0) tryCell(c - 1);
        if (i < nx - 1) tryCell(c + 1);
        if (c >= nx) tryCell(c - nx);
        if (c < n - nx) tryCell(c + nx);
      }
      return qt;
    }

    function compute(levelODN) {
      if (!dem) return null;
      const L = levelODN + ODN_TO_ELLIPSOID;
      const { nx, ny, h, wet } = dem;
      const n = nx * ny;
      floodedCells = floodFill(L);

      // Mask = flood extent grown by one cell: the shader's per-pixel height
      // test draws the real waterline, the mask only keeps disconnected hollows dry.
      maskBytes.fill(0);
      for (let c = 0; c < n; c++) if (flooded[c] && wet[c]) maskBytes[c] = 115; // river, docks, foreshore
      let landCells = 0, depthSum = 0;
      const depths = [];
      for (let c = 0; c < n; c++) {
        if (!flooded[c] || wet[c]) continue;
        const i = c % nx, j = (c - i) / nx;
        for (let dj = -1; dj <= 1; dj++) {
          const jj = j + dj;
          if (jj < 0 || jj >= ny) continue;
          for (let di = -1; di <= 1; di++) {
            const ii = i + di;
            if (ii >= 0 && ii < nx) maskBytes[jj * nx + ii] = 255;
          }
        }
        landCells++;
        const d = L - h[c];
        depthSum += d;
        depths.push(d);
      }
      // "Max" depth as the 98th percentile: single deep cells are usually mesh artefacts.
      depths.sort((a, b) => a - b);
      const maxDepth = depths.length ? depths[Math.floor((depths.length - 1) * 0.98)] : 0;

      // Landmarks: water within one cell (a landmark's own cell is often its roof).
      const hitPlaces = [];
      for (const p of places) {
        const i = p.cell % nx, j = (p.cell - i) / nx;
        let best = -Infinity;
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            const ii = i + di, jj = j + dj;
            if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
            const c = jj * nx + ii;
            if (flooded[c] && !wet[c]) best = Math.max(best, L - h[c]);
          }
        }
        if (best > 0) hitPlaces.push({ ...p, depth: best });
      }
      hitPlaces.sort((a, b) => b.depth - a.depth);

      // Major roads: a sample is under water when the road surface is below the
      // level and its cell is inside the (dilated) connected extent.
      let roadM = 0;
      const byName = new Map();
      if (roadSamples) {
        const { cell, h: rh, w, name } = roadSamples;
        for (let k = 0; k < cell.length; k++) {
          const c = cell[k];
          if (!maskBytes[c]) continue;
          const g = Number.isNaN(rh[k]) ? h[c] : rh[k];
          if (!(g < L)) continue;
          roadM += w[k];
          if (name[k]) byName.set(name[k], (byName.get(name[k]) || 0) + w[k]);
        }
      }
      const roads = [...byName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);

      lastComputed = levelODN;
      const area = (landCells * dem.cell * dem.cell) / 1e6;
      return { levelODN, area, meanDepth: landCells ? depthSum / landCells : 0, maxDepth, places: hitPlaces, roadKm: roadM / 1000, roads };
    }

    function uploadMask() {
      if (!maskTexture || !maskBytes) return;
      maskTexture.copyFrom({ source: { width: dem.nx, height: dem.ny, arrayBufferView: maskBytes } });
      if (stage) stage.enabled = floodedCells > 0;
      updateAnimating();
      render.request();
    }

    function recompute(levelODN) {
      const t0 = performance.now();
      const stats = compute(levelODN);
      if (!stats) return;
      uploadMask();
      showStats(stats, performance.now() - t0);
    }

    function scheduleRecompute() {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        if (settings.get('flood.enabled') && dem && !playing) recompute(currentLevel);
      }, RECOMPUTE_DEBOUNCE_MS);
    }

    // ---- panel ----
    function updateLevelLine() {
      const e = currentLevel + ODN_TO_ELLIPSOID;
      levelLine.innerHTML = `<b>${fmtODN(currentLevel)} ODN</b> ≈ ${e.toFixed(1)} m above the WGS84 ellipsoid (3D tiles)${playing ? ' · tide playing' : ''}`;
    }

    function showStats(s) {
      const kpi = (value, label) => `<div class="flood-kpi"><b>${value}</b><span>${label}</span></div>`;
      const esc = ui.escape;
      let html = `<div class="flood-kpis">${kpi(`${s.area.toFixed(2)} km²`, 'normally-dry land flooded')}${kpi(`${s.roadKm.toFixed(1)} km`, 'major roads flooded')}${kpi(
        s.area > 0 ? `${s.meanDepth.toFixed(1)} m` : '–',
        'mean depth',
      )}${kpi(s.area > 0 ? `${s.maxDepth.toFixed(1)} m` : '–', 'max depth (98th pct)')}</div>`;
      if (s.places.length) {
        html += `<div>Landmarks affected:</div><ul>${s.places
          .map((p) => `<li><button class="flood-link" data-place="${esc(p.id)}">${esc(p.name)}</button> <span class="flood-muted">up to ${p.depth.toFixed(1)} m</span></li>`)
          .join('')}</ul>`;
      } else html += `<div class="flood-muted">No landmarks reached.</div>`;
      if (s.roads.length) {
        html += `<div>Roads most affected:</div><ul>${s.roads.map(([n, m]) => `<li>${esc(n)} <span class="flood-muted">${(m / 1000).toFixed(2)} km</span></li>`).join('')}</ul>`;
      }
      statsEl.innerHTML = html;
    }

    statsEl.addEventListener('click', (e) => {
      const id = e.target?.dataset?.place;
      const p = id && places.find((q) => q.id === id);
      if (!p) return;
      const c = p.camera;
      const dest = c ? Cesium.Cartesian3.fromDegrees(c.lon, c.lat, c.height) : Cesium.Cartesian3.fromDegrees(p.lon, p.lat - 0.004, 400);
      scene.camera.flyTo({
        destination: dest,
        orientation: { heading: Cesium.Math.toRadians(c?.heading ?? 0), pitch: Cesium.Math.toRadians(c?.pitch ?? -30), roll: 0 },
        duration: 2,
      });
    });

    function updateScenarioNote() {
      const s = scenarioById[settings.get('flood.scenario')] || scenarioById.custom;
      setNote(s.info);
    }

    // ---- environment ----
    function updateLight() {
      const elev = Number.isFinite(env.sunElevationDeg) ? env.sunElevationDeg : 45;
      const day = Cesium.Math.clamp((elev + 6) / 16, 0, 1);
      light = 0.3 + 0.7 * day;
      render.request();
    }

    // ---- animation (tide playback and ripples) ----
    function ripplesWanted() {
      return !!stage && settings.get('flood.animate') && floodedCells > 0 && scene.camera.positionCartographic.height < RIPPLE_MAX_HEIGHT;
    }

    function updateAnimating() {
      const on = settings.get('flood.enabled') && (!!playing || ripplesWanted());
      if (on === animating) return;
      animating = on;
      render.setAnimating('flood', on);
      if (on && !removePreRender) removePreRender = scene.preRender.addEventListener(tick);
      else if (!on && removePreRender) {
        removePreRender();
        removePreRender = null;
      }
    }

    function tick() {
      const now = performance.now();
      time = now / 1000;
      if (!playing) return;
      const t = (now - playing.start) / 1000;
      if (t >= TIDE_SECONDS) {
        stopPlay();
        return;
      }
      currentLevel = playing.from + ((playing.to - playing.from) * (1 - Math.cos((2 * Math.PI * t) / TIDE_SECONDS))) / 2;
      updateLevelLine();
      if (now - playing.lastCompute > PLAY_RECOMPUTE_MS) {
        playing.lastCompute = now;
        recompute(currentLevel);
      }
    }

    function startPlay() {
      if (!settings.get('flood.enabled')) settings.set('flood.enabled', true);
      const to = settings.get('flood.level');
      playing = { start: performance.now(), from: Math.min(LOW_WATER, to - 1), to, lastCompute: 0 };
      playBtn.textContent = '■ Stop tide';
      playBtn.classList.add('flood-btn-on');
      updateAnimating();
    }

    function stopPlay() {
      if (!playing) return;
      playing = null;
      playBtn.textContent = '▶ Play tide';
      playBtn.classList.remove('flood-btn-on');
      currentLevel = settings.get('flood.level');
      updateLevelLine();
      if (dem && settings.get('flood.enabled')) recompute(currentLevel);
      updateAnimating();
    }

    // ---- probe tool ----
    function onKey(e) {
      if (e.key !== 'Escape') return;
      // Esc in a text field (e.g. the search box) belongs to that field.
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      stopProbe();
    }

    function startProbe() {
      if (!settings.get('flood.enabled')) settings.set('flood.enabled', true);
      ctx.tool.claim('flood', () => stopProbe(true));
      probing = true;
      probeBtn.classList.add('flood-btn-on');
      probeBtn.textContent = '📍 Click a point… (Esc)';
      scene.canvas.style.cursor = 'crosshair';
      probeHandler = new Cesium.ScreenSpaceEventHandler(scene.canvas);
      probeHandler.setInputAction((e) => probeAt(e.position), Cesium.ScreenSpaceEventType.LEFT_CLICK);
      probeHandler.setInputAction(() => stopProbe(), Cesium.ScreenSpaceEventType.RIGHT_CLICK);
      window.addEventListener('keydown', onKey, true);
    }

    /** fromRelease: another tool took the mouse (don't release it again). */
    function stopProbe(fromRelease = false) {
      if (!probing) return;
      probing = false;
      probeHandler?.destroy();
      probeHandler = null;
      window.removeEventListener('keydown', onKey, true);
      scene.canvas.style.cursor = '';
      probeBtn.classList.remove('flood-btn-on');
      probeBtn.textContent = '📍 Probe depth';
      if (probePoints) {
        scene.primitives.remove(probePoints);
        probePoints = null;
      }
      if (!fromRelease) ctx.tool.release('flood');
      render.request();
    }

    function probeAt(pos) {
      if (!scene.pickPositionSupported) return;
      const world = scene.pickPosition(pos);
      if (!world) {
        ui.toast('No surface there: click on the 3D city.', { kind: 'warn' });
        return;
      }
      const carto = Cesium.Cartographic.fromCartesian(world);
      const lon = Cesium.Math.toDegrees(carto.longitude), lat = Cesium.Math.toDegrees(carto.latitude);
      if (!probePoints) probePoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());
      probePoints.removeAll();
      probePoints.add({ position: world, pixelSize: 10, color: Cesium.Color.fromCssColorString('#0fe580'), outlineColor: Cesium.Color.BLACK, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY });
      render.request();

      const L = currentLevel + ODN_TO_ELLIPSOID;
      const surf = carto.height;
      const c = dem ? cellOf(lon, lat) : -1;
      const ground = c >= 0 && !Number.isNaN(dem.h[c]) ? dem.h[c] : NaN;
      const connected = c >= 0 && maskBytes?.[c] > 0;
      const depth = L - surf;
      let verdict;
      if (depth <= 0) verdict = `<b>Dry</b>: ${(-depth).toFixed(2)} m above the water level.`;
      else if (depth > 20) verdict = 'No 3D city ground here (outside the loaded tiles).';
      else if (connected) verdict = `<b>Under water: ${depth.toFixed(2)} m deep</b>.`;
      else verdict = `<b>Dry, but ${depth.toFixed(2)} m below the water level</b>: this low ground is not connected to the river at this level.`;
      const row = (k, v) => `<tr><th>${k}</th><td>${v}</td></tr>`;
      ui.showInfo({
        title: 'Flood probe',
        html:
          `<p>${verdict}</p><table class="props">` +
          row('Water level', `${fmtODN(currentLevel)} ODN (${L.toFixed(2)} m ellipsoid)`) +
          row('Clicked surface', `${fmtODN(surf - ODN_TO_ELLIPSOID)} ODN (${surf.toFixed(2)} m ellipsoid)`) +
          row('Ground (25 m cell)', Number.isNaN(ground) ? 'no data' : `${fmtODN(ground - ODN_TO_ELLIPSOID)} ODN`) +
          row('Connected to river', connected ? 'yes' : 'no') +
          row('Position', `${lat.toFixed(5)}, ${lon.toFixed(5)}`) +
          `</table><p class="note">Heights ODN ≈ ellipsoid − ${ODN_TO_ELLIPSOID} m (approximate). Esc or right-click to stop probing.</p>`,
      });
    }

    // ---- on / off ----
    function createStage() {
      maskTexture = new Cesium.Texture({
        context: scene.context,
        width: dem.nx,
        height: dem.ny,
        pixelFormat: Cesium.PixelFormat.LUMINANCE,
        pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE,
        flipY: false,
        source: { width: dem.nx, height: dem.ny, arrayBufferView: maskBytes },
        sampler: new Cesium.Sampler({
          wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE,
          wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE,
          minificationFilter: Cesium.TextureMinificationFilter.LINEAR,
          magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
        }),
      });
      rebuildStage();
    }

    /** (Re)create the stage, with or without the RIPPLES variant. */
    function rebuildStage() {
      if (stage) scene.postProcessStages.remove(stage); // also destroys it
      const header = settings.get('flood.animate') ? '#define RIPPLES\n' : '';
      stage = scene.postProcessStages.add(new Cesium.PostProcessStage({ name: 'flood', fragmentShader: header + SHADER, uniforms }));
      stage.enabled = floodedCells > 0;
      updateAnimating();
      render.request();
    }

    let applying = Promise.resolve();
    function apply(on) {
      applying = applying.then(async () => {
        if (on) {
          if (stage) return;
          setNote('Loading ground-height grid…');
          try {
            await loadAll();
          } catch (err) {
            console.warn('[flood] data unavailable', err);
            setNote(`Flood data could not be loaded (${DEM_BIN}). Run node tools/build-flood.mjs.`);
            return;
          }
          if (!settings.get('flood.enabled')) return; // switched off while loading
          updateScenarioNote();
          createStage();
          updateLight();
          unsubs.push(events.on('env:time', updateLight));
          const camOff = scene.camera.moveEnd.addEventListener(updateAnimating);
          unsubs.push(camOff);
          ui.legend('flood', {
            title: 'Flood depth',
            items: [
              { color: 'rgb(158,237,250)', label: '< 0.3 m' },
              { color: 'rgb(56,173,235)', label: '0.5 – 1 m' },
              { color: 'rgb(18,87,178)', label: '2 m' },
              { color: 'rgb(5,23,82)', label: '> 5 m' },
            ],
          });
          currentLevel = settings.get('flood.level');
          updateLevelLine();
          recompute(currentLevel);
        } else {
          stopPlay();
          stopProbe();
          clearTimeout(debounce);
          for (const off of unsubs) off();
          unsubs = [];
          if (stage) scene.postProcessStages.remove(stage);
          stage = null;
          maskTexture?.destroy();
          maskTexture = null;
          floodedCells = 0;
          ui.removeLegend('flood');
          updateAnimating();
          statsEl.innerHTML = '';
          updateScenarioNote();
          render.request();
        }
      });
      return applying;
    }

    // ---- wiring ----
    settings.onChange('flood.enabled', apply);
    settings.onChange('flood.scenario', (id) => {
      const s = scenarioById[id];
      if (s && s.level !== null) settings.set('flood.level', +s.level.toFixed(2));
      updateScenarioNote();
    });
    settings.onChange('flood.level', (v) => {
      const s = scenarioById[settings.get('flood.scenario')];
      if (s && s.level !== null && Math.abs(s.level - v) > 0.001) settings.set('flood.scenario', 'custom');
      if (!playing) {
        currentLevel = v;
        updateLevelLine();
        render.request();
        scheduleRecompute();
      }
    });
    settings.onChange('flood.animate', () => {
      if (stage) rebuildStage();
    });
    settings.onChange('flood.opacity', () => render.request());

    // A scenario chosen in the URL/storage wins over a stale stored level.
    const s0 = scenarioById[settings.get('flood.scenario')];
    if (s0 && s0.level !== null && Math.abs(s0.level - settings.get('flood.level')) > 0.001) settings.set('flood.level', +s0.level.toFixed(2));
    currentLevel = settings.get('flood.level');
    updateLevelLine();
    updateScenarioNote();
    apply(settings.get('flood.enabled'));

    // For tests / other tools: current state without poking at internals.
    ctx.flood = {
      get level() {
        return currentLevel;
      },
      stats: () => (dem ? compute(currentLevel) : null),
      get floodedCells() {
        return floodedCells;
      },
      get lastComputed() {
        return lastComputed;
      },
    };
  },
};
