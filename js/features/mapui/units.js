// Scale bar lengths and number formatting. No Cesium, so it can be tested.

const FT = 3.280839895; // feet in a metre
const MILE_FT = 5280;

/** The largest of 1, 2, 5 x 10^n that is no bigger than `max`. */
export function niceLength(max) {
  if (!(max > 0) || !Number.isFinite(max)) return 0;
  const p = 10 ** Math.floor(Math.log10(max) + 1e-9);
  const m = max / p;
  return (m >= 5 - 1e-9 ? 5 : m >= 2 - 1e-9 ? 2 : 1) * p;
}

const num = (v) => v.toLocaleString('en-GB', { maximumFractionDigits: 2 });

/** The metric bar that fits in `maxPx` at `mPerPx` metres per pixel: { px, label, metres }, or null. */
export function metricBar(mPerPx, maxPx) {
  const m = niceLength(mPerPx * maxPx);
  if (!m) return null;
  const label = m >= 1000 ? `${num(m / 1000)} km` : m >= 1 ? `${num(m)} m` : `${num(m * 100)} cm`;
  return { metres: m, px: m / mPerPx, label };
}

/** The same in feet, or miles once half a mile fits. */
export function imperialBar(mPerPx, maxPx) {
  const maxFt = mPerPx * maxPx * FT;
  if (!(maxFt > 0) || !Number.isFinite(maxFt)) return null;
  const maxMi = maxFt / MILE_FT;
  let ft, label;
  if (maxMi >= 1) {
    const mi = niceLength(maxMi);
    ft = mi * MILE_FT;
    label = `${num(mi)} mi`;
  } else if (maxMi >= 0.5) {
    ft = MILE_FT / 2;
    label = '½ mi';
  } else {
    ft = niceLength(maxFt);
    label = `${num(ft)} ft`;
  }
  const metres = ft / FT;
  return { metres, px: metres / mPerPx, label };
}

/**
 * Metres per screen pixel, left to right, at a point `depth` metres in front of
 * the camera (measured along the view direction).
 */
export const metresPerPixel = (depth, fovy, heightPx) => (2 * depth * Math.tan(fovy / 2)) / heightPx;

const POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const compassPoint = (deg) => POINTS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

/** 1234.4 -> "1,234 m"; small heights keep one decimal; from 10 km up, "23.4 km". */
export function fmtHeight(m) {
  const a = Math.abs(m);
  const sign = m < 0 && a >= 0.05 ? '−' : '';
  if (a >= 10000) return `${sign}${(a / 1000).toLocaleString('en-GB', { maximumFractionDigits: 1 })} km`;
  return `${sign}${a.toLocaleString('en-GB', { maximumFractionDigits: a < 100 ? 1 : 0 })} m`;
}

/** "53.40583° N, 2.99594° W" */
export const fmtLonLat = (lon, lat) =>
  `${Math.abs(lat).toFixed(5)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon).toFixed(5)}° ${lon < 0 ? 'W' : 'E'}`;
