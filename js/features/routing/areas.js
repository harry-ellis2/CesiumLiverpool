// Travel-time areas (isochrones): the network times from one point, painted
// onto a grid and cut into bands, plus an estimate of how many people live
// inside each. Pure functions; runs in worker.js and in the tests.

import { CLASS, EDGE, SCALE } from './format.js';
import { distance, edgePoints, metresPerLat, metresPerLon, reachable } from './graph.js';
import { blockMask, WALK_KMH } from './profiles.js';

export const MINUTES = [5, 10, 15, 20, 30];
/** Near to far: light to dark, so the order survives colour blindness and a dark city. */
export const BAND_COLORS = ['#fff1a8', '#ffc04d', '#ff8552', '#e0518d', '#8c5cf0'];
/** How far from a street counts as reached (m): front doors, not whole fields. */
const REACH = 60;
const MAX_CELLS = 1100;

/** The bands up to `max` minutes: [5, 10, 15] for 15. */
export const bandsFor = (max) => MINUTES.filter((m) => m <= max);

/**
 * Times in seconds on a lon/lat grid, row 0 = south, Infinity = not reached.
 * @returns {{ w, h, west, south, east, north, cell, time: Float32Array }} cell in metres
 */
export function timeGrid(G, P, from, limit) {
  const R = reachable(G, P, from, limit);
  const at = new Map(Array.from(R.node, (n, i) => [n, R.time[i]]));
  const block = blockMask(P.mode);

  const edges = new Set([from.edge]);
  for (const n of R.node) for (let q = G.first[n]; q < G.first[n + 1]; q++) edges.add(G.arcs[q] >> 1);
  /** Calls visit(lon, lat, seconds) every `step` metres along the part of each street that can be reached in time. */
  function everywhere(step, visit) {
    for (const e of edges) {
      if (G.cls[e] === CLASS.ferry || G.flags[e] & EDGE.TUNNEL) continue; // nobody gets off under the river
      const a = G.a[e], b = G.b[e], f = P.time[e * 2], g = P.time[e * 2 + 1];
      const ta = at.has(a) && !(G.nflags[a] & block) && f < Infinity ? at.get(a) : Infinity;
      const tb = at.has(b) && !(G.nflags[b] & block) && g < Infinity ? at.get(b) : Infinity;
      const p = edgePoints(G, e), L = G.len[e] || 1;
      let run = 0;
      for (let k = 2; k < p.length; k += 2) {
        const d = distance(p[k - 2], p[k - 1], p[k], p[k + 1]);
        const n = Math.max(1, Math.ceil(d / step));
        for (let s = 0; s <= n; s++) {
          const u = s / n, x = Math.min(1, (run + d * u) / L);
          let t = Infinity;
          if (ta < Infinity) t = ta + x * f;
          if (tb < Infinity) t = Math.min(t, tb + (1 - x) * g);
          if (e === from.edge) {
            const arc = x >= from.t ? f : g;
            if (arc < Infinity) t = Math.min(t, Math.abs(x - from.t) * arc);
          }
          if (t <= limit) visit(p[k - 2] + (p[k] - p[k - 2]) * u, p[k - 1] + (p[k + 1] - p[k - 1]) * u, t);
        }
        run += d;
      }
    }
  }

  // How far it all reaches. Not just to the last junctions: a long road may run on well past them.
  const COARSE = 40;
  let west = from.lon, east = from.lon, south = from.lat, north = from.lat;
  everywhere(COARSE, (lon, lat) => {
    west = Math.min(west, lon);
    east = Math.max(east, lon);
    south = Math.min(south, lat);
    north = Math.max(north, lat);
  });
  const kx = metresPerLon(from.lat), ky = metresPerLat(from.lat);
  const pad = REACH + COARSE + 20;
  west -= pad / kx;
  east += pad / kx;
  south -= pad / ky;
  north += pad / ky;
  const cell = Math.max(6, Math.max((east - west) * kx, (north - south) * ky) / MAX_CELLS);
  const w = Math.ceil(((east - west) * kx) / cell), h = Math.ceil(((north - south) * ky) / cell);
  east = west + (w * cell) / kx;
  north = south + (h * cell) / ky;

  const time = new Float32Array(w * h).fill(Infinity);
  const off = new Float32Array(w * h).fill(Infinity); // metres from the nearest street reached
  everywhere(cell * 0.7, (lon, lat, t) => {
    const k = Math.floor(((lat - south) * ky) / cell) * w + Math.floor(((lon - west) * kx) / cell);
    off[k] = 0;
    if (t < time[k]) time[k] = t;
  });

  // Spread from each street to the doors beside it at walking pace (two sweeps of a distance transform).
  const pace = 3.6 / WALK_KMH, diag = cell * Math.SQRT2;
  const relax = (k, n, step) => {
    const o = off[n] + step;
    if (o <= REACH && o < off[k]) (off[k] = o), (time[k] = time[n] + step * pace);
  };
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = j * w + i;
      if (i) relax(k, k - 1, cell);
      if (j) relax(k, k - w, cell);
      if (i && j) relax(k, k - w - 1, diag);
      if (j && i < w - 1) relax(k, k - w + 1, diag);
    }
  }
  for (let j = h - 1; j >= 0; j--) {
    for (let i = w - 1; i >= 0; i--) {
      const k = j * w + i;
      if (i < w - 1) relax(k, k + 1, cell);
      if (j < h - 1) relax(k, k + w, cell);
      if (i < w - 1 && j < h - 1) relax(k, k + w + 1, diag);
      if (j < h - 1 && i) relax(k, k + w - 1, diag);
    }
  }
  for (let k = 0; k < time.length; k++) if (time[k] > limit) time[k] = Infinity;
  return { w, h, west, south, east, north, cell, time };
}

/** Which band a time falls in (index), or -1. */
export function bandOf(seconds, minutes) {
  for (let i = 0; i < minutes.length; i++) if (seconds <= minutes[i] * 60) return i;
  return -1;
}

/** RGBA pixels, row 0 = north, with a firmer line around the outside of each band. */
export function paint(grid, minutes, colors = BAND_COLORS, alpha = 0.5) {
  const { w, h, time } = grid;
  const band = Int8Array.from(time, (t) => bandOf(t, minutes));
  const rgb = colors.map((c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)));
  const out = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = j * w + i, b = band[k];
      if (b < 0) continue;
      const beyond = (n) => band[n] < 0 || band[n] > b;
      const rim = (i > 0 && beyond(k - 1)) || (i < w - 1 && beyond(k + 1)) || (j > 0 && beyond(k - w)) || (j < h - 1 && beyond(k + w));
      const o = ((h - 1 - j) * w + i) * 4;
      out.set(rgb[b], o);
      out[o + 3] = 255 * (rim ? Math.min(1, alpha + 0.4) : alpha);
    }
  }
  return out;
}

const runningTotal = (a) => {
  for (let i = 1; i < a.length; i++) a[i] += a[i - 1];
  return Array.from(a);
};

/** Square metres that can be reached within each of `minutes` (cumulative). */
export function areaWithin(grid, minutes) {
  const n = new Float64Array(minutes.length);
  for (const t of grid.time) {
    const b = bandOf(t, minutes);
    if (b >= 0) n[b] += grid.cell ** 2;
  }
  return runningTotal(n);
}

/**
 * People living within each of `minutes` (cumulative), assuming everyone is
 * spread evenly over their census area.
 * zones: [{ pop, polygons: [[ring, hole, ...], ...] }] with rings of [lon, lat]
 * @returns {{ people: number[], outside: number }} outside = share of the reached area with no population figures
 */
export function peopleWithin(grid, minutes, zones) {
  const { w, h, west, south, east, north, time } = grid;
  const dx = (east - west) / w, dy = (north - south) / h;
  const people = new Float64Array(minutes.length);
  let covered = 0;
  for (const zone of zones) {
    let cells = 0; // the whole zone's area in grid cells, on or off the grid
    const hits = new Float64Array(minutes.length);
    for (const rings of zone.polygons) {
      let lo = Infinity, hi = -Infinity;
      rings.forEach((ring, r) => {
        let a = 0;
        ring.forEach((p, i) => {
          const q = ring[(i + 1) % ring.length];
          a += p[0] * q[1] - q[0] * p[1];
          lo = Math.min(lo, p[1]);
          hi = Math.max(hi, p[1]);
        });
        cells += ((r ? -1 : 1) * Math.abs(a)) / 2 / (dx * dy);
      });
      const j0 = Math.max(0, Math.floor((lo - south) / dy)), j1 = Math.min(h - 1, Math.floor((hi - south) / dy));
      for (let j = j0; j <= j1; j++) {
        const y = south + (j + 0.5) * dy;
        const xs = [];
        for (const ring of rings) {
          ring.forEach((p, i) => {
            const q = ring[(i + 1) % ring.length];
            if (p[1] <= y !== q[1] <= y) xs.push(p[0] + ((y - p[1]) / (q[1] - p[1])) * (q[0] - p[0]));
          });
        }
        xs.sort((a, b) => a - b);
        for (let s = 0; s + 1 < xs.length; s += 2) {
          const i0 = Math.max(0, Math.ceil((xs[s] - west) / dx - 0.5)), i1 = Math.min(w - 1, Math.ceil((xs[s + 1] - west) / dx - 0.5) - 1);
          for (let i = i0; i <= i1; i++) {
            const b = bandOf(time[j * w + i], minutes);
            if (b >= 0) hits[b]++;
          }
        }
      }
    }
    if (!(cells > 0)) continue;
    hits.forEach((n, b) => {
      people[b] += zone.pop * Math.min(1, n / cells);
      covered += n;
    });
  }
  let reached = 0;
  for (const t of time) if (bandOf(t, minutes) >= 0) reached++;
  return { people: runningTotal(people), outside: reached ? Math.max(0, 1 - covered / reached) : 0 };
}

/** LSOA GeoJSON -> zones for peopleWithin(). */
export function zonesOf(geojson) {
  return geojson.features
    .filter((f) => f.geometry && Number.isFinite(f.properties.pop))
    .map((f) => ({ pop: f.properties.pop, polygons: f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates }));
}
