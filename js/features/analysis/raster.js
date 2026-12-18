// Turning a grid of results into a picture that lands on the right cells.
// Pure maths: no Cesium, no DOM.
//
// Cesium drapes an image over a (small) rectangle by flattening it onto the
// plane that touches the ellipsoid at the rectangle's centre, not by longitude
// and latitude (computeRectangleBounds in its ShadowVolumeAppearance.js). Our
// grids live on the plane that touches it at the model's origin. The two are
// turned from one another by up to 0.1 degrees, 5 m over 3 km, so an image laid
// out naively would be a cell off at the edges. drapeFor() works out the plane
// Cesium will use and paint() samples the grid through it.

import { makeFrame } from '../../core/terrain.js';

/** { rectangle: { west, south, east, north } (degrees), width, height (px), toGrid(u, v) -> [x, y] } for a grid box. */
export function drapeFor(frame, { x0, y0, nx, ny, cell }, { maxPx = 2048 } = {}) {
  const x1 = x0 + nx * cell, y1 = y0 + ny * cell;
  const edge = [];
  for (const u of [0, 0.5, 1]) for (const v of [0, 0.5, 1]) edge.push(frame.toLonLat(x0 + u * (x1 - x0), y0 + v * (y1 - y0)));
  const lons = edge.map((p) => p[0]), lats = edge.map((p) => p[1]);
  const west = Math.min(...lons), east = Math.max(...lons), south = Math.min(...lats), north = Math.max(...lats);
  const cLon = (west + east) / 2, cLat = (south + north) / 2;
  const plane = makeFrame({ lon: cLon, lat: cLat }, {});
  // The same eight points Cesium measures the picture's extent from.
  const pts = [[west, south], [west, north], [east, north], [east, south], [cLon, south], [cLon, north], [west, cLat], [east, cLat]].map((p) => plane.toLocal(...p));
  const px0 = Math.min(...pts.map((p) => p[0])), px1 = Math.max(...pts.map((p) => p[0]));
  const py0 = Math.min(...pts.map((p) => p[1])), py1 = Math.max(...pts.map((p) => p[1]));
  const size = Math.max(cell / 4, Math.max(px1 - px0, py1 - py0) / maxPx); // metres per pixel
  // Between two planes this close the mapping is straight lines to within
  // centimetres, so the four corners carry it.
  const corner = (u, v) => frame.toLocal(...plane.toLonLat(px0 + u * (px1 - px0), py0 + v * (py1 - py0)));
  const [a, b, c, d] = [corner(0, 0), corner(1, 0), corner(0, 1), corner(1, 1)];
  const mix = (n, u, v) => (a[n] * (1 - u) + b[n] * u) * (1 - v) + (c[n] * (1 - u) + d[n] * u) * v;
  return {
    rectangle: { west, south, east, north },
    width: Math.max(1, Math.ceil((px1 - px0) / size - 1e-6)),
    height: Math.max(1, Math.ceil((py1 - py0) / size - 1e-6)),
    toGrid: (u, v) => [mix(0, u, v), mix(1, u, v)],
  };
}

/**
 * RGBA pixels (first row = north) for a grid of values. colour(value) returns
 * 0xAABBGGRR, 0 = nothing. ring: { x, y, radius } draws a thin white circle.
 */
export function paint(frame, grid, values, colour, { ring, maxPx } = {}) {
  const { width: W, height: H, rectangle, toGrid } = drapeFor(frame, grid, { maxPx });
  const { x0, y0, nx, ny, cell } = grid;
  const out = new Uint32Array(W * H);
  const pen = Math.max(2, ((nx * cell) / W) * 1.2); // half the ring's width, m
  for (let r = 0; r < H; r++) {
    const v = 1 - (r + 0.5) / H;
    const [ax, ay] = toGrid(0, v), [bx, by] = toGrid(1, v);
    for (let q = 0; q < W; q++) {
      const u = (q + 0.5) / W;
      const x = ax + (bx - ax) * u, y = ay + (by - ay) * u;
      if (ring && Math.abs(Math.hypot(x - ring.x, y - ring.y) - ring.radius + pen) < pen) {
        out[r * W + q] = 0xddffffff;
        continue;
      }
      const i = Math.floor((x - x0) / cell), j = Math.floor((y - y0) / cell);
      if (i >= 0 && j >= 0 && i < nx && j < ny) out[r * W + q] = colour(values[j * nx + i]);
    }
  }
  return { width: W, height: H, rectangle, pixels: new Uint8ClampedArray(out.buffer) };
}

/** '#rrggbb' -> the packed colour paint() wants. */
export function pack(hex, alpha = 255) {
  const n = parseInt(hex.slice(1), 16);
  return ((alpha << 24) | ((n & 255) << 16) | (n & 0xff00) | (n >> 16)) >>> 0;
}
