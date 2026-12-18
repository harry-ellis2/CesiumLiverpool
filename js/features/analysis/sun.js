// Where the sun is, and UK clock times. Pure maths: no Cesium, no DOM.
//
// Solar position is the NOAA spreadsheet algorithm (Meeus), good to about
// 0.01 degrees, plus NOAA's approximate atmospheric refraction. It is checked in
// tests/analysis.test.mjs against NREL's SPA example and published Liverpool
// times. (lighting.js has its own copy fixed at the Pier Head; features don't
// import each other.)

const DEG = Math.PI / 180;
const DAY = 86400e3;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---- UK time ----

const fmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** Clock reading in London at an instant (ms): { year, month 1-12, day, hour, minute, second }. */
export function londonParts(ms) {
  const p = {};
  for (const { type, value } of fmt.formatToParts(ms)) p[type] = Number(value);
  return p;
}

/** How far London's clock is ahead of UTC at an instant: 0 (GMT) or 1 (BST) hours. */
export function londonOffset(ms) {
  const p = londonParts(ms);
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000) / 3600e3);
}

/** A London date { y, m, d } and decimal clock hour -> instant (ms). */
export function londonToUtc({ y, m, d }, hour = 0) {
  const guess = Date.UTC(y, m - 1, d) + hour * 3600e3;
  const t = guess - londonOffset(guess) * 3600e3;
  return guess - londonOffset(t) * 3600e3; // the second look matters around a clock change
}

/** Instant -> decimal hour on the London clock. */
export function londonHour(ms) {
  const p = londonParts(ms);
  return p.hour + p.minute / 60 + (p.second + (ms % 1000) / 1000) / 3600;
}

export function londonToday(ms = Date.now()) {
  const p = londonParts(ms);
  return { y: p.year, m: p.month, d: p.day };
}

/** Decimal hours -> '07:05'. */
export function clock(h) {
  const mins = ((Math.round(h * 60) % 1440) + 1440) % 1440;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

/** Decimal hours -> '5 h 51 min'. */
export function duration(h) {
  const mins = Math.round(h * 60);
  if (mins < 60) return `${mins} min`;
  return mins % 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins / 60} h`;
}

// ---- sun ----

function terms(ms) {
  const T = (ms / DAY + 2440587.5 - 2451545) / 36525;
  const L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360;
  const M = (357.52911 + T * (35999.05029 - 0.0001537 * T)) * DEG;
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C =
    Math.sin(M) * (1.914602 - T * (0.004817 + 0.000014 * T)) + Math.sin(2 * M) * (0.019993 - 0.000101 * T) + Math.sin(3 * M) * 0.000289;
  const omega = (125.04 - 1934.136 * T) * DEG;
  const lambda = (L0 + C - 0.00569 - 0.00478 * Math.sin(omega)) * DEG;
  const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const eps = (eps0 + 0.00256 * Math.cos(omega)) * DEG;
  const y = Math.tan(eps / 2) ** 2;
  const L = L0 * DEG;
  return {
    decl: Math.asin(Math.sin(eps) * Math.sin(lambda)),
    // equation of time, minutes
    eot:
      (4 / DEG) *
      (y * Math.sin(2 * L) - 2 * e * Math.sin(M) + 4 * e * y * Math.sin(M) * Math.cos(2 * L) - 0.5 * y * y * Math.sin(4 * L) - 1.25 * e * e * Math.sin(2 * M)),
  };
}

/** Atmospheric refraction (degrees) to add to a true elevation (NOAA's formula). */
export function refraction(el) {
  if (el > 85) return 0;
  const t = Math.tan(el * DEG);
  if (el > 5) return (58.1 / t - 0.07 / t ** 3 + 0.000086 / t ** 5) / 3600;
  if (el > -0.575) return (1735 + el * (-518.2 + el * (103.4 + el * (-12.79 + el * 0.711)))) / 3600;
  return -20.772 / t / 3600;
}

/**
 * The sun seen from a place: { azimuth (degrees from true north, clockwise),
 * elevation (as seen, refraction included), geometric (without refraction) }.
 */
export function sunPosition(ms, lon, lat) {
  const { decl, eot } = terms(ms);
  const utcMin = (((ms / 60000) % 1440) + 1440) % 1440;
  const solarMin = (((utcMin + eot + 4 * lon) % 1440) + 1440) % 1440;
  const ha = (solarMin / 4 - 180) * DEG;
  const p = lat * DEG;
  const geometric = Math.asin(clamp(Math.sin(p) * Math.sin(decl) + Math.cos(p) * Math.cos(decl) * Math.cos(ha), -1, 1)) / DEG;
  const azimuth = (Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(p) - Math.tan(decl) * Math.cos(p)) / DEG + 180) % 360;
  return { azimuth, elevation: geometric + refraction(geometric), geometric };
}

/** True altitude of the sun's centre when its upper edge appears on a flat horizon. */
const RISE = -0.833;

/**
 * The main sun times of a London date at a place, as instants (ms):
 * { noon, sunrise, sunset, goldenMorning: [from, to], goldenEvening: [from, to] }.
 * Golden hour here means the sun between 4 degrees below and 6 above the horizon.
 */
export function sunTimes(date, lon, lat) {
  const start = Date.UTC(date.y, date.m - 1, date.d);
  let noon = start + DAY / 2;
  for (let i = 0; i < 3; i++) noon = start + (720 - 4 * lon - terms(noon).eot) * 60000;
  // Altitude rises all the way from midnight to noon and falls after it, so bisect each half.
  const cross = (alt, side) => {
    let low = noon + (side * DAY) / 2, high = noon;
    const at = (t) => sunPosition(t, lon, lat).geometric;
    if (at(low) > alt || at(high) < alt) return NaN;
    while (Math.abs(high - low) > 250) {
      const mid = (low + high) / 2;
      if (at(mid) < alt) low = mid;
      else high = mid;
    }
    return (low + high) / 2;
  };
  return {
    noon,
    sunrise: cross(RISE, -1),
    sunset: cross(RISE, 1),
    goldenMorning: [cross(-4, -1), cross(6, -1)],
    goldenEvening: [cross(6, 1), cross(-4, 1)],
  };
}

/**
 * The day cut into equal slices from sunrise to sunset, with the sun at the
 * middle of each: { hours (length of a slice), suns: [{ azimuth, elevation }] }.
 */
export function daySlices(date, lon, lat, minutes = 10) {
  const { sunrise, sunset } = sunTimes(date, lon, lat);
  const n = Math.max(1, Math.round((sunset - sunrise) / 60000 / minutes));
  const step = (sunset - sunrise) / n;
  return {
    hours: step / 3600e3,
    suns: Array.from({ length: n }, (_, i) => sunPosition(sunrise + (i + 0.5) * step, lon, lat)),
  };
}
