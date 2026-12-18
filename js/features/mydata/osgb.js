// OSGB36 National Grid (EPSG:27700) <-> WGS84, both ways. Pure maths.
//
// A 7-parameter Helmert shift plus the Ordnance Survey's transverse Mercator
// formulas: good to about 2-5 m (the OSTN15 grid would be needed for better).
// The forward direction matches measure.js; the inverse is checked against it.

const DEG = Math.PI / 180;
const WGS = { a: 6378137, b: 6356752.314245 };
const AIRY = { a: 6377563.396, b: 6356256.909 };
for (const e of [WGS, AIRY]) e.e2 = 1 - (e.b * e.b) / (e.a * e.a);

// WGS84 -> OSGB36 (metres, parts, radians)
const H = { tx: -446.448, ty: 125.157, tz: -542.06, s: 20.4894e-6, rx: (-0.1502 / 3600) * DEG, ry: (-0.247 / 3600) * DEG, rz: (-0.8421 / 3600) * DEG };

const F0 = 0.9996012717, LAT0 = 49 * DEG, LON0 = -2 * DEG, N0 = -100000, E0 = 400000;
const n = (AIRY.a - AIRY.b) / (AIRY.a + AIRY.b), n2 = n * n, n3 = n2 * n;

/** Move a lat/lon (radians) between datums. sign +1: WGS84 -> OSGB36, -1: back. */
function shift(lat, lon, from, to, sign) {
  const nu = from.a / Math.sqrt(1 - from.e2 * Math.sin(lat) ** 2);
  const x = nu * Math.cos(lat) * Math.cos(lon), y = nu * Math.cos(lat) * Math.sin(lon), z = nu * (1 - from.e2) * Math.sin(lat);
  const s = 1 + sign * H.s, rx = sign * H.rx, ry = sign * H.ry, rz = sign * H.rz;
  const x2 = sign * H.tx + s * x - rz * y + ry * z;
  const y2 = sign * H.ty + rz * x + s * y - rx * z;
  const z2 = sign * H.tz - ry * x + rx * y + s * z;
  const p = Math.hypot(x2, y2);
  let phi = Math.atan2(z2, p * (1 - to.e2));
  for (let i = 0; i < 6; i++) {
    const v = to.a / Math.sqrt(1 - to.e2 * Math.sin(phi) ** 2);
    phi = Math.atan2(z2 + to.e2 * v * Math.sin(phi), p);
  }
  return [phi, Math.atan2(y2, x2)];
}

/** Length of the meridian from the true origin to `lat`. */
const meridian = (lat) => {
  const d = lat - LAT0, s = lat + LAT0;
  return AIRY.b * F0 * (
    (1 + n + 1.25 * n2 + 1.25 * n3) * d -
    (3 * n + 3 * n2 + 2.625 * n3) * Math.sin(d) * Math.cos(s) +
    (1.875 * n2 + 1.875 * n3) * Math.sin(2 * d) * Math.cos(2 * s) -
    (35 / 24) * n3 * Math.sin(3 * d) * Math.cos(3 * s)
  );
};

const radii = (lat) => {
  const q = 1 - AIRY.e2 * Math.sin(lat) ** 2;
  const nu = (AIRY.a * F0) / Math.sqrt(q);
  const rho = (AIRY.a * F0 * (1 - AIRY.e2)) / q ** 1.5;
  return [nu, rho, nu / rho - 1];
};

/** WGS84 degrees -> [easting, northing]. */
export function lonLatToOsgb(lonDeg, latDeg) {
  const [lat, lon] = shift(latDeg * DEG, lonDeg * DEG, WGS, AIRY, 1);
  const [nu, rho, eta2] = radii(lat);
  const sin = Math.sin(lat), cos = Math.cos(lat), t2 = Math.tan(lat) ** 2, t4 = t2 * t2, d = lon - LON0;
  return [
    E0 + nu * cos * d + (nu / 6) * cos ** 3 * (nu / rho - t2) * d ** 3 + (nu / 120) * cos ** 5 * (5 - 18 * t2 + t4 + 14 * eta2 - 58 * t2 * eta2) * d ** 5,
    N0 + meridian(lat) + (nu / 2) * sin * cos * d ** 2 + (nu / 24) * sin * cos ** 3 * (5 - t2 + 9 * eta2) * d ** 4 + (nu / 720) * sin * cos ** 5 * (61 - 58 * t2 + t4) * d ** 6,
  ];
}

/** OSGB36 latitude / longitude in degrees (EPSG:4277, old maps) -> WGS84 [lon, lat] degrees. */
export function osgbGeoToLonLat(lonDeg, latDeg) {
  const [lat, lon] = shift(latDeg * DEG, lonDeg * DEG, AIRY, WGS, -1);
  return [lon / DEG, lat / DEG];
}

/** [easting, northing] in metres -> WGS84 [lon, lat] in degrees. */
export function osgbToLonLat(E, N) {
  let lat = LAT0, M = 0;
  for (let i = 0; i < 12; i++) {
    lat += (N - N0 - M) / (AIRY.a * F0);
    M = meridian(lat);
    if (Math.abs(N - N0 - M) < 1e-5) break;
  }
  const [nu, rho, eta2] = radii(lat);
  const tan = Math.tan(lat), t2 = tan * tan, t4 = t2 * t2, t6 = t4 * t2, sec = 1 / Math.cos(lat), d = E - E0;
  const phi = lat - (tan / (2 * rho * nu)) * d ** 2 + (tan / (24 * rho * nu ** 3)) * (5 + 3 * t2 + eta2 - 9 * t2 * eta2) * d ** 4 - (tan / (720 * rho * nu ** 5)) * (61 + 90 * t2 + 45 * t4) * d ** 6;
  const lam =
    LON0 + (sec / nu) * d - (sec / (6 * nu ** 3)) * (nu / rho + 2 * t2) * d ** 3 + (sec / (120 * nu ** 5)) * (5 + 28 * t2 + 24 * t4) * d ** 5 -
    (sec / (5040 * nu ** 7)) * (61 + 662 * t2 + 1320 * t4 + 720 * t6) * d ** 7;
  let [lon, la] = osgbGeoToLonLat(lam / DEG, phi / DEG);
  // Reversing the Helmert signs is only an approximate inverse (mm): one
  // correction against the forward formula makes the round trip exact.
  const [e2, n4] = lonLatToOsgb(lon, la);
  la += (N - n4) / 111250;
  lon += (E - e2) / (111320 * Math.cos(la * DEG));
  return [lon, la];
}

/** Web Mercator metres (EPSG:3857) -> WGS84 [lon, lat]. */
export const mercatorToLonLat = (x, y) => [x / 6378137 / DEG, (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) / DEG];
