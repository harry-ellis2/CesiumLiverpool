// Rooftop solar for 124 homes in Liverpool L8, ported from the MetaLiverpool
// dashboard's /solar storyboard (src/components/solar/*, src/lib/solar/*):
//
//  1. Installation shortlist: homes coloured by roof quality (kWh per kWp) or
//     whole-roof output (kWh / year); the top 10% are recommended.
//  2. Output forecast: expected generation over the next days. The dashboard's
//     model, kWh = kWp x monthly yield x (sunlight / normal sunlight), run per
//     hour with Open-Meteo's live shortwave radiation for L8 (keyless, CORS).
//     If that can't be reached, a typical-weather day built from the bundled
//     ERA5 monthly normals is used instead.
//  3. Fault alerts: metered monthly output vs expected, classified with the
//     handover thresholds (actual / expected < 0.5 alert, > 2 implausible,
//     outside 0.65-1.35 watch).
//  Tariff controls turn kWh into £ (import price for the share used at home,
//  export price for the rest) and an install-cost assumption gives a payback.
//
// Data: data/solar_homes.json and data/solar_readings.json, built by
// tools/build-solar.mjs (roof heights baked from the 3D tiles).
//
// 3D: one PointPrimitiveCollection of roof markers plus, optionally, one
// batched Primitive of short columns whose height shows kWh. No per-frame work;
// off by default, and when off everything is destroyed (no timers, no polls).

const HOMES_URL = 'data/solar_homes.json';
const READINGS_URL = 'data/solar_readings.json';
const L8 = { lat: 53.3899, lon: -2.9636 };
const FORECAST_URL =
  `https://api.open-meteo.com/v1/forecast?latitude=${L8.lat}&longitude=${L8.lon}` +
  '&hourly=shortwave_radiation,direct_radiation,diffuse_radiation&timezone=Europe%2FLondon&forecast_days=7';
const FORECAST_TTL_MS = 30 * 60 * 1000;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Dashboard constants (lib/solar/money.ts, yield.ts, SolarStoryboard, ScenarioPanel)
const DEFAULT_TARIFF = { importPence: 26.32, exportPence: 12, selfUsePct: 40 };
const DEFAULT_COST_PER_KWP = 1800; // £ per kWp installed: our assumption, the dashboard has no costs
const SHORTLIST_SHARE = 0.1;
const DEFAULT_KWP = 3;
const MIN_MAX_KWP = 6;
const RECENT_MONTHS = 3;
const ANNUAL_BREAKS = [0, 700, 800, 850, 875, 890];
const ENERGY_BREAKS = [0, 1500, 2000, 2500, 3000, 4000];

// Dashboard colours (dark theme tokens: --density-1..6, --primary, --status-*)
const RAMP = ['#6a48b9', '#7f60d3', '#9677ed', '#ac92fe', '#c1b2ff', '#d8d0ff'];
const HIGHLIGHT = '#8b3dff';
const MUTED = '#9f9fab';
const NODATA = '#5c5a68';
const CRITICAL = '#d03b3b';
const SERIOUS = '#ec835a';
const WARNING = '#fab219';
const SERIES = '#3987e5';

const CLASS_META = {
  alert_zero: { label: 'No generation', severity: 'alert', color: CRITICAL, icon: '⊘' },
  alert_low: { label: 'Much lower than expected', severity: 'alert', color: CRITICAL, icon: '↓' },
  alert_high: { label: 'Implausibly high', severity: 'alert', color: SERIOUS, icon: '↑' },
  watch: { label: 'Worth watching', severity: 'watch', color: WARNING, icon: '◉' },
  normal: { label: 'As expected', severity: 'normal', color: MUTED, icon: '✓' },
  part_month: { label: 'Part month', severity: 'nodata', color: NODATA, icon: '◌' },
  uncalibrated: { label: 'Not enough history', severity: 'nodata', color: NODATA, icon: '◌' },
};
const SEVERITY_RANK = { alert: 3, watch: 2, normal: 1, nodata: 0 };
const isFlag = (c) => CLASS_META[c].severity === 'alert' || CLASS_META[c].severity === 'watch';
const classRank = (c) => SEVERITY_RANK[CLASS_META[c].severity] * 10 + (c === 'alert_zero' || c === 'alert_low' ? 1 : 0);

const DIRECTION_FILTERS = [
  { value: 'all', label: 'All directions' },
  { value: '0', label: 'South' },
  { value: '1', label: 'East of south' },
  { value: '2', label: 'West of south' },
  { value: '3', label: 'No clear best slope' },
];

const MODES = [
  { value: 'shortlist', label: '1 Shortlist', title: 'Installation shortlist' },
  { value: 'forecast', label: '2 Forecast', title: 'Output forecast' },
  { value: 'alerts', label: '3 Alerts', title: 'Fault alerts' },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sum = (xs) => xs.reduce((s, v) => s + v, 0);
const fmtKwh = (n) => (Math.abs(n) < 10 ? (Math.round(n * 10) / 10).toLocaleString('en-GB') : Math.round(n).toLocaleString('en-GB'));
const fmtGbp = (gbp) => (Math.abs(gbp) < 10 ? `£${gbp.toFixed(2)}` : `£${Math.round(gbp).toLocaleString('en-GB')}`);
const fmtMonth = (ym) => `${MONTHS[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`;

function classIndex(value, breaks) {
  let idx = 0;
  for (let i = 0; i < breaks.length; i++) if (value >= breaks[i]) idx = i;
  return idx;
}

function breakLabel(breaks, i) {
  const lo = breaks[i];
  const hi = breaks[i + 1];
  const f = (n) => n.toLocaleString('en-GB');
  if (hi === undefined) return `${f(lo)}+`;
  if (lo === 0) return `< ${f(hi)}`;
  return `${f(lo)}–${f(hi)}`;
}

/** Equal-interval breaks with tidy numbers for values (6 classes). */
function niceBreaks(values) {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const step0 = (hi - lo) / 6 || 1;
  const p = 10 ** Math.floor(Math.log10(step0));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * p >= step0) ?? 10) * p;
  const start = Math.floor(lo / step) * step;
  return Array.from({ length: 6 }, (_, i) => +(start + i * step).toFixed(6));
}

/** Europe/London calendar date (YYYY-MM-DD) for a Date. */
const londonDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
/** Hours London is ahead of UTC on a date (0 or 1). */
function londonOffset(ymd) {
  const noon = new Date(`${ymd}T12:00:00Z`);
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' }).format(noon));
  return h - 12;
}
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
const daysInMonth = (ymd) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7), 0)).getUTCDate();

/** sin(solar elevation) at L8 for a UTC date/hour (simple declination + hour angle, no equation of time). */
function sinElevation(ymd, utcHour) {
  const doy = (Date.parse(`${ymd}T00:00:00Z`) - Date.UTC(+ymd.slice(0, 4), 0, 1)) / 86400e3 + 1;
  const decl = ((23.44 * Math.PI) / 180) * Math.sin((2 * Math.PI * (284 + doy)) / 365);
  const lat = (L8.lat * Math.PI) / 180;
  const ha = ((utcHour + L8.lon / 15 - 12) * 15 * Math.PI) / 180;
  return Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(ha);
}

const CSS = `
.solar-wrap { display: flex; flex-direction: column; gap: 2px; }
.solar-tabs { display: flex; gap: 4px; width: 100%; }
.solar-tabs .btn { flex: 1 1 0; width: auto; padding: 5px 4px; }
.solar-tabs .btn.solar-on { background: var(--primary, #635bff); color: #fff; }
.solar-head { font-weight: 600; font-size: 12.5px; margin-top: 2px; }
.solar-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; width: 100%; }
.solar-stat { background: var(--bg-2, #2f2c3a); border-radius: 6px; padding: 4px 6px; }
.solar-stat b { display: block; font-size: 14px; font-variant-numeric: tabular-nums; }
.solar-stat span { color: var(--muted, #a9a6bd); font-size: 10.5px; line-height: 1.25; display: block; }
.solar-list { position: relative; list-style: none; margin: 0; padding: 0; width: 100%; max-height: 230px; overflow-y: auto; border: 1px solid var(--bg-3, #3a3648); border-radius: 6px; }
.solar-list li { display: flex; gap: 6px; align-items: center; padding: 4px 6px; cursor: pointer; font-size: 12px; border-bottom: 1px solid rgba(255,255,255,0.04); }
.solar-list li:hover, .solar-list li.solar-sel { background: rgba(99, 91, 255, 0.18); }
.solar-list li.solar-cut { border-top: 2px dashed var(--bg-3, #3a3648); }
.solar-list .solar-rank { width: 26px; flex: none; color: var(--muted, #a9a6bd); font-size: 11px; font-variant-numeric: tabular-nums; }
.solar-list .solar-main { flex: 1; min-width: 0; }
.solar-list .solar-main b { font-weight: 500; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.solar-list .solar-main span { color: var(--muted, #a9a6bd); font-size: 10.5px; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.solar-list .solar-val { flex: none; text-align: right; font-variant-numeric: tabular-nums; font-size: 11.5px; }
.solar-list .solar-val span { display: block; color: var(--muted, #a9a6bd); font-size: 10.5px; }
.solar-list .solar-icon { width: 14px; flex: none; text-align: center; font-weight: 700; }
.solar-badge { display: inline-block; background: ${HIGHLIGHT}; color: #fff; border-radius: 4px; font-size: 9.5px; padding: 0 4px; margin-left: 4px; vertical-align: 1px; }
.solar-tariff { display: grid; grid-template-columns: 1fr 64px 34px; gap: 3px 6px; align-items: center; width: 100%; font-size: 12px; }
.solar-tariff input { width: 100%; box-sizing: border-box; background: var(--bg-2, #2f2c3a); color: inherit; border: 1px solid var(--bg-3, #3a3648); border-radius: 4px; padding: 2px 4px; font: inherit; font-variant-numeric: tabular-nums; }
.solar-tariff .solar-unit { color: var(--muted, #a9a6bd); font-size: 10.5px; }
.solar-chart { display: block; width: 100%; }
.solar-chart text { fill: var(--muted, #a9a6bd); font-size: 9.5px; font-family: inherit; }
.solar-chart .solar-total { fill: var(--text, #f4f3ff); font-weight: 600; }
.solar-chip { display: inline-block; border-radius: 4px; padding: 1px 6px; font-size: 11.5px; color: #111; font-weight: 600; }
.solar-big { display: flex; gap: 14px; margin: 4px 0 6px; }
.solar-big b { display: block; font-size: 18px; font-variant-numeric: tabular-nums; }
.solar-big span { color: var(--muted, #a9a6bd); font-size: 11px; }
.solar-legend-hollow { display: inline-block; width: 10px; height: 10px; border-radius: 50%; border: 2px solid ${MUTED}; box-sizing: border-box; }
`;

// ---------------------------------------------------------------------------

export default {
  id: 'solar',
  title: 'Solar Rooftops',

  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env } = ctx;
    const el = ui.el;
    const esc = ui.escape;

    document.head.append(el('style', { 'data-feature': 'solar', text: CSS }));

    // ---- settings ----
    // A data layer: off on every preset. Columns are a little extra geometry, dropped on low.
    settings.define('solar.enabled', false, { presets: { low: false, medium: false, high: false } });
    settings.define('solar.columns', true, { presets: { low: false, medium: true, high: true } });
    settings.define('solar.mode', 'shortlist');
    settings.define('solar.measure', 'quality'); // shortlist rank: 'quality' (kWh per kWp) | 'energy' (kWh / year)
    settings.define('solar.scope', 'all'); // 'all' | 'top'
    settings.define('solar.direction', 'all');
    settings.define('solar.forecastDays', 3);
    settings.define('solar.system', 'installed'); // 'installed' | 'roof'
    settings.define('solar.basis', 'weather'); // alerts: 'weather' | 'typical'
    settings.define('solar.window', 'recent'); // alerts: 'recent' | 'all'
    settings.define('solar.importPence', DEFAULT_TARIFF.importPence);
    settings.define('solar.exportPence', DEFAULT_TARIFF.exportPence);
    settings.define('solar.selfUsePct', DEFAULT_TARIFF.selfUsePct);
    settings.define('solar.costPerKwp', DEFAULT_COST_PER_KWP);

    const sec = ui.section('solar', 'Solar Rooftops', { icon: '🔆', order: 56 });
    sec.toggle('Rooftop solar (124 homes, L8)', 'solar.enabled', {
      cost: 'low',
      hint: 'Installation shortlist, output forecast and fault alerts for 124 homes in Liverpool L8 (MetaLiverpool dashboard)',
    });

    const wrap = el('div', { class: 'solar-wrap' });
    const moveIn = (row) => {
      wrap.append(row);
      return row;
    };
    // Always visible: it also switches the layer on.
    sec.button('Fly to the L8 homes', () => flyHome(), { hint: 'Show the 124 homes and fly there' });
    sec.body.append(wrap);

    const tabs = MODES.map((m) =>
      el('button', { class: 'btn small', title: m.title, text: m.label, onclick: () => settings.set('solar.mode', m.value) }),
    );
    wrap.append(el('div', { class: 'row' }, el('div', { class: 'solar-tabs' }, tabs)));
    moveIn(sec.toggle('3D columns (height = kWh)', 'solar.columns', { cost: 'low', hint: 'A short column on each roof, its height showing kWh' }).row);

    // Mode-specific controls (moved into place; shown per mode)
    const shortlistCtl = [
      moveIn(sec.select('Rank by', 'solar.measure', [
        { value: 'quality', label: 'Roof quality' },
        { value: 'energy', label: 'Whole-roof output' },
      ], { hint: 'Roof quality: kWh per kWp a year on the best slope. Whole-roof output: kWh a year if every worthwhile panel position were filled.' }).row),
      moveIn(sec.select('Show', 'solar.scope', [
        { value: 'all', label: 'All homes' },
        { value: 'top', label: 'Top 10%' },
      ]).row),
      moveIn(sec.select('Roof direction', 'solar.direction', DIRECTION_FILTERS).row),
    ];
    const forecastCtl = [
      moveIn(sec.select('Forecast', 'solar.forecastDays', [
        { value: '1', label: 'Today' },
        { value: '3', label: 'Next 3 days' },
        { value: '7', label: 'Next 7 days' },
      ]).row),
      moveIn(sec.select('System size', 'solar.system', [
        { value: 'installed', label: 'Installed (metered)' },
        { value: 'roof', label: 'Full roof' },
      ], { hint: 'Installed: the size implied by each home\'s meter readings (3 kWp if unknown). Full roof: every worthwhile panel position.' }).row),
    ];
    const alertsCtl = [
      moveIn(sec.select('Expected output', 'solar.basis', [
        { value: 'weather', label: 'Weather-adjusted' },
        { value: 'typical', label: 'Typical year' },
      ], { hint: 'Adjusting for each month\'s measured sunlight removes false alarms caused by dull or sunny months' }).row),
      moveIn(sec.select('Readings', 'solar.window', [
        { value: 'recent', label: `Latest ${RECENT_MONTHS} months` },
        { value: 'all', label: 'All months' },
      ]).row),
    ];

    const content = el('div', { class: 'solar-wrap' });
    wrap.append(el('div', { class: 'row' }, content));

    // Tariff controls (steps 1 and 2, as on the dashboard)
    const TARIFF_FIELDS = [
      { key: 'solar.importPence', label: 'Import price', unit: 'p/kWh', step: 0.01, max: 100, def: DEFAULT_TARIFF.importPence },
      { key: 'solar.exportPence', label: 'Export price', unit: 'p/kWh', step: 0.5, max: 100, def: DEFAULT_TARIFF.exportPence },
      { key: 'solar.selfUsePct', label: 'Used at home', unit: '%', step: 5, max: 100, def: DEFAULT_TARIFF.selfUsePct },
      { key: 'solar.costPerKwp', label: 'Install cost', unit: '£/kWp', step: 50, max: 10000, def: DEFAULT_COST_PER_KWP },
    ];
    const tariffGrid = el('div', { class: 'solar-tariff' });
    for (const f of TARIFF_FIELDS) {
      const input = el('input', { type: 'number', min: 0, max: f.max, step: f.step, inputmode: 'decimal' });
      input.value = settings.get(f.key);
      input.addEventListener('change', () => {
        const v = input.valueAsNumber;
        if (Number.isFinite(v)) settings.set(f.key, Math.min(f.max, Math.max(0, v)));
        else input.value = settings.get(f.key);
      });
      settings.onChange(f.key, (v) => {
        if (document.activeElement !== input) input.value = v;
      });
      tariffGrid.append(el('span', { text: f.label }), input, el('span', { class: 'solar-unit', text: f.unit }));
    }
    const tariffNote = el('div', { class: 'note' });
    const tariffReset = el('button', {
      class: 'btn small',
      text: 'Reset prices',
      onclick: () => TARIFF_FIELDS.forEach((f) => settings.set(f.key, f.def)),
    });
    const tariffBox = el('div', { class: 'solar-wrap' }, el('div', { class: 'subheading', text: 'Prices' }), tariffGrid, el('div', { class: 'row' }, tariffNote, tariffReset));
    wrap.append(el('div', { class: 'row' }, tariffBox));

    const statusNote = el('div', { class: 'note' });
    wrap.append(el('div', { class: 'row' }, statusNote));
    wrap.append(
      el('div', { class: 'row' }, el('div', {
        class: 'note',
        text: 'Generation data: Plus Dane. Roof model and thresholds: MetaLiverpool solar handover. Weather: ERA5 normals and live forecast via Open-Meteo (CC BY 4.0).',
      })),
    );

    // ---- state ----
    const S = {
      on: false,
      data: null, // { homes, normal, scenarios, readings, months }
      loading: null,
      points: null, // PointPrimitiveCollection
      columns: null, // Primitive
      sel: -1,
      fc: null, // forecast series
      fcLoading: null,
      fcAbort: null,
      offTime: null,
      offTiles: [],
      chartMarker: null,
    };

    // ---- money ----
    const pencePerKwh = () => {
      const self = Math.min(100, Math.max(0, settings.get('solar.selfUsePct'))) / 100;
      return self * settings.get('solar.importPence') + (1 - self) * settings.get('solar.exportPence');
    };
    const kwhToGbp = (kwh) => (kwh * pencePerKwh()) / 100;

    // ---- data ----
    async function loadData() {
      if (S.data) return S.data;
      if (!S.loading) {
        S.loading = (async () => {
          const [h, r] = await Promise.all([HOMES_URL, READINGS_URL].map(async (u) => {
            const res = await fetch(u);
            if (!res.ok) throw new Error(`${u}: HTTP ${res.status}`);
            return res.json();
          }));
          const known = h.homes.map((x) => x.h).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
          const medianH = known.length ? known[known.length >> 1] : 100;
          const homes = h.homes.map((x, i) => ({
            ...x,
            i,
            h: Number.isFinite(x.h) ? x.h : medianH,
            readings: [],
            // Installed size implied by real output, clamped like the dashboard's slider.
            kwpInstalled: Math.min(Math.max(x.roofKwp, MIN_MAX_KWP), Math.max(1, Math.round((x.impliedKwp ?? DEFAULT_KWP) * 10) / 10)),
          }));
          for (const row of r.rows) {
            const [hi, mi, actual, expW, expT, cW, cT] = row;
            homes[hi].readings.push({
              month: r.months[mi],
              actual,
              expected: { weather: expW, typical: expT },
              cls: { weather: r.classes[cW], typical: r.classes[cT] },
            });
          }
          for (const home of homes) home.readings.sort((a, b) => a.month.localeCompare(b.month));
          const latest = r.months[r.months.length - 1];
          const [y, m] = latest.split('-').map(Number);
          const from = new Date(Date.UTC(y, m - RECENT_MONTHS, 1));
          S.data = {
            homes,
            normal: h.normalMjM2,
            normalPeriod: h.normalPeriod,
            scenarios: h.scenarios,
            directionGroups: h.directionGroups,
            latestMonth: latest,
            windowFrom: `${from.getUTCFullYear()}-${String(from.getUTCMonth() + 1).padStart(2, '0')}`,
            shortlistSize: Math.ceil(homes.length * SHORTLIST_SHARE),
          };
          return S.data;
        })().finally(() => (S.loading = null));
      }
      return S.loading;
    }

    // ---- forecast (hourly irradiance series) ----
    function typicalSeries() {
      const D = S.data;
      const today = londonDate(new Date());
      const out = { live: false, label: `Typical weather for the time of year (ERA5 ${D.normalPeriod} monthly normals): live forecast unavailable`, hours: [] };
      for (let d = 0; d < 7; d++) {
        const ymd = addDays(today, d);
        const m = +ymd.slice(5, 7) - 1;
        const off = londonOffset(ymd);
        const w = Array.from({ length: 24 }, (_, h) => Math.max(0, sinElevation(ymd, h - 0.5 - off)) ** 1.3);
        const tot = sum(w) || 1;
        const dayMj = D.normal[m] / daysInMonth(ymd);
        for (let h = 0; h < 24; h++) {
          const sw = (dayMj * 1e6 * (w[h] / tot)) / 3600; // mean W/m² over the hour ending at h
          out.hours.push({ date: ymd, hour: h, month: m, sw, diffuse: null });
        }
      }
      return out;
    }

    async function ensureForecast() {
      if (S.fc && Date.now() - S.fc.at < FORECAST_TTL_MS) return S.fc;
      if (S.fcLoading) return S.fcLoading;
      S.fcAbort = new AbortController();
      const signal = S.fcAbort.signal;
      S.fcLoading = (async () => {
        let fc;
        try {
          const timer = setTimeout(() => S.fcAbort?.abort(), 12000);
          const res = await fetch(FORECAST_URL, { signal }).finally(() => clearTimeout(timer));
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const j = await res.json();
          const t = j.hourly?.time || [];
          const sw = j.hourly?.shortwave_radiation || [];
          const dif = j.hourly?.diffuse_radiation || [];
          if (t.length < 24) throw new Error('no hourly data');
          fc = {
            live: true,
            label: `Live forecast: Open-Meteo shortwave radiation for L8, fetched ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`,
            hours: t.map((s, k) => ({ date: s.slice(0, 10), hour: +s.slice(11, 13), month: +s.slice(5, 7) - 1, sw: Math.max(0, sw[k] ?? 0), diffuse: dif[k] ?? null })),
          };
        } catch (err) {
          if (signal.aborted && !S.on) return null;
          console.warn('[solar] live forecast unavailable, using typical weather', err.message || err);
          fc = typicalSeries();
        }
        fc.at = Date.now();
        S.fc = fc;
        return fc;
      })().finally(() => {
        S.fcLoading = null;
        S.fcAbort = null;
      });
      return S.fcLoading;
    }

    const homeKwp = (p) => (settings.get('solar.system') === 'roof' ? p.roofKwp : p.kwpInstalled);

    /** Forecast for the chosen window: hourly estate (or one home) kWh, per-home kWh per kWp and kWh. */
    function forecastWindow(fc, onlyHome = -1) {
      const D = S.data;
      const days = settings.get('solar.forecastDays');
      const dates = [...new Set(fc.hours.map((h) => h.date))].slice(0, days);
      const hrs = fc.hours.filter((h) => dates.includes(h.date));
      // kWh per kWp-of-monthly-yield, per hour and per calendar month in the window
      const perMonth = new Array(12).fill(0);
      const factor = hrs.map((h) => {
        const f = (h.sw * 0.0036) / D.normal[h.month]; // MJ/m² this hour ÷ month's normal MJ/m²
        perMonth[h.month] += f;
        return f;
      });
      const homes = onlyHome >= 0 ? [D.homes[onlyHome]] : D.homes;
      const S12 = new Array(12).fill(0);
      for (const p of homes) for (let m = 0; m < 12; m++) S12[m] += homeKwp(p) * p.monthlyYield[m];
      const hourly = hrs.map((h, k) => factor[k] * S12[h.month]);
      const perKwp = D.homes.map((p) => sum(p.monthlyYield.map((y, m) => y * perMonth[m])));
      const kwh = D.homes.map((p, i) => perKwp[i] * homeKwp(p));
      const today = londonDate(new Date());
      const todayKwh = sum(hrs.map((h, k) => (h.date === today ? hourly[k] : 0)));
      const dif = hrs.filter((h) => h.diffuse !== null);
      const diffuseShare = dif.length ? sum(dif.map((h) => h.diffuse)) / Math.max(1e-9, sum(dif.map((h) => h.sw))) : null;
      return { dates, hrs, hourly, perKwp, kwh, total: sum(hourly), todayKwh, today, diffuseShare };
    }

    // ---- alerts ----
    function windowReadings(p) {
      const D = S.data;
      return settings.get('solar.window') === 'recent' ? p.readings.filter((r) => r.month >= D.windowFrom) : p.readings;
    }
    function worstClass(p) {
      const basis = settings.get('solar.basis');
      let worst = null;
      for (const r of windowReadings(p)) if (!worst || classRank(r.cls[basis]) > classRank(worst)) worst = r.cls[basis];
      return worst;
    }
    const windowLabel = () =>
      settings.get('solar.window') === 'recent' ? `${fmtMonth(S.data.windowFrom)} – ${fmtMonth(S.data.latestMonth)}` : 'all months';

    // ---- shortlist ----
    const rankOf = (p) => (settings.get('solar.measure') === 'quality' ? p.rankYield : p.rankEnergy);
    const isShortlisted = (p) => rankOf(p) <= S.data.shortlistSize;
    const matchesDirection = (p) => String(settings.get('solar.direction')) === 'all' || String(p.dirGroup) === String(settings.get('solar.direction'));
    const measureValue = (p) => (settings.get('solar.measure') === 'quality' ? p.yield : p.annualKwh);

    // ---- styling per mode: { color, alpha, height, hollow } ----
    function styles() {
      const D = S.data;
      const mode = settings.get('solar.mode');
      if (mode === 'shortlist') {
        const breaks = settings.get('solar.measure') === 'quality' ? ANNUAL_BREAKS : ENERGY_BREAKS;
        const top = settings.get('solar.scope') === 'top';
        const maxKwh = Math.max(...D.homes.map((p) => p.annualKwh));
        return D.homes.map((p) => ({
          color: top ? (isShortlisted(p) ? HIGHLIGHT : MUTED) : RAMP[classIndex(measureValue(p), breaks)],
          alpha: matchesDirection(p) ? 1 : 0.25,
          height: 3 + 32 * (p.annualKwh / maxKwh),
        }));
      }
      if (mode === 'forecast') {
        const w = S.fcWin;
        if (!w) return D.homes.map(() => ({ color: NODATA, alpha: 1, height: 3 }));
        const breaks = niceBreaks(w.perKwp);
        const maxKwh = Math.max(...w.kwh, 1e-9);
        return D.homes.map((p, i) => ({ color: RAMP[classIndex(w.perKwp[i], breaks)], alpha: 1, height: 3 + 32 * (w.kwh[i] / maxKwh) }));
      }
      return D.homes.map((p) => {
        const c = worstClass(p);
        if (!c) return { color: NODATA, alpha: 1, height: 2, hollow: true };
        const sev = CLASS_META[c].severity;
        return {
          color: CLASS_META[c].color,
          alpha: 1,
          hollow: sev === 'nodata',
          height: sev === 'alert' ? 30 : sev === 'watch' ? 18 : sev === 'normal' ? 5 : 2,
        };
      });
    }

    // ---- 3D ----
    const baseHeight = (p) => (ctx.tilesets.length ? p.h : 8);
    const pointPos = (p) => Cesium.Cartesian3.fromDegrees(p.lon, p.lat, baseHeight(p) + 1.5);

    function buildPoints() {
      if (S.points) return;
      S.points = scene.primitives.add(new Cesium.PointPrimitiveCollection());
      for (const p of S.data.homes) {
        S.points.add({
          position: pointPos(p),
          pixelSize: 10,
          color: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.fromCssColorString('#1a1822'),
          outlineWidth: 1.5,
          disableDepthTestDistance: 3000,
          scaleByDistance: new Cesium.NearFarScalar(300, 1.3, 4000, 0.6),
          id: { solar: true, i: p.i },
        });
      }
    }

    function restyle() {
      if (!S.on || !S.data) return;
      buildPoints();
      const st = styles();
      for (let i = 0; i < S.points.length; i++) {
        const pt = S.points.get(i);
        const s = st[i];
        const c = Cesium.Color.fromCssColorString(s.color);
        const sel = i === S.sel;
        if (s.hollow) {
          pt.color = Cesium.Color.fromCssColorString('#25232d').withAlpha(0.6 * s.alpha);
          pt.outlineColor = c.withAlpha(s.alpha);
          pt.outlineWidth = 2.5;
        } else {
          pt.color = c.withAlpha(s.alpha);
          pt.outlineColor = sel ? Cesium.Color.WHITE : Cesium.Color.fromCssColorString('#1a1822').withAlpha(s.alpha);
          pt.outlineWidth = sel ? 3 : 1.5;
        }
        if (sel) pt.outlineColor = Cesium.Color.WHITE;
        pt.pixelSize = sel ? 15 : 10;
      }
      buildColumns(st);
      legend();
      render.request();
    }

    function buildColumns(st) {
      if (S.columns) {
        scene.primitives.remove(S.columns);
        S.columns = null;
      }
      if (!settings.get('solar.columns')) return;
      const instances = [];
      for (const p of S.data.homes) {
        const s = st[p.i];
        if (s.hollow) continue;
        const len = Math.max(1, s.height);
        const center = Cesium.Cartesian3.fromDegrees(p.lon, p.lat, baseHeight(p) + 0.5 + len / 2);
        const color = Cesium.Color.fromCssColorString(p.i === S.sel ? '#ffffff' : s.color).withAlpha(0.88 * s.alpha);
        instances.push(
          new Cesium.GeometryInstance({
            geometry: new Cesium.CylinderGeometry({ length: len, topRadius: 1.7, bottomRadius: 1.7, slices: 10, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT }),
            modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(center),
            id: { solar: true, i: p.i },
            attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(color) },
          }),
        );
      }
      if (!instances.length) return;
      // Synchronous: ~120 small cylinders build in a couple of ms.
      S.columns = scene.primitives.add(
        new Cesium.Primitive({
          geometryInstances: instances,
          appearance: new Cesium.PerInstanceColorAppearance({ translucent: true, closed: true, flat: false }),
          asynchronous: false,
        }),
      );
    }

    function reposition() {
      if (!S.points) return;
      for (let i = 0; i < S.points.length; i++) S.points.get(i).position = pointPos(S.data.homes[i]);
      restyle();
    }

    function legend() {
      const mode = settings.get('solar.mode');
      if (mode === 'shortlist') {
        if (settings.get('solar.scope') === 'top') {
          ui.legend('solar', { title: 'Solar shortlist', items: [{ color: HIGHLIGHT, label: 'Top 10% for installation' }, { color: MUTED, label: 'Other homes' }] });
        } else {
          const q = settings.get('solar.measure') === 'quality';
          const breaks = q ? ANNUAL_BREAKS : ENERGY_BREAKS;
          ui.legend('solar', {
            title: q ? 'Roof quality, kWh per kWp' : 'Whole-roof output, kWh / year',
            items: breaks.map((_, i) => ({ color: RAMP[i], label: breakLabel(breaks, i) })),
          });
        }
      } else if (mode === 'forecast') {
        const w = S.fcWin;
        if (!w) {
          ui.legend('solar', { title: 'Solar forecast', items: [{ color: NODATA, label: 'Loading forecast…' }] });
          return;
        }
        const breaks = niceBreaks(w.perKwp);
        const days = settings.get('solar.forecastDays');
        ui.legend('solar', {
          title: `kWh per kWp, ${days === 1 ? 'today' : `next ${days} days`}`,
          items: breaks.map((_, i) => ({ color: RAMP[i], label: breakLabel(breaks, i) })),
        });
      } else {
        ui.legend('solar', {
          title: `Worst reading, ${windowLabel()}`,
          html:
            '<ul>' +
            [
              [CRITICAL, '⊘↓ Alert: none or much lower'],
              [SERIOUS, '↑ Alert: implausibly high'],
              [WARNING, '◉ Watch'],
              [MUTED, '✓ As expected'],
            ]
              .map(([c, l]) => `<li><span class="swatch" style="background:${c}"></span><span>${esc(l)}</span></li>`)
              .join('') +
            '<li><span class="solar-legend-hollow"></span><span>Not enough data</span></li></ul>',
        });
      }
    }

    // ---- panel content ----
    function listRow(p, { rank, title, sub, val, valSub, icon, iconColor, cut }) {
      const li = el(
        'li',
        { class: [p.i === S.sel ? 'solar-sel' : '', cut ? 'solar-cut' : ''].join(' ').trim() || undefined, onclick: () => select(p.i, { fly: true }) },
        icon ? el('span', { class: 'solar-icon', style: `color:${iconColor}`, text: icon }) : el('span', { class: 'solar-rank', text: rank }),
        el('span', { class: 'solar-main', html: `<b>${esc(title)}</b><span>${esc(sub)}</span>` }),
        el('span', { class: 'solar-val', html: `${esc(val)}${valSub ? `<span>${esc(valSub)}</span>` : ''}` }),
      );
      return li;
    }
    const stat = (value, label) => el('div', { class: 'solar-stat', html: `<b>${esc(value)}</b><span>${esc(label)}</span>` });

    function renderShortlist() {
      const D = S.data;
      const q = settings.get('solar.measure') === 'quality';
      const inDir = D.homes.filter(matchesDirection);
      const shortlist = inDir.filter(isShortlisted);
      const listed = (settings.get('solar.scope') === 'top' ? shortlist : inDir).sort((a, b) => rankOf(a) - rankOf(b));
      const avg = (xs) => (xs.length ? sum(xs.map((p) => p.yield)) / xs.length : 0);
      const kwh = sum(shortlist.map((p) => p.annualKwh));
      const list = el('ol', { class: 'solar-list' });
      listed.forEach((p, k) => {
        const r = rankOf(p);
        const prev = listed[k - 1];
        const v = measureValue(p);
        list.append(
          listRow(p, {
            rank: `#${r}`,
            title: p.address,
            sub: `${p.face ? `${p.face.dir}-facing` : 'No clear best slope'}${r <= D.shortlistSize ? ' · Recommended' : ''}`,
            val: `${fmtKwh(v)} kWh`,
            valSub: fmtGbp(kwhToGbp(v)),
            cut: prev && rankOf(prev) <= D.shortlistSize && r > D.shortlistSize,
          }),
        );
      });
      content.replaceChildren(
        el('div', { class: 'solar-head', text: `Top 10% for installation: ${shortlist.length} homes` }),
        el('div', { class: 'solar-stats' },
          stat(fmtKwh(avg(shortlist)), `kWh per kWp, shortlist (all homes ${fmtKwh(avg(D.homes))})`),
          stat(fmtKwh(kwh), 'kWh / year, shortlist roofs combined'),
          stat(fmtGbp(kwhToGbp(kwh)), '£ / year, shortlist roofs combined'),
          stat(String(listed.length), `homes listed, ${q ? 'per kWp a year' : 'per year'}, best first`)),
        list,
      );
      scrollToSel(list);
    }

    function forecastChart(w) {
      const W = 270;
      const H = 120;
      const top = 16;
      const bottom = 16;
      const left = 4;
      const n = w.hrs.length; // 24 per day, starting at 00:00 today
      const max = Math.max(...w.hourly, 1e-6);
      const ph = H - top - bottom;
      // X(t): t = hours since 00:00 on the first day. Each value is the mean over
      // the hour ending at its time stamp, so entry k is drawn at t = k - 0.5.
      const X = (t) => left + (Math.min(n, Math.max(0, t)) / n) * (W - left * 2);
      const y = (v) => top + ph - (v / max) * ph;
      let d = `M${X(0)},${y(0)}`;
      w.hrs.forEach((h, k) => (d += ` L${X(k - 0.5).toFixed(1)},${y(w.hourly[k]).toFixed(1)}`));
      d += ` L${X(n)},${y(0)} Z`;
      let days = '';
      w.dates.forEach((date, di) => {
        const total = sum(w.hrs.map((h, k) => (h.date === date ? w.hourly[k] : 0)));
        const dow = DAY_NAMES[new Date(`${date}T12:00:00Z`).getUTCDay()];
        const cx = X(24 * di + 12);
        if (di > 0) days += `<line x1="${X(24 * di)}" x2="${X(24 * di)}" y1="${top - 4}" y2="${H - bottom}" stroke="rgba(255,255,255,0.12)"/>`;
        days += `<text x="${cx}" y="${H - 4}" text-anchor="middle">${date === w.today ? 'Today' : `${dow} ${+date.slice(8)}`}</text>`;
        days += `<text class="solar-total" x="${cx}" y="${top - 5}" text-anchor="middle">${fmtKwh(total)}</text>`;
      });
      const svg =
        `<svg class="solar-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" height="${H}">` +
        `<line x1="${left}" x2="${W - left}" y1="${H - bottom}" y2="${H - bottom}" stroke="rgba(255,255,255,0.2)"/>` +
        `<path d="${d}" fill="${SERIES}" fill-opacity="0.55" stroke="${SERIES}" stroke-width="1.2"/>` +
        days +
        `<g class="solar-now"><line y1="${top - 2}" y2="${H - bottom}" stroke="#fff" stroke-width="1.2" stroke-dasharray="2 2"/><circle r="3" fill="#fff"/></g>` +
        '</svg>';
      const box = el('div', { html: svg, style: 'width:100%' });
      S.chart = { svg: box.querySelector('svg'), w, X, y };
      return box;
    }

    /** Move the "now" marker to ctx.env.hour on today's curve (cheap DOM update on 'env:time'). */
    function placeMarker() {
      const c = S.chart;
      if (!c) return;
      const g = c.svg.querySelector('.solar-now');
      const k0 = c.w.hrs.findIndex((h) => h.date === c.w.today);
      if (k0 < 0) {
        g.setAttribute('display', 'none');
        return;
      }
      const hour = env.hour ?? 12;
      // Interpolate between the hour-mean samples (entry k is centred at k - 0.5).
      const kf = Math.min(23, Math.max(0, hour + 0.5));
      const ka = Math.floor(kf);
      const va = c.w.hourly[k0 + ka] ?? 0;
      const vb = c.w.hourly[k0 + Math.min(23, ka + 1)] ?? va;
      const v = va + (vb - va) * (kf - ka);
      const px = c.X(k0 + hour).toFixed(1);
      g.removeAttribute('display');
      const line = g.querySelector('line');
      line.setAttribute('x1', px);
      line.setAttribute('x2', px);
      const circle = g.querySelector('circle');
      circle.setAttribute('cx', px);
      circle.setAttribute('cy', c.y(v).toFixed(1));
      if (S.nowLabel) {
        const hh = Math.floor(hour);
        const mm = Math.floor((hour - hh) * 60);
        S.nowLabel.textContent = `At ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} today (lighting clock): ${fmtKwh(v)} kWh per hour${S.sel >= 0 ? ' for this home' : ' across the estate'}.`;
      }
    }

    async function renderForecast() {
      const D = S.data;
      content.replaceChildren(el('div', { class: 'note', text: 'Loading the forecast…' }));
      const fc = await ensureForecast();
      if (!S.on || !fc || settings.get('solar.mode') !== 'forecast') return;
      S.fcWin = forecastWindow(fc);
      const days = settings.get('solar.forecastDays');
      const sel = S.sel >= 0 ? D.homes[S.sel] : null;
      const wChart = sel ? forecastWindow(fc, sel.i) : S.fcWin;
      const span = days === 1 ? 'today' : `the next ${days} days`;
      const list = el('ol', { class: 'solar-list', style: 'max-height:170px' });
      D.homes
        .map((p) => p.i)
        .sort((a, b) => S.fcWin.kwh[b] - S.fcWin.kwh[a])
        .forEach((i, k) => {
          const p = D.homes[i];
          list.append(listRow(p, {
            rank: `${k + 1}`,
            title: p.address,
            sub: `${homeKwp(p).toFixed(1)} kWp · ${fmtKwh(S.fcWin.perKwp[i])} kWh per kWp`,
            val: `${fmtKwh(S.fcWin.kwh[i])} kWh`,
            valSub: fmtGbp(kwhToGbp(S.fcWin.kwh[i])),
          }));
        });
      S.nowLabel = el('div', { class: 'note' });
      content.replaceChildren(
        el('div', { class: 'solar-head', text: sel ? `Forecast for ${sel.address}` : `Forecast, all ${D.homes.length} homes` }),
        el('div', { class: 'solar-stats' },
          stat(`${fmtKwh(wChart.total)} kWh`, `expected over ${span}`),
          stat(fmtGbp(kwhToGbp(wChart.total)), 'saved and earned'),
          stat(`${fmtKwh(wChart.todayKwh)} kWh`, 'today'),
          stat(S.fcWin.diffuseShare !== null ? `${Math.round(S.fcWin.diffuseShare * 100)}%` : '–', 'of sunlight diffuse (cloud)')),
        el('div', { class: 'subheading', text: `kWh per hour, peak ${fmtKwh(Math.max(...wChart.hourly))} (daily totals above)` }),
        forecastChart(wChart),
        S.nowLabel,
        el('div', { class: 'note', text: fc.label }),
        el('div', { class: 'subheading', text: `Highest expected, ${span}` }),
        list,
      );
      placeMarker();
      restyle();
      scrollToSel(list);
      if (S.sel >= 0 && infoOpen()) showInfo(S.sel);
    }

    function renderAlerts() {
      const D = S.data;
      const basis = settings.get('solar.basis');
      const other = basis === 'weather' ? 'typical' : 'weather';
      const flagged = [];
      let otherFlags = 0;
      for (const p of D.homes) {
        for (const r of windowReadings(p)) {
          if (isFlag(r.cls[basis])) flagged.push({ p, r });
          if (isFlag(r.cls[other])) otherFlags++;
        }
      }
      flagged.sort(
        (a, b) => b.r.month.localeCompare(a.r.month) || SEVERITY_RANK[CLASS_META[b.r.cls[basis]].severity] - SEVERITY_RANK[CLASS_META[a.r.cls[basis]].severity],
      );
      const toCheck = new Set(flagged.filter(({ r }) => CLASS_META[r.cls[basis]].severity === 'alert').map(({ p }) => p.i));
      const list = el('ol', { class: 'solar-list' });
      if (!flagged.length) list.append(el('li', { text: 'Nothing flagged.' }));
      for (const { p, r } of flagged) {
        const cls = r.cls[basis];
        const exp = r.expected[basis];
        const ratio = r.actual !== null && exp ? r.actual / exp : null;
        list.append(listRow(p, {
          icon: CLASS_META[cls].icon,
          iconColor: CLASS_META[cls].color,
          title: p.address,
          sub: `${fmtMonth(r.month)} · ${CLASS_META[cls].label}`,
          val: cls === 'alert_zero' ? '0 kWh' : ratio !== null ? `×${ratio.toFixed(2)}` : '',
        }));
      }
      content.replaceChildren(
        el('div', { class: 'solar-head', text: `${toCheck.size} homes to check, ${windowLabel()}` }),
        el('div', {
          class: 'note',
          text: `${flagged.length} flagged readings (× expected). ${otherFlags} flags ${basis === 'weather' ? 'without' : 'with'} weather adjustment. Alert below ×0.5 or above ×2; watch outside ×0.65–1.35.`,
        }),
        list,
      );
      scrollToSel(list);
    }

    function scrollToSel(list) {
      const row = list.querySelector('.solar-sel');
      if (row) list.scrollTop = row.offsetTop - list.clientHeight / 2 + row.offsetHeight / 2;
    }

    function renderPanel() {
      const mode = settings.get('solar.mode');
      tabs.forEach((b, k) => b.classList.toggle('solar-on', MODES[k].value === mode));
      shortlistCtl.forEach((r) => (r.style.display = mode === 'shortlist' ? '' : 'none'));
      forecastCtl.forEach((r) => (r.style.display = mode === 'forecast' ? '' : 'none'));
      alertsCtl.forEach((r) => (r.style.display = mode === 'alerts' ? '' : 'none'));
      tariffBox.parentNode.style.display = mode === 'alerts' ? 'none' : '';
      tariffNote.textContent = `= ${pencePerKwh().toFixed(1)}p per kWh generated`;
      S.chart = null;
      S.nowLabel = null;
      if (!S.on || !S.data) {
        content.replaceChildren();
        return;
      }
      if (mode === 'shortlist') renderShortlist();
      else if (mode === 'alerts') renderAlerts();
      else {
        renderForecast();
        return;
      }
      restyle();
    }

    // ---- info card ----
    const infoOpen = () => !document.querySelector('.info')?.classList.contains('hidden');

    function readingsChart(p, basis) {
      const rows = p.readings.slice(-12);
      if (!rows.length) return '<p class="muted">No meter readings.</p>';
      const W = 260;
      const H = 78;
      const max = Math.max(...rows.map((r) => Math.max(r.actual ?? 0, r.expected[basis] ?? 0)), 1);
      const bw = W / rows.length;
      let g = '';
      rows.forEach((r, k) => {
        const x = k * bw;
        const c = CLASS_META[r.cls[basis]];
        const hA = ((r.actual ?? 0) / max) * (H - 18);
        g += `<rect x="${(x + 2).toFixed(1)}" y="${(H - 12 - hA).toFixed(1)}" width="${(bw - 4).toFixed(1)}" height="${hA.toFixed(1)}" rx="1.5" fill="${c.severity === 'normal' ? SERIES : c.color}"><title>${esc(fmtMonth(r.month))}: ${r.actual ?? '–'} kWh, expected ${r.expected[basis] ?? '–'} (${esc(c.label)})</title></rect>`;
        const e = r.expected[basis];
        if (e) {
          const ye = (H - 12 - (e / max) * (H - 18)).toFixed(1);
          g += `<line x1="${x + 1}" x2="${x + bw - 1}" y1="${ye}" y2="${ye}" stroke="#fff" stroke-width="1.5"/>`;
        }
        g += `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 2}" text-anchor="middle">${MONTHS[+r.month.slice(5, 7) - 1][0]}</text>`;
      });
      return (
        `<svg class="solar-chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${g}</svg>` +
        `<div class="muted" style="font-size:11px">Monthly kWh metered (bars, coloured when flagged) vs expected (white ticks), ${esc(fmtMonth(rows[0].month))} – ${esc(fmtMonth(rows[rows.length - 1].month))}.</div>`
      );
    }

    function showInfo(i) {
      const D = S.data;
      const p = D.homes[i];
      const mode = settings.get('solar.mode');
      const basis = settings.get('solar.basis');
      let chip = '';
      if (mode === 'shortlist') {
        const r = rankOf(p);
        chip = isShortlisted(p)
          ? `<span class="solar-chip" style="background:${HIGHLIGHT};color:#fff">Recommended · #${r} of ${D.homes.length}</span>`
          : `<span class="solar-chip" style="background:${MUTED}">#${r} of ${D.homes.length}</span>`;
      } else if (mode === 'alerts') {
        const c = worstClass(p);
        chip = c
          ? `<span class="solar-chip" style="background:${CLASS_META[c].color}">${CLASS_META[c].icon} ${esc(CLASS_META[c].label)}</span> <span class="muted">${esc(windowLabel())}</span>`
          : '<span class="solar-chip" style="background:#5c5a68;color:#fff">No readings in this period</span>';
      }
      const kwp = p.kwpInstalled;
      const scen = ['typical', 'sunniest', 'dullest'].map((k) => D.scenarios.find((s) => s.key === k)).filter(Boolean);
      const yearKwh = (factors, size) => sum(p.monthlyYield.map((y, m) => size * y * factors[m]));
      const roofGbp = kwhToGbp(p.annualKwh);
      const payback = roofGbp > 0 ? (p.roofKwp * settings.get('solar.costPerKwp')) / roofGbp : null;
      let fcHtml = '';
      if (S.fc) {
        const w = forecastWindow(S.fc, i);
        const days = settings.get('solar.forecastDays');
        fcHtml =
          `<div class="subheading">Forecast (${esc(homeKwp(p).toFixed(1))} kWp, ${S.fc.live ? 'live weather' : 'typical weather'})</div>` +
          `<div class="solar-big"><div><b>${fmtKwh(w.todayKwh)} kWh</b><span>today</span></div><div><b>${fmtKwh(w.total)} kWh</b><span>${days === 1 ? 'today' : `next ${days} days`} · ${fmtGbp(kwhToGbp(w.total))}</span></div></div>`;
      }
      const latest = [...windowReadings(p)].reverse().find((r) => r.actual !== null) || null;
      let readHtml = '';
      if (latest) {
        const e = latest.expected[basis];
        const c = CLASS_META[latest.cls[basis]];
        readHtml = ui.propertiesTable({
          [`Latest reading (${fmtMonth(latest.month)})`]: `${fmtKwh(latest.actual)} kWh`,
          Expected: e ? `${fmtKwh(e)} kWh (${basis === 'weather' ? 'weather-adjusted' : 'typical year'})` : 'not enough history',
          'Actual ÷ expected': e && latest.actual > 0 ? `×${(latest.actual / e).toFixed(2)}` : null,
          Status: `${c.icon} ${c.label}`,
        });
      }
      const html =
        `<p class="muted" style="margin:0 0 4px">${esc(p.postcode)} · ${esc(p.code)}</p>` +
        (chip ? `<p style="margin:4px 0">${chip}</p>` : '') +
        `<div class="solar-big"><div><b>${fmtKwh(p.yield)}</b><span>kWh per kWp · ${fmtGbp(kwhToGbp(p.yield))} per kWp a year</span></div>` +
        `<div><b>${fmtKwh(p.annualKwh)}</b><span>kWh / year, full roof · ${fmtGbp(roofGbp)} a year</span></div></div>` +
        ui.propertiesTable({
          'Rank, kWh per kWp': `#${p.rankYield} of ${D.homes.length}`,
          'Rank, kWh / year': `#${p.rankEnergy} of ${D.homes.length}`,
          'Best roof slope': p.face ? `${p.face.dir}, ${Math.round(p.face.pitch)}° pitch` : 'No clear best slope',
          'Of an ideal panel': p.pctOfIdeal !== null ? `${Math.round(p.pctOfIdeal)}%` : null,
          Fits: `${p.roofPanels} panels · ${p.roofKwp.toFixed(1)} kWp`,
          Roof: `${p.roofType}${p.roofArea ? `, ${Math.round(p.roofArea)} m²` : ''}`,
          'Installed (from meter)': p.impliedKwp !== null ? `${p.impliedKwp.toFixed(1)} kWp` : 'unknown (3 kWp assumed)',
          'Full-roof payback': payback !== null ? `${payback.toFixed(1)} years at £${settings.get('solar.costPerKwp').toLocaleString('en-GB')}/kWp` : null,
        }) +
        fcHtml +
        `<div class="subheading">A year at ${kwp.toFixed(1)} kWp</div>` +
        ui.propertiesTable(Object.fromEntries(scen.map((s) => [s.label, `${fmtKwh(yearKwh(s.factors, kwp))} kWh · ${fmtGbp(kwhToGbp(yearKwh(s.factors, kwp)))}`]))) +
        `<div class="subheading">Metered output</div>` +
        readHtml +
        readingsChart(p, basis) +
        `<p class="muted" style="font-size:11px">£ at ${pencePerKwh().toFixed(1)}p per kWh (${settings.get('solar.selfUsePct')}% used at home). Generation data: Plus Dane.</p>`;
      ui.showInfo({ title: p.address, html });
    }

    function select(i, { fly = false } = {}) {
      S.sel = i;
      if (i >= 0) {
        showInfo(i);
        if (fly) {
          const p = S.data.homes[i];
          const target = Cesium.Cartesian3.fromDegrees(p.lon, p.lat, baseHeight(p));
          ctx.viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(target, 20), {
            offset: new Cesium.HeadingPitchRange(ctx.viewer.camera.heading, Cesium.Math.toRadians(-35), 220),
            duration: 1.2,
          });
        }
      }
      renderPanel();
    }

    function flyHome() {
      if (!settings.get('solar.enabled')) settings.set('solar.enabled', true);
      const fly = () => {
        const hs = S.data.homes;
        const pts = hs.map((p) => Cesium.Cartesian3.fromDegrees(p.lon, p.lat, baseHeight(p)));
        const sphere = Cesium.BoundingSphere.fromPoints(pts);
        ctx.viewer.camera.flyToBoundingSphere(sphere, {
          offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-38), sphere.radius * 2.6),
          duration: 2,
        });
      };
      if (S.data) fly();
      else loadData().then(fly, () => {});
    }

    // ---- lifecycle ----
    async function enable() {
      S.on = true;
      wrap.style.display = '';
      statusNote.textContent = 'Loading…';
      try {
        await loadData();
      } catch (err) {
        console.warn('[solar] data failed to load', err);
        statusNote.textContent = `Solar data could not be loaded: ${err.message}`;
        ui.toast('Solar data could not be loaded', { kind: 'warn' });
        return;
      }
      if (!S.on || S.offTime) return; // switched off meanwhile, or a second enable() won the race
      statusNote.textContent = '';
      S.offTime = events.on('env:time', placeMarker);
      S.offTiles = [events.on('tileset:added', reposition), events.on('tileset:removed', reposition)];
      buildPoints();
      renderPanel();
    }

    function disable() {
      S.on = false;
      wrap.style.display = 'none';
      S.fcAbort?.abort();
      S.offTime?.();
      S.offTime = null;
      S.offTiles.forEach((off) => off());
      S.offTiles = [];
      if (S.points) scene.primitives.remove(S.points);
      if (S.columns) scene.primitives.remove(S.columns);
      S.points = null;
      S.columns = null;
      S.chart = null;
      S.nowLabel = null;
      S.fcWin = null;
      content.replaceChildren();
      ui.removeLegend('solar');
      if (S.sel >= 0 && infoOpen()) ui.hideInfo();
      S.sel = -1;
      render.request();
    }

    settings.onChange('solar.enabled', (on) => (on ? enable() : disable()));
    const rerender = () => S.on && S.data && renderPanel();
    for (const k of ['solar.mode', 'solar.measure', 'solar.scope', 'solar.direction', 'solar.forecastDays', 'solar.system', 'solar.basis', 'solar.window']) {
      settings.onChange(k, () => {
        rerender();
        if (S.on && S.sel >= 0 && infoOpen() && settings.get('solar.mode') !== 'forecast') showInfo(S.sel);
      });
    }
    for (const f of TARIFF_FIELDS) {
      settings.onChange(f.key, () => {
        tariffNote.textContent = `= ${pencePerKwh().toFixed(1)}p per kWh generated`;
        rerender();
        if (S.on && S.sel >= 0 && infoOpen()) showInfo(S.sel);
      });
    }
    settings.onChange('solar.columns', () => S.on && S.data && restyle());

    events.on('pick', (picked) => {
      if (!S.on) return;
      const id = picked?.id;
      if (id && id.solar) {
        select(id.i);
        return;
      }
      if (S.sel >= 0) {
        S.sel = -1;
        renderPanel();
      }
    });

    tariffNote.textContent = `= ${pencePerKwh().toFixed(1)}p per kWh generated`;
    renderPanel();
    if (settings.get('solar.enabled')) enable();
    else wrap.style.display = 'none';
  },
};
