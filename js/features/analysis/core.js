// Visibility, horizon and sunlight on the 5 m surface model. Pure maths: no
// Cesium and no DOM, so it runs in the worker and in Node (tests/analysis.test.mjs).
//
// The model of the city
//   Buildings, trees and anything else that stands up are solid boxes one cell
//   (5 m) square, flat on top, so the edge of a roof hides exactly what geometry
//   says it hides. Open ground is a surface sampled in the middle of each cell
//   crossed; treating it as boxes too would turn every slope into steps that
//   hide the slope behind them.
//
// The shape of the Earth
//   Heights are ellipsoid heights on a local east/north grid. Over a distance d
//   the ground falls away by d^2 / 2R, and air bends light down again by about
//   K = 0.13 of that (the usual surveying value). Along a sight line of length d
//   that lifts whatever stands at s by C * s * (d - s), with C = (1 - K) / 2R:
//   15 cm in the middle of 3 km, 1.7 m in the middle of 10 km.
//
// Long jobs are generators that yield their progress (0..1), so the worker can
// pause between rows to report it and to notice a cancel. finish(gen) just runs one.

import { KIND, decodeAbove } from '../../core/terrain.js';

export const EARTH_R = 6.384e6; // m, mean radius of curvature at Liverpool
export const REFRACTION_K = 0.13;
export const CURV = (1 - REFRACTION_K) / (2 * EARTH_R);

/** Grid classes: KIND plus canopy that is being ignored (its height is then the ground's). */
export const CLASS = { ...KIND, BARE_CANOPY: 4 };
/** Building or canopy: a box rather than a slope. */
export const isSolid = (c) => c === 1 || c === 2;

const DEG = Math.PI / 180;

/** Run a generator job to its end and return its result. */
export function finish(gen) {
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
  }
}

/**
 * Surface heights of the whole model as one array (row 0 = south):
 * { x0, y0, cell, nx, ny, h, cls }. h is -Infinity where there is no data, so
 * it never blocks anything. trees: false takes canopy down to the ground.
 */
export function bakeGrid(t, { trees = true } = {}) {
  const { meta, ground, above, kind } = t.buffers();
  const G = meta.ground, { nx, ny, cell } = meta.above;
  const h = new Float32Array(nx * ny), cls = new Uint8Array(nx * ny);
  const split = (i, n) => {
    const g = ((i + 0.5) * cell) / G.cell - 0.5;
    const k = Math.max(0, Math.min(n - 2, Math.floor(g)));
    return [k, Math.max(0, Math.min(1, g - k))];
  };
  // Column weights into the 25 m ground grid are the same in every row.
  const ci = new Int32Array(nx), cu = new Float32Array(nx);
  for (let i = 0; i < nx; i++) [ci[i], cu[i]] = split(i, G.nx);
  const rise = Float32Array.from({ length: 256 }, (_, v) => decodeAbove(v));
  for (let j = 0; j < ny; j++) {
    const [gj, v] = split(j, G.ny);
    const a = gj * G.nx, b = a + G.nx;
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (above[k] === 255) {
        h[k] = -Infinity;
        cls[k] = CLASS.NONE;
        continue;
      }
      const g = ci[i], u = cu[i];
      const z = (ground[a + g] * (1 - u) + ground[a + g + 1] * u) * (1 - v) + (ground[b + g] * (1 - u) + ground[b + g + 1] * u) * v;
      const bare = !trees && kind[k] === KIND.CANOPY;
      h[k] = bare ? z : z + rise[above[k]];
      cls[k] = bare ? CLASS.BARE_CANOPY : kind[k];
    }
  }
  return { x0: meta.x0, y0: meta.y0, cell, nx, ny, h, cls };
}

/** Index of the cell holding (x, y), or -1. */
export function cellAt(grid, x, y) {
  const i = Math.floor((x - grid.x0) / grid.cell), j = Math.floor((y - grid.y0) / grid.cell);
  return i < 0 || j < 0 || i >= grid.nx || j >= grid.ny ? -1 : j * grid.nx + i;
}

/** A copy of the cells within `reach` metres (a square) of (x, y), so a job can change heights safely. */
export function crop(grid, x, y, reach) {
  const i0 = Math.max(0, Math.floor((x - reach - grid.x0) / grid.cell)), i1 = Math.min(grid.nx - 1, Math.floor((x + reach - grid.x0) / grid.cell));
  const j0 = Math.max(0, Math.floor((y - reach - grid.y0) / grid.cell)), j1 = Math.min(grid.ny - 1, Math.floor((y + reach - grid.y0) / grid.cell));
  const nx = Math.max(0, i1 - i0 + 1), ny = Math.max(0, j1 - j0 + 1);
  const h = new Float32Array(nx * ny), cls = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    const s = (j0 + j) * grid.nx + i0;
    h.set(grid.h.subarray(s, s + nx), j * nx);
    cls.set(grid.cls.subarray(s, s + nx), j * nx);
  }
  return { x0: grid.x0 + i0 * grid.cell, y0: grid.y0 + j0 * grid.cell, cell: grid.cell, nx, ny, h, cls, i0, j0 };
}

// ---- points ----

/**
 * Turn a click into a point on the model. `clicked` is the height that was
 * clicked (ellipsoid metres), which tells a pavement from the roof above the
 * same 5 m cell. role 'eye': someone standing there (on the roof, or on the
 * ground, under any trees). role 'target': the thing itself (the top of the
 * roof or tree, or the spot clicked on a wall).
 * Returns { x, y, z, ground, on: 'ground' | 'roof' | 'wall' | 'top', kind } or null outside the model.
 */
export function resolvePoint(t, x, y, { clicked = NaN, role = 'eye', trees = true } = {}) {
  let kind = t.kindXY(x, y);
  if (kind === KIND.NONE) return null;
  const c = t.cell;
  const centre = (cx, cy) => [t.bounds.x0 + (Math.floor((cx - t.bounds.x0) / c) + 0.5) * c, t.bounds.y0 + (Math.floor((cy - t.bounds.y0) / c) + 0.5) * c];
  let g = t.groundXY(x, y);
  const low = clicked < g + 3;

  if (kind === KIND.BUILDING && low && t.aboveXY(x, y) > 4) {
    // Clicked at street level right against a building: step out of its cell.
    let best = null;
    for (let dy = -15; dy <= 15; dy += c) {
      for (let dx = -15; dx <= 15; dx += c) {
        const k = t.kindXY(x + dx, y + dy);
        if (k !== KIND.OPEN && k !== KIND.WATER) continue;
        const [px, py] = centre(x + dx, y + dy);
        const d = Math.hypot(px - x, py - y);
        if (!best || d < best.d) best = { d, px, py, k };
      }
    }
    if (best) [x, y, kind, g] = [best.px, best.py, best.k, t.groundXY(best.px, best.py)];
  }

  if (kind === KIND.BUILDING || (kind === KIND.CANOPY && trees && role === 'target' && !low)) {
    let top = t.surfaceXY(x, y);
    if (role === 'target' && clicked < top - 3) return { x, y, z: clicked, ground: g, on: 'wall', kind };
    if (role === 'target') {
      // A tower's top is rarely right under the pointer: take the highest part within 10 m.
      const [x0, y0, z0] = [x, y, top];
      for (let dy = -10; dy <= 10; dy += c) {
        for (let dx = -10; dx <= 10; dx += c) {
          if (Math.hypot(dx, dy) > 10 || t.kindXY(x0 + dx, y0 + dy) !== kind) continue;
          const [px, py] = centre(x0 + dx, y0 + dy);
          const s = t.surfaceXY(px, py);
          if (s > z0 + 2 && s > top) [x, y, top] = [px, py, s];
        }
      }
    }
    return { x, y, z: top, ground: t.groundXY(x, y), on: kind === KIND.BUILDING ? 'roof' : 'top', kind };
  }
  if (kind === KIND.OPEN) {
    // The middle value of the open cells around, so a parked van isn't a hill.
    const hs = [];
    for (let dy = -c; dy <= c; dy += c) for (let dx = -c; dx <= c; dx += c) if (t.kindXY(x + dx, y + dy) === KIND.OPEN) hs.push(t.aboveXY(x + dx, y + dy));
    hs.sort((a, b) => a - b);
    return { x, y, z: g + hs[hs.length >> 1], ground: g, on: 'ground', kind };
  }
  return { x, y, z: g, ground: g, on: 'ground', kind };
}

/**
 * The cells that are part of the target itself and so can't hide it. "Can you
 * see the tower?" means any of its top, not the middle of its flat roof, which
 * nobody below could see past the parapet. For a roof or tree: the joined-up
 * cells within 40 m that reach to within 10 m of p.z (the top). For a spot on a
 * wall: the cells within 7.5 m.
 */
export function ownCells(grid, p) {
  const k0 = cellAt(grid, p.x, p.y);
  const out = new Set();
  if (k0 < 0 || p.on === 'ground') return out;
  const { nx, ny, cell } = grid;
  const i0 = k0 % nx, j0 = (k0 - i0) / nx;
  if (p.on === 'wall') {
    const n = Math.ceil(7.5 / cell);
    for (let j = Math.max(0, j0 - n); j <= Math.min(ny - 1, j0 + n); j++) {
      for (let i = Math.max(0, i0 - n); i <= Math.min(nx - 1, i0 + n); i++) {
        if (Math.hypot(i - i0, j - j0) * cell <= 7.5 && isSolid(grid.cls[j * nx + i])) out.add(j * nx + i);
      }
    }
    return out;
  }
  const stack = [k0];
  out.add(k0);
  while (stack.length) {
    const k = stack.pop(), i = k % nx, j = (k - i) / nx;
    for (const [a, b] of [[i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]]) {
      const q = b * nx + a;
      if (a < 0 || b < 0 || a >= nx || b >= ny || out.has(q) || Math.hypot(a - i0, b - j0) * cell > 40) continue;
      if (isSolid(grid.cls[q]) && grid.h[q] >= p.z - 10) {
        out.add(q);
        stack.push(q);
      }
    }
  }
  return out;
}

// ---- rays ----

/**
 * Visit the cells a ray crosses after the one it starts in, in order:
 * cb(index, sEnter, sExit) with distances in metres; return true to stop.
 * (dx, dy) is a unit vector.
 */
export function walk(grid, x, y, dx, dy, length, cb) {
  const { nx, ny, cell } = grid;
  const gx = (x - grid.x0) / cell, gy = (y - grid.y0) / cell;
  let i = Math.floor(gx), j = Math.floor(gy);
  const si = dx > 0 ? 1 : -1, sj = dy > 0 ? 1 : -1;
  const tx = dx ? cell / Math.abs(dx) : Infinity, ty = dy ? cell / Math.abs(dy) : Infinity;
  let mx = dx ? (dx > 0 ? i + 1 - gx : gx - i) * tx : Infinity;
  let my = dy ? (dy > 0 ? j + 1 - gy : gy - j) * ty : Infinity;
  for (;;) {
    const s0 = Math.min(mx, my);
    if (s0 >= length) return;
    if (mx < my) {
      i += si;
      mx += tx;
    } else {
      j += sj;
      my += ty;
    }
    if (i < 0 || j < 0 || i >= nx || j >= ny) return;
    if (cb(j * nx + i, s0, Math.min(length, mx, my))) return;
  }
}

/**
 * How high the skyline stands from a point: the steepest look-up (degrees) to
 * anything in direction `az` (degrees clockwise from grid north), and how far
 * away it is. { angle: 0, distance: NaN, cell: -1 } where the model has nothing.
 */
export function horizonAt(grid, x, y, z, az, maxDistance = 25000) {
  const dx = Math.sin(az * DEG), dy = Math.cos(az * DEG);
  let best = -Infinity, at = NaN, cell = -1;
  walk(grid, x, y, dx, dy, maxDistance, (k, s0, s1) => {
    const up = grid.h[k] - z;
    if (up === -Infinity) return;
    let s = (s0 + s1) / 2;
    if (isSolid(grid.cls[k])) s = up > 0 ? s0 : s1; // near edge of a roof above, far edge of one below
    s = Math.max(s, 0.5);
    const m = up / s - CURV * s;
    if (m > best) {
      best = m;
      at = s;
      cell = k;
    }
  });
  return cell < 0 ? { angle: 0, distance: NaN, cell } : { angle: Math.atan(best) / DEG, distance: at, cell };
}

/**
 * Line of sight from eye A to target B ({ x, y, z }, z = actual height).
 * `own`: cells of the target itself (ownCells). Result:
 *   clear        nothing in the way
 *   distance     metres along the ground
 *   blocks       [{ from, to, over, cls }] each thing in the way: where, and how far it pokes above the line
 *   raiseEye     how much higher the eye would have to be to see the target (0 if clear)
 *   raiseTarget  ... or the target, seen from where the eye is now
 *   samples      [{ s, s0, s1, h, cls }] the surface along the line
 *   outside      metres of the line with no data
 */
export function lineOfSight(grid, A, B, own = new Set()) {
  const d = Math.hypot(B.x - A.x, B.y - A.y);
  const end = cellAt(grid, B.x, B.y);
  const samples = [], blocks = [];
  let raiseEye = 0, raiseTarget = 0, outside = 0, open = null;
  const k0 = cellAt(grid, A.x, A.y);
  if (k0 >= 0) samples.push({ s: 0, s0: 0, s1: 0, h: grid.h[k0], cls: grid.cls[k0] });
  if (d > 0) {
    let last = 0;
    walk(grid, A.x, A.y, (B.x - A.x) / d, (B.y - A.y) / d, d, (k, s0, s1) => {
      last = s1;
      const h = grid.h[k], cls = grid.cls[k];
      samples.push({ s: (s0 + s1) / 2, s0, s1, h, cls });
      if (cls === CLASS.NONE) outside += s1 - s0;
      let over = -Infinity;
      if (k !== end && !own.has(k) && h !== -Infinity) {
        for (const s of isSolid(cls) ? [s0, s1] : [(s0 + s1) / 2]) {
          const e = h + CURV * s * (d - s) - (A.z + ((B.z - A.z) * s) / d);
          over = Math.max(over, e);
          if (e > 0) {
            raiseEye = Math.max(raiseEye, s < d ? (e * d) / (d - s) : Infinity);
            raiseTarget = Math.max(raiseTarget, s > 0 ? (e * d) / s : Infinity);
          }
        }
      }
      if (over > 0) {
        if (open && open.cls === cls) {
          open.to = s1;
          open.over = Math.max(open.over, over);
        } else blocks.push((open = { from: s0, to: s1, over, cls }));
      } else open = null;
    });
    if (end < 0) outside += Math.max(0, d - last); // the part beyond the edge of the grid
  }
  return { distance: d, clear: !blocks.length, blocks, raiseEye, raiseTarget, samples, outside };
}

/**
 * True if something stands above the straight line between two points. The
 * cells holding the two ends don't count. It walks from A to B and stops early
 * once the line has climbed above `high`, the highest thing there is; call it
 * with the lower end first.
 */
function blocked(grid, high, ax, ay, az, bx, by, bz) {
  const { nx, cell, h, cls } = grid;
  const gx = (ax - grid.x0) / cell, gy = (ay - grid.y0) / cell;
  const i = Math.floor(gx), j = Math.floor(gy);
  const ex = (bx - grid.x0) / cell - gx, ey = (by - grid.y0) / cell - gy; // cells
  const d = Math.hypot(ex, ey) * cell;
  const m = (bz - az) / d - CURV * d; // slope to B, earth curvature and refraction included
  const si = ex > 0 ? 1 : -1, sj = ey > 0 ? 1 : -1;
  const tx = ex ? d / Math.abs(ex) : Infinity, ty = ey ? d / Math.abs(ey) : Infinity;
  let mx = ex ? (ex > 0 ? i + 1 - gx : gx - i) * tx : Infinity;
  let my = ey ? (ey > 0 ? j + 1 - gy : gy - j) * ty : Infinity;
  // Count the cells still to cross in each direction instead of testing for
  // B's cell, so that rounding in mx and my can't walk past it.
  let li = Math.abs(Math.floor(gx + ex) - i), lj = Math.abs(Math.floor(gy + ey) - j);
  let k = j * nx + i, s0;
  const kj = sj * nx;
  const top = high - az;
  while (li + lj > 1) {
    if (lj === 0 || (li > 0 && mx < my)) {
      s0 = mx;
      k += si;
      li--;
      mx += tx;
    } else {
      s0 = my;
      k += kj;
      lj--;
      my += ty;
    }
    if (m > 0 && m * s0 > top) return false;
    const s1 = mx < my ? mx : my;
    const c = cls[k];
    const s = c === 1 || c === 2 ? (m < 0 ? s1 : s0) : (s0 + s1) / 2;
    if (h[k] - az > (m + CURV * s) * s) return true;
  }
  return false;
}

const GROUPS = { 0: 'open', 1: 'building', 2: 'canopy', 3: 'water', 4: 'canopy' };

/**
 * Which cells within `radius` of P = { x, y, z } can be seen from it.
 * cellHeight: how far above open ground or water to look (1.6 = a person
 * standing there); roofs and tree tops are judged at their top. Sight lines work
 * both ways, so this also answers "from where can P be seen", with cellHeight =
 * the viewers' eye height.
 * own: cells (of `grid`) that belong to P and don't hide it.
 * Result: { x0, y0, cell, nx, ny, seen: 0 no data / 1 hidden / 2 seen, total, visible, by: { open: [visible, total], ... } }
 */
export function* viewshed(grid, P, { radius, cellHeight = 1.6, own }) {
  const g = crop(grid, P.x, P.y, radius);
  const { nx, ny, cell } = g;
  const mine = new Map(); // cell -> its real height
  for (const k of own || []) {
    const i = (k % grid.nx) - g.i0, j = Math.floor(k / grid.nx) - g.j0;
    if (i >= 0 && j >= 0 && i < nx && j < ny) mine.set(j * nx + i, grid.h[k]);
  }
  for (const k of mine.keys()) g.h[k] = -Infinity;
  let high = -Infinity;
  for (let k = 0; k < g.h.length; k++) if (g.h[k] > high) high = g.h[k];
  const seen = new Uint8Array(nx * ny);
  const by = { open: [0, 0], building: [0, 0], canopy: [0, 0], water: [0, 0] };
  let total = 0, visible = 0;
  for (let j = 0; j < ny; j++) {
    const dy = g.y0 + (j + 0.5) * cell - P.y;
    for (let i = 0; i < nx; i++) {
      const dx = g.x0 + (i + 0.5) * cell - P.x;
      if (dx * dx + dy * dy > radius * radius) continue;
      const k = j * nx + i, c = g.cls[k];
      if (c === CLASS.NONE) continue;
      const x = P.x + dx, y = P.y + dy, z = isSolid(c) ? g.h[k] : g.h[k] + cellHeight;
      const ok = mine.has(k) || !(z < P.z ? blocked(g, high, x, y, z, P.x, P.y, P.z) : blocked(g, high, P.x, P.y, P.z, x, y, z));
      seen[k] = ok ? 2 : 1;
      const b = by[GROUPS[c]];
      total++;
      b[1]++;
      if (ok) {
        visible++;
        b[0]++;
      }
    }
    yield (j + 1) / ny;
  }
  return { x0: g.x0, y0: g.y0, cell, nx, ny, seen, total, visible, by };
}

// ---- sunlight ----

/** Even-odd test against a ring of [x, y]. */
export function insideRing(ring, x, y) {
  let inside = false;
  for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
    const [xa, ya] = ring[a], [xb, yb] = ring[b];
    if (ya > y !== yb > y && x < xa + ((y - ya) / (yb - ya)) * (xb - xa)) inside = !inside;
  }
  return inside;
}

/**
 * The cells a sun ray crosses, as offsets from the cell it ends in, with how
 * far it has climbed by then. The same list serves every cell, which is what
 * makes whole areas quick.
 */
function sunRay(az, el, maxRise, cell, nx, ny) {
  const dx = Math.sin(az * DEG), dy = Math.cos(az * DEG), tan = Math.tan(el * DEG);
  const di = [], dj = [], edge = [], mid = [];
  const si = dx > 0 ? 1 : -1, sj = dy > 0 ? 1 : -1;
  const tx = Math.abs(dx) > 1e-12 ? cell / Math.abs(dx) : Infinity, ty = Math.abs(dy) > 1e-12 ? cell / Math.abs(dy) : Infinity;
  let mx = tx / 2, my = ty / 2, i = 0, j = 0;
  const rise = (s) => s * (tan + CURV * s);
  while (Math.abs(i) < nx && Math.abs(j) < ny) {
    const s0 = Math.min(mx, my);
    if (rise(s0) > maxRise) break;
    if (mx < my) {
      i += si;
      mx += tx;
    } else {
      j += sj;
      my += ty;
    }
    di.push(i);
    dj.push(j);
    edge.push(rise(s0));
    mid.push(rise((s0 + Math.min(mx, my)) / 2));
  }
  const n = di.length;
  // reach[r]: how many steps stay within r columns (or rows) of the start.
  const reach = (arr, size) => {
    const out = new Int32Array(size).fill(n);
    for (let k = 0, r = 0; k < n; k++) while (r < Math.abs(arr[k]) && r < size) out[r++] = k;
    return out;
  };
  return { n, off: Int32Array.from(di, (v, k) => dj[k] * nx + v), edge: Float32Array.from(edge), mid: Float32Array.from(mid), si, sj, reachI: reach(di, nx), reachJ: reach(dj, ny) };
}

/**
 * Hours of direct sun in every cell of an area: a circle { x, y, radius } or a
 * polygon { ring: [[x, y], ...] }, for the sun positions from daySlices() (with
 * azimuths already turned to grid north). Measured `lift` metres above the
 * ground or the roof. Off the edge of the model counts as clear sky.
 * Result: { x0, y0, cell, nx, ny, hours (NaN outside), by: { open: { cells, sum, two, hist }, ... } }
 * where `two` counts the cells with two hours or more and hist[n] those with n to n + 1 hours.
 */
export function* sunHours(grid, area, { suns, hours: slice, lift = 1 }) {
  const { cell, h, cls } = grid;
  let bx0, bx1, by0, by1, inside;
  if (area.ring) {
    const xs = area.ring.map((p) => p[0]), ys = area.ring.map((p) => p[1]);
    [bx0, bx1, by0, by1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    inside = (x, y) => insideRing(area.ring, x, y);
  } else {
    [bx0, bx1, by0, by1] = [area.x - area.radius, area.x + area.radius, area.y - area.radius, area.y + area.radius];
    inside = (x, y) => (x - area.x) ** 2 + (y - area.y) ** 2 <= area.radius ** 2;
  }
  const i0 = Math.max(0, Math.floor((bx0 - grid.x0) / cell)), i1 = Math.min(grid.nx - 1, Math.floor((bx1 - grid.x0) / cell));
  const j0 = Math.max(0, Math.floor((by0 - grid.y0) / cell)), j1 = Math.min(grid.ny - 1, Math.floor((by1 - grid.y0) / cell));
  const nx = Math.max(0, i1 - i0 + 1), ny = Math.max(0, j1 - j0 + 1);
  const hours = new Float32Array(nx * ny).fill(NaN);
  const cells = []; // i, j pairs
  let low = Infinity, high = -Infinity;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = (j0 + j) * grid.nx + i0 + i;
      if (cls[k] === CLASS.NONE || !inside(grid.x0 + (i0 + i + 0.5) * cell, grid.y0 + (j0 + j + 0.5) * cell)) continue;
      cells.push(i, j);
      hours[j * nx + i] = 0;
      low = Math.min(low, h[k]);
    }
  }
  for (let k = 0; k < h.length; k++) if (h[k] > high) high = h[k];
  yield 0;

  const up = cells.length ? suns.filter((s) => s.elevation > 0) : [];
  const CHUNK = 4000;
  for (let q = 0; q < up.length; q++) {
    const r = sunRay(up[q].azimuth, up[q].elevation, high - low - lift, cell, grid.nx, grid.ny);
    const { off, edge, mid } = r;
    for (let c = 0; c < cells.length; c += 2) {
      const gi = i0 + cells[c], gj = j0 + cells[c + 1];
      const k = gj * grid.nx + gi;
      const z = h[k] + lift, top = high - z;
      const n = Math.min(r.reachI[r.si > 0 ? grid.nx - 1 - gi : gi], r.reachJ[r.sj > 0 ? grid.ny - 1 - gj : gj]);
      let lit = true;
      for (let a = 0; a < n; a++) {
        const e = edge[a];
        if (e > top) break;
        const b = k + off[a], over = h[b] - z;
        if (over > e && (cls[b] === 1 || cls[b] === 2 || over > mid[a])) {
          lit = false;
          break;
        }
      }
      if (lit) hours[cells[c + 1] * nx + cells[c]] += slice;
      if (c % CHUNK === CHUNK - 2) yield (q + c / cells.length) / up.length;
    }
    yield (q + 1) / up.length;
  }

  const by = {};
  for (const g of ['open', 'building', 'canopy', 'water']) by[g] = { cells: 0, sum: 0, two: 0, hist: [] };
  for (let c = 0; c < cells.length; c += 2) {
    const v = hours[cells[c + 1] * nx + cells[c]];
    const b = by[GROUPS[cls[(j0 + cells[c + 1]) * grid.nx + i0 + cells[c]]]];
    b.cells++;
    b.sum += v;
    const n = Math.floor(v + 1e-6);
    b.hist[n] = (b.hist[n] || 0) + 1;
    if (v >= 2 - 1e-6) b.two++;
  }
  return { x0: grid.x0 + i0 * cell, y0: grid.y0 + j0 * cell, cell, nx, ny, hours, by };
}

/** Runs of samples where `lit` is true: [[t0, t1], ...], from { t, lit } in time order. */
export function litPeriods(samples) {
  const out = [];
  let start = null, prev = null;
  for (const p of samples) {
    const edge = prev === null ? p.t : (prev + p.t) / 2;
    if (p.lit && start === null) start = edge;
    if (!p.lit && start !== null) {
      out.push([start, edge]);
      start = null;
    }
    prev = p.t;
  }
  if (start !== null) out.push([start, prev]);
  return out;
}

// ---- elevation profile ----

/**
 * Ground and surface along a line of local points [[x, y], ...].
 * samples: [{ s, x, y, ground, surface, kind }] (NaN outside the model), at most `step` metres apart.
 */
export function profile(t, pts, { step = 2.5, maxSamples = 4000 } = {}) {
  let length = 0;
  for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  const gap = Math.max(step, length / maxSamples);
  const samples = [], corners = [0];
  let s = 0;
  const add = (at, x, y) => {
    const kind = t.kindXY(x, y);
    const ground = kind === KIND.NONE ? NaN : t.groundXY(x, y);
    samples.push({ s: at, x, y, ground, surface: ground + t.aboveXY(x, y), kind });
  };
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
    const d = Math.hypot(bx - ax, by - ay);
    if (!d) continue;
    const n = Math.ceil(d / gap);
    for (let k = samples.length ? 1 : 0; k <= n; k++) add(s + (d * k) / n, ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n);
    s += d;
    corners.push(s);
  }
  return { length, samples, corners, ...profileStats(samples, length) };
}

/**
 * Climb and descent ignore wobbles under 1 m, which are noise in the ground
 * model rather than hills. steepest: the steepest 50 m, as rise over run.
 */
export function profileStats(samples, length) {
  const WOBBLE = 1;
  let climb = 0, descent = 0, ref = null, outside = 0, high = null, low = null, tallest = null, steepest = 0, back = 0;
  for (let i = 0; i < samples.length; i++) {
    const p = samples[i];
    if (i && !(Number.isFinite(p.ground) && Number.isFinite(samples[i - 1].ground))) outside += p.s - samples[i - 1].s;
    if (!Number.isFinite(p.ground)) {
      ref = null; // don't count a climb across a gap
      back = i + 1;
      continue;
    }
    ref ??= p.ground;
    if (p.ground - ref >= WOBBLE) {
      climb += p.ground - ref;
      ref = p.ground;
    } else if (ref - p.ground >= WOBBLE) {
      descent += ref - p.ground;
      ref = p.ground;
    }
    if (!high || p.ground > high.ground) high = p;
    if (!low || p.ground < low.ground) low = p;
    if (!tallest || p.surface - p.ground > tallest.surface - tallest.ground) tallest = p;
    while (back < i && p.s - samples[back + 1].s >= 50) back++;
    const run = p.s - samples[back].s;
    if (run >= 50) {
      const g = (p.ground - samples[back].ground) / run;
      if (Math.abs(g) > Math.abs(steepest)) steepest = g;
    }
  }
  return { climb, descent, outside, high, low, tallest, steepest };
}

// ---- landmarks and bearings ----

/** Highest building cell within `radius` of a point: { x, y, z, above, on: 'roof' } or null. */
export function highestNear(t, x, y, radius) {
  let best = null;
  for (let dy = -radius; dy <= radius; dy += t.cell) {
    for (let dx = -radius; dx <= radius; dx += t.cell) {
      if (dx * dx + dy * dy > radius * radius || t.kindXY(x + dx, y + dy) !== KIND.BUILDING) continue;
      const z = t.surfaceXY(x + dx, y + dy);
      if (!best || z > best.z) best = { x: x + dx, y: y + dy, z, above: t.aboveXY(x + dx, y + dy), on: 'roof' };
    }
  }
  return best;
}

/** Direction of true north on the grid at a point (degrees): grid azimuth = true azimuth + this. */
export function gridNorth(frame, lon, lat) {
  const [x0, y0] = frame.toLocal(lon, lat), [x1, y1] = frame.toLocal(lon, lat + 0.001);
  return Math.atan2(x1 - x0, y1 - y0) / DEG;
}

const POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const compass = (deg) => POINTS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
