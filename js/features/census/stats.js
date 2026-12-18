// Statistics and small geometry for the census feature: class breaks, medians,
// and how much of an area lies inside a drawn shape. Pure functions, tested in
// tests/census.test.mjs.

const finite = (values) => values.filter(Number.isFinite).sort((a, b) => a - b);

/** Linear-interpolated quantile of an ascending array (q in 0..1). */
export function quantile(sorted, q) {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  return sorted[lo] + ((sorted[lo + 1] ?? sorted[lo]) - sorted[lo]) * (i - lo);
}

export const median = (values) => quantile(finite(values), 0.5);

/**
 * Class breaks for a choropleth: an ascending array [min, b1, ..., max].
 * method: 'quantile' (same number of areas in each class), 'equal' (same width)
 * or 'natural' (Fisher-Jenks: classes as alike inside as possible). Tied values
 * can leave fewer classes than asked for, never empty ones. With natural breaks one
 * very high value can be a class of its own, and then the last two breaks are equal.
 */
export function breaks(values, method, k) {
  const v = finite(values);
  if (!v.length) return [];
  const min = v[0], max = v[v.length - 1];
  if (min === max) return [min, max];
  let inner;
  if (method === 'equal') inner = Array.from({ length: k - 1 }, (_, i) => min + ((max - min) * (i + 1)) / k);
  else if (method === 'natural') inner = jenks(v, k);
  else inner = Array.from({ length: k - 1 }, (_, i) => quantile(v, (i + 1) / k));
  return [min, ...[...new Set(inner)].filter((b) => b > min && (b < max || method === 'natural')), max];
}

/** Fisher-Jenks inner breaks: the lowest value of each class after the first. */
export function jenks(sorted, k) {
  // group equal values: they can never be in different classes
  const x = [], w = [];
  for (const v of sorted) {
    if (x[x.length - 1] === v) w[w.length - 1]++;
    else (x.push(v), w.push(1));
  }
  const n = x.length;
  if (n <= k) return x.slice(1);
  const W = new Float64Array(n + 1), S = new Float64Array(n + 1), Q = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    W[i + 1] = W[i] + w[i];
    S[i + 1] = S[i] + w[i] * x[i];
    Q[i + 1] = Q[i] + w[i] * x[i] * x[i];
  }
  /** Sum of squared deviations of x[a..b). */
  const ssd = (a, b) => Q[b] - Q[a] - (S[b] - S[a]) ** 2 / (W[b] - W[a]);
  let cost = Float64Array.from({ length: n + 1 }, (_, j) => (j ? ssd(0, j) : 0));
  const from = [];
  for (let c = 1; c < k; c++) {
    const next = new Float64Array(n + 1).fill(Infinity);
    const start = new Int32Array(n + 1);
    for (let j = c + 1; j <= n; j++) {
      for (let i = c; i < j; i++) {
        const t = cost[i] + ssd(i, j);
        if (t < next[j]) (next[j] = t), (start[j] = i);
      }
    }
    from.push(start);
    cost = next;
  }
  const out = [];
  let j = n;
  for (let c = k - 2; c >= 0; c--) {
    j = from[c][j];
    out.unshift(x[j]);
  }
  return out;
}

/** Class (0-based) of a value in breaks(): a value on a break belongs to the class above it. -1 for no data. */
export function classify(value, b) {
  if (!Number.isFinite(value) || b.length < 2) return -1;
  let c = 0;
  while (c < b.length - 2 && value >= b[c + 1]) c++;
  return c;
}

/** Whole-year age of the middle person, from a count for each single year of age (the ONS convention). */
export function medianFromSingleYears(counts) {
  const half = counts.reduce((a, b) => a + b, 0) / 2;
  if (!half) return NaN;
  let sum = 0;
  for (let i = 0; i < counts.length; i++) {
    sum += counts[i];
    if (sum >= half) return i;
  }
  return NaN;
}

/** TS007A bands as [from, to) in years. People aged 85 and over are spread over 15 years. */
export const AGE_BANDS = [...Array.from({ length: 17 }, (_, i) => [i * 5, i * 5 + 5]), [85, 100]];

/**
 * Median from banded counts, assuming people are spread evenly inside each band.
 * bands: [[from, to), ...]. An estimate, within about a year for the census bands.
 */
export function medianFromBands(counts, bands) {
  const half = counts.reduce((a, b) => a + b, 0) / 2;
  if (!half) return NaN;
  let sum = 0;
  for (let i = 0; i < counts.length; i++) {
    if (sum + counts[i] >= half) return bands[i][0] + ((half - sum) / counts[i]) * (bands[i][1] - bands[i][0]);
    sum += counts[i];
  }
  return NaN;
}

// ---- geometry: rings are [[x, y], ...], a polygon is [outer, ...holes], an area is a list of polygons ----

/** Sort boxes [x0, y0, x1, y1] into as few groups as is easy, with no two in a group closer than `gap`. Returns lists of indices. */
export function groupApart(boxes, gap = 0) {
  const groups = [];
  const clear = (a, b) => a[2] + gap < b[0] || b[2] + gap < a[0] || a[3] + gap < b[1] || b[3] + gap < a[1];
  boxes.forEach((box, i) => {
    const group = groups.find((g) => g.every((k) => clear(boxes[k], box)));
    if (group) group.push(i);
    else groups.push([i]);
  });
  return groups;
}

/** Bounding box [x0, y0, x1, y1] of a list of polygons. */
export function bbox(polys) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [outer] of polys) {
    for (const [x, y] of outer) {
      if (x < b[0]) b[0] = x;
      if (y < b[1]) b[1] = y;
      if (x > b[2]) b[2] = x;
      if (y > b[3]) b[3] = y;
    }
  }
  return b;
}

/** Is (x, y) inside? Even-odd over every ring, so holes just work. */
export function contains(polys, x, y) {
  let inside = false;
  for (const poly of polys) {
    for (const r of poly) {
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        if (r[i][1] > y !== r[j][1] > y && x < ((r[j][0] - r[i][0]) * (y - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]) inside = !inside;
      }
    }
  }
  return inside;
}

/** Sorted x where the horizontal line at y crosses the rings: pairs of inside intervals. */
function crossings(polys, y) {
  const xs = [];
  for (const poly of polys) {
    for (const r of poly) {
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        if (r[i][1] > y !== r[j][1] > y) xs.push(((r[j][0] - r[i][0]) * (y - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]);
      }
    }
  }
  return xs.sort((a, b) => a - b);
}

/**
 * Share (0..1) of `area` that lies inside `shape`, by measuring both along
 * `lines` horizontal lines. Handles holes and any concave shape; the error is
 * well under 1% of the area. Works in degrees too: both lengths scale alike.
 */
export function overlap(area, shape, lines = 160) {
  const a = bbox(area), s = bbox(shape);
  if (a[2] <= s[0] || s[2] <= a[0] || a[3] <= s[1] || s[3] <= a[1]) return 0;
  const step = (a[3] - a[1]) / lines;
  let all = 0, both = 0;
  for (let i = 0; i < lines; i++) {
    const y = a[1] + (i + 0.5) * step;
    const p = crossings(area, y), q = crossings(shape, y);
    for (let k = 0; k + 1 < p.length; k += 2) all += p[k + 1] - p[k];
    for (let k = 0, m = 0; k + 1 < p.length && m + 1 < q.length; ) {
      both += Math.max(0, Math.min(p[k + 1], q[m + 1]) - Math.max(p[k], q[m]));
      if (p[k + 1] < q[m + 1]) k += 2;
      else m += 2;
    }
  }
  return all ? Math.min(1, both / all) : 0;
}

/** A circle as a ring of lon/lat, `radius` metres around (lon, lat). */
export function circleRing(lon, lat, radius, n = 96) {
  const dLat = radius / 111320, dLon = dLat / Math.cos((lat * Math.PI) / 180);
  return Array.from({ length: n }, (_, i) => {
    const t = (i / n) * Math.PI * 2;
    return [lon + Math.cos(t) * dLon, lat + Math.sin(t) * dLat];
  });
}

/** Area-weighted centre of the largest polygon, nudged inside it if the shape is concave. */
export function labelPoint(polys) {
  let best = null, bestA = -1;
  for (const [r] of polys) {
    let a = 0, cx = 0, cy = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const c = r[j][0] * r[i][1] - r[i][0] * r[j][1];
      a += c;
      cx += (r[j][0] + r[i][0]) * c;
      cy += (r[j][1] + r[i][1]) * c;
    }
    if (Math.abs(a) > bestA) (bestA = Math.abs(a)), (best = { r, x: cx / (3 * a), y: cy / (3 * a) });
  }
  if (contains(polys, best.x, best.y)) return [best.x, best.y];
  const xs = crossings([[best.r]], best.y);
  let w = -1, x = best.x;
  for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > w) (w = xs[i + 1] - xs[i]), (x = (xs[i] + xs[i + 1]) / 2);
  return [x, best.y];
}
