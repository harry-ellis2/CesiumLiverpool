// Wind rose maths for windflow.js: pure, no Cesium and no DOM, so Node tests can use it.
//
// A rose counts the hours the wind blew FROM each of 16 compass sectors, split
// into speed bands. Hours under CALM_KMH have no real direction and are counted
// apart as calm. Data: Open-Meteo's historical archive (reanalysis, hourly
// wind_speed_10m and wind_direction_10m at 10 m, km/h), fetched by the page.

export const SECTORS = 16;
export const SECTOR_NAMES = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const CALM_KMH = 2;
/** Speed bands in km/h at 10 m, roughly Beaufort 1-2, 3, 4, 5, 6+. `mid` is the speed a click on the band picks. */
export const BANDS = [
  { lo: CALM_KMH, hi: 10, label: '2–10 km/h', mid: 8 },
  { lo: 10, hi: 20, label: '10–20 km/h', mid: 15 },
  { lo: 20, hi: 30, label: '20–30 km/h', mid: 25 },
  { lo: 30, hi: 40, label: '30–40 km/h', mid: 35 },
  { lo: 40, hi: Infinity, label: '40+ km/h', mid: 45 },
];
export const ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive';

const norm = (deg) => ((deg % 360) + 360) % 360;

/** 0..15: the sector centred on 0, 22.5, 45 ... degrees that `deg` falls in. */
export const sectorOf = (deg) => Math.round(norm(deg) / (360 / SECTORS)) % SECTORS;
export const sectorName = (deg) => SECTOR_NAMES[sectorOf(deg)];

/** Index of the band `kmh` falls in, or -1 for calm (or not a number). */
export function bandOf(kmh, bands = BANDS) {
  if (!(kmh >= bands[0].lo)) return -1;
  for (let b = 0; b < bands.length; b++) if (kmh < bands[b].hi) return b;
  return bands.length - 1;
}

/**
 * The grid cell (about 1 km square at Liverpool's latitude) a point is in, as
 * a cache key, and the cell's centre, which is what gets fetched.
 */
export function cell(lon, lat) {
  const dLat = 0.009; // ~1 km
  const dLon = 0.009 / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const i = Math.floor(lon / dLon), j = Math.floor(lat / dLat);
  return { key: `${i}:${j}`, lon: +((i + 0.5) * dLon).toFixed(4), lat: +((j + 0.5) * dLat).toFixed(4) };
}

const ymd = (d) => d.toISOString().slice(0, 10);

/**
 * The archive URL for `years` whole years of hourly wind ending a week ago (the
 * archive runs a few days behind). Returns { url, start, end }.
 */
export function archiveUrl(lat, lon, now = new Date(), years = 5) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 7));
  const start = new Date(Date.UTC(end.getUTCFullYear() - years, end.getUTCMonth(), end.getUTCDate() + 1));
  const q = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lon.toFixed(4),
    start_date: ymd(start),
    end_date: ymd(end),
    hourly: 'wind_speed_10m,wind_direction_10m',
    wind_speed_unit: 'kmh',
    timezone: 'GMT',
    timeformat: 'unixtime',
  });
  return { url: `${ARCHIVE_URL}?${q}`, start: ymd(start), end: ymd(end) };
}

/**
 * Bin hourly speeds (km/h) and directions (degrees FROM) into a rose.
 * Hours with a missing value are skipped. Percentages are of all valid hours,
 * calm included, so every wedge plus calm adds up to 100.
 * Returns { hours, calm, calmPct, counts[16][bands], pct[16][bands], sectorPct[16], meanKmh }.
 */
export function binRose(speeds, dirs, bands = BANDS) {
  const counts = Array.from({ length: SECTORS }, () => new Array(bands.length).fill(0));
  let hours = 0, calm = 0, sum = 0;
  const n = Math.min(speeds?.length || 0, dirs?.length || 0);
  for (let k = 0; k < n; k++) {
    const s = speeds[k], d = dirs[k];
    if (s == null || !Number.isFinite(s) || s < 0) continue;
    const b = bandOf(s, bands);
    if (b >= 0 && (d == null || !Number.isFinite(d))) continue;
    hours++;
    sum += s;
    if (b < 0) calm++;
    else counts[sectorOf(d)][b]++;
  }
  const pc = (c) => (hours ? (c / hours) * 100 : 0);
  const pct = counts.map((row) => row.map(pc));
  return {
    hours,
    calm,
    calmPct: pc(calm),
    counts,
    pct,
    sectorPct: pct.map((row) => row.reduce((a, b) => a + b, 0)),
    meanKmh: hours ? sum / hours : 0,
  };
}

/** The sector the wind most often comes from: { sector, name, pct }. */
export function prevailing(rose) {
  let best = 0;
  for (let i = 1; i < SECTORS; i++) if (rose.sectorPct[i] > rose.sectorPct[best]) best = i;
  return { sector: best, name: SECTOR_NAMES[best], pct: rose.sectorPct[best] };
}

/** A point at compass bearing `deg` (0 = up, clockwise) and radius r round (cx, cy). */
export function polar(cx, cy, r, deg) {
  const a = (deg * Math.PI) / 180;
  return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
}

/** SVG path of a ring segment between radii r0 < r1 and bearings a0 < a1 (degrees). */
export function wedgePath(cx, cy, r0, r1, a0, a1) {
  const f = (v) => +v.toFixed(2);
  const [x0, y0] = polar(cx, cy, r1, a0), [x1, y1] = polar(cx, cy, r1, a1);
  const [x2, y2] = polar(cx, cy, r0, a1), [x3, y3] = polar(cx, cy, r0, a0);
  const large = a1 - a0 > 180 ? 1 : 0;
  return (
    `M${f(x0)} ${f(y0)}A${f(r1)} ${f(r1)} 0 ${large} 1 ${f(x1)} ${f(y1)}` +
    (r0 > 0 ? `L${f(x2)} ${f(y2)}A${f(r0)} ${f(r0)} 0 ${large} 0 ${f(x3)} ${f(y3)}Z` : `L${f(cx)} ${f(cy)}Z`)
  );
}

/** A percentage as the rose shows it: whole above 10, more places for small values. */
export const pctText = (v) => (v >= 10 ? `${Math.round(v)}%` : v >= 0.95 ? `${v.toFixed(1)}%` : v >= 0.01 ? `${v.toFixed(2)}%` : v > 0 ? '<0.01%' : '0%');

/**
 * What the fixed readout under the rose says: for one sector (band -1 = the
 * whole wedge, else one speed band of it lit) or, with sector -1, all directions.
 * Returns { head, cells: [{ label, value, on }] one per band, note }.
 */
export function describeWedge(rose, sector = -1, band = -1, bands = BANDS) {
  const all = !(sector >= 0);
  const by = bands.map((_, k) => (all ? rose.pct.reduce((a, row) => a + (row[k] || 0), 0) : rose.pct[sector][k]));
  const name = all ? '' : SECTOR_NAMES[sector];
  return {
    head: all
      ? `All directions, calm (under ${CALM_KMH} km/h) ${pctText(rose.calmPct)} of the time`
      : `From the ${name} (${sector * 22.5}°): ${pctText(rose.sectorPct[sector])} of the time`,
    cells: bands.map((b, k) => ({ label: b.label.replace(' km/h', ''), value: pctText(by[k]), on: all || band < 0 || band === k })),
    note: all
      ? 'Point at a wedge for its direction; click to set that wind.'
      : band < 0
        ? `Click to show wind from the ${name} on the map.`
        : `Click to show ${bands[band].label} from the ${name} on the map.`,
  };
}
