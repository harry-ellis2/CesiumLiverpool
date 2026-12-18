// OS National Grid references from WGS84 longitude / latitude. A compact copy
// of the maths in measure.js (features don't import each other), checked
// against it and against known points in tests/mapui.test.mjs.
// Good to about 5 m: the full OSTN15 correction would need a large table.

const RAD = Math.PI / 180;

/** WGS84 degrees -> [easting, northing] in metres (OSGB36 / EPSG:27700). */
export function toGrid(lon, lat) {
  // geodetic -> Earth-centred, on WGS84
  let a = 6378137;
  let e2 = 1 - 6356752.314245 ** 2 / a ** 2;
  let s = Math.sin(lat * RAD);
  let nu = a / Math.sqrt(1 - e2 * s * s);
  const x = nu * Math.cos(lat * RAD) * Math.cos(lon * RAD);
  const y = nu * Math.cos(lat * RAD) * Math.sin(lon * RAD);
  const z = nu * (1 - e2) * s;

  // Helmert shift to the Airy 1830 datum (OS published parameters)
  const k = 1 + 20.4894e-6;
  const [rx, ry, rz] = [-0.1502, -0.247, -0.8421].map((sec) => (sec / 3600) * RAD);
  const x2 = -446.448 + k * x - rz * y + ry * z;
  const y2 = 125.157 + rz * x + k * y - rx * z;
  const z2 = -542.06 - ry * x + rx * y + k * z;

  // back to geodetic on Airy
  a = 6377563.396;
  const b = 6356256.909;
  e2 = 1 - (b * b) / (a * a);
  const p = Math.hypot(x2, y2);
  let phi = Math.atan2(z2, p * (1 - e2));
  for (let i = 0; i < 8; i++) {
    nu = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
    phi = Math.atan2(z2 + e2 * nu * Math.sin(phi), p);
  }
  const d = Math.atan2(y2, x2) + 2 * RAD; // from the central meridian, 2° W

  // transverse Mercator
  const F0 = 0.9996012717;
  const phi0 = 49 * RAD;
  const n = (a - b) / (a + b);
  s = Math.sin(phi);
  const c = Math.cos(phi);
  const t2 = Math.tan(phi) ** 2;
  nu = (a * F0) / Math.sqrt(1 - e2 * s * s);
  const rho = (a * F0 * (1 - e2)) / (1 - e2 * s * s) ** 1.5;
  const eta2 = nu / rho - 1;
  const dp = phi - phi0;
  const sp = phi + phi0;
  const M =
    b *
    F0 *
    ((1 + n + 1.25 * n ** 2 + 1.25 * n ** 3) * dp -
      (3 * n + 3 * n ** 2 + 2.625 * n ** 3) * Math.sin(dp) * Math.cos(sp) +
      1.875 * (n ** 2 + n ** 3) * Math.sin(2 * dp) * Math.cos(2 * sp) -
      (35 / 24) * n ** 3 * Math.sin(3 * dp) * Math.cos(3 * sp));
  const northing =
    M -
    100000 +
    (nu / 2) * s * c * d ** 2 +
    (nu / 24) * s * c ** 3 * (5 - t2 + 9 * eta2) * d ** 4 +
    (nu / 720) * s * c ** 5 * (61 - 58 * t2 + t2 * t2) * d ** 6;
  const easting =
    400000 +
    nu * c * d +
    (nu / 6) * c ** 3 * (nu / rho - t2) * d ** 3 +
    (nu / 120) * c ** 5 * (5 - 18 * t2 + t2 * t2 + 14 * eta2 - 58 * t2 * eta2) * d ** 5;
  return [easting, northing];
}

const LETTERS = 'ABCDEFGHJKLMNOPQRSTUVWXYZ'; // no I

/** Grid reference such as "SJ 3391 9035" (digits: 6, 8 or 10), or null outside the grid. */
export function gridRef(easting, northing, digits = 8) {
  if (!(easting >= 0 && easting < 700000 && northing >= 0 && northing < 1300000)) return null;
  const e = Math.floor(easting / 100000);
  const n = Math.floor(northing / 100000);
  // Two 5 x 5 letter tables with A at the top left: 500 km squares (the grid
  // starts at S), then 100 km squares inside one.
  const big = LETTERS[(3 - Math.floor(n / 5)) * 5 + 2 + Math.floor(e / 5)];
  const small = LETTERS[(4 - (n % 5)) * 5 + (e % 5)];
  const half = digits / 2;
  const part = (v) => String(Math.floor((v % 100000) / 10 ** (5 - half))).padStart(half, '0');
  return `${big}${small} ${part(easting)} ${part(northing)}`;
}
