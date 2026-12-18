// Pure maths for the building models feature (no Cesium, no DOM): manifest
// checks, where a glTF model goes on the globe, footprint fitting and the
// polygon that hides the scanned building. tests/models.test.mjs covers it.
//
// Frames
//   glTF model space: metres, Y up (Blender's exporter), origin at the base.
//   Cesium turns Y-up into Z-up for us (upAxis Y, forwardAxis X): glTF
//   (x, y, z) -> (x, -z, y). So with heading 90 (glTF +x pointing east) the
//   model's +z side faces south.
//   heading: compass bearing (degrees clockwise from north) of the glTF +x axis.
//   Local ENU: metres east / north / up on the tangent plane at a model's
//   origin (lon, lat, ground).

const A = 6378137;
const E2 = 6.69437999014e-3;
const RAD = Math.PI / 180;

/** WGS84 lon/lat (degrees), ellipsoid height (m) -> ECEF [x, y, z]. */
export function ecef(lon, lat, h = 0) {
  const l = lon * RAD, p = lat * RAD;
  const n = A / Math.sqrt(1 - E2 * Math.sin(p) ** 2);
  return [(n + h) * Math.cos(p) * Math.cos(l), (n + h) * Math.cos(p) * Math.sin(l), (n * (1 - E2) + h) * Math.sin(p)];
}

/** East / north / up unit vectors at lon, lat (ECEF). */
export function enuAxes(lon, lat) {
  const l = lon * RAD, p = lat * RAD;
  return {
    e: [-Math.sin(l), Math.cos(l), 0],
    n: [-Math.sin(p) * Math.cos(l), -Math.sin(p) * Math.sin(l), Math.cos(p)],
    u: [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)],
  };
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** A tangent-plane frame at (lon, lat, h): toLocal(lon, lat, h) -> [east, north, up] metres, and back. */
export function localFrame(lon, lat, h = 0) {
  const o = ecef(lon, lat, h);
  const { e, n, u } = enuAxes(lon, lat);
  const mLat = 111132.954 - 559.822 * Math.cos(2 * lat * RAD) + 1.175 * Math.cos(4 * lat * RAD);
  const mLon = 111412.84 * Math.cos(lat * RAD) - 93.5 * Math.cos(3 * lat * RAD);
  const frame = {
    origin: { lon, lat, h },
    toLocal(lo, la, hh = h) {
      const p = ecef(lo, la, hh);
      const d = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
      return [dot(d, e), dot(d, n), dot(d, u)];
    },
    /** Inverse of toLocal for points on the plane's horizontal (Newton steps; sub-millimetre near the origin). */
    toLonLat(x, y) {
      let lo = lon + x / mLon, la = lat + y / mLat;
      for (let i = 0; i < 4; i++) {
        const [cx, cy] = frame.toLocal(lo, la, h);
        lo += (x - cx) / mLon;
        la += (y - cy) / mLat;
      }
      return [lo, la];
    },
  };
  return frame;
}

/** Where the sun was when the photogrammetry was captured: the tiles' baked shadows at the Pier Head point NNW (bearing ~330-340) and the Liver Building's fall ~65 m, so about midday in summer. 145 matched the scan best from four sides: the SSE face fully lit, the ENE face (the Strand) just catching the sun, the WSW river face and NNW face in shade. */
export const BAKED_SUN = { azimuth: 145, elevation: 55 };

/**
 * The capture-day sun and the local up direction at lon, lat as ECEF unit
 * vectors (towards the sun). bakedSun: { azimuth (compass degrees), elevation }.
 */
export function bakedSunEcef(lon, lat, bakedSun = BAKED_SUN) {
  const az = (bakedSun?.azimuth ?? BAKED_SUN.azimuth) * RAD, el = (bakedSun?.elevation ?? BAKED_SUN.elevation) * RAD;
  const { e, n, u } = enuAxes(lon, lat);
  const de = Math.sin(az) * Math.cos(el), dn = Math.cos(az) * Math.cos(el), du = Math.sin(el);
  return { sun: [0, 1, 2].map((i) => de * e[i] + dn * n[i] + du * u[i]), up: u };
}

/** Bearing (degrees clockwise from north) -> angle (radians) counter-clockwise from east. */
export const bearingToAngle = (bearing) => (90 - bearing) * RAD;
/** ... and back, in [0, 360). */
export const angleToBearing = (a) => (((90 - a / RAD) % 360) + 360) % 360;

/** A glTF point (x, y, z) -> [east, north, up] metres from the model's origin. */
export function gltfToEnu([x, y, z], heading = 0, scale = 1) {
  const a = bearingToAngle(heading);
  const c = Math.cos(a), s = Math.sin(a);
  const fx = x, fy = -z; // Cesium's Y-up -> Z-up
  return [(c * fx - s * fy) * scale, (s * fx + c * fy) * scale, y * scale];
}

/** The inverse: [east, north, up] from the model's origin -> glTF (x, y, z). */
export function enuToGltf([e, n, u], heading = 0, scale = 1) {
  const a = bearingToAngle(heading);
  const c = Math.cos(a), s = Math.sin(a);
  const fx = (c * e + s * n) / scale, fy = (-s * e + c * n) / scale;
  return [fx, u / scale, -fy];
}

/**
 * Column-major 4x4 (Cesium.Matrix4.fromArray) placing the Z-up model (after
 * Cesium's axis correction) at m.lon, m.lat, m.ground, turned to m.heading and
 * scaled by m.scale.
 */
export function modelMatrix(m) {
  const o = ecef(m.lon, m.lat, m.ground);
  const { e, n, u } = enuAxes(m.lon, m.lat);
  const a = bearingToAngle(m.heading ?? 0);
  const c = Math.cos(a), s = Math.sin(a), k = m.scale ?? 1;
  const col = (f) => [0, 1, 2].map((i) => f(i));
  const x = col((i) => k * (c * e[i] + s * n[i]));
  const y = col((i) => k * (-s * e[i] + c * n[i]));
  const z = col((i) => k * u[i]);
  return [...x, 0, ...y, 0, ...z, 0, ...o, 1];
}

// ---------------------------------------------------------------------------
// Polygons ([[x, y], ...], open rings, metres)

/** Signed area (positive = counter-clockwise). */
export function signedArea(ring) {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return s / 2;
}

/** Convex hull, counter-clockwise, no repeated or collinear points (Andrew's monotone chain). */
export function convexHull(points) {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), q) <= 1e-9) lower.pop();
    lower.push(q);
  }
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), q) <= 1e-9) upper.pop();
    upper.push(q);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/**
 * Grow a convex counter-clockwise ring outwards by d metres. Corners are
 * mitred, or bevelled where a mitre would reach more than 2d out, so the
 * result stays convex and simple.
 */
export function offsetConvex(ring, d) {
  const n = ring.length;
  const out = [];
  const normal = (a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
    return [dy / l, -dx / l]; // right of a->b = outside for a CCW ring
  };
  for (let i = 0; i < n; i++) {
    const prev = ring[(i + n - 1) % n], p = ring[i], next = ring[(i + 1) % n];
    const n1 = normal(prev, p), n2 = normal(p, next);
    const bx = n1[0] + n2[0], by = n1[1] + n2[1];
    const cosHalf = Math.hypot(bx, by) / 2; // cos of half the turn
    if (cosHalf > 0.5) {
      const k = d / (cosHalf * Math.hypot(bx, by));
      out.push([p[0] + bx * k, p[1] + by * k]);
    } else {
      out.push([p[0] + n1[0] * d, p[1] + n1[1] * d], [p[0] + n2[0] * d, p[1] + n2[1] * d]);
    }
  }
  return out;
}

/**
 * The polygon to hide the scan inside: the footprint's convex hull grown by
 * `margin` metres. The hull keeps the outline simple (an offset of a notched
 * footprint can cross itself) and also covers the small recesses, where the
 * scan blurs into the building anyway.
 */
export function expandFootprint(ring, margin) {
  let hull = convexHull(ring);
  if (signedArea(hull) < 0) hull = hull.reverse();
  return margin > 0 ? offsetConvex(hull, margin) : hull;
}

/** Even-odd point in polygon. */
export function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Smallest-area rectangle around a ring (rotating calipers on the hull):
 * { cx, cy, length, width, bearing } with `bearing` the compass direction of
 * the long side, in [0, 180).
 */
export function fitRectangle(ring) {
  const hull = convexHull(ring);
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l < 1e-9) continue;
    const ux = (b[0] - a[0]) / l, uy = (b[1] - a[1]) / l;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, y] of hull) {
      const u = x * ux + y * uy, v = -x * uy + y * ux;
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
      v0 = Math.min(v0, v);
      v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area - 1e-9) {
      const um = (u0 + u1) / 2, vm = (v0 + v1) / 2;
      best = { area, cx: um * ux - vm * uy, cy: um * uy + vm * ux, du: u1 - u0, dv: v1 - v0, ux, uy };
    }
  }
  if (!best) return null;
  const long = best.du >= best.dv;
  const ang = long ? Math.atan2(best.uy, best.ux) : Math.atan2(best.ux, -best.uy);
  return { cx: best.cx, cy: best.cy, length: Math.max(best.du, best.dv), width: Math.min(best.du, best.dv), bearing: angleToBearing(ang) % 180 };
}

// ---------------------------------------------------------------------------
// Manifest (data/models.json)

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isLonLat = (p) => Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;

/**
 * Check data/models.json. Returns { models, errors }: the usable models with
 * defaults filled in, and a message for each one that was dropped or fixed.
 */
export function validateManifest(json) {
  const errors = [];
  const models = [];
  const list = Array.isArray(json?.models) ? json.models : null;
  if (!list) return { models, errors: ['models.json: no "models" list'] };
  const ids = new Set();
  list.forEach((m, i) => {
    const where = `models[${i}]${m?.id ? ` (${m.id})` : ''}`;
    const bad = (msg) => errors.push(`${where}: ${msg}`);
    if (!m || typeof m !== 'object') return bad('not an object');
    if (typeof m.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(m.id)) return bad('id must be lower-case letters, digits and dashes');
    if (ids.has(m.id)) return bad('duplicate id');
    if (typeof m.name !== 'string' || !m.name.trim()) return bad('missing name');
    if (typeof m.glb !== 'string' || !/\.glb$/i.test(m.glb)) return bad('glb must be a .glb path');
    if (!isLonLat([m.lon, m.lat])) return bad('lon / lat missing or out of range');
    if (!isNum(m.ground) || m.ground < -100 || m.ground > 1000) return bad('ground must be an ellipsoid height in metres');
    if (m.heading !== undefined && !isNum(m.heading)) return bad('heading must be a number');
    if (m.scale !== undefined && !(isNum(m.scale) && m.scale > 0)) return bad('scale must be a positive number');
    if (!Array.isArray(m.footprint) || m.footprint.length < 3 || !m.footprint.every(isLonLat)) return bad('footprint must be at least 3 [lon, lat] points');
    if (m.bakedSun !== undefined && !(isNum(m.bakedSun?.azimuth) && isNum(m.bakedSun?.elevation) && m.bakedSun.elevation > 0 && m.bakedSun.elevation <= 90)) return bad('bakedSun must be { azimuth, elevation } in degrees, elevation 0-90');
    if (m.look !== undefined && (typeof m.look !== 'object' || Array.isArray(m.look))) return bad('look must be an object');
    if (m.clip !== undefined && (!Array.isArray(m.clip) || m.clip.length < 3 || !m.clip.every(isLonLat))) return bad('clip must be at least 3 [lon, lat] points');
    const out = {
      heading: 0,
      scale: 1,
      margin: 1.5,
      cutAbove: 0.6,
      bakedSun: BAKED_SUN,
      credit: '',
      description: '',
      ...m,
    };
    if (!isNum(out.margin) || out.margin < 0 || out.margin > 20) {
      bad('margin out of range (0-20 m), using 1.5');
      out.margin = 1.5;
    }
    if (!isNum(out.cutAbove) || out.cutAbove < 0 || out.cutAbove > 10) {
      bad('cutAbove out of range (0-10 m), using 0.6');
      out.cutAbove = 0.6;
    }
    out.heading = ((out.heading % 360) + 360) % 360;
    ids.add(m.id);
    models.push(out);
  });
  return { models, errors };
}

/**
 * Everything placement needs for one model, in the model's own ENU frame:
 * the footprint and the cut polygon in metres, and the cut's lon/lat ring.
 */
export function placement(m) {
  const frame = localFrame(m.lon, m.lat, m.ground);
  const flat = (ring) => ring.map(([lo, la]) => frame.toLocal(lo, la, m.ground).slice(0, 2));
  const footprint = flat(m.footprint);
  const cut = m.clip ? flat(m.clip) : expandFootprint(footprint, m.margin ?? 1.5);
  return { frame, footprint, cut, cutLonLat: cut.map(([x, y]) => frame.toLonLat(x, y)) };
}

/**
 * The edge list the tile shader tests against: for each polygon a header
 * texel [edges, cutHeight, 0, 1] and then one texel [x0, y0, x1, y1] per edge,
 * all in one shared frame. polys: [{ ring: [[x, y], ...], cut }]. Returns
 * { texels: number[], count, box: [minX, minY, maxX, maxY] }.
 */
export function edgeTexels(polys) {
  const texels = [];
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { ring, cut } of polys) {
    texels.push(ring.length, cut, 0, 1);
    ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      texels.push(a[0], a[1], b[0], b[1]);
      box[0] = Math.min(box[0], a[0]);
      box[1] = Math.min(box[1], a[1]);
      box[2] = Math.max(box[2], a[0]);
      box[3] = Math.max(box[3], a[1]);
    });
  }
  return { texels, count: texels.length / 4, box };
}

/** What the shader does with edgeTexels' output, for tests: is local point p hidden? */
export function hiddenByCut(p, { texels, count }) {
  let i = 0;
  while (i < count) {
    const n = texels[i * 4], cut = texels[i * 4 + 1];
    const ring = [];
    for (let k = 1; k <= n; k++) ring.push([texels[(i + k) * 4], texels[(i + k) * 4 + 1]]);
    if (p[2] > cut && pointInRing(p, ring)) return true;
    i += n + 1;
  }
  return false;
}
