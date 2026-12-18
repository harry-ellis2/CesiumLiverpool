// Rough sunrise and sunset in Liverpool, for the "Dawn" and "Dusk" entries.
// Good to a few minutes, which is all a quarter-hour slider needs; the real
// sun in the scene is worked out by lighting.js.

const RAD = Math.PI / 180;
const LAT = 53.41;
const LON = -2.99;

/** UK clock offset from UTC in hours (1 in summer) at an instant. */
function ukOffset(date) {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', hourCycle: 'h23' }).format(date));
  return (h - date.getUTCHours() + 24) % 24;
}

/** { sunrise, noon, sunset } as UK clock hours on the day of `date`. */
export function sunHours(date) {
  const noonUtc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 12));
  const day = (noonUtc - Date.UTC(noonUtc.getUTCFullYear(), 0, 1)) / 86400e3; // days into the year
  const g = (2 * Math.PI * (day - 0.5)) / 365;
  // NOAA's short Fourier series for the equation of time (minutes) and declination
  const eq = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const dec =
    0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const half = Math.acos(Math.cos(90.833 * RAD) / (Math.cos(LAT * RAD) * Math.cos(dec)) - Math.tan(LAT * RAD) * Math.tan(dec)) / RAD / 15;
  const noon = 12 - LON / 15 - eq / 60 + ukOffset(noonUtc);
  return { sunrise: noon - half, noon, sunset: noon + half };
}

/** Clock hours for the presets, to the quarter hour (the same choices as the Time & Lighting buttons). */
export function presetHours(date) {
  const s = sunHours(date);
  const q = (h) => Math.round(h * 4) / 4;
  return { dawn: q(s.sunrise + 0.25), midday: q(s.noon), dusk: q(s.sunset - 0.25), night: q(Math.min(s.sunset + 2.5, 23.75)) };
}
