// Who may use which street, and how fast: the judgement calls of the route
// planner, kept in one place. No Cesium, no DOM.
//
// tagsToEdge() runs at build time (tools/build-routes.mjs) and turns
// OpenStreetMap tags into EDGE flags. costs() runs in the worker and turns
// those into seconds. All times are estimates: no live traffic, no road works,
// no turn restrictions.

import { CLASS, EDGE, NODE, NO_HEIGHT } from './format.js';

export const MODES = {
  walk: { id: 'walk', label: 'Walk', icon: '🚶', verb: 'walk' },
  cycle: { id: 'cycle', label: 'Cycle', icon: '🚲', verb: 'ride' },
  drive: { id: 'drive', label: 'Drive', icon: '🚗', verb: 'drive' },
};

/** The route choices offered for each way of travelling, best known first. */
export const VARIANTS = {
  walk: [
    { id: 'fast', label: 'Fastest' },
    { id: 'flat', label: 'Flattest', hint: 'Goes further to avoid climbing' },
    { id: 'quiet', label: 'Quietest', hint: 'Keeps to paths and side streets' },
  ],
  cycle: [
    { id: 'fast', label: 'Fastest' },
    { id: 'flat', label: 'Flattest', hint: 'Goes further to avoid climbing' },
    { id: 'quiet', label: 'Quietest', hint: 'Keeps to cycle paths and side streets' },
  ],
  drive: [
    { id: 'fast', label: 'Fastest' },
    { id: 'short', label: 'Shortest', hint: 'Fewest miles, often slower' },
  ],
};

export const WALK_KMH = 4.8; // the usual planning figure (80 m a minute)
export const CYCLE_KMH = 16;
/** Naismith's rule: an extra minute for every 10 m climbed on foot. */
const WALK_CLIMB_S = 6;
/** Seconds per metre climbed by bike: a 5% hill then takes about twice as long as the flat. */
const CYCLE_CLIMB_S = 5;
const CYCLE_MAX_KMH = 28; // downhill, in a city
/** Waiting for and crossing on the ferry, when it is allowed at all. */
export const FERRY = { wait: 15 * 60, crossing: 10 * 60 };

// ---------------------------------------------------------------------------
// OSM tags -> flags
// ---------------------------------------------------------------------------

const BIG = /^(motorway|trunk|primary|secondary)(_link)?$/;
const CAR_ROADS = /^((motorway|trunk|primary|secondary|tertiary)(_link)?|unclassified|residential|living_street|service)$/;
const WALK_WAYS = /^(pedestrian|footway|path|cycleway|bridleway|steps|corridor|track)$/;
const ROUGH = /^(unpaved|dirt|gravel|ground|grass|mud|sand|earth|rock|bare_rock|fine_gravel|compacted|pebblestone|wood|woodchips|hardcore|grass_paver)/;
const COBBLES = /^(sett|cobblestone|unhewn_cobblestone|granite)/;
const YES = /^(yes|designated|permissive|official|destination|customers|permit|use_sidepath)$/;
const NO = /^(no|private|employees|delivery|agricultural|forestry|emergency|military|residents)$/;
const DEST = /^(destination|customers|permit|delivery)$/;

/** A highway=* value as one of our CLASSES, or null for something nobody can use. */
export function classOf(tags) {
  const h = tags.highway;
  if (tags.route === 'ferry') return 'ferry';
  if (h === 'crossing') return 'footway';
  if (h === 'road') return 'unclassified';
  return h in CLASS ? h : null; // construction, proposed, disused, raceway, bus_stop...
}

/**
 * { cls, flags, speed } of a way for an edge drawn in the way's own direction,
 * or null if nobody may use it. `tunnelLength` (m) is for exports without
 * access tags: a long road tunnel is closed to walkers and cyclists.
 */
export function tagsToEdge(tags, tunnelLength = 0) {
  const cls = classOf(tags);
  if (!cls) return null;
  const layer = parseFloat(tags.layer) || 0;
  const motor = CAR_ROADS.test(cls);
  const tunnel = (tags.tunnel && !/^(no|building_passage|covered)$/.test(tags.tunnel)) || (tags.tunnel === undefined && layer < 0 && tunnelLength > 60);
  const roundabout = /^(roundabout|circular)$/.test(tags.junction || '');
  const motorway = /^motorway/.test(cls);
  const roadTunnel = tunnel && BIG.test(cls) && tunnelLength > 300;

  // most specific tag wins: foot > access;  motorcar > motor_vehicle > vehicle > access
  const rule = (...keys) => {
    for (const k of keys) {
      const v = tags[k];
      if (YES.test(v || '')) return { ok: true, dest: DEST.test(v) };
      if (NO.test(v || '')) return { ok: false };
    }
    return null;
  };
  const open = { ok: true, dest: false }, shut = { ok: false };
  let foot = rule('foot', 'access');
  let bike = rule('bicycle', 'vehicle', 'access');
  let car = rule('motorcar', 'motor_vehicle', 'vehicle', 'access');
  const fast = motorway || tags.motorroad === 'yes' || roadTunnel || cls === 'busway';
  foot ??= fast ? shut : open;
  if (!bike && fast) bike = shut;
  if (tags['bicycle:conditional'] || (roadTunnel && tags.bicycle === undefined)) bike = shut; // the Queensway lets bikes in at night only
  const push = tags.bicycle === 'dismount' || cls === 'steps' || cls === 'corridor' || (!bike && /^(footway|pedestrian)$/.test(cls));
  // Pavements beside a road tagged bicycle=no may still be walked with a bike; motorways and tunnels may not.
  const canPush = foot.ok && !fast;
  bike ??= open;
  if (motor) car ??= open;
  else car = cls === 'pedestrian' || cls === 'track' ? (rule('motorcar', 'motor_vehicle') ?? shut) : shut;
  if (cls === 'ferry') car = shut;
  if (/^(emergency_access|slipway|airside_road)$/.test(tags.service || '')) car = shut;
  if (tags.service === 'airside_road') foot = bike = shut;

  // One-way for cars; bikes may be let off, and can always be pushed the other way.
  let one = /^(yes|true|1)$/.test(tags.oneway || '') ? 1 : /^(-1|reverse)$/.test(tags.oneway || '') ? -1 : 0;
  if (!one && tags.oneway === undefined && (roundabout || cls === 'motorway')) one = 1;
  if (!motor && cls !== 'pedestrian' && tags.oneway === undefined) one = 0;
  const contraflow =
    tags['oneway:bicycle'] === 'no' || /^opposite/.test(`${tags.cycleway || ''}${tags['cycleway:left'] || ''}${tags['cycleway:right'] || ''}`) || (WALK_WAYS.test(cls) && cls !== 'cycleway' && tags['oneway:bicycle'] === undefined);
  const ride = (dir) => {
    if (push || !bike.ok) return canPush ? 2 : 0;
    if (one && dir !== one && !contraflow) return canPush && !roundabout ? 2 : 0;
    return 1;
  };

  let flags = 0;
  if (foot.ok) flags |= EDGE.FOOT;
  if (car.ok && one !== -1) flags |= EDGE.CAR_F;
  if (car.ok && one !== 1) flags |= EDGE.CAR_B;
  flags |= ride(1) * EDGE.BIKE_F | (ride(-1) * EDGE.BIKE_B);
  if (!(flags & (EDGE.FOOT | EDGE.CAR_F | EDGE.CAR_B | (3 * EDGE.BIKE_F) | (3 * EDGE.BIKE_B)))) return null;
  if (car.dest || foot.dest || DEST.test(tags.access || '')) flags |= EDGE.DEST;
  if (tunnel) flags |= EDGE.TUNNEL;
  if (tags.bridge && tags.bridge !== 'no') flags |= EDGE.BRIDGE;
  if (roundabout) flags |= EDGE.ROUNDABOUT;
  if (ROUGH.test(tags.surface || '') || cls === 'track' && !tags.surface) flags |= EDGE.ROUGH;
  if (COBBLES.test(tags.surface || '')) flags |= EDGE.COBBLES;
  if (tags.toll === 'yes' || /Queensway.*Tunnel|^Kingsway$/.test(tags.name || '') && roadTunnel) flags |= EDGE.TOLL;
  if (tags['access:conditional'] || tags['motor_vehicle:conditional']) flags |= EDGE.TIMED;
  if (tags.sidewalk === 'no' && BIG.test(cls)) flags |= EDGE.NO_PAVEMENT;

  const m = /^(\d+)\s*(mph|km\/h)?$/.exec(tags.maxspeed || '');
  const speed = m ? Math.min(70, Math.round(m[2] === 'mph' || !m[2] ? +m[1] : m[1] / 1.609)) : 0;
  return { cls, flags, speed };
}

/** Barrier nodes: which ones stop a car, or a bike. */
export function nodeFlags(tags) {
  let f = 0;
  const b = tags.barrier;
  const car = tags.motorcar ?? tags.motor_vehicle ?? tags.vehicle ?? tags.access;
  if (b && !YES.test(car || '')) {
    if (/^(bollard|block|cycle_barrier|motorcycle_barrier|stile|kissing_gate|turnstile|jersey_barrier|planter|log|debris|chain|full-height_turnstile|horse_stile)$/.test(b)) f |= NODE.NO_CAR;
    // A gate is shut to cars only when tagged so: many stand open.
    else if (/gate|lift_gate|swing_gate|sliding/.test(b) && NO.test(car || '')) f |= NODE.NO_CAR;
  }
  if (/^(stile|turnstile|full-height_turnstile)$/.test(b || '') && !YES.test(tags.bicycle || '')) f |= NODE.NO_BIKE;
  if (tags.highway === 'traffic_signals') f |= NODE.SIGNALS;
  return f;
}

// ---------------------------------------------------------------------------
// Flags -> seconds
// ---------------------------------------------------------------------------

const KMH = 1 / 3.6;
const MPH = 1.609344 / 3.6;

// Assumed limits (mph) where none is tagged. Most of Liverpool's and Wirral's
// residential streets are 20 mph zones.
const LIMIT = {
  motorway: 70, motorway_link: 50, trunk: 40, trunk_link: 30, primary: 30, primary_link: 30, secondary: 30, secondary_link: 30,
  tertiary: 30, tertiary_link: 30, unclassified: 30, residential: 20, living_street: 10, service: 10, track: 8, pedestrian: 5,
};
/** Average moving speed as a share of the limit, by class: traffic, parked cars, bends. */
const FLOW = {
  motorway: 0.88, motorway_link: 0.8, trunk: 0.78, trunk_link: 0.75, primary: 0.74, primary_link: 0.7, secondary: 0.74, secondary_link: 0.7,
  tertiary: 0.74, tertiary_link: 0.7, unclassified: 0.7, residential: 0.72, living_street: 0.8, service: 0.8, track: 0.8, pedestrian: 0.8,
};
const SIGNAL_WAIT = { drive: 12, cycle: 8, walk: 0 };
const GIVE_WAY = 5; // s, joining or crossing a bigger road

/** How unpleasant a street is to walk or ride along, for the quiet route. */
const NOISE = {
  trunk: 3.2, trunk_link: 3.2, primary: 2.8, primary_link: 2.8, secondary: 2.2, secondary_link: 2.2, tertiary: 1.7, tertiary_link: 1.7,
  unclassified: 1.25, residential: 1.08, living_street: 1, service: 1.1, ferry: 1,
};

const RANK = {
  motorway: 6, motorway_link: 6, trunk: 5, trunk_link: 5, primary: 4, primary_link: 4, secondary: 3, secondary_link: 3, tertiary: 2, tertiary_link: 2,
  unclassified: 1, residential: 1, living_street: 1, service: 0,
};
const byClass = (table, other) => Float32Array.from(Object.keys(CLASS), (c) => table[c] ?? other);
const T_LIMIT = byClass(LIMIT, 20), T_FLOW = byClass(FLOW, 0.7), T_NOISE = byClass(NOISE, 1), T_RANK = byClass(RANK, -1);

/** Metres climbed and lost going a -> b. Zero where the city model doesn't reach. */
export function climb(G, e) {
  const ha = G.h[G.a[e]], hb = G.h[G.b[e]];
  if (ha === NO_HEIGHT || hb === NO_HEIGHT) return [0, 0];
  const d = (hb - ha) / 10, dip = G.dip[e] / 10;
  return [Math.max(0, d) + dip, Math.max(0, -d) + dip];
}

const walkSeconds = (len, up) => len / (WALK_KMH * KMH) + up * WALK_CLIMB_S;

function rideSeconds(len, up, down, cls, flags) {
  let kmh = CYCLE_KMH;
  if (cls === CLASS.path || cls === CLASS.bridleway || cls === CLASS.track) kmh = 13;
  else if (cls === CLASS.footway || cls === CLASS.pedestrian) kmh = 11; // shared with walkers
  else if (cls === CLASS.service) kmh = 14;
  if (flags & EDGE.ROUGH) kmh = Math.min(kmh, 12);
  if (flags & EDGE.COBBLES) kmh = Math.min(kmh, 11);
  const flat = len / (kmh * KMH);
  return Math.max(len / (CYCLE_MAX_KMH * KMH), flat + up * CYCLE_CLIMB_S - down * 1.5);
}

/**
 * Seconds and "cost" (what the search minimises) for every arc.
 * Arc 2e runs a -> b along edge e, arc 2e + 1 runs b -> a. Infinity = not allowed.
 * @returns {{ time: Float32Array, cost: Float32Array, push: Uint8Array, perMetre: number }}
 *   perMetre is the smallest cost of any metre, for the A* estimate.
 */
export function costs(G, mode, variant = 'fast', { ferry = false } = {}) {
  const E = G.a.length;
  const time = new Float32Array(E * 2).fill(Infinity);
  const cost = new Float32Array(E * 2).fill(Infinity);
  const push = new Uint8Array(E * 2);
  let perMetre = Infinity;

  // The biggest road at each junction, and how many streets meet there (for delays).
  let top = null, degree = null;
  if (mode === 'drive') {
    top = new Int8Array(G.lon.length).fill(-1);
    degree = new Uint8Array(G.lon.length);
    for (let e = 0; e < E; e++) {
      if (!(G.flags[e] & (EDGE.CAR_F | EDGE.CAR_B))) continue;
      const r = T_RANK[G.cls[e]];
      for (const n of [G.a[e], G.b[e]]) {
        if (r > top[n]) top[n] = r;
        if (r > 0 && degree[n] < 255) degree[n]++;
      }
    }
  }

  for (let e = 0; e < E; e++) {
    const cls = G.cls[e], flags = G.flags[e], len = G.len[e];
    if (cls === CLASS.ferry && (!ferry || mode === 'drive')) continue;
    const [up, down] = climb(G, e);
    for (let dir = 0; dir < 2; dir++) {
      const arc = e * 2 + dir;
      const u = dir ? down : up, d = dir ? up : down;
      const head = dir ? G.a[e] : G.b[e];
      let t, c;
      if (cls === CLASS.ferry) {
        t = FERRY.wait + FERRY.crossing;
        c = t;
      } else if (mode === 'walk') {
        if (!(flags & EDGE.FOOT)) continue;
        t = walkSeconds(len, u);
        if (cls === CLASS.steps) t = Math.max(t, len / (2.4 * KMH));
        c = t;
        if (variant === 'flat') c += u * 45 + d * 8;
        if (variant === 'quiet') c *= T_NOISE[cls] * (flags & EDGE.NO_PAVEMENT ? 1.5 : 1);
      } else if (mode === 'cycle') {
        const how = (flags >> (dir ? 5 : 3)) & 3;
        if (!how) continue;
        if (how === 2) {
          push[arc] = 1;
          t = cls === CLASS.steps ? len / (1.5 * KMH) + 10 : walkSeconds(len, u);
        } else t = rideSeconds(len, u, d, cls, flags);
        if (G.nflags[head] & NODE.SIGNALS && how === 1) t += SIGNAL_WAIT.cycle;
        c = t;
        if (variant === 'flat') c += u * 50;
        // Pushing isn't noisy, but nobody plans a bike ride to walk it.
        if (variant === 'quiet') c *= how === 2 ? 1.4 : T_NOISE[cls];
      } else {
        if (!(flags & (dir ? EDGE.CAR_B : EDGE.CAR_F))) continue;
        t = len / ((G.speed[e] || T_LIMIT[cls]) * T_FLOW[cls] * MPH);
        if (!(flags & EDGE.ROUNDABOUT)) {
          if (G.nflags[head] & NODE.SIGNALS) t += SIGNAL_WAIT.drive;
          else if (top[head] > T_RANK[cls] && top[head] > 1 && degree[head] > 1) t += GIVE_WAY;
        }
        // Car parks and driveways are legal shortcuts that nobody should be sent through.
        c = variant === 'short' ? len + t * 0.5 : t;
        if (cls === CLASS.service) c = c * 1.5 + 3;
      }
      if (flags & EDGE.DEST) c *= 2.5;
      time[arc] = t;
      cost[arc] = c;
      if (len > 1 && c / len < perMetre) perMetre = c / len;
    }
  }
  return { mode, variant, time, cost, push, perMetre: Number.isFinite(perMetre) ? perMetre : 0 };
}

/** Nodes this kind of traveller cannot pass through. */
export const blockMask = (mode) => (mode === 'drive' ? NODE.NO_CAR : mode === 'cycle' ? NODE.NO_BIKE : 0);
