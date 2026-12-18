// The wind field for windflow.js: pure maths, no Cesium and no DOM, so the
// worker, Node tests and the page can all use it.
//
// The model is deliberately simple. It is meant to show the idea of wind
// bending round buildings, not to predict it:
//   1. One horizontal layer at a chosen height above the ground. Buildings that
//      reach above it are solid; lower ones and trees are left out.
//   2. Potential flow round the solid cells: a velocity potential phi with
//      laplacian(phi) = 0 in the air, no flow through building walls, and the
//      free wind (u, v) on the edges. Solved by over-relaxation (SOR).
//   3. A wake: air just downwind of a building is slowed, recovering over a
//      few building heights. Potential flow alone has no wake at all.
// Real wind gusts, swirls and separates; none of that is here.
//
// Grid layout: cell (i, j) has its centre at (x0 + i * cell, y0 + j * cell),
// in metres east / north. Arrays are row-major: k = j * nx + i.

import { KIND } from '../../core/terrain.js';

const RAD = Math.PI / 180;

/** Wind blowing FROM `fromDeg` (meteorological) at `speedKmh` -> { u: east, v: north } in m/s. */
export function windVector(speedKmh, fromDeg) {
  const s = (speedKmh || 0) / 3.6;
  const a = (fromDeg || 0) * RAD;
  return { u: -s * Math.sin(a), v: -s * Math.cos(a) };
}

/**
 * Wind at height z (m) relative to the 10 m wind that forecasts give, from the
 * log wind profile with roughness length z0 (about 1 m over a city).
 */
export function profileFactor(z, z0 = 1, zRef = 10) {
  return Math.log(Math.max(z, z0 * 1.5) / z0) / Math.log(zRef / z0);
}

/**
 * Sample the city surface model onto a coarser grid for one layer.
 * terrain: the object from createTerrain() (or anything with groundXY, aboveXY, kindXY, cell).
 * Returns { nx, ny, x0, y0, cell, solid: Uint8Array, height: Float32Array (building height above
 * ground, m), z: Float32Array (ellipsoid height of the layer, NaN outside the model) }.
 */
export function layerGrid(terrain, { cx, cy, size, cell, layer }) {
  const nx = Math.max(3, Math.round(size / cell));
  const ny = nx;
  const x0 = cx - ((nx - 1) * cell) / 2;
  const y0 = cy - ((ny - 1) * cell) / 2;
  const solid = new Uint8Array(nx * ny);
  const height = new Float32Array(nx * ny);
  const z = new Float32Array(nx * ny);
  const sub = Math.max(1, Math.round(cell / (terrain.cell || 5))); // model cells across one grid cell
  const step = cell / sub;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      const x = x0 + i * cell, y = y0 + j * cell;
      z[k] = terrain.groundXY(x, y) + layer;
      // The tallest building part inside the cell, so thin towers aren't lost.
      let top = 0;
      for (let b = 0; b < sub; b++) {
        for (let a = 0; a < sub; a++) {
          const sx = x - cell / 2 + (a + 0.5) * step, sy = y - cell / 2 + (b + 0.5) * step;
          if (terrain.kindXY(sx, sy) !== KIND.BUILDING) continue;
          const h = terrain.aboveXY(sx, sy);
          if (h > top) top = h;
        }
      }
      height[k] = top;
      solid[k] = top > layer ? 1 : 0;
    }
  }
  return { nx, ny, x0, y0, cell, solid, height, z };
}

/**
 * Potential flow round the solid cells. Returns { u, v } (Float32Array, m/s);
 * solid cells get 0. The edges hold the free wind, so keep solids off them
 * where it matters.
 */
export function solveFlow({ nx, ny, cell, solid: walls }, u0, v0, { iterations = 300, omega = 1.85, levels = true } = {}) {
  // Courtyards walled in on every side have no flow through them in this
  // model: treat them as still air, part of the block.
  const solid = sealPockets(nx, ny, walls);
  const phi = potential(nx, ny, cell, solid, u0, v0, iterations, omega, levels);
  const n = nx * ny;
  const u = new Float32Array(n), v = new Float32Array(n);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (solid[k]) continue;
      u[k] = diff(phi, solid, k, i, nx, 1) / cell;
      v[k] = diff(phi, solid, k, j, ny, nx) / cell;
    }
  }
  return { u, v };
}

/**
 * The potential on the grid. Plain relaxation fixes small detail quickly but
 * the broad shape round a big block of buildings very slowly, so the grid is
 * first solved at half resolution (recursively), and that answer is the
 * starting point here.
 */
function potential(nx, ny, cell, solid, u0, v0, iterations, omega, levels) {
  const n = nx * ny;
  const phi = new Float64Array(n);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) phi[j * nx + i] = (u0 * i + v0 * j) * cell;
  if (levels && nx >= 40 && ny >= 40) {
    // Coarse cell (I, J) covers fine cells 2I..2I+1; solid if most of it is.
    const cx = Math.ceil(nx / 2), cy = Math.ceil(ny / 2);
    const cs = new Uint8Array(cx * cy);
    for (let J = 0; J < cy; J++) {
      for (let I = 0; I < cx; I++) {
        let s = 0, c = 0;
        for (let b = 0; b < 2; b++) for (let a = 0; a < 2; a++) {
          const i = 2 * I + a, j = 2 * J + b;
          if (i < nx && j < ny) (s += solid[j * nx + i]), c++;
        }
        cs[J * cx + I] = s * 2 > c ? 1 : 0;
      }
    }
    const coarse = potential(cx, cy, cell * 2, cs, u0, v0, iterations, omega, levels);
    // Coarse centres sit at fine (2I + 0.5): take the coarse value's offset from
    // the free potential, which interpolates smoothly, and add it back.
    for (let j = 1; j < ny - 1; j++) {
      for (let i = 1; i < nx - 1; i++) {
        const I = Math.min(cx - 1, i >> 1), J = Math.min(cy - 1, j >> 1);
        const K = J * cx + I;
        if (cs[K]) continue;
        const free = (u0 * I + v0 * J) * cell * 2 + (u0 * (i - 2 * I) + v0 * (j - 2 * J)) * cell;
        phi[j * nx + i] = coarse[K] - (u0 * I + v0 * J) * cell * 2 + free;
      }
    }
  }
  const air = (k) => !solid[k];
  for (let it = 0; it < iterations; it++) {
    for (let j = 1; j < ny - 1; j++) {
      for (let i = 1; i < nx - 1; i++) {
        const k = j * nx + i;
        if (solid[k]) continue;
        // No flow through a wall: a solid neighbour is simply left out of the average.
        let sum = 0, cnt = 0;
        if (air(k - 1)) (sum += phi[k - 1]), cnt++;
        if (air(k + 1)) (sum += phi[k + 1]), cnt++;
        if (air(k - nx)) (sum += phi[k - nx]), cnt++;
        if (air(k + nx)) (sum += phi[k + nx]), cnt++;
        if (cnt) phi[k] += omega * (sum / cnt - phi[k]);
      }
    }
  }
  return phi;
}

/** A copy of `solid` with every air cell that can't be reached from the grid's edge also set. */
export function sealPockets(nx, ny, solid) {
  const out = Uint8Array.from(solid, (v) => (v ? 1 : 0));
  const seen = new Uint8Array(nx * ny);
  const stack = [];
  const push = (k) => {
    if (!out[k] && !seen[k]) (seen[k] = 1), stack.push(k);
  };
  for (let i = 0; i < nx; i++) push(i), push((ny - 1) * nx + i);
  for (let j = 0; j < ny; j++) push(j * nx), push(j * nx + nx - 1);
  while (stack.length) {
    const k = stack.pop();
    const i = k % nx;
    if (i > 0) push(k - 1);
    if (i < nx - 1) push(k + 1);
    if (k >= nx) push(k - nx);
    if (k < nx * (ny - 1)) push(k + nx);
  }
  for (let k = 0; k < out.length; k++) if (!seen[k]) out[k] = 1;
  return out;
}

/** d(phi) per cell along one axis: central where both sides are air, one-sided at a wall, 0 between two walls. */
function diff(phi, solid, k, idx, len, stride) {
  const lo = idx > 0 && !solid[k - stride];
  const hi = idx < len - 1 && !solid[k + stride];
  if (lo && hi) return (phi[k + stride] - phi[k - stride]) / 2;
  if (hi) return phi[k + stride] - phi[k];
  if (lo) return phi[k] - phi[k - stride];
  return 0;
}

/**
 * Slow the air in the lee of buildings. For each air cell, look upwind for the
 * nearest solid cell; within `lengthPerHeight` times that building's height the
 * speed is cut, by `depth` right behind it and less further away.
 * Changes u and v in place.
 */
export function applyWake(grid, field, u0, v0, { lengthPerHeight = 4, depth = 0.7, maxLength = 400 } = {}) {
  const { nx, ny, cell, solid, height } = grid;
  const s = Math.hypot(u0, v0);
  if (!(s > 0)) return field;
  const dx = -u0 / s, dy = -v0 / s; // looking upwind
  const maxSteps = Math.ceil(maxLength / cell);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (solid[k]) continue;
      for (let st = 1; st <= maxSteps; st++) {
        const ii = Math.round(i + dx * st), jj = Math.round(j + dy * st);
        if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) break;
        const kk = jj * nx + ii;
        if (!solid[kk]) continue;
        const d = st * cell;
        const L = Math.min(maxLength, lengthPerHeight * height[kk]);
        if (d < L) {
          const f = 1 - depth * (1 - d / L);
          field.u[k] *= f;
          field.v[k] *= f;
        }
        break;
      }
    }
  }
  return field;
}

/** Everything above for one layer: { ...grid, u, v, u0, v0 }. */
export function buildField(terrain, opts) {
  const grid = layerGrid(terrain, opts);
  const { u: u0, v: v0 } = opts;
  const field = solveFlow(grid, u0, v0, { iterations: opts.iterations });
  applyWake(grid, field, u0, v0);
  // A few cells in one-cell gaps converge slowly and can come out far too
  // fast; nothing here should be more than three times the free wind.
  const cap = 3 * Math.hypot(u0, v0);
  for (let k = 0; k < field.u.length; k++) {
    const s = Math.hypot(field.u[k], field.v[k]);
    if (s > cap) (field.u[k] *= cap / s), (field.v[k] *= cap / s);
  }
  return { ...grid, ...field, u0, v0 };
}

/**
 * Bilinear sample of a grid array at local (x, y). Outside the grid: NaN.
 */
export function sampleArray(f, arr, x, y) {
  const gx = (x - f.x0) / f.cell, gy = (y - f.y0) / f.cell;
  if (!(gx >= 0 && gy >= 0 && gx <= f.nx - 1 && gy <= f.ny - 1)) return NaN;
  const i = Math.min(f.nx - 2, Math.floor(gx)), j = Math.min(f.ny - 2, Math.floor(gy));
  const a = gx - i, b = gy - j;
  const k = j * f.nx + i;
  return (arr[k] * (1 - a) + arr[k + 1] * a) * (1 - b) + (arr[k + f.nx] * (1 - a) + arr[k + f.nx + 1] * a) * b;
}

/** Velocity at (x, y) into out[0], out[1]; returns false outside the grid. */
export function sampleWind(f, x, y, out) {
  const u = sampleArray(f, f.u, x, y);
  if (Number.isNaN(u)) return false;
  out[0] = u;
  out[1] = sampleArray(f, f.v, x, y);
  return true;
}

const mid = [0, 0];
/**
 * Move a point through the field for dt seconds (midpoint / RK2), writing the
 * new position into p ([x, y]). Returns false if it left the grid.
 */
export function advect(f, p, dt) {
  if (!sampleWind(f, p[0], p[1], mid)) return false;
  const mx = p[0] + mid[0] * dt * 0.5, my = p[1] + mid[1] * dt * 0.5;
  if (!sampleWind(f, mx, my, mid)) return false;
  p[0] += mid[0] * dt;
  p[1] += mid[1] * dt;
  return true;
}

/** Is local (x, y) inside a solid cell? */
export function isSolidAt(f, x, y) {
  const i = Math.round((x - f.x0) / f.cell), j = Math.round((y - f.y0) / f.cell);
  if (i < 0 || j < 0 || i >= f.nx || j >= f.ny) return true;
  return f.solid[j * f.nx + i] === 1;
}
