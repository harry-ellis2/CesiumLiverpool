// From "A to B on foot" to a finished answer: snaps the stops to streets, runs
// the search once per route choice, and works out distance, time, climb, the
// height profile and the directions. Runs in worker.js and in the tests.

import { CLASS, CLASSES, EDGE, NO_HEIGHT, SCALE } from './format.js';
import { distance, edgePoints, head, mainAreas, metresPerLat, metresPerLon, shortestPath, snap, tail } from './graph.js';
import { costs, VARIANTS, WALK_KMH } from './profiles.js';
import { makeSteps } from './directions.js';

const SAMPLE = 20; // m between points of the height profile
/** Ups and downs smaller than this (m) are noise in a 25 m ground model, not hills. */
const HILL = 2;

/** An error whose message is meant for the user. */
export class RouteError extends Error {}

/** Total ascent and descent of [[d, h | null], ...], counting only swings of `hill` metres or more. */
export function climbOf(heights, hill = HILL) {
  let up = 0, down = 0, low = null, high = null, dir = 0;
  for (const [, h] of heights) {
    if (h === null || !Number.isFinite(h)) continue;
    if (low === null) low = high = h;
    if (dir >= 0 && h > high) high = h;
    if (dir <= 0 && h < low) low = h;
    if (dir === 0) {
      if (h - low >= hill) (dir = 1), (high = h);
      else if (high - h >= hill) (dir = -1), (low = h);
    } else if (dir === 1 && high - h >= hill) {
      up += high - low;
      dir = -1;
      low = h;
    } else if (dir === -1 && h - low >= hill) {
      down += high - low;
      dir = 1;
      high = h;
    }
  }
  if (dir === 1) up += high - low;
  if (dir === -1) down += high - low;
  return { up, down };
}

function bearing(p, q) {
  const lat = (p[1] + q[1]) / 2;
  return (Math.atan2((q[0] - p[0]) * metresPerLon(lat), (q[1] - p[1]) * metresPerLat(lat)) * 180) / Math.PI;
}
/** Direction over the first (or last) 15 m, so a kink at the kerb doesn't count as a turn. */
function heading(pts, atEnd) {
  const list = atEnd ? [...pts].reverse() : pts;
  const far = list.find((p) => distance(...list[0], ...p) > 15) || list[list.length - 1];
  return atEnd ? bearing(far, list[0]) : bearing(list[0], far);
}
const lerp = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];

/**
 * @param G a network from buildNetwork()
 * @param heightAt (lon, lat) -> metres above sea level or NaN; null = use the heights stored in the graph
 */
export function createPlanner(G, heightAt = null) {
  const cache = new Map();
  const once = (key, make) => {
    if (!cache.has(key)) cache.set(key, make());
    return cache.get(key);
  };
  const profile = (mode, variant, ferry) => once(`costs/${mode}/${variant}/${ferry}`, () => costs(G, mode, variant, { ferry }));
  const areaOf = (mode, ferry) => once(`areas/${mode}/${ferry}`, () => mainAreas(G, profile(mode, 'fast', ferry)));

  function snapStop(p, mode, ferry, what = 'that point') {
    const s = snap(G, profile(mode, 'fast', ferry), areaOf(mode, ferry), p.lon, p.lat);
    if (!s) throw new RouteError(`There's no street to ${{ walk: 'walk', cycle: 'ride', drive: 'drive' }[mode]} on within 1.5 km of ${what}.`);
    return s;
  }

  /** The points of one part of a path, cut to its from..to, as [[lon, lat], ...]. */
  function partPoints({ arc, from, to }) {
    const flat = edgePoints(G, arc >> 1);
    const pts = [];
    for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
    if (arc & 1) pts.reverse();
    if (from <= 0 && to >= 1) return pts;
    const a = from * G.len[arc >> 1], b = to * G.len[arc >> 1];
    const out = [];
    let run = 0;
    for (let i = 1; i < pts.length; i++) {
      const d = distance(...pts[i - 1], ...pts[i]);
      if (run + d >= a && run <= b && d > 0) {
        if (!out.length) out.push(lerp(pts[i - 1], pts[i], Math.max(0, (a - run) / d)));
        out.push(lerp(pts[i - 1], pts[i], Math.min(1, (b - run) / d)));
      }
      run += d;
    }
    return out.length > 1 ? out : [pts[0], pts[0]];
  }

  /** The named road a footpath runs beside, so directions can say "along Lime Street". */
  function roadBeside(pts, within = 22, parallel = true) {
    const i = Math.max(1, pts.length >> 1);
    const [lon, lat] = lerp(pts[i - 1], pts[i], 0.5), dir = bearing(pts[i - 1], pts[i]);
    let best = null, bestD = within;
    for (const e of G.index.near(lon, lat)) {
      if (!G.name[e] || G.cls[e] > CLASS.service || G.flags[e] & EDGE.TUNNEL) continue;
      const q = edgePoints(G, e);
      for (let k = 2; k < q.length; k += 2) {
        const kx = metresPerLon(lat), ky = metresPerLat(lat);
        const dx = (q[k] - q[k - 2]) * kx, dy = (q[k + 1] - q[k - 1]) * ky, l2 = dx * dx + dy * dy;
        if (!l2) continue;
        const px = (lon - q[k - 2]) * kx, py = (lat - q[k - 1]) * ky;
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / l2));
        const d = Math.hypot(px - dx * t, py - dy * t);
        const skew = ((((Math.atan2(dx, dy) * 180) / Math.PI - dir) % 180) + 180) % 180;
        if (d < bestD && (!parallel || Math.min(skew, 180 - skew) < 20)) (bestD = d), (best = G.header.names[G.name[e]]);
      }
    }
    return best;
  }

  /**
   * Heights every 20 m along a line. In tunnels, on bridges and on the ferry the
   * ground model shows something else, so those stretches are straight lines.
   */
  function heightProfile(line, dist, spans, nodeHeights) {
    const total = dist[dist.length - 1];
    const n = Math.max(2, Math.min(1500, Math.ceil(total / SAMPLE) + 1));
    const hidden = spans.filter((s) => s.type !== 'push');
    const out = [];
    for (let j = 0, i = 1, k = 0, q = 1; j < n; j++) {
      const d = (total * j) / (n - 1);
      while (i < dist.length - 1 && dist[i] < d) i++;
      while (k < hidden.length && hidden[k].to < d) k++;
      let h = NaN;
      if (!heightAt) {
        while (q < nodeHeights.length - 1 && nodeHeights[q][0] < d) q++;
        const [d0, h0] = nodeHeights[q - 1], [d1, h1] = nodeHeights[q];
        h = d1 > d0 ? h0 + ((h1 - h0) * (d - d0)) / (d1 - d0) : h1;
      } else if (!(k < hidden.length && hidden[k].from < d)) {
        h = heightAt(...lerp(line[i - 1], line[i], dist[i] > dist[i - 1] ? (d - dist[i - 1]) / (dist[i] - dist[i - 1]) : 0));
      }
      out.push([d, h]);
    }
    for (const s of heightAt ? hidden : []) {
      // Join the ground just before the gap to the ground just after it.
      let a = -1, b = -1;
      for (let j = 0; j < n; j++) {
        if (out[j][0] <= s.from && Number.isFinite(out[j][1])) a = j;
        if (b < 0 && out[j][0] >= s.to && Number.isFinite(out[j][1])) b = j;
      }
      if (a < 0 || b < 0 || out[b][0] - out[a][0] > s.to - s.from + 200) continue;
      for (let j = a + 1; j < b; j++) {
        if (!Number.isFinite(out[j][1])) out[j][1] = out[a][1] + ((out[b][1] - out[a][1]) * (out[j][0] - out[a][0])) / (out[b][0] - out[a][0]);
      }
    }
    const covered = out.filter((p) => Number.isFinite(p[1])).length / n;
    // Not smoothed: climbOf() already ignores wobbles, and smoothing shaves real summits.
    const profile = out.map(([d, h]) => [d, Number.isFinite(h) ? h : null]);
    return { profile, covered };
  }

  /** What directions.js needs to know about one part of the path. */
  function pieceOf(part, before, pts, len, time, P) {
    const { arc } = part, e = arc >> 1, flags = G.flags[e], cls = CLASSES[G.cls[e]];
    const usable = (a) => P.cost[a] < Infinity;
    // Could you have gone another way here? And does a road leave the roundabout at the far end?
    let choice = false, exits = 0;
    if (before) {
      const from = tail(G, arc);
      for (let q = G.first[from]; q < G.first[from + 1]; q++) {
        const a = G.arcs[q];
        if (a !== arc && a !== (before.arc ^ 1) && usable(a)) choice = true;
      }
    }
    if (flags & EDGE.ROUNDABOUT && part.to >= 1) {
      const to = head(G, arc);
      for (let q = G.first[to]; q < G.first[to + 1]; q++) {
        if (usable(G.arcs[q]) && !(G.flags[G.arcs[q] >> 1] & EDGE.ROUNDABOUT)) exits = 1;
      }
    }
    let name = G.header.names[G.name[e]];
    if (!name && len > 15 && /^(footway|cycleway|path)$/.test(cls)) name = roadBeside(pts) || '';
    const tunnel = !!(flags & EDGE.TUNNEL);
    return {
      name, cls, len, time, choice, exits, tunnel,
      in: heading(pts, false), out: heading(pts, true), lon: pts[0][0], lat: pts[0][1],
      footTunnel: tunnel && G.cls[e] >= CLASS.service, // an underpass, not worth announcing
      roundabout: !!(flags & EDGE.ROUNDABOUT), toll: !!(flags & EDGE.TOLL), timed: !!(flags & EDGE.TIMED) && len > 30,
      ferry: cls === 'ferry', push: !!P.push[arc],
    };
  }

  function describe(legs, P, mode, variant, stops) {
    const line = [], dist = [], spans = [], nodeHeights = [], steps = [], legStarts = [];
    const arcs = new Set();
    let D = 0, time = 0, busy = 0;
    const h = (n) => (G.h[n] === NO_HEIGHT ? NaN : G.h[n] / 10);
    legs.forEach((parts, legNo) => {
      const base = D;
      legStarts.push(base);
      const pieces = parts.map((part, i) => {
        const { arc } = part, e = arc >> 1, flags = G.flags[e], cls = CLASSES[G.cls[e]];
        const share = part.to - part.from, t = P.time[arc] * share;
        const pts = partPoints(part);
        arcs.add(arc);
        for (const p of pts) {
          const l = line[line.length - 1];
          if (l && l[0] === p[0] && l[1] === p[1]) continue;
          dist.push(l ? dist[dist.length - 1] + distance(...l, ...p) : 0);
          line.push(p);
        }
        const end = dist[dist.length - 1];
        const ha = h(tail(G, arc)), hb = h(head(G, arc));
        nodeHeights.push([D, ha + (hb - ha) * part.from], [end, ha + (hb - ha) * part.to]);
        const type = cls === 'ferry' ? 'ferry' : flags & EDGE.TUNNEL ? 'tunnel' : flags & EDGE.BRIDGE ? 'bridge' : P.push[arc] ? 'push' : null;
        const s = spans[spans.length - 1];
        if (type && s?.type === type && D - s.to < 0.5) s.to = end;
        else if (type) spans.push({ type, from: D, to: end });
        if (/^(trunk|primary|secondary)/.test(cls)) busy += end - D;
        const piece = pieceOf(part, parts[i - 1], pts, end - D, t, P);
        D = end;
        time += t;
        return piece;
      });
      const last = line[line.length - 1];
      const own = makeSteps(pieces, { mode, from: legNo ? '' : stops[0].label, to: stops[legNo + 1].label });
      for (const s of own) {
        s.at = Math.min(D, s.at + base);
        if (s.type === 'arrive') Object.assign(s, { lon: last[0], lat: last[1], at: D, type: legNo < legs.length - 1 ? 'stop' : 'arrive' });
        steps.push(s);
      }
    });
    if (line.length === 1) (line.push(line[0]), dist.push(0)); // start and end are the same spot
    const { profile: heights, covered } = heightProfile(line, dist, spans, nodeHeights);
    return { variant, line, dist, spans, steps, distance: D, time, ...climbOf(heights), profile: heights, covered, busy: D ? busy / D : 0, legs: legStarts, arcs };
  }

  /** A name for a point on the map: the nearest named street within 120 m, or ''. */
  function nameAt(lon, lat) {
    const p = [[lon, lat], [lon, lat]];
    return roadBeside(p, 120, false) || '';
  }

  /** Two routes that share nearly all their length are one route to a person. */
  function sameWay(p, q) {
    let shared = 0, all = 0;
    for (const a of q.arcs) {
      all += G.len[a >> 1];
      if (p.arcs.has(a)) shared += G.len[a >> 1];
    }
    return all - shared < Math.max(30, all * 0.04) && Math.abs(p.distance - q.distance) < Math.max(30, p.distance * 0.04);
  }

  /**
   * stops: [{ lon, lat, label }], two or more.
   * @returns {{ routes, offsets }} routes[0] is the fastest; route.also = other choices that came out the
   *   same; offsets = metres from each stop to the street it was moved to
   */
  function plan({ stops, mode, ferry = false, variants = VARIANTS[mode].map((v) => v.id) }) {
    if (!(stops?.length >= 2)) throw new RouteError('Choose a start and an end first.');
    const snapped = stops.map((s, i) => snapStop(s, mode, ferry, s.label || (i ? 'the end' : 'the start')));
    if (snapped.some((s) => s.area !== snapped[0].area)) {
      const who = mode === 'walk' ? 'walkers' : 'bikes (the Queensway lets them in at night only)';
      throw new RouteError(
        mode === 'drive'
          ? 'No road joins those points in the mapped area.'
          : `There's no way to ${mode === 'walk' ? 'walk' : 'ride'} between those points in the mapped area. The road tunnels under the Mersey are closed to ${who}.${ferry ? '' : ' Try allowing the Mersey Ferry.'}`,
      );
    }
    const routes = [];
    for (const variant of variants) {
      const P = profile(mode, variant, ferry);
      const legs = snapped.slice(1).map((to, i) => {
        const path = shortestPath(G, P, snapped[i], to);
        if (!path) throw new RouteError('No route found between those points.');
        return path.parts;
      });
      const r = describe(legs, P, mode, variant, stops);
      if (mode === 'walk') for (const s of snapped) r.time += s.offset / (WALK_KMH / 3.6);
      const best = routes[0];
      let twin = routes.find((o) => sameWay(o, r));
      // Offer a choice only if it delivers what it says.
      if (best && variant === 'flat' && !(r.up < best.up - Math.max(5, best.up * 0.08))) twin ??= best;
      if (best && variant === 'short' && !(r.distance < best.distance * 0.97 && r.time > best.time)) twin ??= best;
      if (best && variant === 'quiet' && !(r.busy < best.busy - 0.02)) twin ??= best;
      if (twin) (twin.also ??= []).push(variant);
      else routes.push(r);
    }
    for (const r of routes) delete r.arcs;
    return { mode, routes, offsets: snapped.map((s) => s.offset) };
  }

  return { G, plan, profile, areaOf, snapStop, nameAt };
}
