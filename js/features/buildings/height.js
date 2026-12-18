// Height estimates for every building from the 5 m city surface model
// (js/core/terrain.js): the model's roof heights in the 5 m cells whose
// centres fall inside the outline. These are estimates, and say so wherever
// they are shown: a spire or mast thinner than a cell is mostly lost, and the
// ground under each cell comes from a 25 m grid.
//
// Pure; runs in the worker (worker.js) and in the tests.

import { KIND } from '../../core/terrain.js';

/**
 * For building b of the decoded data `d` and a terrain query object `t`:
 * { top, roof, cells } where top = the highest part (m above the ground),
 * roof = the typical (median) roof height, cells = how many 5 m cells were
 * used. NaN when the building is outside the 3D model.
 */
export function estimate(d, b, t, scratch = []) {
  const { xy, vertStart, ringStart, box } = d;
  const C = t.cell, X0 = t.bounds.x0, Y0 = t.bounds.y0;
  const vals = scratch;
  vals.length = 0;
  let any = 0;
  const xs = [];
  const j0 = Math.ceil((box[b * 4 + 1] - Y0) / C - 0.5), j1 = Math.floor((box[b * 4 + 3] - Y0) / C - 0.5);
  for (let j = j0; j <= j1; j++) {
    const y = Y0 + (j + 0.5) * C;
    xs.length = 0;
    for (let r = ringStart[b]; r < ringStart[b + 1]; r++) {
      const s = vertStart[r], e = vertStart[r + 1];
      for (let i = s, k = e - 1; i < e; k = i++) {
        const ya = xy[k * 2 + 1], yb = xy[i * 2 + 1];
        if (ya > y === yb > y) continue;
        xs.push(xy[k * 2] + ((y - ya) / (yb - ya)) * (xy[i * 2] - xy[k * 2]));
      }
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let i = Math.ceil((xs[k] - X0) / C - 0.5); X0 + (i + 0.5) * C <= xs[k + 1]; i++) {
        const x = X0 + (i + 0.5) * C;
        any++;
        const h = t.aboveXY(x, y);
        if (Number.isNaN(h)) continue;
        // roofs only: a tree over the garden or the street beside a wall isn't the building
        vals.push(t.kindXY(x, y) === KIND.BUILDING ? h : -1 - h);
      }
    }
  }
  if (!any) {
    // smaller than a cell: the cell under the middle of its box
    const x = (box[b * 4] + box[b * 4 + 2]) / 2, y = (box[b * 4 + 1] + box[b * 4 + 3]) / 2;
    const h = t.aboveXY(x, y);
    if (!Number.isNaN(h)) vals.push(t.kindXY(x, y) === KIND.BUILDING ? h : -1 - h);
  }
  if (!vals.length) return { top: NaN, roof: NaN, cells: 0 };
  // Building cells if there are any; otherwise whatever the model has there.
  let use = vals.filter((v) => v >= 0);
  if (!use.length) use = vals.map((v) => -1 - v);
  use.sort((p, q) => p - q);
  const n = use.length;
  // The highest cell, unless it stands alone far above the next (a crane or a
  // lamp post caught in a cell): then the next one.
  const top = n >= 4 && use[n - 1] - use[n - 2] > 15 ? use[n - 2] : use[n - 1];
  return { top, roof: use[Math.floor(n / 2)], cells: n };
}

/** Every building at once: { top: Float32Array, roof: Float32Array } (NaN outside the model). */
export function estimateAll(d, t) {
  const top = new Float32Array(d.count), roof = new Float32Array(d.count);
  const scratch = [];
  for (let b = 0; b < d.count; b++) {
    const e = estimate(d, b, t, scratch);
    top[b] = e.top;
    roof[b] = e.roof;
  }
  return { top, roof };
}
