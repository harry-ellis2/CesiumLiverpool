// Pure geometry for the nearby feature: the screen grid that "Fit the view"
// searches cell by cell, and spreading results across those cells. No Cesium
// and no DOM. The view geometry it shares with the city data features (the
// visible part of the canvas, where screen points land on the ground, boxes and
// snapping) lives in citydata/view.js and is re-exported from here.
//
// Local plane: metres east (x) and north (y) of the point at the middle of the
// view, z up from the ground there.

export { metresPerDegree, toLocal, toLonLat, visibleRect, groundHit, boxOf, snapStep, snapBox, boxArea } from '../citydata/view.js';

/**
 * Split the visible rectangle into cols x rows cells and find each cell's
 * ground footprint: hitAt(sx, sy) gives groundHit() for a canvas pixel.
 * Cells that show only sky are left out.
 * -> [{ col, row, quad: [[x, y] x 4] (local m, corners in screen order), sx, sy (cell middle in pixels) }]
 */
export function screenCells(rect, cols, rows, hitAt) {
  const out = [];
  const w = (rect.x1 - rect.x0) / cols, h = (rect.y1 - rect.y0) / rows;
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const x0 = rect.x0 + c * w, y0 = rect.y0 + r * h;
      const corners = [[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h]].map(([sx, sy]) => hitAt(sx, sy));
      if (corners.some((p) => !p) || corners.every((p) => p.sky)) continue;
      out.push({ col: c, row: r, quad: corners.map((p) => [p.x, p.y]), sx: x0 + w / 2, sy: y0 + h / 2 });
    }
  return out;
}

/** Point in polygon (even-odd rule); poly: [[x, y], ...]. */
export function inPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Take items from each pool in turn (each pool nearest first) until `limit`, skipping ids already taken. */
export function roundRobin(pools, limit) {
  const out = [], seen = new Set();
  const idx = pools.map(() => 0);
  let more = true;
  while (out.length < limit && more) {
    more = false;
    for (let p = 0; p < pools.length && out.length < limit; p++) {
      const pool = pools[p];
      while (idx[p] < pool.length && seen.has(pool[idx[p]].id)) idx[p]++;
      if (idx[p] < pool.length) {
        const it = pool[idx[p]++];
        seen.add(it.id);
        out.push(it);
        more = true;
      }
    }
  }
  return out;
}

/**
 * Which items get a name on the map: up to n of them, in the given order,
 * none closer than `gap` metres to one already named. items: [{ x, y }] local m.
 * -> Set of the chosen items.
 */
export function declutter(items, n, gap) {
  const chosen = [];
  for (const it of items) {
    if (chosen.length >= n) break;
    if (chosen.every((c) => Math.hypot(c.x - it.x, c.y - it.y) >= gap)) chosen.push(it);
  }
  return new Set(chosen);
}
