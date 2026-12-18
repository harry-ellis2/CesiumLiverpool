import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windVector, profileFactor, solveFlow, applyWake, layerGrid, sampleArray, advect, isSolidAt } from '../js/features/windflow/field.js';
import { KIND } from '../js/core/terrain.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);

test('windVector: meteorological "from" direction to east/north components', () => {
  const w = windVector(36, 270); // from the west -> blows east at 10 m/s
  near(w.u, 10);
  near(w.v, 0);
  const n = windVector(36, 0); // from the north -> blows south
  near(n.u, 0);
  near(n.v, -10);
  const sw = windVector(36, 225); // from the south-west -> towards the north-east
  near(sw.u, 10 / Math.SQRT2);
  near(sw.v, 10 / Math.SQRT2);
  near(windVector(0, 90).u, 0);
});

test('profileFactor: log wind profile is 1 at 10 m and grows with height', () => {
  near(profileFactor(10), 1);
  near(profileFactor(30), Math.log(30) / Math.log(10));
  near(profileFactor(100), 2);
  assert.ok(profileFactor(5) < 1);
});

function grid(nx, ny, cell, solids = []) {
  const solid = new Uint8Array(nx * ny);
  const height = new Float32Array(nx * ny);
  for (const [i0, j0, i1, j1, h] of solids) {
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) (solid[j * nx + i] = 1), (height[j * nx + i] = h);
  }
  return { nx, ny, x0: 0, y0: 0, cell, solid, height };
}

test('solveFlow: with no buildings the wind is the free wind everywhere', () => {
  const g = grid(20, 15, 10);
  const f = solveFlow(g, 3, -2, { iterations: 50 });
  for (let k = 0; k < g.nx * g.ny; k++) {
    near(f.u[k], 3, 1e-9);
    near(f.v[k], -2, 1e-9);
  }
});

test('solveFlow: air goes round a block, faster beside it and slower in front', () => {
  // 80 x 60 cells of 5 m, wind 5 m/s from the west; an 8 x 8 block in the middle.
  const nx = 80, ny = 60;
  const g = grid(nx, ny, 5, [[36, 26, 43, 33, 30]]);
  const f = solveFlow(g, 5, 0, { iterations: 2000 });
  const at = (i, j) => j * nx + i;
  // Nothing moves inside the block.
  assert.equal(f.u[at(40, 30)], 0);
  // Just in front of the west face: nearly stopped (stagnation).
  assert.ok(f.u[at(35, 30)] < 2.5, `front ${f.u[at(35, 30)]}`);
  // Beside the block, the air speeds up.
  assert.ok(f.u[at(40, 35)] > 5.5, `side ${f.u[at(40, 35)]}`);
  // And it turns outwards to get round: upwind corner flow points away from the block's middle.
  assert.ok(f.v[at(35, 34)] > 0 && f.v[at(35, 25)] < 0);
  // Mass is kept: the flow through a column across the block equals the flow far upstream (within 3%).
  const flux = (i) => {
    let s = 0;
    for (let j = 1; j < ny - 1; j++) s += f.u[at(i, j)];
    return s;
  };
  const ratio = flux(40) / flux(5);
  assert.ok(Math.abs(ratio - 1) < 0.03, `flux ratio ${ratio}`);
});

test('applyWake: slower right behind a building, recovering downwind', () => {
  const nx = 60, ny = 20;
  const g = grid(nx, ny, 5, [[10, 8, 11, 11, 20]]); // 20 m tall -> wake 80 m = 16 cells
  const f = { u: new Float32Array(nx * ny).fill(5), v: new Float32Array(nx * ny) };
  applyWake(g, f, 5, 0);
  const at = (i, j) => j * nx + i;
  // One cell behind (5 m of 80 m): 1 - 0.7 * (1 - 5/80) = 0.34375 of the speed.
  near(f.u[at(12, 9)], 5 * (1 - 0.7 * (1 - 5 / 80)), 1e-5);
  // Further back it has partly recovered, and beyond 80 m it's untouched.
  assert.ok(f.u[at(20, 9)] > f.u[at(12, 9)]);
  near(f.u[at(30, 9)], 5);
  // Upwind of the building and off to the side: untouched.
  near(f.u[at(5, 9)], 5);
  near(f.u[at(15, 2)], 5);
});

test('layerGrid: buildings taller than the layer are solid; the layer follows the ground', () => {
  const terrain = {
    cell: 5,
    groundXY: (x) => 50 + x / 100,
    kindXY: (x, y) => (x > 100 && x < 130 && y > -20 && y < 20 ? KIND.BUILDING : x < -150 ? KIND.CANOPY : KIND.OPEN),
    aboveXY: (x, y) => (x > 100 && x < 130 && y > -20 && y < 20 ? 25 : x < -150 ? 30 : 0),
  };
  const low = layerGrid(terrain, { cx: 0, cy: 0, size: 400, cell: 10, layer: 15 });
  const high = layerGrid(terrain, { cx: 0, cy: 0, size: 400, cell: 10, layer: 40 });
  assert.equal(low.nx, 40);
  const k = (g, x, y) => Math.round((y - g.y0) / g.cell) * g.nx + Math.round((x - g.x0) / g.cell);
  assert.equal(low.solid[k(low, 115, 0)], 1);
  assert.equal(high.solid[k(high, 115, 0)], 0); // the layer is above the roof
  assert.equal(low.solid[k(low, -180, 0)], 0); // trees are not solid
  near(low.height[k(low, 115, 0)], 25);
  near(low.z[k(low, 0, 0)], 50 + low.x0 / 100 + Math.round(-low.x0 / 10) * 0.1 + 15, 1e-3);
});

test('sampleArray: bilinear between cell centres', () => {
  const f = { nx: 2, ny: 2, x0: 0, y0: 0, cell: 10 };
  const arr = [0, 10, 20, 30];
  near(sampleArray(f, arr, 0, 0), 0);
  near(sampleArray(f, arr, 5, 0), 5);
  near(sampleArray(f, arr, 5, 5), 15);
  near(sampleArray(f, arr, 10, 10), 30);
  assert.ok(Number.isNaN(sampleArray(f, arr, -1, 0)));
});

test('advect: moves with a uniform wind and stops at the edge', () => {
  const nx = 50, ny = 50;
  const f = { nx, ny, x0: 0, y0: 0, cell: 10, u: new Float32Array(nx * ny).fill(3), v: new Float32Array(nx * ny).fill(-1), solid: new Uint8Array(nx * ny) };
  const p = [100, 300];
  for (let i = 0; i < 10; i++) assert.ok(advect(f, p, 1));
  near(p[0], 130, 1e-4);
  near(p[1], 290, 1e-4);
  const q = [489, 300];
  assert.equal(advect(f, q, 10), false);
  assert.equal(isSolidAt(f, 100, 300), false);
  assert.equal(isSolidAt(f, -50, 300), true);
});
