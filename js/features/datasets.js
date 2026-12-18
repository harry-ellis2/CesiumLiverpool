// City data layers, ported from MetaLiverpool's Unreal "load-dataset" command
// (pins / bars / heatmap / polygons + a timeline):
//
//  1. LSOA deprivation (IMD 2019): a choropleth draped on the 3D tiles and the
//     globe (one batched GroundPrimitive, per-instance colours), or extruded
//     prisms whose height follows the score. Data: data/lsoa_imd.geojson,
//     built by tools/build-lsoa.mjs.
//  2. Air-quality sensors: coloured columns (one Primitive of cylinders), height
//     and colour by reading (UK DAQI bands for PM), with a date / hour timeline.
//     Readings come through /proxy/airquality/ (jonnyhigham.com/ENVS666). If
//     that fails, the sensor sites from data/air_quality_sensors.csv are shown grey.
//  3. A connector for the MetaLiverpool city-data API (city-data-framework
//     FastAPI) through /proxy/meta/: dataset browser from /index/, points
//     (PointPrimitiveCollection or a draped heatmap), polygons (GroundPrimitive)
//     and lines (GroundPolylinePrimitive). ?set=data.demo:true loads a tiny
//     inline sample instead, to exercise the rendering without the API.
//
// Everything is off by default; when off, nothing is left in the scene.

const LSOA_URL = 'data/lsoa_imd.geojson';
const AQ_CSV_URL = 'data/air_quality_sensors.csv';
const AQ_API = 'proxy/airquality/get_forecast.php';
const META_API = 'proxy/meta/';

// ---------------------------------------------------------------------------
// LSOA / IMD
// ---------------------------------------------------------------------------

// Decile 1 = most deprived 10% of England ... 10 = least deprived. Saturated
// dark red -> amber -> green -> blue so it stays readable over photogrammetry.
const DECILE_COLORS = ['#8b0000', '#c0392b', '#e4572e', '#f28c28', '#f6c445', '#c6dc4a', '#7ac75a', '#2fae7a', '#1f8fa8', '#2c5fb8'];

// value = decile property, score = matching score property (higher = more deprived).
const LSOA_METRICS = [
  { value: 'dec', score: 'imd', label: 'Index of Multiple Deprivation' },
  { value: 'incD', score: 'inc', label: 'Income' },
  { value: 'empD', score: 'emp', label: 'Employment' },
  { value: 'eduD', score: 'edu', label: 'Education & skills' },
  { value: 'heaD', score: 'hea', label: 'Health & disability' },
  { value: 'criD', score: 'cri', label: 'Crime' },
  { value: 'bhsD', score: 'bhs', label: 'Barriers to housing & services' },
  { value: 'envD', score: 'env', label: 'Living environment' },
  { value: 'idcD', score: null, label: 'Children in income deprivation (IDACI)' },
  { value: 'idoD', score: null, label: 'Older people in income deprivation (IDAOPI)' },
];

// ---------------------------------------------------------------------------
// Air quality
// ---------------------------------------------------------------------------

// UK Daily Air Quality Index, bands 1..10.
const DAQI_COLORS = ['#9cff9c', '#31ff00', '#31cf00', '#ffff00', '#ffcf00', '#ff9a00', '#ff6464', '#ff0000', '#990000', '#ce30ff'];
const DAQI_LABELS = ['Low', 'Low', 'Low', 'Moderate', 'Moderate', 'Moderate', 'High', 'High', 'High', 'Very high'];
// Upper bound of bands 1..9 (µg/m³, 24-hour mean); band 10 is above the last.
const DAQI_PM25 = [11, 23, 35, 41, 47, 53, 58, 64, 70];
const DAQI_PM10 = [16, 33, 50, 58, 66, 75, 83, 91, 100];

const TEMP_RAMP = [
  [-5, '#3b4cc0'],
  [5, '#6fa8dc'],
  [12, '#7fd1ae'],
  [18, '#f6d55c'],
  [24, '#f28c28'],
  [30, '#d7191c'],
];
const HUM_RAMP = [
  [30, '#f6e8c3'],
  [60, '#80cdc1'],
  [80, '#35978f'],
  [100, '#01665e'],
];

const AQ_METRICS = {
  pm25: { label: 'PM2.5', field: 'PM2.5', unit: 'µg/m³', bands: DAQI_PM25, mPer: 10 },
  pm10: { label: 'PM10', field: 'PM10.0', unit: 'µg/m³', bands: DAQI_PM10, mPer: 6 },
  pm1: { label: 'PM1 (PM2.5 bands)', field: 'PM1.0', unit: 'µg/m³', bands: DAQI_PM25, mPer: 10 },
  temp: { label: 'Temperature', field: 'Temperature', unit: '°C', ramp: TEMP_RAMP, height: (v) => (v + 10) * 6 },
  hum: { label: 'Humidity', field: 'Humidity', unit: '%', ramp: HUM_RAMP, height: (v) => v * 2.5 },
};

const NO_DATA_COLOR = '#8a8a96';
const DEFAULT_GROUND_M = 60; // typical ellipsoid height of the Liverpool tiles' ground
const MS_HOUR = 3600 * 1000;

// Palette for MetaLiverpool API layers (dashboard-ish, distinct on photogrammetry).
const META_COLORS = ['#635bff', '#0fe580', '#ff6b6b', '#ffd43b', '#3bc9db', '#f783ac', '#ffa94d', '#b197fc'];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Hour key: whole hours since the epoch, for the API's naive 'YYYY-MM-DD HH:MM:SS' timestamps. */
function parseHour(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2})/.exec(String(s || ''));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]) / MS_HOUR : null;
}
const hourToDate = (hk) => new Date(hk * MS_HOUR).toISOString().slice(0, 10);
const hourOfDay = (hk) => new Date(hk * MS_HOUR).getUTCHours();
const dateToHour = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / MS_HOUR;
const fmtHour = (hk) => `${hourToDate(hk)} ${String(hourOfDay(hk)).padStart(2, '0')}:00`;

function lerpHex(a, b, t) {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (p, s) => (p >> s) & 255;
  const mix = (s) => Math.round(ch(pa, s) + (ch(pb, s) - ch(pa, s)) * t);
  return `#${((mix(16) << 16) | (mix(8) << 8) | mix(0)).toString(16).padStart(6, '0')}`;
}

function rampColor(ramp, v) {
  if (v <= ramp[0][0]) return ramp[0][1];
  for (let i = 1; i < ramp.length; i++) {
    if (v <= ramp[i][0]) return lerpHex(ramp[i - 1][1], ramp[i][1], (v - ramp[i - 1][0]) / (ramp[i][0] - ramp[i - 1][0]));
  }
  return ramp[ramp.length - 1][1];
}

/** DAQI band 1..10 for a PM reading. */
function daqiBand(bands, v) {
  const r = Math.round(v);
  let b = 0;
  while (b < bands.length && r > bands[b]) b++;
  return b + 1;
}

/** Resolve a promise or give up after ms (resolves to `fallback`). */
function withTimeout(promise, ms, fallback) {
  return Promise.race([promise, new Promise((r) => setTimeout(() => r(fallback), ms))]);
}

/** Run async fn over items with limited concurrency. */
async function pool(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

/** Inline SVG sparkline of [hourKey, value] points (null values break the line). */
function sparkline(points, { width = 240, height = 48, color = '#0fe580', marker } = {}) {
  const vals = points.map((p) => p[1]).filter((v) => v !== null && Number.isFinite(v));
  if (vals.length < 2) return '<p class="muted">Not enough readings for a chart.</p>';
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const t0 = points[0][0];
  const t1 = points[points.length - 1][0];
  const x = (t) => ((t - t0) / Math.max(1, t1 - t0)) * (width - 4) + 2;
  const y = (v) => height - 4 - ((v - min) / Math.max(1e-9, max - min)) * (height - 8);
  const segs = [];
  let cur = [];
  for (const [t, v] of points) {
    if (v === null || !Number.isFinite(v)) {
      if (cur.length) segs.push(cur);
      cur = [];
    } else cur.push(`${x(t).toFixed(1)},${y(v).toFixed(1)}`);
  }
  if (cur.length) segs.push(cur);
  const lines = segs.map((s) => `<polyline points="${s.join(' ')}" fill="none" stroke="${color}" stroke-width="1.5"/>`).join('');
  const dot = marker && Number.isFinite(marker[1]) ? `<circle cx="${x(marker[0]).toFixed(1)}" cy="${y(marker[1]).toFixed(1)}" r="2.5" fill="#fff"/>` : '';
  return (
    `<svg class="datasets-spark" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<rect width="${width}" height="${height}" rx="4" fill="rgba(255,255,255,0.05)"/>${lines}${dot}</svg>` +
    `<div class="datasets-spark-axis"><span>${+min.toFixed(1)}</span><span>48 h</span><span>${+max.toFixed(1)}</span></div>`
  );
}

const CSS = `
.datasets-timeline { display: flex; flex-direction: column; gap: 4px; width: 100%; }
.datasets-timeline .datasets-row { display: flex; gap: 6px; align-items: center; }
.datasets-timeline input[type='date'] { flex: 1; min-width: 0; background: var(--bg-3, #33313d); color: inherit; border: 0; border-radius: 4px; padding: 3px 6px; color-scheme: dark; font: inherit; font-size: 12px; }
.datasets-timeline .btn.small { flex: none; width: auto; }
.datasets-timeline .datasets-time { color: var(--accent, #0fe580); font-variant-numeric: tabular-nums; min-width: 42px; text-align: right; }
.datasets-meta-list { display: flex; flex-direction: column; width: 100%; }
.datasets-meta-list .row { margin: 4px 0; }
.datasets-meta-type { font-size: 10px; color: var(--muted, #9a98a6); flex: none; }
.datasets-spark { display: block; margin-top: 6px; }
.datasets-spark-axis { display: flex; justify-content: space-between; font-size: 10px; color: var(--muted, #9a98a6); width: 240px; }
table.datasets-imd th { white-space: normal; }
table.datasets-imd td { white-space: nowrap; }
.datasets-gradient { height: 10px; border-radius: 3px; margin: 6px 0 2px; }
.datasets-gradient-labels { display: flex; justify-content: space-between; font-size: 10.5px; }
`;

// ---------------------------------------------------------------------------

export default {
  id: 'datasets',
  title: 'City Data',

  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render } = ctx;

    document.head.append(ui.el('style', { 'data-feature': 'datasets', text: CSS }));

    // ---- settings ----
    settings.define('data.lsoa.enabled', false);
    settings.define('data.lsoa.metric', 'dec');
    settings.define('data.lsoa.opacity', 0.6);
    // The low preset drops the extra geometry of the 3D mode.
    settings.define('data.lsoa.extrude', false, { resetBefore: 2 });
    settings.define('data.lsoa.extrudeHeight', 300);
    settings.define('data.aq.enabled', false);
    settings.define('data.aq.metric', 'pm25');
    settings.define('data.aq.scale', 1);
    settings.define('data.meta.heatmap', false);
    settings.define('data.demo', false); // hidden: fake MetaLiverpool API responses for testing

    const sec = ui.section('data', 'City Data', { group: 'data', icon: '📊', order: 55 });

    // Every primitive this feature creates is tagged through its pick id.
    const TAG = 'datasets';
    const isOurs = (picked) => picked?.id?.ds === TAG;

    /** Keep rendering until an asynchronously built primitive is ready (request-render mode would stall it). */
    function pumpUntilReady(prim, onReady) {
      const timer = setInterval(() => {
        if (prim.isDestroyed?.()) clearInterval(timer);
        else if (prim.ready) {
          clearInterval(timer);
          onReady?.();
        }
        render.request();
      }, 150);
    }

    /** Append custom content to the section as one full-width row. */
    const addRow = (...children) => {
      const row = ui.el('div', { class: 'row' }, ...children);
      sec.body.append(row);
      return row;
    };

    /** Ground height (ellipsoid metres) under each lon/lat, from the loaded 3D tiles; a default otherwise. */
    async function sampleGround(lonLats, exclude = []) {
      const fallback = ctx.tilesets.length ? DEFAULT_GROUND_M : 0;
      if (!ctx.tilesets.length || !scene.sampleHeightSupported) return lonLats.map(() => fallback);
      const cartos = lonLats.map(([lon, lat]) => Cesium.Cartographic.fromDegrees(lon, lat));
      try {
        const res = await withTimeout(scene.sampleHeightMostDetailed(cartos, exclude.filter(Boolean)), 20000, null);
        if (!res) return lonLats.map(() => fallback);
        // Ignore misses (outside the tiles) and rooftops / birds far above street level.
        return res.map((c) => (c && Number.isFinite(c.height) && c.height > 20 && c.height < 160 ? c.height : fallback));
      } catch (err) {
        console.warn('[datasets] height sampling failed', err);
        return lonLats.map(() => fallback);
      }
    }

    // =====================================================================
    // 1. LSOA deprivation
    // =====================================================================
    sec.heading('Deprivation (IMD 2019, LSOA)');
    sec.toggle('Deprivation by neighbourhood', 'data.lsoa.enabled', {
      cost: 'medium',
      hint: 'Index of Multiple Deprivation 2019 for each Liverpool and Wirral LSOA, draped over the 3D city',
    });
    sec.select(
      'Domain',
      'data.lsoa.metric',
      LSOA_METRICS.map((m) => ({ value: m.value, label: m.label })),
    );
    sec.slider('Opacity', 'data.lsoa.opacity', { min: 0.1, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%` });
    sec.toggle('3D: extrude by score', 'data.lsoa.extrude', { cost: 'medium', hint: 'Raise each area by its deprivation score' });
    sec.slider('Extrusion height', 'data.lsoa.extrudeHeight', { min: 50, max: 1000, step: 25, unit: 'm' });

    const lsoa = {
      features: null, // GeoJSON features
      ids: [], // per feature: array of pick ids (one per polygon part)
      draped: null, // GroundPrimitive
      extruded: null, // Primitive
      extrudedFor: '', // metric|height the extrusion was built for
      selected: -1,
      loading: null,
    };

    const lsoaMetric = () => LSOA_METRICS.find((m) => m.value === settings.get('data.lsoa.metric')) || LSOA_METRICS[0];

    function lsoaColor(i) {
      const p = lsoa.features[i].properties;
      const alpha = settings.get('data.lsoa.opacity');
      if (i === lsoa.selected) return Cesium.Color.WHITE.withAlpha(Math.min(1, alpha + 0.2));
      const d = p[lsoaMetric().value];
      return Cesium.Color.fromCssColorString(d >= 1 && d <= 10 ? DECILE_COLORS[Math.round(d) - 1] : NO_DATA_COLOR).withAlpha(alpha);
    }

    const polygonParts = (geom) => (geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : []);

    function hierarchy(rings) {
      const toCart = (r) => Cesium.Cartesian3.fromDegreesArray(r.flat());
      return new Cesium.PolygonHierarchy(
        toCart(rings[0]),
        rings.slice(1).map((r) => new Cesium.PolygonHierarchy(toCart(r))),
      );
    }

    async function loadLsoa() {
      if (lsoa.features) return lsoa.features;
      lsoa.loading ??= getJson(LSOA_URL).then((fc) => {
        lsoa.features = fc.features;
        lsoa.ids = fc.features.map((f, fi) => polygonParts(f.geometry).map((_, part) => ({ ds: TAG, kind: 'lsoa', fi, part })));
        return lsoa.features;
      }).catch((err) => {
        lsoa.loading = null; // allow a retry on the next toggle
        throw err;
      });
      return lsoa.loading;
    }

    function buildDraped() {
      const instances = [];
      lsoa.features.forEach((f, fi) => {
        polygonParts(f.geometry).forEach((rings, part) => {
          instances.push(
            new Cesium.GeometryInstance({
              geometry: new Cesium.PolygonGeometry({ polygonHierarchy: hierarchy(rings) }),
              id: lsoa.ids[fi][part],
              attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(lsoaColor(fi)) },
            }),
          );
        });
      });
      const prim = new Cesium.GroundPrimitive({
        geometryInstances: instances,
        appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }),
        classificationType: Cesium.ClassificationType.BOTH,
      });
      scene.primitives.add(prim);
      pumpUntilReady(prim, recolorLsoa); // catch opacity / selection changes made while building
      return prim;
    }

    /** Normalised 0..1 "how deprived" for extrusion: the score if there is one, else the decile. */
    function lsoaLevels() {
      const m = lsoaMetric();
      if (!m.score) return lsoa.features.map((f) => (10 - (f.properties[m.value] ?? 10)) / 9);
      const vals = lsoa.features.map((f) => f.properties[m.score]).filter(Number.isFinite);
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      return lsoa.features.map((f) => (Number.isFinite(f.properties[m.score]) ? (f.properties[m.score] - min) / (max - min || 1) : 0));
    }

    async function buildExtruded() {
      const key = `${settings.get('data.lsoa.metric')}|${settings.get('data.lsoa.extrudeHeight')}`;
      const levels = lsoaLevels();
      const maxH = settings.get('data.lsoa.extrudeHeight');
      // One ground height for the whole area: sampling ~500 points against
      // photogrammetry at full detail would download a lot of tiles.
      const base = ctx.tilesets.length ? DEFAULT_GROUND_M : 0;
      const instances = [];
      lsoa.features.forEach((f, fi) => {
        polygonParts(f.geometry).forEach((rings, part) => {
          instances.push(
            new Cesium.GeometryInstance({
              geometry: new Cesium.PolygonGeometry({
                polygonHierarchy: hierarchy(rings),
                height: base - 40, // start below ground so hills don't leave a gap
                extrudedHeight: base + 10 + levels[fi] * maxH,
                vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT,
              }),
              id: lsoa.ids[fi][part],
              attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(lsoaColor(fi)) },
            }),
          );
        });
      });
      const prim = new Cesium.Primitive({
        geometryInstances: instances,
        appearance: new Cesium.PerInstanceColorAppearance({ translucent: true, closed: true }),
      });
      scene.primitives.add(prim);
      pumpUntilReady(prim, recolorLsoa);
      lsoa.extrudedFor = key;
      return prim;
    }

    /** Recolour every instance in place (metric / opacity / selection changes). */
    function recolorLsoa() {
      for (const prim of [lsoa.draped, lsoa.extruded]) {
        if (!prim || !prim.ready) continue;
        lsoa.features.forEach((_, fi) => {
          const value = Cesium.ColorGeometryInstanceAttribute.toValue(lsoaColor(fi));
          for (const id of lsoa.ids[fi]) {
            const attrs = prim.getGeometryInstanceAttributes(id);
            if (attrs) attrs.color = value;
          }
        });
      }
      render.request();
    }

    function lsoaLegend() {
      const m = lsoaMetric();
      ui.legend('datasets-lsoa', {
        title: `${m.label} (decile)`,
        items: DECILE_COLORS.map((color, i) => ({
          color,
          label: i === 0 ? '1 – most deprived 10%' : i === 9 ? '10 – least deprived 10%' : String(i + 1),
        })),
      });
    }

    let lsoaGen = 0; // guards against a toggle flipping while we await
    async function applyLsoa() {
      const gen = ++lsoaGen;
      const on = settings.get('data.lsoa.enabled');
      const extrude = on && settings.get('data.lsoa.extrude');
      if (!on) {
        if (lsoa.draped) scene.primitives.remove(lsoa.draped);
        if (lsoa.extruded) scene.primitives.remove(lsoa.extruded);
        lsoa.draped = lsoa.extruded = null;
        lsoa.selected = -1;
        ui.removeLegend('datasets-lsoa');
        render.request();
        return;
      }
      try {
        ui.status('Loading deprivation data…');
        await loadLsoa();
      } catch (err) {
        console.error('[datasets] LSOA data failed', err);
        ui.toast('Could not load the deprivation data (data/lsoa_imd.geojson)', { kind: 'error' });
        settings.set('data.lsoa.enabled', false);
        return;
      }
      if (gen !== lsoaGen) return;
      lsoaLegend();
      if (extrude) {
        const key = `${settings.get('data.lsoa.metric')}|${settings.get('data.lsoa.extrudeHeight')}`;
        if (!lsoa.extruded || lsoa.extrudedFor !== key) {
          if (lsoa.extruded) scene.primitives.remove(lsoa.extruded);
          lsoa.extruded = await buildExtruded();
        }
        if (lsoa.draped) {
          scene.primitives.remove(lsoa.draped); // avoid colouring the ground twice
          lsoa.draped = null;
        }
      } else {
        if (lsoa.extruded) scene.primitives.remove(lsoa.extruded);
        lsoa.extruded = null;
        lsoa.draped ??= buildDraped();
      }
      ui.status(`Deprivation: ${lsoa.features.length} neighbourhoods`);
      recolorLsoa();
    }

    settings.onChange('data.lsoa.enabled', applyLsoa);
    settings.onChange('data.lsoa.extrude', applyLsoa);
    // Rebuilding the prisms is a worker job: wait until the slider settles.
    let heightTimer = null;
    settings.onChange('data.lsoa.extrudeHeight', () => {
      clearTimeout(heightTimer);
      heightTimer = setTimeout(() => settings.get('data.lsoa.extrude') && applyLsoa(), 300);
    });
    settings.onChange('data.lsoa.metric', () => {
      if (!settings.get('data.lsoa.enabled')) return;
      lsoaLegend();
      if (settings.get('data.lsoa.extrude')) applyLsoa(); // heights depend on the metric
      else recolorLsoa();
      if (lsoa.selected >= 0) showLsoaInfo(lsoa.selected);
    });
    settings.onChange('data.lsoa.opacity', () => lsoa.features && recolorLsoa());
    if (settings.get('data.lsoa.enabled')) applyLsoa();

    function showLsoaInfo(fi) {
      const p = lsoa.features[fi].properties;
      const m = lsoaMetric();
      const dec = (v) => (v ? `<span class="swatch" style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${DECILE_COLORS[Math.round(v) - 1]}"></span> ${v}` : '–');
      const row = (label, d, s) => `<tr><th>${ui.escape(label)}</th><td>${dec(d)}${s !== undefined && s !== null ? ` <span class="muted">(${s})</span>` : ''}</td></tr>`;
      const html =
        `<p class="muted">${ui.escape(p.code)} · ${ui.escape(p.lad)} · population ${p.pop?.toLocaleString() ?? '–'}</p>` +
        `<p><strong>${ui.escape(m.label)}</strong>: decile ${p[m.value] ?? '–'} of 10 ${p[m.value] ? `(1 = most deprived)` : ''}</p>` +
        `<table class="props datasets-imd">` +
        `<tr><th>IMD score</th><td>${p.imd ?? '–'}</td></tr>` +
        (p.rank ? `<tr><th>IMD rank</th><td>${p.rank.toLocaleString()} of 32,844</td></tr>` : '') +
        LSOA_METRICS.map((mm) => row(mm.label, p[mm.value], mm.score ? p[mm.score] : null)).join('') +
        `</table>` +
        (p.from ? `<p class="muted">Boundary changed in 2021; values approximated from the 2011 LSOA(s) ${ui.escape(p.from)}.</p>` : '') +
        `<p class="muted">Deciles are national (England). Source: English Indices of Deprivation 2019.</p>`;
      ui.showInfo({ title: p.name, html });
    }

    // =====================================================================
    // 2. Air quality sensors
    // =====================================================================
    sec.heading('Air quality sensors');
    sec.toggle('Air quality columns', 'data.aq.enabled', { cost: 'low', hint: 'Liverpool low-cost sensor network (hourly readings)' });
    sec.select(
      'Reading',
      'data.aq.metric',
      Object.entries(AQ_METRICS).map(([value, m]) => ({ value, label: m.label })),
    );
    sec.slider('Column height', 'data.aq.scale', { min: 0.25, max: 4, step: 0.25, format: (v) => `×${v}` });

    // Timeline: date + hour slider + play.
    const dateInput = ui.el('input', { type: 'date', title: 'Date of the readings' });
    const hourInput = ui.el('input', { type: 'range', min: 0, max: 23, step: 1, value: 0, title: 'Hour' });
    const timeLabel = ui.el('span', { class: 'datasets-time', text: '--:--' });
    const playBtn = ui.el('button', { class: 'btn small', title: 'Play through the hours', text: '▶' });
    const latestBtn = ui.el('button', { class: 'btn small', title: 'Jump to the latest readings', text: 'Latest' });
    const timeline = ui.el(
      'div',
      { class: 'datasets-timeline' },
      ui.el('div', { class: 'datasets-row' }, dateInput, playBtn, latestBtn),
      ui.el('div', { class: 'datasets-row' }, hourInput, timeLabel),
    );
    const timelineRow = addRow(timeline);
    const aqNote = sec.note('');
    aqNote.style.display = 'none';
    timelineRow.style.display = 'none';

    const aq = {
      sensors: null, // [{ id, name, lon, lat, start, end, rows: Map(hourKey -> reading), ground }]
      live: false,
      range: null, // { min, max } hour keys
      t: null, // selected hour key
      window: null, // { from, to } hour keys whose readings are loaded
      prim: null,
      selected: null, // sensor id shown in the info panel
      playTimer: null,
      loadingPromise: null,
      groundSampled: false,
    };

    const aqMetric = () => AQ_METRICS[settings.get('data.aq.metric')] || AQ_METRICS.pm25;

    function aqColor(m, v) {
      if (v === null || v === undefined || !Number.isFinite(v)) return NO_DATA_COLOR;
      return m.bands ? DAQI_COLORS[daqiBand(m.bands, v) - 1] : rampColor(m.ramp, v);
    }
    function aqHeight(m, v) {
      if (v === null || v === undefined || !Number.isFinite(v)) return 15;
      const h = m.bands ? v * m.mPer : m.height(v);
      return Math.max(8, Math.min(800, h * settings.get('data.aq.scale')));
    }

    async function loadSensors() {
      if (aq.sensors) return;
      try {
        const json = await getJson(AQ_API);
        const list = Array.isArray(json?.sensorInfo) ? json.sensorInfo : [];
        if (!list.length) throw new Error('no sensors in response');
        aq.sensors = list
          .map((s) => ({
            id: Number(String(s.sensor_name).split('_')[1]),
            name: String(s.sensor_name).replace('_', ' '),
            lon: Number(s.lng),
            lat: Number(s.lat),
            start: parseHour(s.start_date),
            end: parseHour(s.end_date),
            rows: new Map(),
            ground: null,
          }))
          .filter((s) => Number.isFinite(s.id) && Number.isFinite(s.lon) && Number.isFinite(s.lat))
          .sort((a, b) => a.id - b.id);
        aq.live = true;
        aq.range = { min: Math.min(...aq.sensors.map((s) => s.start ?? Infinity)), max: Math.max(...aq.sensors.map((s) => s.end ?? -Infinity)) };
        aq.t ??= aq.range.max; // default: the latest available hour
      } catch (err) {
        console.warn('[datasets] air-quality API unavailable, showing sensor sites only', err);
        aq.live = false;
        try {
          const text = await (await fetch(AQ_CSV_URL)).text();
          const [head, ...lines] = text.trim().split(/\r?\n/);
          const cols = head.split(',');
          const iLat = cols.indexOf('latitude');
          const iLon = cols.indexOf('longitude');
          const iId = cols.indexOf('sensor_id');
          aq.sensors = lines.map((l, i) => {
            const c = l.split(',');
            return { id: i, name: c[iId], lon: +c[iLon], lat: +c[iLat], start: null, end: null, rows: new Map(), ground: null };
          });
        } catch (err2) {
          console.error('[datasets] sensor CSV failed', err2);
          aq.sensors = [];
        }
      }
    }

    /**
     * Make sure hourly readings around aq.t are loaded: two days back (for the
     * 48 h sparkline) to the end of the next day (for playback). The API has one
     * request per sensor; columns update as sensors arrive.
     */
    async function ensureReadings() {
      while (aq.loadingPromise) await aq.loadingPromise; // one window load at a time
      if (!aq.live || aq.t === null) return;
      if (aq.window && aq.t - 47 >= aq.window.from && aq.t <= aq.window.to) return;
      aq.loadingPromise = fetchWindow();
      try {
        await aq.loadingPromise;
      } finally {
        aq.loadingPromise = null;
      }
    }

    async function fetchWindow() {
      const from = dateToHour(hourToDate(aq.t)) - 48;
      const to = dateToHour(hourToDate(aq.t)) + 47;
      const startDate = hourToDate(from);
      const endDate = hourToDate(to + 1); // the API's endDate stops at 00:00 of that day
      const wanted = aq.sensors.filter((s) => s.start === null || (s.start <= to && s.end >= from));
      for (const s of aq.sensors) s.rows = new Map();
      aq.window = { from, to };
      let done = 0;
      let failed = 0;
      let redraw = null;
      ui.status(`Loading air-quality readings… 0/${wanted.length}`);
      await pool(wanted, 4, async (s) => {
        try {
          const json = await getJson(`${AQ_API}?sensor=${s.id}&startDate=${startDate}&endDate=${endDate}`);
          for (const r of json?.data || []) {
            const hk = parseHour(r.Timestamp);
            if (hk !== null) s.rows.set(hk, r);
          }
        } catch (err) {
          failed++;
          console.warn(`[datasets] readings for sensor ${s.id} failed`, err);
        }
        ui.status(`Loading air-quality readings… ${++done}/${wanted.length}`);
        // Show columns as they arrive (throttled), rather than after the slowest sensor.
        redraw ??= setTimeout(() => {
          redraw = null;
          if (settings.get('data.aq.enabled')) buildColumns();
        }, 800);
      });
      ui.status(failed ? `Air quality: ${failed} sensor(s) failed to load` : 'Air-quality readings loaded');
    }

    const reading = (s, hk) => {
      const r = s.rows.get(hk);
      const v = r ? Number(r[aqMetric().field]) : NaN;
      return Number.isFinite(v) ? v : null;
    };

    function buildColumns() {
      if (aq.prim) scene.primitives.remove(aq.prim);
      aq.prim = null;
      if (!aq.sensors?.length) return;
      const m = aqMetric();
      const fallback = ctx.tilesets.length ? DEFAULT_GROUND_M : 0;
      const instances = aq.sensors.map((s) => {
        const v = aq.live ? reading(s, aq.t) : null;
        const h = aqHeight(m, v);
        const ground = s.ground ?? fallback;
        const center = Cesium.Cartesian3.fromDegrees(s.lon, s.lat, ground + h / 2);
        return new Cesium.GeometryInstance({
          geometry: new Cesium.CylinderGeometry({ length: h, topRadius: 14, bottomRadius: 14, slices: 12, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT }),
          modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(center),
          id: { ds: TAG, kind: 'aq', sensor: s.id },
          attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.fromCssColorString(aqColor(m, v)).withAlpha(0.92)) },
        });
      });
      // Synchronous build: 50-odd cylinders take ~1 ms and the timeline rebuilds often.
      aq.prim = scene.primitives.add(
        new Cesium.Primitive({
          geometryInstances: instances,
          appearance: new Cesium.PerInstanceColorAppearance({ translucent: true, closed: true }),
          asynchronous: false,
        }),
      );
      render.request();
    }

    function aqLegend() {
      const m = aqMetric();
      if (!aq.live) {
        ui.legend('datasets-aq', { title: 'Air-quality sensors', items: [{ color: NO_DATA_COLOR, label: 'Site (no live data)' }] });
      } else if (m.bands) {
        const b = m.bands;
        ui.legend('datasets-aq', {
          title: `${m.label} µg/m³ · DAQI`,
          items: DAQI_COLORS.map((color, i) => ({
            color,
            label: `${i + 1} ${DAQI_LABELS[i]}: ${i === 0 ? '0' : b[i - 1] + 1}${i < 9 ? `–${b[i]}` : '+'}`,
          })).concat([{ color: NO_DATA_COLOR, label: 'No reading' }]),
        });
      } else {
        const stops = m.ramp.map(([v, c]) => `${c} ${(((v - m.ramp[0][0]) / (m.ramp[m.ramp.length - 1][0] - m.ramp[0][0])) * 100).toFixed(0)}%`);
        ui.legend('datasets-aq', {
          title: `${m.label} (${m.unit})`,
          html:
            `<div class="datasets-gradient" style="background:linear-gradient(90deg,${stops.join(',')})"></div>` +
            `<div class="datasets-gradient-labels"><span>${m.ramp[0][0]}</span><span>${m.ramp[m.ramp.length - 1][0]}</span></div>`,
        });
      }
    }

    function syncTimelineUi() {
      if (!aq.live || aq.t === null) return;
      const day = hourToDate(aq.t);
      dateInput.min = hourToDate(aq.range.min);
      dateInput.max = hourToDate(aq.range.max);
      dateInput.value = day;
      // Hours on the first / last day are limited to the data range.
      hourInput.min = day === dateInput.min ? hourOfDay(aq.range.min) : 0;
      hourInput.max = day === dateInput.max ? hourOfDay(aq.range.max) : 23;
      hourInput.value = hourOfDay(aq.t);
      timeLabel.textContent = `${String(hourOfDay(aq.t)).padStart(2, '0')}:00`;
    }

    const infoOpen = () => !document.querySelector('.info')?.classList.contains('hidden');

    function showAqInfo(sensorId) {
      const s = aq.sensors?.find((x) => x.id === sensorId);
      if (!s) return;
      aq.selected = sensorId;
      const m = aqMetric();
      if (!aq.live) {
        ui.showInfo({
          title: `Air-quality sensor ${s.name}`,
          html: `<p class="muted">No live data: the sensor API could not be reached.</p>${ui.propertiesTable({ latitude: s.lat, longitude: s.lon })}`,
        });
        return;
      }
      const v = reading(s, aq.t);
      const r = s.rows.get(aq.t);
      const band = m.bands && v !== null ? daqiBand(m.bands, v) : null;
      const points = [];
      for (let hk = aq.t - 47; hk <= aq.t; hk++) points.push([hk, reading(s, hk)]);
      const color = aqColor(m, v);
      const html =
        `<p class="muted">${ui.escape(fmtHour(aq.t))} (sensor time)</p>` +
        (v === null
          ? `<p>No ${ui.escape(m.label)} reading at this hour.${s.end !== null && aq.t > s.end ? ` Last data: ${ui.escape(fmtHour(s.end))}.` : ''}</p>`
          : `<p style="font-size:20px;margin:4px 0"><span class="swatch" style="display:inline-block;width:12px;height:12px;border-radius:3px;background:${color}"></span> ` +
            `<strong>${+v.toFixed(1)}</strong> ${ui.escape(m.unit)} <span class="muted" style="font-size:12px">${ui.escape(m.label)}</span></p>` +
            (band ? `<p>DAQI band ${band} · ${DAQI_LABELS[band - 1]}</p>` : '')) +
        sparkline(points, { color: v === null ? '#0fe580' : color, marker: [aq.t, v] }) +
        (r
          ? ui.propertiesTable({
              'PM2.5': r['PM2.5'] !== undefined ? `${(+r['PM2.5']).toFixed(1)} µg/m³` : null,
              PM10: r['PM10.0'] !== undefined ? `${(+r['PM10.0']).toFixed(1)} µg/m³` : null,
              PM1: r['PM1.0'] !== undefined ? `${(+r['PM1.0']).toFixed(1)} µg/m³` : null,
              Temperature: r.Temperature !== undefined ? `${(+r.Temperature).toFixed(1)} °C` : null,
              Humidity: r.Humidity !== undefined ? `${Math.round(r.Humidity)} %` : null,
            })
          : '') +
        `<p class="muted">DAQI bands use 24-hour means; hourly readings are indicative. Source: ENVS666 Liverpool sensor network.</p>`;
      ui.showInfo({ title: `Air-quality ${s.name}`, html });
    }

    async function refreshAq() {
      if (!settings.get('data.aq.enabled')) return;
      await ensureReadings();
      if (!settings.get('data.aq.enabled')) return;
      syncTimelineUi();
      buildColumns();
      if (aq.selected !== null && infoOpen()) showAqInfo(aq.selected);
    }

    /** Ground heights for the columns, once tiles are around. */
    async function sampleAqGround() {
      if (!aq.sensors?.length || !ctx.tilesets.length) return;
      const heights = await sampleGround(
        aq.sensors.map((s) => [s.lon, s.lat]),
        [aq.prim, lsoa.extruded],
      );
      aq.sensors.forEach((s, i) => (s.ground = heights[i]));
      aq.groundSampled = true;
      if (settings.get('data.aq.enabled')) buildColumns();
    }

    function setTime(hk) {
      if (!aq.range) return;
      aq.t = Math.max(aq.range.min, Math.min(aq.range.max, hk));
      syncTimelineUi();
      refreshAq();
    }

    function stopPlay() {
      clearInterval(aq.playTimer);
      aq.playTimer = null;
      playBtn.textContent = '▶';
    }
    playBtn.addEventListener('click', () => {
      if (aq.playTimer) return stopPlay();
      if (!aq.live) return;
      if (aq.t >= aq.range.max) setTime(aq.range.max - 24); // replay the last day
      playBtn.textContent = '⏸';
      // A timer plus render.request() instead of continuous rendering.
      aq.playTimer = setInterval(() => {
        if (aq.loadingPromise) return;
        if (aq.t >= aq.range.max) return stopPlay();
        setTime(aq.t + 1);
      }, 700);
    });
    latestBtn.addEventListener('click', () => aq.range && setTime(aq.range.max));
    dateInput.addEventListener('change', () => {
      if (!dateInput.value) return;
      setTime(dateToHour(dateInput.value) + Number(hourInput.value));
    });
    hourInput.addEventListener('input', () => {
      timeLabel.textContent = `${String(hourInput.value).padStart(2, '0')}:00`;
      setTime(dateToHour(dateInput.value) + Number(hourInput.value));
    });

    let aqGen = 0;
    async function applyAq() {
      const gen = ++aqGen;
      if (!settings.get('data.aq.enabled')) {
        stopPlay();
        if (aq.prim) scene.primitives.remove(aq.prim);
        aq.prim = null;
        aq.selected = null;
        ui.removeLegend('datasets-aq');
        timelineRow.style.display = 'none';
        aqNote.style.display = 'none';
        render.request();
        return;
      }
      ui.status('Loading air-quality sensors…');
      await loadSensors();
      if (gen !== aqGen || !settings.get('data.aq.enabled')) return;
      timelineRow.style.display = aq.live ? '' : 'none';
      aqNote.style.display = '';
      aqNote.firstChild.textContent = aq.live
        ? `${aq.sensors.length} sensors, data ${fmtHour(aq.range.min).slice(0, 10)} to ${fmtHour(aq.range.max)}. Columns: height and colour = reading.`
        : 'No live data: the sensor API could not be reached, so only the sensor sites are shown (grey).';
      aqLegend();
      syncTimelineUi();
      buildColumns(); // immediately, with whatever we have
      if (!aq.groundSampled) sampleAqGround(); // in parallel with the readings
      await refreshAq();
    }

    settings.onChange('data.aq.enabled', applyAq);
    settings.onChange('data.aq.metric', () => {
      if (!settings.get('data.aq.enabled')) return;
      aqLegend();
      buildColumns();
      if (aq.selected !== null && infoOpen()) showAqInfo(aq.selected);
    });
    settings.onChange('data.aq.scale', () => settings.get('data.aq.enabled') && buildColumns());
    if (settings.get('data.aq.enabled')) applyAq();

    // Re-sample ground heights when tiles come and go.
    let tileTimer = null;
    const onTiles = () => {
      clearTimeout(tileTimer);
      tileTimer = setTimeout(() => {
        if (!settings.get('data.aq.enabled')) {
          aq.groundSampled = false;
          return;
        }
        if (!ctx.tilesets.length) {
          aq.sensors?.forEach((s) => (s.ground = null));
          buildColumns();
        } else sampleAqGround();
        if (settings.get('data.lsoa.enabled') && settings.get('data.lsoa.extrude')) {
          lsoa.extrudedFor = ''; // base height depends on whether tiles are loaded
          applyLsoa();
        }
      }, 3000);
    };
    events.on('tileset:added', onTiles);
    events.on('tileset:removed', onTiles);

    // =====================================================================
    // 3. MetaLiverpool city-data API
    // =====================================================================
    sec.heading('MetaLiverpool data API');
    const metaBox = ui.el('div', { class: 'datasets-meta-list' });
    addRow(metaBox);
    const metaLayers = new Map(); // name -> { def, color, features, prims: [], loading }

    function metaKind(type) {
      const t = String(type || '').toLowerCase();
      if (t.includes('polygon')) return 'polygon';
      if (t.includes('line')) return 'linestring';
      if (t.includes('point')) return 'point';
      return null;
    }

    /**
     * Query string for a dataset request. Polygons and lines are fetched for the
     * whole Liverpool area; points only within POINT_RADIUS_M of the view centre,
     * because some point sets (e.g. core_addresses) are tens of MB city-wide.
     * Toggle the layer off and on to reload around a new view.
     */
    const POINT_RADIUS_M = 2000;
    function metaQuery(kind) {
      if (kind !== 'point') return 'area_key=Liverpool';
      const canvas = scene.canvas;
      const centre = scene.camera.pickEllipsoid(new Cesium.Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));
      const c = centre ? Cesium.Cartographic.fromCartesian(centre) : scene.camera.positionCartographic;
      const lon = Cesium.Math.toDegrees(c.longitude).toFixed(5);
      const lat = Cesium.Math.toDegrees(c.latitude).toFixed(5);
      return `lon=${lon}&lat=${lat}&radius=${POINT_RADIUS_M}`;
    }

    async function metaFetch(path) {
      if (settings.get('data.demo')) return demoResponse(path);
      return getJson(META_API + path);
    }

    function metaGeometries(features, kind) {
      // Flatten Multi* geometries into simple parts: [{ fi, coords }]
      const parts = [];
      features.forEach((f, fi) => {
        const g = f?.geometry;
        if (!g?.coordinates) return;
        if (kind === 'point') {
          if (g.type === 'Point') parts.push({ fi, coords: g.coordinates });
          else if (g.type === 'MultiPoint') g.coordinates.forEach((c) => parts.push({ fi, coords: c }));
        } else if (kind === 'polygon') {
          if (g.type === 'Polygon') parts.push({ fi, coords: g.coordinates });
          else if (g.type === 'MultiPolygon') g.coordinates.forEach((c) => parts.push({ fi, coords: c }));
        } else if (kind === 'linestring') {
          if (g.type === 'LineString') parts.push({ fi, coords: g.coordinates });
          else if (g.type === 'MultiLineString') g.coordinates.forEach((c) => parts.push({ fi, coords: c }));
        }
      });
      return parts.filter((p) => Array.isArray(p.coords) && p.coords.length);
    }

    function buildMetaPoints(layer, parts) {
      const color = Cesium.Color.fromCssColorString(layer.color);
      const ground = ctx.tilesets.length ? DEFAULT_GROUND_M : 0;
      const coll = new Cesium.PointPrimitiveCollection();
      for (const { fi, coords } of parts) {
        const [lon, lat] = coords;
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        coll.add({
          position: Cesium.Cartesian3.fromDegrees(lon, lat, ground + 3),
          pixelSize: 7,
          color,
          outlineColor: Cesium.Color.BLACK.withAlpha(0.7),
          outlineWidth: 1,
          // Ground heights vary across the tiles; always draw on top instead of sampling every point.
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          scaleByDistance: new Cesium.NearFarScalar(500, 1.3, 30000, 0.5),
          id: { ds: TAG, kind: 'meta', name: layer.def.name, fi },
        });
      }
      return scene.primitives.add(coll);
    }

    /** Density heatmap: points splatted onto a canvas, draped as one textured GroundPrimitive. */
    function buildMetaHeatmap(parts) {
      const pts = parts.map((p) => p.coords).filter((c) => Number.isFinite(c[0]) && Number.isFinite(c[1]));
      if (!pts.length) return null;
      let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [lon, lat] of pts) {
        w = Math.min(w, lon);
        e = Math.max(e, lon);
        s = Math.min(s, lat);
        n = Math.max(n, lat);
      }
      const pad = 0.006;
      w -= pad;
      e += pad;
      s -= pad;
      n += pad;
      const cosLat = Math.cos(((s + n) / 2) * (Math.PI / 180));
      const W = 512;
      const H = Math.max(64, Math.min(1024, Math.round((W * (n - s)) / ((e - w) * cosLat))));
      const mPerPx = ((e - w) * cosLat * 111320) / W;
      const radius = Math.max(4, Math.min(60, 120 / mPerPx)); // ~120 m kernel
      // Accumulate a quartic (Epanechnikov-like) kernel per point in floats,
      // so dense clusters don't saturate the way 8-bit canvas blending would.
      const density = new Float32Array(W * H);
      const r = Math.ceil(radius);
      for (const [lon, lat] of pts) {
        const cx = ((lon - w) / (e - w)) * W;
        const cy = ((n - lat) / (n - s)) * H;
        for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(H - 1, Math.ceil(cy + r)); y++) {
          for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(W - 1, Math.ceil(cx + r)); x++) {
            const d2 = ((x - cx) ** 2 + (y - cy) ** 2) / (radius * radius);
            if (d2 < 1) density[y * W + x] += (1 - d2) ** 2;
          }
        }
      }
      let max = 0;
      for (let i = 0; i < density.length; i++) max = Math.max(max, density[i]);
      const ramp = [
        [0, '#2c5fb8'],
        [0.35, '#0fe580'],
        [0.65, '#ffd43b'],
        [1, '#ff3b3b'],
      ];
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const g = canvas.getContext('2d');
      const img = g.createImageData(W, H);
      for (let i = 0; i < density.length; i++) {
        // sqrt eases the ramp so sparse areas still show.
        const a = max > 0 ? Math.sqrt(density[i] / max) : 0;
        if (a < 0.08) continue;
        const c = parseInt(rampColor(ramp, a).slice(1), 16);
        img.data[i * 4] = (c >> 16) & 255;
        img.data[i * 4 + 1] = (c >> 8) & 255;
        img.data[i * 4 + 2] = c & 255;
        img.data[i * 4 + 3] = Math.round(Math.min(1, 0.3 + a) * 210);
      }
      g.putImageData(img, 0, 0);
      const prim = new Cesium.GroundPrimitive({
        geometryInstances: new Cesium.GeometryInstance({
          geometry: new Cesium.RectangleGeometry({ rectangle: Cesium.Rectangle.fromDegrees(w, s, e, n), vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }),
        }),
        appearance: new Cesium.MaterialAppearance({
          material: Cesium.Material.fromType('Image', { image: canvas.toDataURL('image/png'), transparent: true }),
          flat: true,
          translucent: true,
        }),
        classificationType: Cesium.ClassificationType.BOTH,
      });
      scene.primitives.add(prim);
      pumpUntilReady(prim);
      return prim;
    }

    function buildMetaPolygons(layer, parts) {
      const color = Cesium.Color.fromCssColorString(layer.color).withAlpha(0.5);
      const instances = [];
      for (const { fi, coords } of parts) {
        try {
          const outer = coords[0];
          if (!outer || outer.length < 3) continue;
          instances.push(
            new Cesium.GeometryInstance({
              geometry: new Cesium.PolygonGeometry({ polygonHierarchy: hierarchy(coords.map((r) => r.map((c) => [c[0], c[1]]))) }),
              id: { ds: TAG, kind: 'meta', name: layer.def.name, fi, part: instances.length },
              attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(color) },
            }),
          );
        } catch {
          /* skip malformed polygon */
        }
      }
      if (!instances.length) return null;
      const prim = new Cesium.GroundPrimitive({
        geometryInstances: instances,
        appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }),
        classificationType: Cesium.ClassificationType.BOTH,
      });
      scene.primitives.add(prim);
      pumpUntilReady(prim);
      return prim;
    }

    function buildMetaLines(layer, parts) {
      const color = Cesium.Color.fromCssColorString(layer.color);
      const instances = [];
      for (const { fi, coords } of parts) {
        if (coords.length < 2) continue;
        instances.push(
          new Cesium.GeometryInstance({
            geometry: new Cesium.GroundPolylineGeometry({ positions: Cesium.Cartesian3.fromDegreesArray(coords.flatMap((c) => [c[0], c[1]])), width: 4 }),
            id: { ds: TAG, kind: 'meta', name: layer.def.name, fi, part: instances.length },
            attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(color) },
          }),
        );
      }
      if (!instances.length) return null;
      const prim = new Cesium.GroundPolylinePrimitive({
        geometryInstances: instances,
        appearance: new Cesium.PolylineColorAppearance(),
        classificationType: Cesium.ClassificationType.BOTH,
      });
      scene.primitives.add(prim);
      pumpUntilReady(prim);
      return prim;
    }

    function clearMetaLayer(layer) {
      for (const p of layer.prims) scene.primitives.remove(p);
      layer.prims = [];
    }

    function drawMetaLayer(layer) {
      clearMetaLayer(layer);
      const kind = metaKind(layer.def.geojson_type);
      const parts = metaGeometries(layer.features, kind);
      let prim = null;
      if (kind === 'point') prim = settings.get('data.meta.heatmap') ? buildMetaHeatmap(parts) : buildMetaPoints(layer, parts);
      else if (kind === 'polygon') prim = buildMetaPolygons(layer, parts);
      else if (kind === 'linestring') prim = buildMetaLines(layer, parts);
      if (prim) layer.prims.push(prim);
      render.request();
      return parts.length;
    }

    async function setMetaLayer(layer, on) {
      const key = `data.meta.${layer.def.name}`;
      if (!on) {
        clearMetaLayer(layer);
        render.request();
        return;
      }
      if (!layer.features) {
        const kind = metaKind(layer.def.geojson_type);
        layer.loading = true;
        ui.status(`Loading ${layer.def.name}…`);
        try {
          const json = await metaFetch(`${encodeURIComponent(layer.def.name)}/${kind}/?${metaQuery(kind)}`);
          const results = Array.isArray(json) ? json : json?.results;
          if (!Array.isArray(results)) throw new Error('unexpected response (no results array)');
          layer.features = results;
        } catch (err) {
          console.error('[datasets] MetaLiverpool layer failed', layer.def.name, err);
          ui.toast(`Could not load ${layer.def.name}: ${err.message}`, { kind: 'error' });
          layer.loading = false;
          settings.set(key, false);
          return;
        }
        layer.loading = false;
      }
      if (!settings.get(key)) return; // unticked while loading
      const n = drawMetaLayer(layer);
      ui.status(`${layer.def.name}: ${n} feature${n === 1 ? '' : 's'}${n ? '' : ' in Liverpool'}`);
    }

    async function initMeta() {
      let configured = settings.get('data.demo');
      if (!configured) {
        try {
          configured = !!(await getJson('config.json'))?.proxies?.meta;
        } catch {
          configured = false;
        }
      }
      if (!configured) {
        metaBox.append(
          ui.el('div', {
            class: 'note',
            text: 'Set META_LIVERPOOL_API_URL in .env to browse MetaLiverpool datasets (crime, footfall, solar, property…).',
          }),
        );
        return;
      }
      let index;
      try {
        // The deployed API serves /index (no trailing slash) and returns
        // { results: [{ collection_name, geojson_geometry_type, privacy, ... }] };
        // the older city-data-framework FastAPI served /index/ with
        // { data: [{ name, geojson_type, ... }] }. Accept both.
        let json;
        try {
          json = await metaFetch('index');
        } catch {
          json = await metaFetch('index/');
        }
        index = (Array.isArray(json) ? json : json?.data || json?.results || [])
          .map((d) => d && { ...d, name: d.name ?? d.collection_name, geojson_type: d.geojson_type ?? d.geojson_geometry_type })
          .filter((d) => d && d.name && String(d.privacy || '').toLowerCase() !== 'private' && metaKind(d.geojson_type));
      } catch (err) {
        console.warn('[datasets] MetaLiverpool index failed', err);
        metaBox.append(ui.el('div', { class: 'note', text: `The MetaLiverpool data API did not respond (${err.message}).` }));
        return;
      }
      if (!index.length) {
        metaBox.append(ui.el('div', { class: 'note', text: 'The MetaLiverpool data API has no public map datasets.' }));
        return;
      }
      if (settings.get('data.demo')) metaBox.append(ui.el('div', { class: 'note', text: 'Demo data (data.demo): not real measurements.' }));
      index.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      index.forEach((def, i) => {
        const key = `data.meta.${def.name}`;
        settings.define(key, false);
        const layer = { def, color: META_COLORS[i % META_COLORS.length], features: null, prims: [], loading: false };
        metaLayers.set(def.name, layer);
        const kind = metaKind(def.geojson_type);
        const { row } = sec.toggle(def.name.replace(/_/g, ' '), key, {
          cost: kind === 'point' ? 'low' : 'medium',
          hint: [def.description, def.source && `Source: ${def.source}`].filter(Boolean).join('\n') || undefined,
        });
        row.prepend(ui.el('span', { class: 'swatch', style: `width:10px;height:10px;border-radius:2px;flex:none;background:${layer.color}` }));
        row.append(ui.el('span', { class: 'datasets-meta-type', text: kind }));
        metaBox.append(row); // move from the end of the section into the list
        settings.onChange(key, (v) => setMetaLayer(layer, v));
        if (settings.get(key)) setMetaLayer(layer, true);
      });
      if (index.some((d) => metaKind(d.geojson_type) === 'point')) {
        const { row } = sec.toggle('Show points as heatmap', 'data.meta.heatmap', { cost: 'low', hint: 'Density map draped on the city instead of individual pins' });
        metaBox.append(row);
      }
    }
    settings.onChange('data.meta.heatmap', () => {
      for (const layer of metaLayers.values()) {
        if (layer.features && layer.prims.length && metaKind(layer.def.geojson_type) === 'point') drawMetaLayer(layer);
      }
    });
    // Don't hold up the rest of the app on the API.
    initMeta().catch((err) => console.error('[datasets] MetaLiverpool connector failed', err));

    function showMetaInfo(id) {
      const layer = metaLayers.get(id.name);
      const f = layer?.features?.[id.fi];
      if (!f) return;
      const props = { ...(f.properties || {}) };
      delete props.geometry;
      const title = props.name || props.title || props.meta_id || layer.def.name;
      ui.showInfo({
        title: String(title),
        html: `<p class="muted">${ui.escape(layer.def.name)}${layer.def.source ? ` · ${ui.escape(layer.def.source)}` : ''}</p>${ui.propertiesTable(props)}`,
      });
    }

    // =====================================================================
    // Picking
    // =====================================================================
    events.on('pick', (picked) => {
      const prevLsoa = lsoa.selected;
      if (!isOurs(picked)) {
        aq.selected = null;
        if (prevLsoa >= 0) {
          lsoa.selected = -1;
          recolorLsoa();
        }
        return;
      }
      const id = picked.id;
      aq.selected = null;
      lsoa.selected = id.kind === 'lsoa' ? id.fi : -1;
      if (prevLsoa !== lsoa.selected) recolorLsoa();
      if (id.kind === 'lsoa') showLsoaInfo(id.fi);
      else if (id.kind === 'aq') showAqInfo(id.sensor);
      else if (id.kind === 'meta') showMetaInfo(id);
      render.request();
    });
  },
};

// ---------------------------------------------------------------------------
// Demo responses shaped like city-data-framework's FastAPI (?set=data.demo:true)
// ---------------------------------------------------------------------------

function demoResponse(path) {
  // Deterministic pseudo-random numbers so screenshots are repeatable.
  let seed = 42;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const gauss = () => (rnd() + rnd() + rnd() - 1.5) / 1.5;
  if (path.startsWith('index/')) {
    return {
      data: [
        { name: 'demo_footfall', geojson_type: 'Point', source: 'Demo', description: 'Synthetic footfall counters', privacy: 'Public' },
        { name: 'demo_zones', geojson_type: 'Polygon', source: 'Demo', description: 'Synthetic zones', privacy: 'Public' },
        { name: 'demo_routes', geojson_type: 'LineString', source: 'Demo', description: 'Synthetic routes', privacy: 'Public' },
        { name: 'demo_private', geojson_type: 'Point', source: 'Demo', privacy: 'Private' },
      ],
    };
  }
  const name = path.split('/')[0];
  if (name === 'demo_footfall') {
    const hubs = [
      [-2.9836, 53.4055],
      [-2.9785, 53.4072],
      [-2.9915, 53.4042],
      [-2.9705, 53.4005],
    ];
    const results = [];
    for (let i = 0; i < 400; i++) {
      const [lon, lat] = hubs[i % hubs.length];
      results.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [lon + gauss() * 0.006, lat + gauss() * 0.0035] },
        properties: { meta_id: String(i), name: `Counter ${i}`, count: Math.round(100 + rnd() * 900) },
      });
    }
    return { results };
  }
  if (name === 'demo_zones') {
    const box = (lon, lat, d, props) => ({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [[[lon - d, lat - d / 1.7], [lon + d, lat - d / 1.7], [lon + d, lat + d / 1.7], [lon - d, lat + d / 1.7], [lon - d, lat - d / 1.7]]] },
      properties: props,
    });
    return { results: [box(-2.992, 53.4045, 0.004, { name: 'Waterfront zone', meta_id: 'z1' }), box(-2.975, 53.4085, 0.003, { name: 'Lime Street zone', meta_id: 'z2' })] };
  }
  if (name === 'demo_routes') {
    return {
      results: [
        {
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [[-2.9965, 53.4005], [-2.9925, 53.4045], [-2.9905, 53.4085], [-2.9935, 53.4135]] },
          properties: { name: 'Waterfront route', meta_id: 'r1' },
        },
      ],
    };
  }
  throw new Error(`demo: unknown path ${path}`);
}
