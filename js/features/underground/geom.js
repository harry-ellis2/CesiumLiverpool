// The pure part of the underground feature (no Cesium; used by the page, by
// tools/build-underground.mjs and by the tests):
//   joinWays      OpenStreetMap ways -> as few continuous lines as possible
//   simplify      drop points that change the line by less than a tolerance
//   distances     running distance along a line
//   depthProfile  how far below the ground to draw each point
//   nearest       the closest point on a set of lines (for station shafts)
//   densify       extra points along long straight steps
//
// Lines are arrays of [lon, lat]. Distances use a flat-earth approximation
// around Liverpool, good to well under 1% over a few kilometres.

const M_LAT = 111200; // m per degree of latitude
const M_LON = 66300; // m per degree of longitude at 53.4° N

const key = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;

/** Metres between two [lon, lat] points. */
export const metres = (a, b) => Math.hypot((b[0] - a[0]) * M_LON, (b[1] - a[1]) * M_LAT);

/**
 * Join ways that share an end point into longer lines. Ways meeting at a
 * junction (three or more ends at one point) are joined in pairs as found;
 * the rest stay separate lines.
 */
export function joinWays(ways) {
  const lines = ways.filter((w) => w.length >= 2).map((w) => w.slice());
  let joined = true;
  while (joined) {
    joined = false;
    const ends = new Map();
    for (let i = 0; i < lines.length; i++) {
      for (const at of [0, 1]) {
        const k = key(at ? lines[i][lines[i].length - 1] : lines[i][0]);
        if (!ends.has(k)) ends.set(k, []);
        ends.get(k).push([i, at]);
      }
    }
    for (const list of ends.values()) {
      if (list.length !== 2 || list[0][0] === list[1][0]) continue; // a junction, or a closed loop
      const [[i, ai], [j, aj]] = list;
      const a = ai ? lines[i] : lines[i].slice().reverse(); // a ends at the shared point
      const b = aj ? lines[j].slice().reverse() : lines[j]; // b starts at it
      lines[i] = a.concat(b.slice(1));
      lines.splice(j, 1);
      joined = true;
      break;
    }
  }
  return lines;
}

/** Douglas-Peucker in metres. Keeps both ends. */
export function simplify(line, tol = 2) {
  if (line.length < 3) return line.slice();
  const keep = new Uint8Array(line.length);
  keep[0] = keep[line.length - 1] = 1;
  const stack = [[0, line.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    const ax = line[s][0] * M_LON, ay = line[s][1] * M_LAT;
    const bx = line[e][0] * M_LON, by = line[e][1] * M_LAT;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let worst = -1, at = -1;
    for (let i = s + 1; i < e; i++) {
      const px = line[i][0] * M_LON - ax, py = line[i][1] * M_LAT - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > worst) (worst = d), (at = i);
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push([s, at], [at, e]);
    }
  }
  return line.filter((_, i) => keep[i]);
}

/** Running distance (m) at each point of a line. */
export function distances(line) {
  const out = new Float64Array(line.length);
  for (let i = 1; i < line.length; i++) out[i] = out[i - 1] + metres(line[i - 1], line[i]);
  return out;
}

/**
 * Depth below the ground (m, positive down) to draw each point at.
 *   dist     running distances along the line (distances())
 *   target   wanted depth at each point (e.g. deeper under the river)
 *   portals  [start, end]: true where the line comes out into the open, so
 *            the depth runs up to 0 there at no more than `grade` m per m
 *   smooth   half-width (m) of the moving average that softens steps in target
 * Display only: the real depths are mostly not published.
 */
export function depthProfile(dist, target, { portals = [false, false], grade = 0.05, smooth = 150 } = {}) {
  const n = dist.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    // distance-weighted average of target over [d - smooth, d + smooth] (triangle weights)
    let sum = 0, wsum = 0;
    for (let j = 0; j < n; j++) {
      const w = smooth > 0 ? 1 - Math.abs(dist[j] - dist[i]) / smooth : dist[j] === dist[i] ? 1 : 0;
      if (w > 0) (sum += w * target[j]), (wsum += w);
    }
    let d = wsum ? sum / wsum : target[i];
    if (portals[0]) d = Math.min(d, dist[i] * grade);
    if (portals[1]) d = Math.min(d, (dist[n - 1] - dist[i]) * grade);
    out[i] = Math.max(0, d);
  }
  return out;
}

/**
 * Closest point to `p` on any of `lines` (each an array of [lon, lat, ...]).
 * Returns { line, seg, t, dist } (dist in m) or null if there are no lines.
 * Point i's extra values can then be interpolated with lerpAt().
 */
export function nearest(lines, p) {
  let best = null;
  const px = p[0] * M_LON, py = p[1] * M_LAT;
  lines.forEach((line, li) => {
    for (let i = 0; i + 1 < line.length; i++) {
      const ax = line[i][0] * M_LON, ay = line[i][1] * M_LAT;
      const dx = line[i + 1][0] * M_LON - ax, dy = line[i + 1][1] * M_LAT - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      const d = Math.hypot(px - ax - t * dx, py - ay - t * dy);
      if (!best || d < best.dist) best = { line: li, seg: i, t, dist: d };
    }
  });
  return best;
}

/** Value `values[seg] .. values[seg + 1]` at fraction t. */
export const lerpAt = (values, { seg, t }) => values[seg] + (values[Math.min(seg + 1, values.length - 1)] - values[seg]) * t;

/** Add points so no step along the line is longer than `step` m (keeps the originals). */
export function densify(line, step = 25) {
  const out = [line[0]];
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const n = Math.ceil(metres(a, b) / step);
    for (let k = 1; k < n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
    out.push(b);
  }
  return out;
}
