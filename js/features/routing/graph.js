// The street network in memory: lengths, neighbours, "what is the nearest
// street to this point", and the two searches (A* between two points, Dijkstra
// outwards for travel-time areas). Typed arrays throughout; no Cesium, no DOM.
//
// Words used here: an edge is a stretch of street between two nodes. Arc 2e
// goes along edge e from a to b, arc 2e + 1 from b to a.

import { CLASS, EDGE, SCALE } from './format.js';
import { blockMask } from './profiles.js';

const RAD = Math.PI / 180;
/** Metres per degree on the WGS84 ellipsoid at latitude `lat`. */
export const metresPerLat = (lat) => 111132.92 - 559.82 * Math.cos(2 * lat * RAD) + 1.175 * Math.cos(4 * lat * RAD);
export const metresPerLon = (lat) => 111412.84 * Math.cos(lat * RAD) - 93.5 * Math.cos(3 * lat * RAD);

/** Distance in metres between two lon/lat points of the same city. */
export function distance(lon1, lat1, lon2, lat2) {
  const lat = (lat1 + lat2) / 2;
  return Math.hypot((lon2 - lon1) * metresPerLon(lat), (lat2 - lat1) * metresPerLat(lat));
}

/** Points of edge e from a to b, as [lon, lat, lon, lat, ...] in degrees. */
export function edgePoints(G, e) {
  const s = G.shapeStart[e], n = G.shapeStart[e + 1] - s;
  const out = new Float64Array((n + 2) * 2);
  out[0] = G.lon[G.a[e]] / SCALE;
  out[1] = G.lat[G.a[e]] / SCALE;
  for (let k = 0; k < n * 2; k++) out[2 + k] = G.shape[s * 2 + k] / SCALE;
  out[n * 2 + 2] = G.lon[G.b[e]] / SCALE;
  out[n * 2 + 3] = G.lat[G.b[e]] / SCALE;
  return out;
}

const CELL = 150; // m, size of a square in the nearest-street index

/** Add lengths, the neighbour lists and the nearest-street index to a decoded graph. */
export function buildNetwork(G) {
  const N = G.lon.length, E = G.a.length;
  const lat0 = E ? G.lat[G.a[0]] / SCALE : 53.4;
  // Flat metres for searching: fine over 30 km, and only used to compare distances.
  const kx = metresPerLon(lat0) / SCALE, ky = metresPerLat(lat0) / SCALE;
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (let i = 0; i < N; i++) {
    minLon = Math.min(minLon, G.lon[i]);
    maxLon = Math.max(maxLon, G.lon[i]);
    minLat = Math.min(minLat, G.lat[i]);
    maxLat = Math.max(maxLat, G.lat[i]);
  }
  const x = new Float32Array(N), y = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    x[i] = (G.lon[i] - minLon) * kx;
    y[i] = (G.lat[i] - minLat) * ky;
  }

  const len = new Float32Array(E);
  const nx = Math.max(1, Math.ceil(((maxLon - minLon) * kx) / CELL) + 1), ny = Math.max(1, Math.ceil(((maxLat - minLat) * ky) / CELL) + 1);
  const cells = new Map(); // cell -> [edge, ...]
  for (let e = 0; e < E; e++) {
    const p = edgePoints(G, e);
    let L = 0, last = -1;
    for (let k = 2; k < p.length; k += 2) {
      const d = distance(p[k - 2], p[k - 1], p[k], p[k + 1]);
      L += d;
      // every square the segment passes through (sampled finely enough to miss only corners)
      const steps = Math.ceil(d / (CELL / 3)) || 1;
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const cx = Math.floor(((p[k - 2] + (p[k] - p[k - 2]) * t) * SCALE - minLon) * kx / CELL);
        const cy = Math.floor(((p[k - 1] + (p[k + 1] - p[k - 1]) * t) * SCALE - minLat) * ky / CELL);
        const c = Math.max(0, Math.min(ny - 1, cy)) * nx + Math.max(0, Math.min(nx - 1, cx));
        if (c === last) continue;
        last = c;
        const list = cells.get(c);
        if (!list) cells.set(c, [e]);
        else if (list[list.length - 1] !== e) list.push(e);
      }
    }
    len[e] = L;
  }

  // Arcs leaving each node, as one flat list.
  const first = new Int32Array(N + 1);
  for (let e = 0; e < E; e++) (first[G.a[e] + 1]++, first[G.b[e] + 1]++);
  for (let i = 0; i < N; i++) first[i + 1] += first[i];
  const arcs = new Int32Array(E * 2), fill = first.slice(0, N);
  for (let e = 0; e < E; e++) {
    arcs[fill[G.a[e]]++] = e * 2;
    arcs[fill[G.b[e]]++] = e * 2 + 1;
  }

  return Object.assign(G, {
    len, x, y, first, arcs,
    index: {
      cells, nx, ny, minLon, minLat, kx, ky,
      /** The edges in the same 150 m square as a point. */
      near: (lon, lat) => cells.get(Math.floor(((lat * SCALE - minLat) * ky) / CELL) * nx + Math.floor(((lon * SCALE - minLon) * kx) / CELL)) || [],
    },
  });
}

/** The node an arc leads to / comes from. */
export const head = (G, arc) => (arc & 1 ? G.a[arc >> 1] : G.b[arc >> 1]);
export const tail = (G, arc) => (arc & 1 ? G.b[arc >> 1] : G.a[arc >> 1]);

/** A binary heap of (key, value) in typed arrays; the same value may be in it twice. */
export class Heap {
  constructor(cap = 1024) {
    this.k = new Float64Array(cap);
    this.v = new Int32Array(cap);
    this.n = 0;
  }
  push(key, value) {
    if (this.n === this.k.length) {
      const k = new Float64Array(this.n * 2), v = new Int32Array(this.n * 2);
      k.set(this.k);
      v.set(this.v);
      this.k = k;
      this.v = v;
    }
    const { k, v } = this;
    let i = this.n++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p];
      v[i] = v[p];
      i = p;
    }
    k[i] = key;
    v[i] = value;
  }
  /** Removes the smallest; read it from `.key` and the return value. -1 when empty. */
  pop() {
    if (!this.n) return -1;
    const { k, v } = this;
    const out = v[0];
    this.key = k[0];
    const key = k[--this.n], value = v[this.n], n = this.n;
    let i = 0;
    for (;;) {
      let c = i * 2 + 1;
      if (c >= n) break;
      if (c + 1 < n && k[c + 1] < k[c]) c++;
      if (k[c] >= key) break;
      k[i] = k[c];
      v[i] = v[c];
      i = c;
    }
    k[i] = key;
    v[i] = value;
    return out;
  }
}

/**
 * The parts of the network where you can get from anywhere to anywhere (and
 * back), as a label per node: 1 for the biggest, 2, 3... for other large ones
 * (on foot, Liverpool and Wirral are separate unless the ferry is allowed), 0
 * for the rest. Snapping to a 0 would strand the traveller in a locked car park
 * or at the end of a one-way trap.
 */
export function mainAreas(G, P, smallest = G.lon.length / 100) {
  const N = G.lon.length;
  const block = blockMask(P.mode);
  const label = new Uint8Array(N);
  const reach = (seed, backwards) => {
    const seen = new Uint8Array(N), list = [seed];
    seen[seed] = 1;
    for (let q = 0; q < list.length; q++) {
      const i = list[q];
      if (G.nflags[i] & block) continue;
      for (let k = G.first[i]; k < G.first[i + 1]; k++) {
        const arc = G.arcs[k]; // leaves i; going backwards we need its twin, which arrives at i
        if (P.cost[backwards ? arc ^ 1 : arc] === Infinity) continue;
        const j = head(G, arc);
        if (!seen[j] && !label[j]) (seen[j] = 1), list.push(j);
      }
    }
    return { seen, list };
  };
  const areas = [];
  // Any seed inside an area finds all of it, so a few spread over the map are enough.
  for (let t = 0; t < 40 && N; t++) {
    const seed = Math.floor(((t * 0.618034 + 0.31) % 1) * N);
    if (label[seed] || G.nflags[seed] & block) continue;
    const f = reach(seed, false);
    if (f.list.length < smallest) continue;
    const b = reach(seed, true);
    const both = f.list.filter((i) => b.seen[i]);
    if (both.length < smallest || areas.length > 250) continue;
    areas.push(both);
    for (const i of both) label[i] = 255;
  }
  areas.sort((p, q) => q.length - p.length).forEach((list, k) => list.forEach((i) => (label[i] = k + 1)));
  return { nodes: label, sizes: areas.map((l) => l.length) };
}

/**
 * The nearest point on a street this traveller can use.
 * @returns {{ area, edge, t, lon, lat, offset } | null} t = 0 at node a, 1 at node b; offset in metres
 */
export function snap(G, P, area, lon, lat, maxDistance = 1500) {
  const { cells, nx, ny, minLon, minLat, kx, ky } = G.index;
  const px = (lon * SCALE - minLon) * kx, py = (lat * SCALE - minLat) * ky;
  const cx = Math.floor(px / CELL), cy = Math.floor(py / CELL);
  const block = blockMask(P.mode);
  let best = null, bestD = maxDistance;
  const look = (i, j) => {
    if (i < 0 || j < 0 || i >= nx || j >= ny) return;
    for (const e of cells.get(j * nx + i) || []) {
      const a = P.cost[e * 2], b = P.cost[e * 2 + 1];
      // Nobody starts in the tunnel under their feet, on a motorway or in mid-river.
      if (G.flags[e] & EDGE.TUNNEL || G.cls[e] === CLASS.ferry || G.cls[e] <= CLASS.motorway_link) continue;
      if ((a === Infinity && b === Infinity) || !area.nodes[G.a[e]] || area.nodes[G.a[e]] !== area.nodes[G.b[e]]) continue;
      if (G.nflags[G.a[e]] & G.nflags[G.b[e]] & block) continue; // shut in between two bollards
      const p = edgePoints(G, e);
      let run = 0, at = null;
      for (let k = 2; k < p.length; k += 2) {
        const ax = (p[k - 2] * SCALE - minLon) * kx, ay = (p[k - 1] * SCALE - minLat) * ky;
        const bx = (p[k] * SCALE - minLon) * kx, by = (p[k + 1] * SCALE - minLat) * ky;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        const u = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
        const d = Math.hypot(ax + dx * u - px, ay + dy * u - py);
        const l = Math.sqrt(l2);
        if (d < bestD) {
          bestD = d;
          at = { run: run + l * u, lon: p[k - 2] + (p[k] - p[k - 2]) * u, lat: p[k - 1] + (p[k + 1] - p[k - 1]) * u };
        }
        run += l;
      }
      if (at) best = { area: area.nodes[G.a[e]], edge: e, t: run ? at.run / run : 0, lon: at.lon, lat: at.lat, offset: bestD };
    }
  };
  for (let r = 0; r <= Math.ceil(maxDistance / CELL) + 1; r++) {
    if (best && bestD < (r - 1) * CELL) break; // nothing further out can be nearer
    for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) if (Math.max(Math.abs(i), Math.abs(j)) === r) look(cx + i, cy + j);
  }
  return best;
}

/** Work arrays shared by every search on one network (a search touches few of the nodes). */
function scratch(G) {
  return (G.scratch ??= { g: new Float64Array(G.lon.length), via: new Int32Array(G.lon.length), seen: new Uint32Array(G.lon.length), run: 0 });
}

/**
 * The cheapest way between two snapped points (A*).
 * @returns {null | { cost, parts: [{ arc, from, to }] }} from/to are fractions along
 *   the arc in its own direction: whole arcs run 0..1, the first and last are cut.
 */
export function shortestPath(G, P, from, to) {
  const S = scratch(G);
  const { g, via, seen } = S;
  const run = ++S.run;
  const { cost, perMetre } = P;
  const block = blockMask(P.mode);
  const k = perMetre * 0.998; // keeps the estimate honest despite rounded coordinates
  const tx = (to.lon * SCALE - G.index.minLon) * G.index.kx, ty = (to.lat * SCALE - G.index.minLat) * G.index.ky;
  const h = (n) => Math.hypot(G.x[n] - tx, G.y[n] - ty) * k;
  const heap = new Heap(4096);

  let best = Infinity, bestParts = null, bestNode = -1, bestArc = -1;
  // Both ends on the same street: simply go along it.
  if (from.edge === to.edge) {
    const fwd = to.t >= from.t;
    const arc = from.edge * 2 + (fwd ? 0 : 1);
    if (cost[arc] < Infinity) {
      best = Math.abs(to.t - from.t) * cost[arc];
      bestParts = [{ arc, from: fwd ? from.t : 1 - from.t, to: fwd ? to.t : 1 - to.t }];
    }
  }

  // The last stretch: arc -> how much of it is needed from its tail node.
  const goal = new Map();
  for (const [arc, part] of [[to.edge * 2, to.t], [to.edge * 2 + 1, 1 - to.t]]) {
    if (cost[arc] === Infinity) continue;
    const n = tail(G, arc);
    if (!goal.has(n)) goal.set(n, []);
    goal.get(n).push([arc, part * cost[arc]]);
  }

  const reach = (n, c, arc) => {
    if (seen[n] === run && g[n] <= c) return;
    seen[n] = run;
    g[n] = c;
    via[n] = arc;
    heap.push(c + h(n), n);
  };
  // via < 0 marks a first stretch: -1 - arc
  for (const [arc, part] of [[from.edge * 2, 1 - from.t], [from.edge * 2 + 1, from.t]]) {
    if (cost[arc] < Infinity) reach(head(G, arc), part * cost[arc], -1 - arc);
  }

  let settled = 0;
  for (let n = heap.pop(); n >= 0; n = heap.pop()) {
    if (heap.key >= best) break;
    const c = g[n];
    if (heap.key > c + h(n) + 1e-9) continue; // an older, worse entry
    settled++;
    if (G.nflags[n] & block) continue;
    for (const [arc, extra] of goal.get(n) || []) {
      if (c + extra < best) {
        best = c + extra;
        bestNode = n;
        bestArc = arc;
      }
    }
    for (let q = G.first[n]; q < G.first[n + 1]; q++) {
      const arc = G.arcs[q];
      if (cost[arc] < Infinity) reach(head(G, arc), c + cost[arc], arc);
    }
  }
  if (best === Infinity) return null;
  if (bestNode >= 0) {
    const parts = [{ arc: bestArc, from: 0, to: bestArc & 1 ? 1 - to.t : to.t }];
    let n = bestNode;
    for (;;) {
      const arc = via[n];
      if (arc < 0) {
        const first = -1 - arc;
        parts.push({ arc: first, from: first & 1 ? 1 - from.t : from.t, to: 1 });
        break;
      }
      parts.push({ arc, from: 0, to: 1 });
      n = tail(G, arc);
    }
    bestParts = parts.reverse();
  }
  // Snapping exactly onto a junction leaves empty stretches behind.
  const clean = bestParts.filter((p) => (p.to - p.from) * G.len[p.arc >> 1] > 0.05);
  return { cost: best, parts: clean.length ? clean : bestParts.slice(0, 1), settled };
}

/**
 * Everywhere within `limit` seconds of a snapped point.
 * @returns {{ node: Int32Array, time: Float64Array, from }} reached nodes and their times
 */
export function reachable(G, P, from, limit) {
  const S = scratch(G);
  const { g, via, seen } = S;
  const run = ++S.run;
  const { time } = P;
  const block = blockMask(P.mode);
  const heap = new Heap(4096);
  const order = [];
  const reach = (n, c) => {
    if (c > limit || (seen[n] === run && g[n] <= c)) return;
    if (seen[n] !== run) via[n] = 0; // not settled yet
    seen[n] = run;
    g[n] = c;
    heap.push(c, n);
  };
  for (const [arc, part] of [[from.edge * 2, 1 - from.t], [from.edge * 2 + 1, from.t]]) {
    if (time[arc] < Infinity) reach(head(G, arc), part * time[arc]);
  }
  for (let n = heap.pop(); n >= 0; n = heap.pop()) {
    if (via[n] === 1 || heap.key > g[n]) continue;
    via[n] = 1;
    order.push(n);
    if (G.nflags[n] & block) continue;
    for (let q = G.first[n]; q < G.first[n + 1]; q++) {
      const arc = G.arcs[q];
      if (time[arc] < Infinity) reach(head(G, arc), g[n] + time[arc]);
    }
  }
  return { node: Int32Array.from(order), time: Float64Array.from(order, (n) => g[n]), from };
}
