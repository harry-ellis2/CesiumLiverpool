// Geometry on the decoded buildings (see format.js): which building is at a
// point, a grid index to find it quickly, and outline simplification for the
// build script. Pure; local east/north metres throughout.

/** Is (x, y) inside building b (all its rings, even-odd)? */
export function inside(d, b, x, y) {
  const { xy, vertStart, ringStart } = d;
  let c = false;
  for (let r = ringStart[b]; r < ringStart[b + 1]; r++) {
    const s = vertStart[r], e = vertStart[r + 1];
    for (let i = s, j = e - 1; i < e; j = i++) {
      const xi = xy[i * 2], yi = xy[i * 2 + 1], xj = xy[j * 2], yj = xy[j * 2 + 1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
  }
  return c;
}

/** Distance (m) from (x, y) to the nearest edge of building b. */
export function edgeDistance(d, b, x, y) {
  const { xy, vertStart, ringStart } = d;
  let best = Infinity;
  for (let r = ringStart[b]; r < ringStart[b + 1]; r++) {
    const s = vertStart[r], e = vertStart[r + 1];
    for (let i = s, j = e - 1; i < e; j = i++) {
      const ax = xy[j * 2], ay = xy[j * 2 + 1], bx = xy[i * 2], by = xy[i * 2 + 1];
      const dx = bx - ax, dy = by - ay;
      const L = dx * dx + dy * dy;
      const t = L ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx - x, ay + t * dy - y));
    }
  }
  return best;
}

/** Area (m²) inside building b's first (outer) ring; only used to rank nested outlines. */
export function area(d, b) {
  const { xy, vertStart, ringStart } = d;
  const s = vertStart[ringStart[b]], e = vertStart[ringStart[b] + 1];
  let a = 0;
  for (let i = s, j = e - 1; i < e; j = i++) a += xy[j * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[j * 2 + 1];
  return Math.abs(a) / 2;
}

/**
 * Bucket every building by the grid cells its bounding box touches, so a
 * click only tests a handful. Returns { at(x, y, slack) -> b | -1 }.
 * `slack` (m) also accepts a click just outside an outline (the 3D mesh walls
 * rarely sit exactly on the mapped line); a hit inside always wins.
 */
export function createIndex(d, cell = 50) {
  const N = d.count, box = d.box;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let b = 0; b < N; b++) {
    x0 = Math.min(x0, box[b * 4]);
    y0 = Math.min(y0, box[b * 4 + 1]);
    x1 = Math.max(x1, box[b * 4 + 2]);
    y1 = Math.max(y1, box[b * 4 + 3]);
  }
  if (!N) x0 = y0 = x1 = y1 = 0;
  const nx = Math.max(1, Math.ceil((x1 - x0) / cell) + 1), ny = Math.max(1, Math.ceil((y1 - y0) / cell) + 1);
  const span = (b) => [
    Math.floor((box[b * 4] - x0) / cell),
    Math.floor((box[b * 4 + 1] - y0) / cell),
    Math.floor((box[b * 4 + 2] - x0) / cell),
    Math.floor((box[b * 4 + 3] - y0) / cell),
  ];
  const start = new Uint32Array(nx * ny + 1);
  for (let b = 0; b < N; b++) {
    const [i0, j0, i1, j1] = span(b);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) start[j * nx + i + 1]++;
  }
  for (let k = 0; k < nx * ny; k++) start[k + 1] += start[k];
  const fill = start.slice(0, nx * ny);
  const items = new Uint32Array(start[nx * ny]);
  for (let b = 0; b < N; b++) {
    const [i0, j0, i1, j1] = span(b);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) items[fill[j * nx + i]++] = b;
  }
  const cellsNear = (x, y, r) => {
    const out = [];
    const i0 = Math.max(0, Math.floor((x - r - x0) / cell)), i1 = Math.min(nx - 1, Math.floor((x + r - x0) / cell));
    const j0 = Math.max(0, Math.floor((y - r - y0) / cell)), j1 = Math.min(ny - 1, Math.floor((y + r - y0) / cell));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) out.push(j * nx + i);
    return out;
  };
  return {
    at(x, y, slack = 0) {
      let best = -1, bestD = slack, bestArea = Infinity;
      const seen = new Set();
      for (const k of cellsNear(x, y, slack)) {
        for (let p = start[k]; p < start[k + 1]; p++) {
          const b = items[p];
          if (seen.has(b)) continue;
          seen.add(b);
          if (x < box[b * 4] - slack || x > box[b * 4 + 2] + slack || y < box[b * 4 + 1] - slack || y > box[b * 4 + 3] + slack) continue;
          if (inside(d, b, x, y)) {
            // nested outlines (a tower mapped inside its podium): the smaller one
            const a = area(d, b);
            if (bestD > 0 || a < bestArea) {
              best = b;
              bestD = 0;
              bestArea = a;
            }
          } else if (bestD > 0) {
            const e = edgeDistance(d, b, x, y);
            if (e <= bestD) {
              best = b;
              bestD = e;
            }
          }
        }
      }
      return best;
    },
  };
}

/** Douglas-Peucker on an open ring of [x, y] (metres); keeps at least 3 points. */
export function simplifyRing(ring, tol) {
  const n = ring.length;
  if (n <= 4 || !(tol > 0)) return ring;
  // split the ring at its first point and the point farthest from it
  let far = 1, fd = -1;
  for (let i = 1; i < n; i++) {
    const dd = (ring[i][0] - ring[0][0]) ** 2 + (ring[i][1] - ring[0][1]) ** 2;
    if (dd > fd) {
      fd = dd;
      far = i;
    }
  }
  const keep = new Uint8Array(n);
  keep[0] = keep[far] = 1;
  const stack = [[0, far], [far, n]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const A = ring[a], B = ring[b % n];
    const dx = B[0] - A[0], dy = B[1] - A[1];
    const L = Math.hypot(dx, dy) || 1e-9;
    let worst = -1, wd = tol;
    for (let i = a + 1; i < b; i++) {
      const dist = Math.abs((ring[i][0] - A[0]) * dy - (ring[i][1] - A[1]) * dx) / L;
      if (dist > wd) {
        wd = dist;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  const out = ring.filter((_, i) => keep[i]);
  return out.length >= 3 ? out : ring;
}
