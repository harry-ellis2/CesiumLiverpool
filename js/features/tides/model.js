// Pure logic for the tides feature: reading Environment Agency station and
// reading records, finding high and low water in a series, rain totals, river
// levels against their usual range, flood warning words, and UK clock times.
// No Cesium and no DOM, so tools/build-tides.mjs and the tests can use it.

export const KINDS = {
  tide: { label: 'Tide gauge', plural: 'Tide gauges' },
  river: { label: 'River level', plural: 'River levels' },
  rain: { label: 'Rain gauge', plural: 'Rain gauges' },
};

/**
 * Chart Datum at Liverpool (Gladstone Dock) is about 4.93 m below Ordnance
 * Datum Newlyn (the same figure js/features/flood.js uses). The tide gauge
 * feed is in metres above Chart Datum, the datum tide tables use.
 */
export const CD_BELOW_ODN = 4.93;
export const cdToOdn = (v) => v - CD_BELOW_ODN;

const HOUR = 3600e3;
const MIN = 60e3;

/** Which kind of gauge a measure belongs to, or null for ones we don't show (wind, flow). */
export function kindOf(m) {
  if (!m) return null;
  if (m.parameter === 'rainfall') return 'rain';
  if (m.parameter !== 'level') return null;
  if (/tidal/i.test(m.qualifier || '')) return 'tide';
  return 'river';
}

/**
 * The one measure a station is shown by. Rivers: the stage in plain metres
 * ('Stage' before 'Downstream Stage'; 'm' before 'mASD' or '---'). Tide: the
 * plain metres feed (the mAOD one has no readings at Liverpool).
 */
export function pickMeasure(measures) {
  const list = (Array.isArray(measures) ? measures : measures ? [measures] : []).filter((m) => kindOf(m));
  const score = (m) => (m.unitName === 'm' || m.unitName === 'mm' ? 0 : 2) + (/downstream/i.test(m.qualifier || '') ? 1 : 0);
  return list.sort((a, b) => score(a) - score(b))[0] || null;
}

const lastPart = (id) => String(id || '').split('/').pop();
const round = (v, d = 6) => (Number.isFinite(v) ? +v.toFixed(d) : null);

/**
 * A station record from /id/stations/{id} -> the compact form kept in
 * data/tides.json, or null if it has nothing we show.
 */
export function stationFromDetail(item) {
  const m = pickMeasure(item?.measures);
  const lat = +item?.lat, lon = +item?.long;
  if (!m || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const kind = kindOf(m);
  const scale = typeof item.stageScale === 'object' ? item.stageScale : null;
  const rec = (r) => (r && Number.isFinite(+r.value) ? { v: +r.value, t: String(r.dateTime || '').slice(0, 10) } : null);
  const out = {
    id: String(item.stationReference || item.notation),
    name: String(item.label || '').trim() || 'Gauge',
    kind,
    lon: round(lon),
    lat: round(lat),
    measure: lastPart(m['@id']),
    unit: m.unitName || '',
    period: +m.period || 900,
  };
  if (item.riverName) out.river = String(item.riverName);
  if (item.town) out.town = String(item.town);
  if (item.RLOIid) out.rloi = String(Array.isArray(item.RLOIid) ? item.RLOIid[0] : item.RLOIid);
  if (scale && Number.isFinite(+scale.typicalRangeLow) && Number.isFinite(+scale.typicalRangeHigh)) out.typical = [+scale.typicalRangeLow, +scale.typicalRangeHigh];
  if (scale) {
    const max = rec(scale.maxOnRecord);
    if (max) out.max = max;
  }
  return out;
}

/** EA readings -> [[ms, value]] in time order, without duplicates or non-numbers. */
export function parseReadings(items) {
  const out = [];
  for (const r of items || []) {
    const t = Date.parse(r?.dateTime);
    const v = typeof r?.value === 'number' ? r.value : Array.isArray(r?.value) ? NaN : +r?.value;
    if (Number.isFinite(t) && Number.isFinite(v)) out.push([t, v]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out.filter((p, i) => i === 0 || p[0] !== out[i - 1][0]);
}

/** /data/readings?latest items -> Map(measure id -> { t, v }). */
export function latestByMeasure(items) {
  const out = new Map();
  for (const r of items || []) {
    const t = Date.parse(r?.dateTime);
    const v = +r?.value;
    if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
    const id = lastPart(r.measure);
    if (!out.has(id) || out.get(id).t < t) out.set(id, { t, v });
  }
  return out;
}

/** 'rising' | 'falling' | 'steady' from the change over about `span` before the last reading. */
export function trend(series, { span = 30 * MIN, threshold = 0.02 } = {}) {
  if (!series || series.length < 2) return null;
  const last = series[series.length - 1];
  let ref = null;
  for (let i = series.length - 2; i >= 0; i--) {
    ref = series[i];
    if (last[0] - ref[0] >= span) break;
  }
  if (!ref || last[0] - ref[0] > span * 4) return null; // a gap: can't say
  const d = last[1] - ref[1];
  return d > threshold ? 'rising' : d < -threshold ? 'falling' : 'steady';
}

/**
 * High and low waters in a series: points that are the highest (or lowest) of
 * everything within `halfWindow` either side, refined with a parabola through
 * the neighbours. Only turns with a full window of data on both sides count,
 * so the last reading is never called high water. Highs and lows alternate.
 * -> [{ t, v, type: 'high' | 'low' }]
 */
export function turningPoints(series, { halfWindow = 2.5 * HOUR } = {}) {
  const n = series?.length || 0;
  if (n < 5) return [];
  const first = series[0][0], last = series[n - 1][0];
  const found = [];
  let lo = 0, hi = 0;
  for (let i = 0; i < n; i++) {
    const [t, v] = series[i];
    if (t - halfWindow < first || t + halfWindow > last) continue;
    while (series[lo][0] < t - halfWindow) lo++;
    while (hi + 1 < n && series[hi + 1][0] <= t + halfWindow) hi++;
    let isMax = true, isMin = true;
    for (let j = lo; j <= hi && (isMax || isMin); j++) {
      if (j === i) continue;
      const w = series[j][1];
      // ties: only the first of a flat top counts
      if (w > v || (w === v && j < i)) isMax = false;
      if (w < v || (w === v && j < i)) isMin = false;
    }
    if (isMax || isMin) found.push({ ...refine(series, i), type: isMax ? 'high' : 'low' });
  }
  const out = [];
  for (const p of found) {
    const prev = out[out.length - 1];
    if (prev && prev.type === p.type) {
      if ((p.type === 'high') === p.v > prev.v) out[out.length - 1] = p;
    } else out.push(p);
  }
  return out;
}

function refine(series, i) {
  const [t1, v1] = series[i];
  if (i === 0 || i === series.length - 1) return { t: t1, v: v1 };
  const [t0, v0] = series[i - 1], [t2, v2] = series[i + 1];
  // parabola through three points (times relative to the middle one)
  const a0 = t0 - t1, a2 = t2 - t1;
  const den = a0 * a2 * (a0 - a2);
  if (!den) return { t: t1, v: v1 };
  const A = (a2 * (v0 - v1) - a0 * (v2 - v1)) / den;
  const B = (a0 * a0 * (v2 - v1) - a2 * a2 * (v0 - v1)) / den;
  if (!A) return { t: t1, v: v1 };
  const x = -B / (2 * A);
  if (x < a0 || x > a2) return { t: t1, v: v1 };
  return { t: Math.round(t1 + x), v: v1 + A * x * x + B * x };
}

/**
 * Rain per hour from 15-minute totals (each reading is the rain in the period
 * that ends at its time). The last `hours` whole and part hours up to the
 * newest reading: [{ start (ms), total (mm, null if no readings), n }].
 */
export function hourlyTotals(series, hours = 24) {
  if (!series?.length) return [];
  const key = (t) => Math.floor((t - 1) / HOUR);
  const end = key(series[series.length - 1][0]);
  const bins = new Map();
  for (const [t, v] of series) {
    const k = key(t);
    if (k <= end - hours) continue;
    const b = bins.get(k) || { total: 0, n: 0 };
    b.total += v;
    b.n++;
    bins.set(k, b);
  }
  const out = [];
  for (let k = end - hours + 1; k <= end; k++) {
    const b = bins.get(k);
    out.push({ start: k * HOUR, total: b ? +b.total.toFixed(2) : null, n: b ? b.n : 0 });
  }
  return out;
}

/** Total of the readings newer than `since` (ms); null if there are none. */
export function totalSince(series, since) {
  let total = 0, n = 0;
  for (const [t, v] of series || []) if (t > since) (total += v), n++;
  return n ? +total.toFixed(2) : null;
}

/** A river level against its usual range: 'low' | 'normal' | 'high' | null. */
export function riverState(v, typical) {
  if (!Number.isFinite(v) || !Array.isArray(typical)) return null;
  if (v > typical[1]) return 'high';
  if (v < typical[0]) return 'low';
  return 'normal';
}

/** Environment Agency severity levels. */
export const SEVERITY = {
  1: { label: 'Severe flood warning', short: 'Severe', status: 'critical', meaning: 'Severe flooding. Danger to life.' },
  2: { label: 'Flood warning', short: 'Warning', status: 'serious', meaning: 'Flooding is expected. Immediate action required.' },
  3: { label: 'Flood alert', short: 'Alert', status: 'warning', meaning: 'Flooding is possible. Be prepared.' },
  4: { label: 'Warning no longer in force', short: 'Ended', status: 'good', meaning: 'Flood warnings and alerts that have been removed in the last 24 hours.' },
};

/** /id/floods items -> [{ id, area, county, river, tidal, level, severity, raised, changed, message }], most severe first. */
export function parseFloods(items) {
  const out = [];
  for (const f of items || []) {
    const level = +f?.severityLevel;
    if (!SEVERITY[level]) continue;
    out.push({
      id: String(f.floodAreaID || lastPart(f['@id'])),
      area: String(f.description || f.eaAreaName || 'Flood area'),
      county: f.floodArea?.county ? String(f.floodArea.county) : '',
      river: f.floodArea?.riverOrSea ? String(f.floodArea.riverOrSea) : '',
      tidal: !!f.isTidal,
      level,
      severity: SEVERITY[level].label,
      raised: f.timeRaised ? String(f.timeRaised) : '',
      changed: f.timeMessageChanged || f.timeSeverityChanged ? String(f.timeMessageChanged || f.timeSeverityChanged) : '',
      message: f.message ? String(f.message).trim() : '',
    });
  }
  return out.sort((a, b) => a.level - b.level || b.changed.localeCompare(a.changed));
}

/** Open-Meteo marine answer (timeformat=unixtime) -> [[ms, metres relative to mean sea level]]. */
export function parseMarine(json) {
  const block = json?.minutely_15?.sea_level_height_msl ? json.minutely_15 : json?.hourly;
  const times = block?.time || [], vals = block?.sea_level_height_msl || [];
  const out = [];
  for (let i = 0; i < times.length; i++) {
    const t = +times[i] * 1000, v = vals[i];
    if (Number.isFinite(t) && typeof v === 'number' && Number.isFinite(v)) out.push([t, v]);
  }
  return out;
}

// ---- UK clock times ----

const LONDON = 'Europe/London';
const fmtCache = new Map();
function fmt(opts) {
  const k = JSON.stringify(opts);
  if (!fmtCache.has(k)) fmtCache.set(k, new Intl.DateTimeFormat('en-GB', { timeZone: LONDON, ...opts }));
  return fmtCache.get(k);
}
/** 'YYYY-MM-DD' of an instant, in UK time. */
export const londonDay = (ms) => fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms).split('/').reverse().join('-');
/** '14:05' in UK time. */
export const londonTime = (ms) => fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);

/** '14:05', '14:05 yesterday', '14:05 tomorrow' or '14:05, 12 Dec', relative to `now`, in UK time. */
export function clock(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return '';
  const day = londonDay(ms), today = londonDay(now);
  const t = londonTime(ms);
  if (day === today) return t;
  if (day === londonDay(now - 86400e3)) return `${t} yesterday`;
  if (day === londonDay(now + 86400e3)) return `${t} tomorrow`;
  return `${t}, ${fmt({ day: 'numeric', month: 'short' }).format(ms)}`;
}

/** '5 min ago', '3 h ago', '2 days ago' (or 'just now'). */
export function ago(ms, now = Date.now()) {
  const d = now - ms;
  if (!Number.isFinite(d)) return '';
  if (d < 2 * MIN) return 'just now';
  if (d < 90 * MIN) return `${Math.round(d / MIN)} min ago`;
  if (d < 36 * HOUR) return `${Math.round(d / HOUR)} h ago`;
  return `${Math.round(d / (24 * HOUR))} days ago`;
}

/** 'in 25 min', 'in 3 h 10 min'. */
export function until(ms, now = Date.now()) {
  const d = Math.max(0, Math.round((ms - now) / MIN));
  if (d < 60) return `in ${d} min`;
  const h = Math.floor(d / 60), m = d % 60;
  return m ? `in ${h} h ${m} min` : `in ${h} h`;
}

/**
 * A time the service wrote without a zone ('2026-12-17T08:35:21', as the flood
 * warnings are): shown as written, '08:35, 17 Dec 2026', not converted.
 */
export function asWritten(s) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(s || '');
  if (!m) return s || '';
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${m[4]}:${m[5]}, ${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}`;
}

/**
 * Chart x ticks for a time axis measured in hours from `now`: the UK clock
 * hours that are multiples of `step` between `from` and `to` (ms).
 * -> [{ x (hours from now), label ('06:00') }]
 */
export function hourTicks(from, to, now, step = 6) {
  const out = [];
  for (let t = Math.ceil(from / HOUR) * HOUR; t <= to; t += HOUR) {
    const [hh, mm] = londonTime(t).split(':').map(Number);
    if (mm === 0 && hh % step === 0) out.push({ x: (t - now) / HOUR, label: londonTime(t) });
  }
  return out;
}

/** Is the newest reading older than this gauge's normal update (plus slack)? */
export const isLate = (t, now, period = 900) => now - t > Math.max(3 * HOUR, period * 1000 * 8);

/**
 * How much later the gauge's turns come than the model's: the median of
 * (gauge turn - model turn of the same type within `within`). null if no pair.
 * The model's grid point is out in Liverpool Bay, where the tide turns earlier
 * than at Gladstone Dock.
 */
export function lagMs(gaugeTurns, modelTurns, within = 2 * HOUR) {
  const d = [];
  for (const g of gaugeTurns || []) {
    let best = null;
    for (const m of modelTurns || []) if (m.type === g.type && Math.abs(g.t - m.t) <= within && (!best || Math.abs(g.t - m.t) < Math.abs(g.t - best.t))) best = m;
    if (best) d.push(g.t - best.t);
  }
  if (!d.length) return null;
  d.sort((a, b) => a - b);
  const mid = d.length >> 1;
  return d.length % 2 ? d[mid] : (d[mid - 1] + d[mid]) / 2;
}
