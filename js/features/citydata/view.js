// Pure geometry for "what is in view", shared by the city data features and
// nearby: the part of the canvas the map is really seen in (the side panel
// covers the left of it), where screen points land on the ground, the ground
// footprint of the view, and boxes and grids in lon/lat. No Cesium and no DOM;
// citydata/map.js viewBox() does the Cesium side.
//
// Local plane: metres east (x) and north (y) of the point at the middle of the
// view, z up from the ground there. Flat-earth maths is good to a few metres
// over the 8 km a search reaches.

const KY = 110574; // m per degree of latitude

/** Metres per degree of longitude and latitude at a latitude. */
export const metresPerDegree = (lat) => ({ kx: 111320 * Math.cos((lat * Math.PI) / 180), ky: KY });

/** lon/lat -> local metres around (lon0, lat0). */
export function toLocal(lon0, lat0, lon, lat) {
  const { kx, ky } = metresPerDegree(lat0);
  return { x: (lon - lon0) * kx, y: (lat - lat0) * ky };
}

/** Local metres around (lon0, lat0) -> [lon, lat]. */
export function toLonLat(lon0, lat0, x, y) {
  const { kx, ky } = metresPerDegree(lat0);
  return [lon0 + x / kx, lat0 + y / ky];
}

/**
 * The part of the canvas the map is seen in: all of it, less the side panel
 * when that lies over its left edge. panel: the panel's box in canvas pixels
 * ({ left, top, right, bottom }) or null when hidden. A panel that would leave
 * less than a third of the canvas is ignored (narrow screens).
 * -> { x0, y0, x1, y1, cx, cy }
 */
export function visibleRect({ width, height }, panel) {
  let x0 = 0;
  if (panel && panel.right > 0 && panel.left < width / 2 && panel.bottom - panel.top > height / 2 && width - panel.right >= width / 3) x0 = Math.round(panel.right);
  return { x0, y0: 0, x1: width, y1: height, cx: (x0 + width) / 2, cy: height / 2 };
}

/**
 * Where a ray from the camera meets the ground (z = 0), as local metres.
 * cam: camera position, dir: ray direction (both local). A ray that never
 * comes down (sky) goes on along the ground in its own heading. Points further
 * than `reach` from the middle of the view are pulled in to it.
 * -> { x, y, sky, clipped } or null (a ray straight up)
 */
export function groundHit(cam, dir, reach) {
  let x, y, sky = false;
  if (dir.z < -1e-9 && cam.z > 0) {
    const t = -cam.z / dir.z;
    x = cam.x + dir.x * t;
    y = cam.y + dir.y * t;
  } else {
    const hl = Math.hypot(dir.x, dir.y);
    if (hl < 1e-9) return null;
    const far = Math.hypot(cam.x, cam.y) + 2 * reach;
    x = cam.x + (dir.x / hl) * far;
    y = cam.y + (dir.y / hl) * far;
    sky = true;
  }
  const d = Math.hypot(x, y);
  const clipped = d > reach;
  if (clipped) (x *= reach / d), (y *= reach / d);
  return { x, y, sky, clipped };
}

/**
 * The ground seen in the visible rectangle: hitAt(sx, sy) gives groundHit()
 * for a canvas pixel (already pulled in to the reach). Samples `n` points
 * along each edge of the rectangle, and its middle; a straight line on the
 * screen is a straight line on the ground, so these outline the footprint.
 * -> { pts: [[x, y]] local m, clipped (some of the view is beyond the reach),
 *      sky (some of it is sky) } or null when every sample is sky or nothing.
 */
export function footprint(rect, hitAt, n = 8) {
  const { x0, y0, x1, y1 } = rect;
  const xs = [], pts = [];
  let clipped = false, sky = false, ground = false;
  for (let i = 0; i <= n; i++) xs.push(i / n);
  const samples = [[(x0 + x1) / 2, (y0 + y1) / 2]];
  for (const f of xs) {
    const x = x0 + (x1 - x0) * f, y = y0 + (y1 - y0) * f;
    samples.push([x, y0], [x, y1], [x0, y], [x1, y]);
  }
  for (const [sx, sy] of samples) {
    const p = hitAt(sx, sy);
    if (!p) continue;
    pts.push([p.x, p.y]);
    clipped ||= p.clipped;
    if (p.sky) sky = true;
    else ground = true;
  }
  return ground ? { pts, clipped, sky } : null;
}

/** Bounding box of local points -> { west, south, east, north } in degrees. */
export function boxOf(lon0, lat0, pts) {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const [west, south] = toLonLat(lon0, lat0, Math.min(...xs), Math.min(...ys));
  const [east, north] = toLonLat(lon0, lat0, Math.max(...xs), Math.max(...ys));
  return { west, south, east, north };
}

const STEPS = [10, 25, 50, 100, 250, 500, 1000];
/** A grid step (m) for snapping searches: about 1/25 of the distance to what is looked at, 10 m to 1 km. */
export const snapStep = (metres) => STEPS.find((s) => s >= (+metres || 0) / 25) ?? STEPS[STEPS.length - 1];

/**
 * Grow a box out to a grid `step` metres wide, so small camera moves give the
 * same box (and hit the cache). -> { west, south, east, north, key }
 */
export function snapBox(box, step) {
  const lat = (box.south + box.north) / 2;
  // the longitude grid is fixed per whole degree of latitude, so its key is stable too
  const dLat = step / KY, dLon = step / (111320 * Math.cos((Math.round(lat) * Math.PI) / 180));
  const s = Math.floor(box.south / dLat), n = Math.ceil(box.north / dLat), w = Math.floor(box.west / dLon), e = Math.ceil(box.east / dLon);
  return { west: +(w * dLon).toFixed(5), south: +(s * dLat).toFixed(5), east: +(e * dLon).toFixed(5), north: +(n * dLat).toFixed(5), key: `b${step}:${s}:${w}:${n}:${e}` };
}

/** Area of a box in square metres. */
export function boxArea(box) {
  const { kx, ky } = metresPerDegree((box.south + box.north) / 2);
  return (box.east - box.west) * kx * (box.north - box.south) * ky;
}
