// Planner geometry: footprints, roofs, meshes and the ray maths behind the drag
// handles. No Cesium in here, so it runs in Node tests.
//
// A footprint ("ring") is a list of [x, y] metres around the object's origin,
// counter-clockwise, not closed. An object's `rot` is the compass bearing of its
// local +x axis, so `rot: 90` means local x points east and nothing is turned.

const DEG = Math.PI / 180;
const A = 6378137;
const E2 = 6.69437999014e-3;

/** Metres per degree of longitude and latitude at `lat` (WGS84 ellipsoid). */
export function metresPerDegree(lat) {
  const s2 = 1 - E2 * Math.sin(lat * DEG) ** 2;
  return { lon: (A / Math.sqrt(s2)) * Math.cos(lat * DEG) * DEG, lat: ((A * (1 - E2)) / s2 ** 1.5) * DEG };
}

/** Angle of local +x, radians counter-clockwise from east. */
export const yawOf = (rot) => (90 - rot) * DEG;
export const wrapDeg = (d) => ((d % 360) + 360) % 360;

/** Local [x, y] -> [east, north] metres for an object turned to `rot`. */
export function toEN([x, y], rot) {
  const a = yawOf(rot), c = Math.cos(a), s = Math.sin(a);
  return [x * c - y * s, x * s + y * c];
}
export function fromEN([e, n], rot) {
  const a = yawOf(rot), c = Math.cos(a), s = Math.sin(a);
  return [e * c + n * s, -e * s + n * c];
}
/** lon/lat offset by metres east and north. */
export function offsetLonLat(lon, lat, e, n) {
  const m = metresPerDegree(lat);
  return [lon + e / m.lon, lat + n / m.lat];
}
/** Metres east and north from point a to point b ([lon, lat] each). */
export function deltaEN(a, b) {
  const m = metresPerDegree((a[1] + b[1]) / 2);
  return [(b[0] - a[0]) * m.lon, (b[1] - a[1]) * m.lat];
}

// ---------------------------------------------------------------------------
// Rings
// ---------------------------------------------------------------------------

/** Signed area in m²: positive when counter-clockwise. */
export function signedArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return a / 2;
}
export const area = (ring) => Math.abs(signedArea(ring));
export function perimeter(ring) {
  let p = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) p += Math.hypot(ring[i][0] - ring[j][0], ring[i][1] - ring[j][1]);
  return p;
}
export function centroid(ring) {
  const a = signedArea(ring);
  if (Math.abs(a) < 1e-9) return [ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length];
  let x = 0, y = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const k = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    x += (ring[j][0] + ring[i][0]) * k;
    y += (ring[j][1] + ring[i][1]) * k;
  }
  return [x / (6 * a), y / (6 * a)];
}
export function contains(ring, [x, y]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[j];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** Drop repeated and collinear corners, and make the ring counter-clockwise. */
export function cleanRing(points, eps = 0.05) {
  let r = points.map(([x, y]) => [x, y]);
  r = r.filter((p, i) => i === 0 || Math.hypot(p[0] - r[i - 1][0], p[1] - r[i - 1][1]) > eps);
  while (r.length > 1 && Math.hypot(r[0][0] - r.at(-1)[0], r[0][1] - r.at(-1)[1]) <= eps) r.pop();
  for (let i = 0; r.length > 3 && i < r.length; ) {
    const a = r[(i + r.length - 1) % r.length], b = r[i], c = r[(i + 1) % r.length];
    const len = Math.hypot(c[0] - a[0], c[1] - a[1]);
    // distance of b from the line a-c
    if (len > 0 && Math.abs(cross(a, b, c)) / len < 0.01) r.splice(i, 1);
    else i++;
  }
  return signedArea(r) < 0 ? r.reverse() : r;
}

/** True when two edges that aren't neighbours cross. */
export function selfIntersects(ring) {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = ring[j], d = ring[(j + 1) % n];
      const d1 = cross(a, b, c), d2 = cross(a, b, d), d3 = cross(c, d, a), d4 = cross(c, d, b);
      if (d1 * d2 < 0 && d3 * d4 < 0) return true;
    }
  }
  return false;
}
export function isConvex(ring) {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n], c = ring[(i + 2) % n];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) * Math.hypot(c[0] - b[0], c[1] - b[1]);
    if (cross(a, b, c) < -1e-3 * l) return false;
  }
  return true;
}
/** { width, depth } when the ring is a rectangle along the local axes, else null. */
export function asRectangle(ring) {
  if (ring.length !== 4) return null;
  const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const tol = 0.02 * Math.max(x1 - x0, y1 - y0);
  const onCorner = ([x, y]) => Math.min(x - x0, x1 - x) < tol && Math.min(y - y0, y1 - y) < tol;
  if (!ring.every(onCorner) || Math.abs(area(ring) - (x1 - x0) * (y1 - y0)) > 0.05 * (x1 - x0) * (y1 - y0)) return null;
  return { width: x1 - x0, depth: y1 - y0 };
}
export const rectangle = (w, d) => [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]];

/**
 * Turn clicked [lon, lat] corners into { lon, lat, rot, ring }: origin at the
 * centroid and local x along the longest side, so the rotation handle and the
 * width / depth boxes mean what they look like. Null if it isn't a usable shape.
 */
export function footprintFromLonLat(points) {
  if (points.length < 3) return null;
  const o = points[0];
  const ring = cleanRing(points.map((p) => deltaEN(o, p)));
  if (ring.length < 3 || area(ring) < 1 || selfIntersects(ring)) return null;
  const c = centroid(ring);
  let best = 0, yaw = 0;
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length];
    const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (l > best) (best = l), (yaw = Math.atan2(q[1] - p[1], q[0] - p[0]));
  });
  const rot = wrapDeg(90 - yaw / DEG);
  const [lon, lat] = offsetLonLat(o[0], o[1], c[0], c[1]);
  return { lon, lat, rot, ring: ring.map((p) => fromEN([p[0] - c[0], p[1] - c[1]], rot)) };
}

/** Ear clipping: triangle indices for a simple counter-clockwise ring. */
export function triangulate(ring) {
  const idx = ring.map((_, i) => i);
  const out = [];
  const inTri = (p, a, b, c) => cross(a, b, p) >= -1e-12 && cross(b, c, p) >= -1e-12 && cross(c, a, p) >= -1e-12;
  let guard = ring.length * ring.length + 10;
  while (idx.length > 3 && guard-- > 0) {
    let cut = -1, bestQ = -1;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
      const a = ring[ia], b = ring[ib], c = ring[ic];
      const k = cross(a, b, c);
      if (k <= 1e-9) continue;
      if (idx.some((j) => j !== ia && j !== ib && j !== ic && inTri(ring[j], a, b, c))) continue;
      // prefer fat ears: thin slivers shade badly
      const l = (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (b[0] - c[0]) ** 2 + (b[1] - c[1]) ** 2 + (a[0] - c[0]) ** 2 + (a[1] - c[1]) ** 2;
      if (k / l > bestQ) (bestQ = k / l), (cut = i);
    }
    if (cut < 0) break; // degenerate leftovers
    const n = idx.length;
    out.push(idx[(cut + n - 1) % n], idx[cut], idx[(cut + 1) % n]);
    idx.splice(cut, 1);
  }
  if (idx.length === 3) out.push(...idx);
  return out;
}

/** The ring moved inwards by d metres, or null if an edge vanishes or it folds over. */
export function inset(ring, d) {
  const n = ring.length;
  const edges = ring.map((p, i) => {
    const q = ring[(i + 1) % n];
    const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const u = [(q[0] - p[0]) / l, (q[1] - p[1]) / l];
    return { p: [p[0] - u[1] * d, p[1] + u[0] * d], u };
  });
  const out = [];
  for (let i = 0; i < n; i++) {
    const e = edges[(i + n - 1) % n], f = edges[i];
    const den = e.u[0] * f.u[1] - e.u[1] * f.u[0];
    if (Math.abs(den) < 1e-6) {
      out.push([f.p[0], f.p[1]]);
      continue;
    }
    const t = ((f.p[0] - e.p[0]) * f.u[1] - (f.p[1] - e.p[1]) * f.u[0]) / den;
    out.push([e.p[0] + e.u[0] * t, e.p[1] + e.u[1] * t]);
  }
  for (let i = 0; i < n; i++) {
    const a = out[i], b = out[(i + 1) % n], { u } = edges[i];
    if ((b[0] - a[0]) * u[0] + (b[1] - a[1]) * u[1] <= 1e-3) return null;
  }
  return signedArea(out) > 1 && !selfIntersects(out) ? out : null;
}
/** inset(), easing off until the shape survives. Returns { ring, setback } actually used. */
export function insetUpTo(ring, d) {
  for (let k = d; k > 0.2; k *= 0.8) {
    const r = inset(ring, k);
    if (r) return { ring: r, setback: k };
  }
  return { ring, setback: 0 };
}

/** The part of a convex polygon where f(p) = a·x + b·y + c is <= 0. */
function clipHalf(poly, a, b, c) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    const fp = a * p[0] + b * p[1] + c, fq = a * q[0] + b * q[1] + c;
    if (fp <= 1e-9) out.push(p);
    if ((fp < -1e-9 && fq > 1e-9) || (fp > 1e-9 && fq < -1e-9)) {
      const t = fp / (fp - fq);
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
    }
  }
  return out;
}

/** Which roofs suit a footprint: hipped needs it convex, gabled needs four convex sides. */
export function roofOptions(ring) {
  const convex = isConvex(ring);
  return ['flat', ...(convex ? ['hip'] : []), ...(convex && ring.length === 4 ? ['gable'] : [])];
}

/**
 * Roof faces above a footprint: { faces: [{ pts: [[x, y, z]...] }], height, walls }.
 * z is above the eaves; faces are flat and convex. `walls` are the vertical
 * triangles that close the ends of a gable.
 *  hip:   every side slopes inwards at the same pitch. On a convex footprint the
 *         roof at a point is set by its nearest side, so each face is the part of
 *         the footprint closest to one side: exact for any convex shape.
 *  gable: the ridge joins the middles of the two shorter opposite sides.
 */
export function roofFaces(ring, type, pitchDeg) {
  const tan = Math.tan(Math.max(1, Math.min(75, pitchDeg)) * DEG);
  if (!roofOptions(ring).includes(type)) type = 'flat';
  if (type === 'hip') {
    const lines = ring.map((p, i) => {
      const q = ring[(i + 1) % ring.length];
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
      const nx = -(q[1] - p[1]) / l, ny = (q[0] - p[0]) / l; // inward normal
      return [nx, ny, -(nx * p[0] + ny * p[1])];
    });
    let height = 0;
    const faces = [];
    lines.forEach(([a, b, c], i) => {
      let poly = ring;
      lines.forEach(([a2, b2, c2], j) => {
        if (j !== i && poly.length) poly = clipHalf(poly, a - a2, b - b2, c - c2);
      });
      if (poly.length < 3 || area(poly) < 1e-4) return;
      const pts = poly.map(([x, y]) => [x, y, Math.max(0, (a * x + b * y + c) * tan)]);
      for (const p of pts) height = Math.max(height, p[2]);
      faces.push({ pts });
    });
    return { type, faces, walls: [], height };
  }
  if (type === 'gable') {
    const len = (i) => Math.hypot(ring[(i + 1) % 4][0] - ring[i][0], ring[(i + 1) % 4][1] - ring[i][1]);
    const k = len(0) + len(2) <= len(1) + len(3) ? 0 : 1; // k and k + 2 are the gable ends
    const [a, b, c, d] = [0, 1, 2, 3].map((i) => ring[(i + k) % 4]);
    const m1 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], m2 = [(c[0] + d[0]) / 2, (c[1] + d[1]) / 2];
    const h = ((len(k) + len((k + 2) % 4)) / 4) * tan;
    const R1 = [...m1, h], R2 = [...m2, h];
    const e = (p) => [...p, 0];
    return {
      type,
      height: h,
      // triangles, because the four corners of a slope only lie in one plane if the sides are parallel
      faces: [{ pts: [e(b), e(c), R2] }, { pts: [e(b), R2, R1] }, { pts: [e(d), e(a), R1] }, { pts: [e(d), R1, R2] }],
      walls: [{ pts: [e(a), e(b), R1] }, { pts: [e(c), e(d), R2] }],
    };
  }
  const tri = triangulate(ring);
  const faces = [];
  for (let i = 0; i < tri.length; i += 3) faces.push({ pts: [0, 1, 2].map((k) => [...ring[tri[i + k]], 0]) });
  return { type: 'flat', faces, walls: [], height: 0 };
}

// ---------------------------------------------------------------------------
// Buildings
// ---------------------------------------------------------------------------

/** The storey blocks of a building, bottom to top: [{ ring, from, to }] in storeys. */
export function buildingParts(b) {
  const p = b.podium;
  const storeys = Math.max(1, Math.round(b.storeys));
  if (!p || !(p.storeys > 0) || p.storeys >= storeys) return [{ ring: b.ring, from: 0, to: storeys }];
  return [
    { ring: b.ring, from: 0, to: p.storeys },
    { ring: insetUpTo(b.ring, p.setback).ring, from: p.storeys, to: storeys },
  ];
}
export function buildingHeight(b) {
  const top = buildingParts(b).at(-1);
  return Math.round(b.storeys) * b.floorH + (b.roof === 'flat' ? 0 : roofFaces(top.ring, b.roof, b.pitch).height);
}

/** Facade kinds, stored in the vertex alpha and read by the shader in render.js. */
export const KIND = { ROOF: 0, TILES: 1, GROUND: 2, HOMES: 3, OFFICE: 4, RETAIL: 5, GRASS: 6, PAVING: 7, EARTH: 8 };

export function hexToRgb(hex) {
  const n = parseInt(String(hex).replace('#', ''), 16);
  return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [220, 220, 220];
}

class Mesh {
  positions = [];
  normals = [];
  colors = [];
  st = [];
  indices = [];
  vert(p, n, c, kind, s, t) {
    this.positions.push(p[0], p[1], p[2]);
    this.normals.push(n[0], n[1], n[2]);
    this.colors.push(c[0], c[1], c[2], kind);
    this.st.push(s, t);
    return this.positions.length / 3 - 1;
  }
  /** Flat convex polygon (counter-clockwise seen from outside). */
  fan(pts, c, kind, st = (p) => [p[0], p[1]]) {
    const [a, b, d] = [pts[0], pts[1], pts[pts.length - 1]];
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(...n) || 1;
    const nn = n.map((x) => x / l);
    const ids = pts.map((p) => this.vert(p, nn, c, kind, ...st(p)));
    for (let i = 1; i < ids.length - 1; i++) this.indices.push(ids[0], ids[i], ids[i + 1]);
  }
}

/** Which use each storey of a building has: homes, office or retail. */
export function storeyUse(b, storey) {
  if (b.use !== 'mixed') return b.use;
  return storey < Math.min(b.shops ?? 1, Math.max(0, b.storeys - 1)) ? 'retail' : b.upper === 'office' ? 'office' : 'residential';
}
const USE_KIND = { residential: KIND.HOMES, office: KIND.OFFICE, retail: KIND.RETAIL };

/**
 * Mesh of a building in its own frame (x, y local, z up from the base), as plain
 * arrays. Walls carry st = (metres along the wall, storeys above the base), so
 * the shader can draw a line at every floor whatever the floor height is.
 * `below`: how far the walls carry on into the ground, to hide gaps on a slope.
 */
export function buildingMesh(b, { below = 3 } = {}) {
  const m = new Mesh();
  const wall = hexToRgb(b.colour);
  const flat = wall.map((v) => Math.round(v * 0.82 + 20));
  const tiles = hexToRgb(b.roofColour || '#5a5f69');
  const H = b.floorH;
  const parts = buildingParts(b);
  parts.forEach((part, pi) => {
    const { ring } = part;
    const n = ring.length;
    // split the walls wherever the use changes, so each band gets its own facade
    const bands = [];
    for (let s = part.from; s < part.to; s++) {
      const use = storeyUse(b, s);
      if (bands.length && bands.at(-1).use === use) bands.at(-1).to = s + 1;
      else bands.push({ use, from: s, to: s + 1 });
    }
    for (let i = 0; i < n; i++) {
      const p = ring[i], q = ring[(i + 1) % n];
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
      const nrm = [(q[1] - p[1]) / l, -(q[0] - p[0]) / l, 0];
      const quad = (z0, z1, kind) => {
        const v = [
          m.vert([p[0], p[1], z0], nrm, wall, kind, -l / 2, z0 / H),
          m.vert([q[0], q[1], z0], nrm, wall, kind, l / 2, z0 / H),
          m.vert([q[0], q[1], z1], nrm, wall, kind, l / 2, z1 / H),
          m.vert([p[0], p[1], z1], nrm, wall, kind, -l / 2, z1 / H),
        ];
        m.indices.push(v[0], v[1], v[2], v[0], v[2], v[3]);
      };
      if (pi === 0 && below > 0) quad(-below, 0, KIND.ROOF);
      for (const band of bands) quad(band.from * H, band.to * H, USE_KIND[band.use]);
    }
    const top = pi === parts.length - 1;
    const z = part.to * H;
    const roof = roofFaces(ring, top ? b.roof : 'flat', b.pitch);
    const pitched = roof.type !== 'flat';
    for (const f of roof.faces) m.fan(f.pts.map((p) => [p[0], p[1], p[2] + z]), pitched ? tiles : flat, pitched ? KIND.TILES : KIND.ROOF, (p) => [p[0], p[2]]);
    for (const w of roof.walls) m.fan(w.pts.map((p) => [p[0], p[1], p[2] + z]), wall, KIND.ROOF);
  });
  // underside, seen when a building is raised off the ground
  const tri = triangulate(b.ring);
  for (let i = 0; i < tri.length; i += 3) m.fan([tri[i + 2], tri[i + 1], tri[i]].map((k) => [...b.ring[k], -below]), flat, KIND.ROOF);
  return m;
}

/**
 * The new surface of a cleared site, in the site's own frame. `heightAt(x, y)`
 * gives z. Every triangle is split the same number of times so neighbours still
 * share their edges, and a skirt hangs from the rim to close small gaps.
 */
export function siteMesh(ring, kind, colour, heightAt, { maxEdge = 12, skirt = 4 } = {}) {
  const m = new Mesh();
  const c = hexToRgb(colour);
  const tri = triangulate(ring);
  let longest = 0;
  for (let i = 0; i < tri.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const p = ring[tri[i + k]], q = ring[tri[i + ((k + 1) % 3)]];
      longest = Math.max(longest, Math.hypot(p[0] - q[0], p[1] - q[1]));
    }
  }
  let div = Math.max(1, Math.ceil(longest / maxEdge));
  while ((tri.length / 3) * div * div > 20000) div = Math.ceil(div / 2); // keep 16-bit indices and memory in hand
  const seen = new Map();
  const at = (x, y) => {
    const key = `${x.toFixed(3)},${y.toFixed(3)}`;
    if (!seen.has(key)) {
      const z = heightAt(x, y), d = 2;
      const gx = (heightAt(x + d, y) - heightAt(x - d, y)) / (2 * d), gy = (heightAt(x, y + d) - heightAt(x, y - d)) / (2 * d);
      const l = Math.hypot(gx, gy, 1) || 1;
      seen.set(key, m.vert([x, y, z], [-gx / l, -gy / l, 1 / l], c, kind, x, y));
    }
    return seen.get(key);
  };
  for (let i = 0; i < tri.length; i += 3) {
    const [a, b, d] = [0, 1, 2].map((k) => ring[tri[i + k]]);
    const pt = (u, v) => at(a[0] + ((b[0] - a[0]) * u + (d[0] - a[0]) * v) / div, a[1] + ((b[1] - a[1]) * u + (d[1] - a[1]) * v) / div);
    for (let u = 0; u < div; u++) {
      for (let v = 0; v < div - u; v++) {
        m.indices.push(pt(u, v), pt(u + 1, v), pt(u, v + 1));
        if (u + v < div - 1) m.indices.push(pt(u + 1, v), pt(u + 1, v + 1), pt(u, v + 1));
      }
    }
  }
  const dark = c.map((v) => Math.round(v * 0.6));
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length];
    const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const nrm = [(q[1] - p[1]) / l, -(q[0] - p[0]) / l, 0];
    for (let k = 0; k < div; k++) {
      const s = [k, k + 1].map((j) => [p[0] + ((q[0] - p[0]) * j) / div, p[1] + ((q[1] - p[1]) * j) / div]);
      const z = s.map(([x, y]) => heightAt(x, y));
      const v = [
        m.vert([...s[0], z[0] - skirt], nrm, dark, KIND.ROOF, 0, 0),
        m.vert([...s[1], z[1] - skirt], nrm, dark, KIND.ROOF, 0, 0),
        m.vert([...s[1], z[1]], nrm, dark, KIND.ROOF, 0, 0),
        m.vert([...s[0], z[0]], nrm, dark, KIND.ROOF, 0, 0),
      ];
      m.indices.push(v[0], v[1], v[2], v[0], v[2], v[3]);
    }
  });
  return m;
}

// ---------------------------------------------------------------------------
// Rows of objects along a line
// ---------------------------------------------------------------------------

/**
 * Places every `spacing` metres along a path of [x, y] points, both ends
 * included where they fit: [{ x, y, yaw, seg, t }], yaw = direction of travel.
 * The gap carries on round corners.
 */
export function layoutRow(path, spacing, max = 500) {
  const out = [];
  if (!(spacing > 0)) return out;
  let next = 0, walked = 0;
  for (let i = 0; i < path.length - 1 && out.length < max; i++) {
    const [ax, ay] = path[i], [bx, by] = path[i + 1];
    const l = Math.hypot(bx - ax, by - ay);
    if (l < 1e-6) continue;
    const yaw = Math.atan2(by - ay, bx - ax);
    while (next <= walked + l + 1e-6 && out.length < max) {
      const t = Math.min(1, (next - walked) / l);
      out.push({ x: ax + (bx - ax) * t, y: ay + (by - ay) * t, yaw, seg: i, t });
      next += spacing;
    }
    walked += l;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rays, for clicking and dragging. A ray is { o: [x, y, z], d: [x, y, z] }.
// ---------------------------------------------------------------------------

/** Where a ray meets the level plane at height z, or null (parallel, behind, or very far off). */
export function rayPlaneZ({ o, d }, z = 0, far = 20000) {
  if (Math.abs(d[2]) < 1e-6) return null;
  const t = (z - o[2]) / d[2];
  if (!(t > 0) || t * Math.hypot(...d) > far) return null;
  return [o[0] + d[0] * t, o[1] + d[1] * t, z];
}

/** Height on the vertical line through (x, y) that is closest to the ray. */
export function rayVertical({ o, d }, x = 0, y = 0) {
  const dxy2 = d[0] * d[0] + d[1] * d[1];
  if (dxy2 < 1e-9) return null; // looking straight down the line
  const t = ((x - o[0]) * d[0] + (y - o[1]) * d[1]) / dxy2;
  return t > 0 ? o[2] + d[2] * t : null;
}

/** Distance along the ray to an axis-aligned box [min, max], or null. */
export function rayBox({ o, d }, min, max) {
  let t0 = 0, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-12) {
      if (o[i] < min[i] || o[i] > max[i]) return null;
      continue;
    }
    let a = (min[i] - o[i]) / d[i], b = (max[i] - o[i]) / d[i];
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a);
    t1 = Math.min(t1, b);
    if (t0 > t1) return null;
  }
  return t0;
}
