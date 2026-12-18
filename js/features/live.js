// Live transport, ported from the MetaLiverpool dashboard's Travel page:
// buses, trains and aircraft (Meta Liverpool API /transport/*), vessels (marine
// AIS API /vessels/), road congestion and incidents (Meta Live Traffic API
// /segments, /events). Every request goes through the server's /proxy/<name>/
// allow-list, so no backend address or key reaches the browser.
//
// Upstream -> proxy mapping (see the final section of this header for .env):
//   transport  GET {META_LIVERPOOL_API_URL}/transport/vehicles?mode=&history_s=300&bbox=w,s,e,n
//              -> /proxy/transport/transport/vehicles?...            every 5 s
//   opensky    keyless fallback for aircraft when transport is not configured
//              -> /proxy/opensky/states/all?lamin=..&lomin=..        every 30 s, backs off on 429
//   marine     GET {BACKEND_URL}/api/marine/vessels/  (MARINE_API_URL = .../api/marine/)
//              -> /proxy/marine/vessels/                             every 15 s
//   traffic    GET {LIVE_TRAFFIC_URL}/segments and /events
//              -> /proxy/traffic/segments, /proxy/traffic/events      every 60 s
//
// Rendering: ONE BillboardCollection for every vehicle (canvas-drawn icons,
// rotated to heading), a LabelCollection only for the selected vehicle, one
// batched GroundPolylinePrimitive for congestion and a small BillboardCollection
// for incidents. Positions are interpolated/dead-reckoned between polls like the
// dashboard's playback.ts: buses and API aircraft are drawn a fixed delay behind
// live along their reported track, trains run along their estimated railway
// path, and vehicles without history (OpenSky, AIS) are dead-reckoned from the
// last report for a bounded time. Corrections when a new report arrives are
// eased out over ~1 s instead of jumping.
//
// "Demo mode" (live.demo) synthesises the exact upstream response shapes for a
// few vehicles around Liverpool and feeds them through the same parsers, so the
// rendering can be checked without a backend.

const RAD = Math.PI / 180;
const EARTH_RADIUS_M = 6371000;

/** Area of interest for buses / trains / aircraft: west, south, east, north. */
const BBOX = [-3.35, 53.25, -2.6, 53.6];
/** Liverpool Bay, the Mersey and the Dee (dashboard VESSEL_BOUNDS). */
const VESSEL_BOUNDS = [-4.0, 53.1, -2.6, 53.85];

// Poll intervals (ms), as in the dashboard.
const POLL_MS = { transport: 5000, opensky: 30000, marine: 15000, traffic: 60000 };
const OPENSKY_BACKOFF_MS = 5 * 60000;

// Seconds after the observation before a vehicle is faded (stale) / removed (expired). types.ts
const STALE_AFTER_S = { bus: 120, train: 180, aircraft: 60, vessel: 600 };
const EXPIRE_AFTER_S = { bus: 180, train: 600, aircraft: 120, vessel: 1800 };
// Vehicles with enough history are drawn this far behind live, between known reports. types.ts
const PLAYBACK_DELAY_MS = { bus: 120000, aircraft: 25000, train: 0, vessel: 0 };
// How far past the newest report a vehicle may be projected before it holds.
const MAX_EXTRAPOLATE_S = { bus: 20, aircraft: 45, train: 0, vessel: 120 };
const TRAIN_MAX_FRACTION = 0.95;
/** Time constant (ms) for easing out the jump when a new report moves a vehicle. */
const CORRECTION_TAU_MS = 350;

// Heights above the WGS84 ellipsoid. The geoid is ~52 m above the ellipsoid at Liverpool.
const GEOID_M = 52;
const GROUND_H = 60; // streets in the city centre (~8 m above sea level)
const WATER_H = 53.5; // the Mersey

// Colours. Modes follow the dashboard's dark-theme chart tokens, vessels and
// congestion use its exact palettes (globals.css / live-traffic.ts).
const MODE_COLOURS = { bus: '#14b8a6', train: '#f59e0b', aircraft: '#8b5cf6' };
const VESSEL_COLOURS = {
  cargo: '#008300',
  tanker: '#d55181',
  passenger: '#3987e5',
  fishing: '#c98500',
  service: '#e4e4e7',
  other: '#a1a09a',
};
const VESSEL_LABELS = { cargo: 'Cargo', tanker: 'Tanker', passenger: 'Passenger', fishing: 'Fishing', service: 'Tugs & service', other: 'Other / unknown' };
const CONGESTION = { free: '#7cb342', slow: '#e8a33d', heavy: '#d64545', closed: '#7a1f1f', unknown: '#8a8f98' };
const EVENT_STYLE = {
  Accident: { color: '#d64545', glyph: '!' },
  Closure: { color: '#7a1f1f', glyph: '⛔' },
  Roadworks: { color: '#e8a33d', glyph: '⚒' },
  Congestion: { color: '#ff9f1c', glyph: '≡' },
  Hazard: { color: '#f2c94c', glyph: '⚠' },
  Other: { color: '#8a8f98', glyph: 'i' },
};
const SEVERITY_PX = { Critical: 30, Major: 28, Moderate: 25, Minor: 22 };

const AIRSPACE_ROLE_LABELS = {
  overflight: 'Passing over',
  lpl_arrival: 'Arriving at Liverpool Airport',
  lpl_departure: 'Departing Liverpool Airport',
  lpl_ground: 'On the ground at Liverpool Airport',
  lpl_circuit: 'Near Liverpool Airport',
  other_airport: 'Arriving at or leaving another airport',
  local: 'Low-level flight',
  unknown: 'Unknown',
};
const POSITION_LABELS = {
  reported: 'Reported position',
  route_matched: 'Matched to bus route',
  reporting_point: 'Last reporting location',
  estimated: 'Estimated along the railway',
};
const SOURCE_LABELS = { bods: 'BODS SIRI-VM', adsb_lol: 'ADSB.lol', adsb_fi: 'adsb.fi', network_rail: 'Network Rail TRUST', opensky: 'OpenSky Network' };
const NAV_STATUS = {
  0: 'Under way using engine',
  1: 'At anchor',
  2: 'Not under command',
  3: 'Restricted manoeuvrability',
  4: 'Constrained by draught',
  5: 'Moored',
  6: 'Aground',
  7: 'Engaged in fishing',
  8: 'Under way sailing',
  14: 'AIS-SART active',
};
// Flag state from the MMSI's Maritime Identification Digits, for feeds without a `flag` field.
const MID_FLAGS = {
  232: 'United Kingdom', 233: 'United Kingdom', 234: 'United Kingdom', 235: 'United Kingdom', 250: 'Ireland',
  209: 'Cyprus', 210: 'Cyprus', 212: 'Cyprus', 215: 'Malta', 229: 'Malta', 248: 'Malta', 249: 'Malta', 256: 'Malta',
  211: 'Germany', 218: 'Germany', 219: 'Denmark', 220: 'Denmark', 224: 'Spain', 225: 'Spain', 226: 'France', 227: 'France', 228: 'France',
  230: 'Finland', 236: 'Gibraltar', 244: 'Netherlands', 245: 'Netherlands', 246: 'Netherlands', 247: 'Italy', 255: 'Portugal (Madeira)',
  257: 'Norway', 258: 'Norway', 259: 'Norway', 263: 'Portugal', 265: 'Sweden', 266: 'Sweden', 273: 'Russia', 305: 'Antigua and Barbuda',
  308: 'Bahamas', 309: 'Bahamas', 311: 'Bahamas', 319: 'Cayman Islands', 351: 'Panama', 352: 'Panama', 353: 'Panama', 354: 'Panama',
  355: 'Panama', 356: 'Panama', 357: 'Panama', 370: 'Panama', 371: 'Panama', 372: 'Panama', 373: 'Panama', 477: 'Hong Kong',
  538: 'Marshall Islands', 563: 'Singapore', 564: 'Singapore', 565: 'Singapore', 566: 'Singapore', 636: 'Liberia', 637: 'Liberia',
};

const LAYERS = [
  { key: 'live.buses', mode: 'bus', label: 'Buses', cost: 'low' },
  { key: 'live.trains', mode: 'train', label: 'Trains', cost: 'low' },
  { key: 'live.aircraft', mode: 'aircraft', label: 'Aircraft', cost: 'low' },
  { key: 'live.vessels', mode: 'vessel', label: 'Vessels', cost: 'low' },
  { key: 'live.traffic', label: 'Traffic congestion', cost: 'medium' },
  { key: 'live.incidents', label: 'Incidents', cost: 'low' },
];
const MODE_KEY = { bus: 'live.buses', train: 'live.trains', aircraft: 'live.aircraft', vessel: 'live.vessels' };
const MODE_NAMES = { bus: 'Bus', train: 'Train', aircraft: 'Aircraft', vessel: 'Vessel' };
/** 'live.motion' choices: how often moving vehicles are redrawn. */
const MOTION = { smooth: 0, balanced: 10, saver: 3 };

// ---------------------------------------------------------------- small helpers

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v) => (finite(v) ? v : null);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const record = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {});
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Equirectangular distance in metres (same as the dashboard / meta_cron). */
function metres(a, b) {
  const y = (b[1] - a[1]) * RAD * EARTH_RADIUS_M;
  const x = (b[0] - a[0]) * RAD * EARTH_RADIUS_M * Math.cos(((a[1] + b[1]) / 2) * RAD);
  return Math.hypot(x, y);
}
function bearing(a, b) {
  const x = (b[0] - a[0]) * Math.cos(((a[1] + b[1]) / 2) * RAD);
  return ((Math.atan2(x, b[1] - a[1]) / RAD) % 360 + 360) % 360;
}
/** Move `dist` metres from lon/lat along a compass heading. */
function project(lon, lat, headingDeg, dist) {
  const h = headingDeg * RAD;
  return [lon + (dist * Math.sin(h)) / (EARTH_RADIUS_M * Math.cos(lat * RAD)) / RAD, lat + (dist * Math.cos(h)) / EARTH_RADIUS_M / RAD];
}
function lerpAngle(a, b, f) {
  const d = ((b - a + 540) % 360) - 180;
  return (a + d * f + 360) % 360;
}
/** The marine API sends naive ISO timestamps that are UTC. */
function utc(value) {
  const s = str(value);
  if (!s) return NaN;
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}Z`);
}
function ageLabel(age) {
  return age < 60 ? `${Math.floor(age)} s ago` : `${Math.floor(age / 60)} min ${Math.floor(age % 60)} s ago`;
}

/** A polyline measured in metres, for placing a distance-along back onto the map. */
class Path {
  constructor(coords, cumulative) {
    this.points = [];
    for (const p of coords) {
      const last = this.points[this.points.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) this.points.push([p[0], p[1]]);
    }
    if (cumulative && cumulative.length === this.points.length) this.cumulative = cumulative;
    else {
      this.cumulative = [0];
      for (let i = 1; i < this.points.length; i++) this.cumulative.push(this.cumulative[i - 1] + metres(this.points[i - 1], this.points[i]));
    }
  }
  get length() {
    return this.cumulative[this.cumulative.length - 1] || 0;
  }
  pointAt(along) {
    const { points, cumulative } = this;
    if (points.length < 2) return points[0] || [0, 0];
    const target = clamp(along, 0, this.length);
    let lo = 1;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    const span = cumulative[lo] - cumulative[lo - 1];
    const f = span > 0 ? (target - cumulative[lo - 1]) / span : 1;
    const a = points[lo - 1];
    const b = points[lo];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }
  /** Direction of travel at a distance, smoothed over a few metres so it turns through corners. */
  headingAt(along) {
    return bearing(this.pointAt(along - 6), this.pointAt(along + 6));
  }
}

/** Dashboard vessel-markers.ts categories. Order matters: "Cargo, Hazardous A" is cargo, not tanker. */
function vesselCategory(type) {
  const t = String(type || '').toLowerCase();
  if (!t) return 'other';
  if (t.includes('fishing')) return 'fishing';
  if (t.includes('cargo')) return 'cargo';
  if (t.includes('tanker')) return 'tanker';
  if (t.includes('passenger') || t.includes('high-speed') || t.includes('(hsc)') || t.includes('ferry') || t.includes('cruise')) return 'passenger';
  if (/tug|towing|pilot|search and rescue|port tender|dredg|diving|law enforcement|military|medical|anti-pollution|underwater/.test(t)) return 'service';
  return 'other';
}

function congestionBand(p) {
  if (p.road_closure) return 'closed';
  if (p.stale || !finite(p.congestion_ratio)) return 'unknown';
  return p.congestion_ratio >= 0.8 ? 'free' : p.congestion_ratio >= 0.5 ? 'slow' : 'heavy';
}

// ---------------------------------------------------------------- parsers (upstream shapes -> records)

/**
 * Meta Liverpool /transport/vehicles FeatureCollection -> vehicle records.
 * Mirrors meta-api.ts toVehicle(): malformed features are dropped.
 */
function parseFleet(body) {
  const b = record(body);
  if (!Array.isArray(b.features)) throw new Error('unexpected fleet response');
  const out = [];
  for (const item of b.features) {
    const f = record(item);
    const p = record(f.properties);
    const c = record(f.geometry).coordinates;
    const id = str(p.vehicle_id);
    const mode = str(p.mode);
    if (!id || !['bus', 'train', 'aircraft'].includes(mode) || !Array.isArray(c)) continue;
    const lon = Number(c[0]);
    const lat = Number(c[1]);
    const t = Date.parse(str(p.observed_at) || '');
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || !Number.isFinite(t)) continue;
    const track = [];
    for (const pt of Array.isArray(f.track) ? f.track : []) {
      if (!Array.isArray(pt)) continue;
      const [tt, lo, la, , hd, sp] = pt;
      if (finite(tt) && finite(lo) && finite(la)) track.push({ t: tt, lon: lo, lat: la, heading: num(hd), speed: num(sp), alt: null });
    }
    let estimate = null;
    const e = record(p.estimate);
    if (mode === 'train' && Array.isArray(e.path) && e.path.length >= 2 && Number.isFinite(Date.parse(e.departed_at)) && finite(e.expected_run_s) && e.expected_run_s > 0) {
      const cumulative = Array.isArray(e.cumulative_m) && e.cumulative_m.length === e.path.length ? e.cumulative_m : null;
      estimate = { path: new Path(e.path, cumulative), departed: Date.parse(e.departed_at), run: e.expected_run_s, from: str(e.from), to: str(e.to) };
    }
    const flags = typeof p.flags === 'string' ? p.flags.split(',').filter(Boolean) : Array.isArray(p.flags) ? p.flags : [];
    const known = new Set(['vehicle_id', 'mode', 'label', 'operator', 'source', 'observed_at', 'received_at', 'heading', 'speed_kmh', 'altitude_m', 'route_id', 'destination', 'delay_minutes', 'airspace_role', 'estimate', 'flags', 'raw_lon', 'raw_lat', 'position_basis', 'confidence', 'location', 'next_location', 'event', 'platform', 'age_s', 'stale', 'id', 'timestamp', 'route_progress_m', 'snap_distance_m']);
    const metadata = {};
    for (const [k, v] of Object.entries(p)) if (!known.has(k) && v !== null && v !== '') metadata[k] = v;
    out.push({
      id,
      mode,
      label: str(p.label) || id,
      operator: str(p.operator) || '',
      source: SOURCE_LABELS[p.source] || String(p.source ?? ''),
      lon,
      lat,
      t,
      heading: num(p.heading),
      speed: num(p.speed_kmh),
      alt: num(p.altitude_m),
      routeId: str(p.route_id),
      destination: str(p.destination),
      delay: num(p.delay_minutes),
      airspaceRole: str(p.airspace_role),
      basis: estimate ? 'estimated' : str(p.position_basis) || 'reported',
      location: str(p.location),
      nextLocation: str(p.next_location),
      platform: str(p.platform),
      event: str(p.event),
      flags,
      onGround: flags.includes('on_ground'),
      estimate,
      track,
      metadata,
    });
  }
  const props = record(b.properties);
  const serverTime = Date.parse(str(props.server_time) || '');
  return { vehicles: out, serverTime: Number.isFinite(serverTime) ? serverTime : null };
}

/** Marine API latest-positions GeoJSON (/api/marine/vessels/) -> vessel records. Mirrors vessels.ts. */
function parseVessels(body) {
  const items = record(body).features;
  if (!Array.isArray(items)) throw new Error('vessel response has no features array');
  const out = [];
  for (const item of items) {
    const f = record(item);
    const p = record(f.properties);
    const c = record(f.geometry).coordinates;
    if (!Array.isArray(c) || !finite(c[0]) || !finite(c[1])) continue;
    const [lon, lat] = c;
    if (lon < VESSEL_BOUNDS[0] || lon > VESSEL_BOUNDS[2] || lat < VESSEL_BOUNDS[1] || lat > VESSEL_BOUNDS[3]) continue;
    const mmsi = finite(p.mmsi) ? String(p.mmsi) : str(p.mmsi) || '';
    const t = utc(p.timestamp);
    if (!/^\d{1,12}$/.test(mmsi) || !Number.isFinite(t)) continue;
    // Heading 511 and COG 360 mean "not available".
    const heading = finite(p.heading) && p.heading >= 0 && p.heading < 360 ? p.heading : finite(p.cog) && p.cog >= 0 && p.cog < 360 ? p.cog : null;
    const sog = finite(p.sog) && p.sog >= 0 && p.sog < 102.3 ? p.sog : null;
    const status = finite(p.nav_status) ? NAV_STATUS[p.nav_status] : null;
    const category = vesselCategory(p.type);
    out.push({
      id: `vessel:${mmsi}`,
      mode: 'vessel',
      label: str(p.name) || `MMSI ${mmsi}`,
      operator: str(p.type) || 'Vessel',
      source: 'AIS via Meta Liverpool marine API',
      lon,
      lat,
      t,
      heading,
      speed: sog === null ? null : sog * 1.852,
      alt: null,
      destination: str(p.destination),
      category,
      // Moored / at anchor: hold still, never dead-reckon.
      stationary: p.nav_status === 1 || p.nav_status === 5,
      vessel: {
        mmsi,
        callsign: str(p.callsign),
        type: str(p.type),
        status,
        sogKn: sog,
        cog: finite(p.cog) && p.cog < 360 ? p.cog : null,
        flag: str(p.flag) || MID_FLAGS[Number(mmsi.slice(0, 3))] || null,
        imo: str(p.imo) || (finite(p.imo) ? String(p.imo) : null),
        length: num(p.length),
        width: num(p.width),
        draught: num(p.draught),
      },
      track: [],
    });
  }
  return out;
}

/** OpenSky /states/all -> the Meta Liverpool fleet shape, so it goes through parseFleet(). */
function openSkyToFleet(body) {
  const states = Array.isArray(record(body).states) ? body.states : [];
  const features = [];
  for (const s of states) {
    if (!Array.isArray(s)) continue;
    const [icao, callsign, country, tPos, lastContact, lon, lat, baro, onGround, velocity, track, vrate, , geo, squawk] = s;
    const t = finite(tPos) ? tPos : lastContact;
    if (!finite(lon) || !finite(lat) || !finite(t) || !icao) continue;
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: {
        vehicle_id: `aircraft:${icao}`,
        mode: 'aircraft',
        label: str(callsign) || String(icao).toUpperCase(),
        operator: str(country) || '',
        source: 'opensky',
        observed_at: new Date(t * 1000).toISOString(),
        heading: num(track),
        speed_kmh: finite(velocity) ? velocity * 3.6 : null,
        altitude_m: onGround ? 0 : num(baro) ?? num(geo),
        flags: onGround ? 'on_ground' : '',
        icao24: icao,
        squawk: str(squawk),
        vertical_rate_ms: num(vrate),
      },
    });
  }
  return { type: 'FeatureCollection', features, properties: { generated_at: new Date().toISOString() } };
}

function featureCollection(body) {
  const b = record(body);
  return b.type === 'FeatureCollection' && Array.isArray(b.features) ? b.features : null;
}

// ---------------------------------------------------------------- demo data (upstream response shapes)

const DEMO_BUS_ROUTES = [
  { route: '14', operator: 'Arriva Merseyside', from: 'Queen Square', to: 'Croxteth', kmh: 22, coords: [[-2.9832, 53.4085], [-2.98, 53.412], [-2.9772, 53.417], [-2.9735, 53.423], [-2.969, 53.429], [-2.964, 53.435]] },
  { route: '86', operator: 'Arriva Merseyside', from: 'Liverpool ONE', to: 'Garston', kmh: 24, coords: [[-2.988, 53.4025], [-2.98, 53.401], [-2.973, 53.4], [-2.966, 53.3985], [-2.956, 53.395], [-2.944, 53.39], [-2.933, 53.385]] },
  { route: '10', operator: 'Stagecoach Merseyside', from: 'Queen Square', to: 'St Helens', kmh: 26, coords: [[-2.9832, 53.4085], [-2.976, 53.408], [-2.965, 53.409], [-2.95, 53.411], [-2.935, 53.414]] },
  { route: 'C1', operator: 'Stagecoach Merseyside', from: 'Albert Dock', to: 'Princes Dock', kmh: 18, coords: [[-2.9935, 53.3992], [-2.9932, 53.4035], [-2.9925, 53.4075], [-2.9938, 53.4112], [-2.9958, 53.4148]] },
];
const DEMO_RAIL_LINES = [
  { name: 'Northern line', operator: 'Merseyrail', kmh: 55, stations: [['Liverpool Central', -2.9794, 53.4045], ['Moorfields', -2.9893, 53.4086], ['Sandhills', -2.9878, 53.4298], ['Bank Hall', -2.9876, 53.4385], ['Bootle Oriel Road', -2.9955, 53.4465]] },
  { name: 'City line', operator: 'Northern', kmh: 70, stations: [['Liverpool Lime Street', -2.9775, 53.4074], ['Edge Hill', -2.9466, 53.4026], ['Wavertree Technology Park', -2.9218, 53.405], ['Broad Green', -2.893, 53.4065]] },
  { name: 'Wirral line', operator: 'Merseyrail', kmh: 50, stations: [['James Street', -2.9921, 53.4047], ['Hamilton Square', -3.0137, 53.3946], ['Birkenhead Central', -3.0185, 53.388], ['Green Lane', -3.0163, 53.3797]] },
];
const DEMO_AIRCRAFT = [
  { id: 'demo-arr', label: 'EZY61KD', operator: 'easyJet', role: 'lpl_arrival', kmh: 270, alt: [1300, 40], coords: [[-2.5, 53.372], [-2.835, 53.3365]], destination: 'Liverpool (LPL)' },
  { id: 'demo-dep', label: 'RYR4ZP', operator: 'Ryanair', role: 'lpl_departure', kmh: 320, alt: [30, 2600], coords: [[-2.855, 53.3335], [-3.1, 53.36], [-3.4, 53.42]], destination: 'Dublin (DUB)' },
  { id: 'demo-ovf', label: 'BAW1442', operator: 'British Airways', role: 'overflight', kmh: 820, alt: [10970, 10970], coords: [[-3.4, 53.58], [-2.55, 53.27]], destination: 'London Heathrow' },
];
// The Mersey's channel, from Garston up to the Crosby channel.
const DEMO_CHANNEL = [[-2.985, 53.372], [-2.998, 53.388], [-3.004, 53.4], [-3.009, 53.41], [-3.018, 53.422], [-3.03, 53.436], [-3.045, 53.451], [-3.08, 53.466], [-3.15, 53.485]];
const DEMO_VESSELS = [
  { mmsi: 235008110, name: 'ROYAL IRIS OF THE MERSEY', type: 'Passenger', kn: 8, callsign: 'MFRY1', destination: 'SEACOMBE', loop: true, coords: [[-2.9985, 53.4045], [-3.0115, 53.4088], [-3.0095, 53.3938], [-2.9985, 53.4045]] },
  { mmsi: 248315000, name: 'ATLANTIC SPIRIT', type: 'Cargo', kn: 9, callsign: '9HA4410', destination: 'GBLIV > IEDUB', coords: DEMO_CHANNEL },
  { mmsi: 232004812, name: 'SVITZER BIDSTON', type: 'Tug', kn: 6, callsign: 'MLKT6', destination: 'LIVERPOOL', coords: [[-3.0105, 53.425], [-3.02, 53.4335], [-3.028, 53.4405]] },
  { mmsi: 250001234, name: 'SEA HARVEST', type: 'Fishing', kn: 3.5, callsign: 'EIRX2', destination: 'FLEETWOOD', coords: [[-3.25, 53.5], [-3.31, 53.52], [-3.36, 53.505]] },
  { mmsi: 636019871, name: 'MERSEY TRADER', type: 'Tanker', kn: 0, callsign: 'D5XY7', destination: 'TRANMERE', moored: true, coords: [[-3.0055, 53.3815]] },
];
const DEMO_SEGMENTS = [
  { id: 'a5036-strand', road: 'A5036', name: 'The Strand', dir: 'Northbound', free: 30, base: 0.62, coords: [[-2.9935, 53.3985], [-2.9932, 53.4035], [-2.9925, 53.4075], [-2.9937, 53.411]] },
  { id: 'a59-scotland', road: 'A59', name: 'Scotland Road', dir: 'Northbound', free: 30, base: 0.38, coords: [[-2.981, 53.412], [-2.9775, 53.418], [-2.974, 53.424], [-2.97, 53.43]] },
  { id: 'a5047-edge', road: 'A5047', name: 'Edge Lane', dir: 'Eastbound', free: 30, base: 0.9, coords: [[-2.966, 53.406], [-2.952, 53.406], [-2.938, 53.407], [-2.92, 53.409]] },
  { id: 'a5058-queens', road: 'A5058', name: 'Queens Drive', dir: 'Southbound', free: 40, base: 0.85, coords: [[-2.937, 53.432], [-2.928, 53.42], [-2.923, 53.408], [-2.92, 53.395]] },
  { id: 'a562-parliament', road: 'A562', name: 'Upper Parliament Street', dir: 'Eastbound', free: 30, base: 0.5, closed: true, coords: [[-2.988, 53.396], [-2.978, 53.3975], [-2.968, 53.399]] },
  { id: 'a565-derby', road: 'A565', name: 'Derby Road', dir: 'Northbound', free: 30, base: 0.7, stale: true, coords: [[-2.9985, 53.4155], [-3.0005, 53.425], [-3.0025, 53.435]] },
];
const DEMO_EVENTS = [
  { id: 'ev-acc', type: 'Accident', severity: 'Major', lon: -2.9758, lat: 53.421, desc: 'Collision, lane 1 blocked', roads: ['A59'], delay: 540 },
  { id: 'ev-rw', type: 'Roadworks', severity: 'Moderate', lon: -2.945, lat: 53.4063, desc: 'Resurfacing works', roads: ['A5047'], delay: 120 },
  { id: 'ev-clo', type: 'Closure', severity: 'Critical', lon: -2.981, lat: 53.3972, desc: 'Road closed for an event', roads: ['A562'], delay: null },
  { id: 'ev-haz', type: 'Hazard', severity: 'Minor', lon: -2.9265, lat: 53.416, desc: 'Debris on the road', roads: ['A5058'], delay: 0 },
  { id: 'ev-jam', type: 'Congestion', severity: 'Moderate', lon: -2.993, lat: 53.4055, desc: 'Queuing traffic', roads: ['A5036'], delay: 300 },
];

/** Ping-pong along a path: position, heading and direction at time t (s). */
function pingPong(path, mps, t, phase = 0) {
  const L = path.length;
  if (L <= 0 || mps <= 0) return { p: path.pointAt(0), heading: null, forward: true, along: 0 };
  const d = (mps * t + phase * L) % (2 * L);
  const forward = d <= L;
  const along = forward ? d : 2 * L - d;
  const h = path.headingAt(along);
  return { p: path.pointAt(along), heading: forward ? h : (h + 180) % 360, forward, along };
}

const demo = {
  _paths: new Map(),
  path(key, coords) {
    if (!this._paths.has(key)) this._paths.set(key, new Path(coords));
    return this._paths.get(key);
  },

  /** A /transport/vehicles response for the requested modes. */
  fleet(modes, now = Date.now()) {
    const features = [];
    const feature = (props, lon, lat, track) => features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: props, track });
    if (modes.includes('bus')) {
      // Buses report every 30 s with ~5 s latency; 300 s of history like history_s=300.
      const tObs = Math.floor(now / 30000) * 30000 - 5000;
      DEMO_BUS_ROUTES.forEach((r, ri) => {
        const path = this.path(`bus${ri}`, r.coords);
        for (let k = 0; k < 2; k++) {
          const at = (tMs) => pingPong(path, r.kmh / 3.6, tMs / 1000, k * 0.5 + ri * 0.13);
          const track = [];
          for (let s = 10; s >= 0; s--) {
            const tt = tObs - s * 30000;
            const q = at(tt);
            track.push([tt, q.p[0], q.p[1], q.along, Math.round(q.heading), r.kmh]);
          }
          const q = at(tObs);
          feature(
            {
              vehicle_id: `bus:${r.operator.split(' ')[0].toUpperCase()}:${r.route}-${k + 1}`,
              mode: 'bus',
              label: r.route,
              operator: r.operator,
              source: 'bods',
              observed_at: new Date(tObs).toISOString(),
              received_at: new Date(tObs + 3000).toISOString(),
              heading: Math.round(q.heading),
              speed_kmh: r.kmh,
              altitude_m: null,
              route_id: `${r.route}`,
              destination: q.forward ? r.to : r.from,
              delay_minutes: [0, 3, -1, 6][(ri + k) % 4],
              position_basis: 'route_matched',
            },
            q.p[0],
            q.p[1],
            track,
          );
        }
      });
    }
    if (modes.includes('train')) {
      DEMO_RAIL_LINES.forEach((line, li) => {
        const legs = [];
        const st = line.stations;
        for (let i = 0; i < st.length - 1; i++) legs.push([st[i], st[i + 1]]);
        for (let i = st.length - 1; i > 0; i--) legs.push([st[i], st[i - 1]]);
        const dwell = 40;
        const mps = line.kmh / 3.6;
        const runs = legs.map(([a, b]) => metres([a[1], a[2]], [b[1], b[2]]) / mps);
        const cycle = runs.reduce((s, r) => s + r + dwell, 0);
        let t = (now / 1000 + li * 97) % cycle;
        const cycleStart = now - t * 1000;
        let start = 0;
        for (let i = 0; i < legs.length; i++) {
          const [a, b] = legs[i];
          if (t < dwell + runs[i]) {
            const departed = cycleStart + (start + dwell) * 1000;
            const running = t >= dwell;
            const path = [[a[1], a[2]], [(a[1] + b[1]) / 2, (a[2] + b[2]) / 2], [b[1], b[2]]];
            feature(
              {
                vehicle_id: `train:${line.name.replace(/\W/g, '')}`,
                mode: 'train',
                label: `${line.name} to ${legs[i][1][0]}`,
                operator: line.operator,
                source: 'network_rail',
                observed_at: new Date(running ? departed : cycleStart + start * 1000).toISOString(),
                heading: null,
                speed_kmh: null,
                altitude_m: null,
                destination: i < st.length - 1 ? st[st.length - 1][0] : st[0][0],
                delay_minutes: li === 1 ? 4 : 0,
                position_basis: 'reporting_point',
                location: a[0],
                next_location: b[0],
                event: running ? 'Departure' : 'Arrival',
                platform: String(1 + (i % 2)),
                estimate: running ? { path, cumulative_m: null, departed_at: new Date(departed).toISOString(), expected_run_s: runs[i], from: a[0], to: b[0] } : null,
              },
              a[1],
              a[2],
              [],
            );
            break;
          }
          t -= dwell + runs[i];
          start += dwell + runs[i];
        }
      });
    }
    if (modes.includes('aircraft')) {
      // Aircraft report every 5 s; each pass along its path is a new flight (id per cycle).
      const tObs = Math.floor(now / 5000) * 5000 - 2000;
      for (const a of DEMO_AIRCRAFT) {
        const path = this.path(a.id, a.coords);
        const dur = (path.length / (a.kmh / 3.6)) * 1000;
        const cycle = Math.floor(tObs / dur);
        const at = (tt) => {
          const f = (tt - cycle * dur) / dur;
          const p = path.pointAt(f * path.length);
          return { p, heading: path.headingAt(f * path.length), alt: a.alt[0] + (a.alt[1] - a.alt[0]) * f };
        };
        const track = [];
        for (let s = 12; s >= 0; s--) {
          const tt = tObs - s * 5000;
          if (tt < cycle * dur) continue;
          const q = at(tt);
          track.push([tt, q.p[0], q.p[1], null, Math.round(q.heading), a.kmh]);
        }
        const q = at(tObs);
        feature(
          {
            vehicle_id: `aircraft:${a.id}-${cycle % 1000}`,
            mode: 'aircraft',
            label: a.label,
            operator: a.operator,
            source: 'adsb_lol',
            observed_at: new Date(tObs).toISOString(),
            heading: Math.round(q.heading),
            speed_kmh: a.kmh,
            altitude_m: Math.round(q.alt),
            destination: a.destination,
            airspace_role: a.role,
          },
          q.p[0],
          q.p[1],
          track,
        );
      }
    }
    return { type: 'FeatureCollection', features, properties: { generated_at: new Date(now).toISOString(), server_time: new Date(now).toISOString() } };
  },

  /** A marine /vessels/ response (naive UTC timestamps, knots, heading 511 = none). */
  vessels(now = Date.now()) {
    const tObs = Math.floor(now / 30000) * 30000 - 8000;
    const features = DEMO_VESSELS.map((v, i) => {
      const path = this.path(`v${i}`, v.coords);
      let p = v.coords[0];
      let heading = 511;
      let cog = 360;
      if (!v.moored) {
        const mps = (v.kn * 1852) / 3600;
        if (v.loop) {
          const along = ((mps * tObs) / 1000) % path.length;
          p = path.pointAt(along);
          heading = path.headingAt(along);
        } else {
          const q = pingPong(path, mps, tObs / 1000, i * 0.3);
          p = q.p;
          heading = q.heading;
        }
        cog = Math.round(heading * 10) / 10;
        heading = Math.round(heading);
      }
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [p[0], p[1]] },
        properties: {
          mmsi: String(v.mmsi),
          name: v.name,
          callsign: v.callsign,
          type: v.type,
          sog: v.kn,
          cog,
          heading,
          nav_status: v.moored ? 5 : v.type === 'Fishing' ? 7 : 0,
          timestamp: new Date(tObs).toISOString().slice(0, 19),
          destination: v.destination,
        },
      };
    });
    return { type: 'FeatureCollection', features };
  },

  segments(now = Date.now()) {
    const t = now / 1000;
    const iso = new Date(Math.floor(now / 1200000) * 1200000).toISOString();
    return {
      type: 'FeatureCollection',
      features: DEMO_SEGMENTS.map((s, i) => {
        const ratio = clamp(s.base + 0.12 * Math.sin(t / 600 + i), 0.1, 1);
        const cur = Math.round(s.free * ratio);
        const len = new Path(s.coords).length;
        return {
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: s.coords },
          properties: {
            segment_id: s.id,
            road_name: s.name,
            road: s.road,
            direction: s.dir,
            current_speed_mph: s.closed ? 0 : cur,
            free_flow_speed_mph: s.free,
            current_travel_time_s: Math.round(len / ((Math.max(cur, 1) * 1609) / 3600)),
            free_flow_travel_time_s: Math.round(len / ((s.free * 1609) / 3600)),
            congestion_ratio: Math.round(ratio * 100) / 100,
            confidence: 0.9,
            road_closure: !!s.closed,
            last_updated: iso,
            stale: !!s.stale,
          },
        };
      }),
    };
  },

  events(now = Date.now()) {
    return {
      type: 'FeatureCollection',
      features: DEMO_EVENTS.map((e) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [e.lon, e.lat] },
        properties: {
          event_id: e.id,
          source: 'tomtom',
          event_type: e.type,
          severity: e.severity,
          description: e.desc,
          delay_seconds: e.delay,
          length_m: 400,
          road_numbers: e.roads,
          from: null,
          to: null,
          start_time: new Date(now - 3600000).toISOString(),
          end_time: null,
          last_seen: new Date(now - 120000).toISOString(),
          source_attribution: 'TomTom (demo)',
        },
      })),
    };
  },
};

// ---------------------------------------------------------------- canvas icons

const ICON_PX = 64; // drawn size; billboards are displayed smaller (crisp on HiDPI)

function makeCanvas() {
  const c = document.createElement('canvas');
  c.width = c.height = ICON_PX;
  return c;
}

/** Icons point "up" (north); billboards are rotated to the heading. */
function drawIcon(key) {
  const c = makeCanvas();
  const g = c.getContext('2d');
  const s = ICON_PX;
  const m = s / 2;
  g.lineJoin = 'round';
  const [kind, variant, noHead] = key.split(':');
  const outline = 'rgba(15,14,20,0.9)';
  if (kind === 'aircraft') {
    // Plane silhouette, nose up.
    g.translate(m, m);
    g.scale(s / 64, s / 64);
    g.beginPath();
    g.moveTo(0, -28);
    g.quadraticCurveTo(4, -24, 4, -14);
    g.lineTo(4, -6);
    g.lineTo(28, 6);
    g.lineTo(28, 11);
    g.lineTo(4, 5);
    g.lineTo(3, 18);
    g.lineTo(11, 24);
    g.lineTo(11, 28);
    g.lineTo(0, 25);
    g.lineTo(-11, 28);
    g.lineTo(-11, 24);
    g.lineTo(-3, 18);
    g.lineTo(-4, 5);
    g.lineTo(-28, 11);
    g.lineTo(-28, 6);
    g.lineTo(-4, -6);
    g.lineTo(-4, -14);
    g.quadraticCurveTo(-4, -24, 0, -28);
    g.closePath();
    g.lineWidth = 4;
    g.strokeStyle = outline;
    g.stroke();
    g.fillStyle = variant === 'ground' ? '#a9a6bd' : MODE_COLOURS.aircraft;
    g.fill();
    g.lineWidth = 1.5;
    g.strokeStyle = 'rgba(255,255,255,0.9)';
    g.stroke();
    return c;
  }
  if (kind === 'vessel') {
    const colour = VESSEL_COLOURS[variant] || VESSEL_COLOURS.other;
    const hollow = variant === 'other';
    g.translate(m, m);
    g.scale(s / 64, s / 64);
    g.beginPath();
    if (noHead) {
      g.arc(0, 0, 11, 0, Math.PI * 2);
    } else {
      // Pointed hull, bow up (like the dashboard's vessel markers).
      g.moveTo(0, -27);
      g.lineTo(11, -8);
      g.lineTo(10, 22);
      g.lineTo(-10, 22);
      g.lineTo(-11, -8);
      g.closePath();
    }
    g.lineWidth = 5;
    g.strokeStyle = outline;
    g.stroke();
    if (!hollow) {
      g.fillStyle = colour;
      g.fill();
    }
    g.lineWidth = hollow ? 3.5 : 1.5;
    g.strokeStyle = hollow ? colour : 'rgba(255,255,255,0.85)';
    g.stroke();
    return c;
  }
  // Bus (circle) and train (rounded square), with a pointer for the heading.
  const colour = MODE_COLOURS[kind] || '#888';
  g.translate(m, m);
  g.scale(s / 64, s / 64);
  const body = () => {
    g.beginPath();
    if (kind === 'train') {
      const r = 7;
      const w = 17;
      g.moveTo(-w + r, -w);
      g.arcTo(w, -w, w, w, r);
      g.arcTo(w, w, -w, w, r);
      g.arcTo(-w, w, -w, -w, r);
      g.arcTo(-w, -w, w, -w, r);
      g.closePath();
    } else {
      g.arc(0, 0, 18, 0, Math.PI * 2);
    }
  };
  if (!noHead) {
    g.beginPath();
    g.moveTo(0, -31);
    g.lineTo(11, -14);
    g.lineTo(-11, -14);
    g.closePath();
    g.lineWidth = 5;
    g.strokeStyle = outline;
    g.stroke();
    g.fillStyle = '#ffffff';
    g.fill();
  }
  body();
  g.lineWidth = 5;
  g.strokeStyle = outline;
  g.stroke();
  g.fillStyle = colour;
  g.fill();
  g.lineWidth = 2.5;
  g.strokeStyle = '#ffffff';
  g.stroke();
  // A symmetric inner mark that still reads when rotated.
  g.fillStyle = 'rgba(255,255,255,0.95)';
  if (kind === 'train') {
    g.fillRect(-8, -3, 16, 6);
  } else {
    g.beginPath();
    g.arc(0, 0, 5, 0, Math.PI * 2);
    g.fill();
  }
  return c;
}

/** Incident marker: an upright rounded badge with a glyph. */
function drawEventIcon(type) {
  const style = EVENT_STYLE[type] || EVENT_STYLE.Other;
  const c = makeCanvas();
  const g = c.getContext('2d');
  const m = ICON_PX / 2;
  g.beginPath();
  if (type === 'Hazard') {
    g.moveTo(m, 5);
    g.lineTo(ICON_PX - 5, ICON_PX - 9);
    g.lineTo(5, ICON_PX - 9);
    g.closePath();
  } else {
    g.arc(m, m, m - 5, 0, Math.PI * 2);
  }
  g.fillStyle = style.color;
  g.fill();
  g.lineWidth = 4;
  g.strokeStyle = '#ffffff';
  g.stroke();
  g.fillStyle = type === 'Hazard' ? '#25232d' : '#ffffff';
  g.font = `bold ${type === 'Hazard' ? 26 : 30}px "Segoe UI Symbol", "Segoe UI", sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(type === 'Hazard' ? '!' : style.glyph, m, type === 'Hazard' ? m + 7 : m + 1);
  return c;
}

// ---------------------------------------------------------------- the feature

export default {
  id: 'live',
  title: 'Live transport',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, events, render } = ctx;
    const { Cartesian3, Cartographic, Color, NearFarScalar, VerticalOrigin } = Cesium;

    // ---- which proxies the server has configured ----
    let proxies = {};
    try {
      const res = await fetch('config.json', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
      if (res.ok) proxies = record((await res.json()).proxies);
    } catch {
      /* old server or offline: treat every backend as unconfigured */
    }
    const configured = { transport: !!proxies.transport, marine: !!proxies.marine, traffic: !!proxies.traffic, opensky: proxies.opensky !== false };

    // ---- settings ----
    settings.define('live.buses', false, { resetBefore: 3 });
    settings.define('live.trains', false, { resetBefore: 3 });
    // All off by default. Aircraft without the transport API use OpenSky, a
    // third-party service with a small anonymous quota.
    settings.define('live.aircraft', false, { resetBefore: 3 });
    settings.define('live.vessels', false, { resetBefore: 3 });
    settings.define('live.traffic', false, { resetBefore: 3 });
    settings.define('live.incidents', false, { resetBefore: 3 });
    settings.define('live.motion', 'balanced', { presets: { low: 'saver', medium: 'balanced', high: 'smooth' } });
    settings.define('live.demo', false);

    const isDemo = () => !!settings.get('live.demo');
    const on = (key) => !!settings.get(key);
    const modeOn = (mode) => on(MODE_KEY[mode]);

    // ---- styles (prefixed with the feature id) ----
    if (!document.getElementById('live-style')) {
      document.head.append(
        ui.el('style', {
          id: 'live-style',
          text: `
.live-hint { color: var(--muted); font-size: 10.5px; line-height: 1.35; margin: -4px 0 4px 38px; }
.live-hint code { color: var(--warn); font-size: 10px; }
.live-status { color: var(--muted); font-size: 11px; line-height: 1.4; font-variant-numeric: tabular-nums; }
.live-status .live-err { color: var(--warn); }
.live-info .live-badge { display: inline-block; padding: 1px 7px; border-radius: 10px; font-size: 11px; font-weight: 600; color: #111; margin-bottom: 6px; }
.live-info .live-late { color: var(--danger); }
.live-info .live-ontime { color: var(--accent); }
.live-legend-group { display: flex; flex-wrap: wrap; gap: 2px 10px; max-width: 230px; margin-top: 5px; }
.live-legend-title { width: 100%; color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.6px; }
.live-legend-item { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.live-legend-item .swatch { width: 10px; height: 10px; border-radius: 3px; flex: none; }`,
        }),
      );
    }

    // ---- scene objects (created lazily, destroyed when unused) ----
    let billboards = null; // vehicles
    let labels = null; // the selected vehicle's label only
    let segmentPrimitive = null;
    let incidentBillboards = null;
    const vehicles = new Map(); // id -> vehicle state
    const iconCache = new Map();
    let selectedId = null;

    // Billboards turn with the heading relative to local north. One north vector
    // for the whole area is accurate to well under a degree.
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(-2.99, 53.41));
    const NORTH = Cartesian3.normalize(new Cartesian3(enu[4], enu[5], enu[6]), new Cartesian3());
    const SCALE_GROUND = new NearFarScalar(800, 1.0, 40000, 0.45);
    const SCALE_AIR = new NearFarScalar(1500, 1.0, 80000, 0.55);
    const scratchPos = new Cartesian3();
    const scratchCarto = new Cartographic();

    function ensureBillboards() {
      if (!billboards) billboards = scene.primitives.add(new Cesium.BillboardCollection());
      return billboards;
    }
    function iconFor(key) {
      if (!iconCache.has(key)) iconCache.set(key, key.startsWith('event:') ? drawEventIcon(key.slice(6)) : drawIcon(key));
      return iconCache.get(key);
    }
    function iconKey(v) {
      const r = v.rec;
      const noHead = r.heading === null && !r.estimate ? ':n' : '';
      if (r.mode === 'vessel') return `vessel:${r.category}${r.heading === null || r.stationary ? ':n' : ''}`;
      if (r.mode === 'aircraft') return `aircraft:${r.onGround ? 'ground' : 'air'}`;
      return `${r.mode}:x${noHead}`;
    }
    function iconSize(mode) {
      return mode === 'aircraft' ? 42 : 38;
    }

    // ---- ground height ----
    // CLAMP_TO_GROUND is costly; use the globe's height when real terrain is on
    // (cached per vehicle until it moves ~50 m), otherwise a fixed street height.
    const terrainOn = () => !(scene.terrainProvider instanceof Cesium.EllipsoidTerrainProvider);
    function groundHeight(v, lon, lat) {
      if (!terrainOn()) return GROUND_H;
      const g = v.ground;
      if (g && Math.abs(g.lon - lon) < 0.0007 && Math.abs(g.lat - lat) < 0.00045) return g.h;
      const h = scene.globe.getHeight(Cartographic.fromDegrees(lon, lat, 0, scratchCarto));
      v.ground = { lon, lat, h: finite(h) ? h + 3 : GROUND_H };
      return v.ground.h;
    }

    // ---- motion model ----

    /** Where a vehicle is at API time `t` (ms): {lon, lat, alt, heading}. */
    function positionAt(v, t) {
      const r = v.rec;
      // Trains: along the estimated railway run from the last departure report.
      if (r.estimate) {
        const e = r.estimate;
        const f = clamp((t - e.departed) / 1000 / e.run, 0, TRAIN_MAX_FRACTION);
        const along = f * e.path.length;
        const [lon, lat] = e.path.pointAt(along);
        return { lon, lat, alt: null, heading: e.path.headingAt(along) };
      }
      const s = v.samples;
      const T = t - v.delay;
      const last = s[s.length - 1];
      if (T <= s[0].t) return { lon: s[0].lon, lat: s[0].lat, alt: s[0].alt, heading: s[0].heading ?? r.heading };
      if (T >= last.t) {
        // Past the newest report: dead-reckon for a bounded time, then hold.
        const dt = Math.min((T - last.t) / 1000, MAX_EXTRAPOLATE_S[r.mode]);
        const heading = last.heading ?? r.heading;
        const speed = last.speed ?? r.speed;
        if (dt > 0 && heading !== null && speed && !r.stationary && !r.onGround) {
          const [lon, lat] = project(last.lon, last.lat, heading, (speed / 3.6) * dt);
          return { lon, lat, alt: last.alt, heading };
        }
        return { lon: last.lon, lat: last.lat, alt: last.alt, heading };
      }
      // Between two known reports: interpolate.
      let i = s.length - 2;
      while (i > 0 && s[i].t > T) i--;
      const a = s[i];
      const b = s[i + 1];
      const f = (T - a.t) / (b.t - a.t);
      const lon = a.lon + (b.lon - a.lon) * f;
      const lat = a.lat + (b.lat - a.lat) * f;
      const alt = a.alt !== null && b.alt !== null ? a.alt + (b.alt - a.alt) * f : a.alt ?? b.alt;
      let heading;
      if (a.heading !== null && b.heading !== null) heading = lerpAngle(a.heading, b.heading, f);
      else heading = metres([a.lon, a.lat], [b.lon, b.lat]) > 3 ? bearing([a.lon, a.lat], [b.lon, b.lat]) : a.heading ?? r.heading;
      return { lon, lat, alt, heading };
    }

    function displayPosition(v, now) {
      const p = positionAt(v, now + v.clockOffset);
      // Track points carry no altitude: fall back to the latest report's.
      if (p.alt === null || p.alt === undefined) p.alt = v.rec.alt;
      const c = v.correction;
      if (c) {
        const k = Math.exp(-(now - c.t) / CORRECTION_TAU_MS);
        if (k < 0.01) v.correction = null;
        else {
          p.lon += c.lon * k;
          p.lat += c.lat * k;
          if (p.alt !== null) p.alt += c.alt * k;
        }
      }
      return p;
    }

    function heightOf(v, p) {
      const r = v.rec;
      if (r.mode === 'vessel') return WATER_H + 1;
      if (r.mode === 'aircraft' && !r.onGround && p.alt !== null) return Math.max(p.alt + GEOID_M, GROUND_H);
      return groundHeight(v, p.lon, p.lat);
    }

    /** Position v's billboard for time `now`; returns true if it visibly moved. */
    function place(v, now) {
      const p = displayPosition(v, now);
      const o = v.shown;
      const moved = !o || Math.abs(o.lon - p.lon) > 1e-7 || Math.abs(o.lat - p.lat) > 1e-7 || o.heading !== p.heading;
      v.shown = p;
      Cartesian3.fromDegrees(p.lon, p.lat, heightOf(v, p), undefined, scratchPos);
      v.bb.position = scratchPos;
      if (p.heading !== null && v.hasHeading) v.bb.rotation = -p.heading * RAD;
      return moved;
    }

    function ageOf(v, now) {
      return (now + v.clockOffset - v.rec.t) / 1000;
    }

    /** Add or update one vehicle from a parsed record. */
    function upsert(rec, src, clockOffset, now) {
      let v = vehicles.get(rec.id);
      const isNew = !v;
      if (isNew) {
        v = { id: rec.id, src, samples: [], delay: 0, correction: null, bb: null, clockOffset };
        vehicles.set(rec.id, v);
      }
      // Remember where it is drawn now, to ease out the jump to the new estimate.
      const before = !isNew && v.shown ? displayPosition(v, now) : null;
      v.rec = rec;
      v.src = src;
      v.clockOffset = clockOffset;
      // Merge the reported track and the current report into a time-sorted buffer.
      const merged = new Map(v.samples.map((s) => [s.t, s]));
      for (const s of rec.track) merged.set(s.t, s);
      merged.set(rec.t, { t: rec.t, lon: rec.lon, lat: rec.lat, heading: rec.heading, speed: rec.speed, alt: rec.alt });
      const keepFrom = now + clockOffset - 10 * 60000;
      v.samples = [...merged.values()].filter((s) => s.t >= keepFrom || s.t === rec.t).sort((a, b) => a.t - b.t);
      if (isNew) {
        // Play back with the dashboard's delay only if history already covers it;
        // otherwise (OpenSky, AIS) dead-reckon from the latest report.
        const d = PLAYBACK_DELAY_MS[rec.mode];
        v.delay = d && v.samples[0].t <= now + clockOffset - d ? d : 0;
      }
      v.hasHeading = rec.heading !== null || !!rec.estimate || v.samples.some((s) => s.heading !== null);
      const key = iconKey(v);
      if (!v.bb) {
        const size = iconSize(rec.mode);
        v.bb = ensureBillboards().add({
          id: { liveId: rec.id },
          width: size,
          height: size,
          verticalOrigin: VerticalOrigin.CENTER,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          scaleByDistance: rec.mode === 'aircraft' ? SCALE_AIR : SCALE_GROUND,
        });
      }
      if (v.iconKey !== key) {
        v.bb.setImage(key, iconFor(key));
        v.iconKey = key;
        const directional = !key.endsWith(':n') && v.hasHeading;
        v.bb.alignedAxis = directional ? NORTH : Cartesian3.ZERO;
        if (!directional) v.bb.rotation = 0;
      }
      if (before) {
        const after = positionAt(v, now + clockOffset);
        const dist = metres([before.lon, before.lat], [after.lon, after.lat]);
        // Ease small corrections; snap big ones (a vehicle that really moved far).
        v.correction = dist > 1 && dist < 3000 ? { t: now, lon: before.lon - after.lon, lat: before.lat - after.lat, alt: before.alt !== null && after.alt !== null ? before.alt - after.alt : 0 } : null;
      }
      place(v, now);
    }

    function removeVehicle(v) {
      if (v.bb && billboards) billboards.remove(v.bb);
      vehicles.delete(v.id);
      if (v.id === selectedId) deselect();
    }

    /** Replace one source's vehicles of the given modes with a new snapshot. */
    function applySnapshot(src, modes, recs, clockOffset) {
      const now = Date.now();
      const seen = new Set();
      for (const rec of recs) {
        if (!modes.includes(rec.mode) || !modeOn(rec.mode)) continue;
        const age = (now + clockOffset - rec.t) / 1000;
        if (age > EXPIRE_AFTER_S[rec.mode] || age < -60) continue;
        // Aircraft parked at other airports are not over Liverpool.
        if (rec.mode === 'aircraft' && rec.onGround && metres([rec.lon, rec.lat], [-2.8497, 53.3337]) > 3000) continue;
        seen.add(rec.id);
        upsert(rec, src, clockOffset, now);
      }
      for (const v of [...vehicles.values()]) if (v.src === src && modes.includes(v.rec.mode) && !seen.has(v.id)) removeVehicle(v);
      refreshStale(now);
      updateMotion();
      updateLabel();
      refreshInfo();
      render.request();
    }

    // Stale reports fade; expired ones go. Checked about once a second.
    let lastStaleCheck = 0;
    function refreshStale(now) {
      lastStaleCheck = now;
      for (const v of [...vehicles.values()]) {
        const age = ageOf(v, now);
        if (age > EXPIRE_AFTER_S[v.rec.mode]) {
          removeVehicle(v);
          continue;
        }
        const stale = age > STALE_AFTER_S[v.rec.mode];
        if (stale !== v.stale) {
          v.stale = stale;
          v.bb.color = stale ? Color.WHITE.withAlpha(0.35) : Color.WHITE;
        }
      }
      if (!vehicles.size) updateMotion();
    }

    // ---- animation loop ----
    // "smooth": continuous rendering, positions updated every frame.
    // "balanced"/"saver": positions updated at 10 / 3 Hz and one render requested
    // each time, so the GPU is idle in between (much cheaper on weak machines).
    let removePreRender = null;
    let tickTimer = null;
    function tick() {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      let moved = false;
      for (const v of vehicles.values()) moved = place(v, now) || moved;
      if (now - lastStaleCheck > 1000) refreshStale(now);
      updateLabelPosition();
      return moved;
    }
    function updateMotion() {
      const want = vehicles.size > 0;
      const hz = MOTION[settings.get('live.motion')] ?? MOTION.balanced;
      const smooth = want && hz === 0;
      if (smooth && !removePreRender) removePreRender = scene.preRender.addEventListener(tick);
      if (!smooth && removePreRender) {
        removePreRender();
        removePreRender = null;
      }
      render.setAnimating('live', smooth);
      const intervalWanted = want && !smooth ? Math.round(1000 / hz) : 0;
      if (tickTimer && (!intervalWanted || tickTimer.ms !== intervalWanted)) {
        clearInterval(tickTimer.id);
        tickTimer = null;
      }
      if (intervalWanted && !tickTimer) {
        tickTimer = {
          ms: intervalWanted,
          id: setInterval(() => {
            // Only redraw when something moved (moored vessels, held vehicles...).
            if (tick()) render.request();
          }, intervalWanted),
        };
      }
      if (!want && billboards && !anyVehicleSourceWanted()) {
        scene.primitives.remove(billboards);
        billboards = null;
      }
    }
    settings.onChange('live.motion', updateMotion);

    // ---- selection: label + info card ----
    function updateLabel() {
      const v = selectedId && vehicles.get(selectedId);
      if (!v) {
        if (labels) {
          scene.primitives.remove(labels);
          labels = null;
        }
        return;
      }
      if (!labels) {
        labels = scene.primitives.add(new Cesium.LabelCollection());
        labels.add({
          text: '',
          font: '600 13px Inter, "Segoe UI", sans-serif',
          fillColor: Color.WHITE,
          showBackground: true,
          backgroundColor: Color.fromCssColorString('#25232d').withAlpha(0.88),
          backgroundPadding: new Cesium.Cartesian2(7, 4),
          pixelOffset: new Cesium.Cartesian2(0, -26),
          verticalOrigin: VerticalOrigin.BOTTOM,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
      const r = v.rec;
      const extra = r.mode === 'aircraft' && r.alt !== null && !r.onGround ? ` · ${Math.round((r.alt * 3.28084) / 100) * 100} ft` : r.mode === 'bus' && r.destination ? ` → ${r.destination}` : '';
      labels.get(0).text = `${r.mode === 'bus' ? `Bus ${r.label}` : r.label}${extra}`;
      updateLabelPosition();
    }
    function updateLabelPosition() {
      if (!labels || !selectedId) return;
      const v = vehicles.get(selectedId);
      if (v) labels.get(0).position = v.bb.position;
    }

    function select(id) {
      if (selectedId && vehicles.get(selectedId)) vehicles.get(selectedId).bb.scale = 1;
      selectedId = id;
      const v = vehicles.get(id);
      if (!v) return;
      v.bb.scale = 1.35;
      updateLabel();
      showVehicleInfo(v);
      render.request();
    }
    function deselect() {
      const v = selectedId && vehicles.get(selectedId);
      if (v) v.bb.scale = 1;
      selectedId = null;
      updateLabel();
      render.request();
    }

    function speedText(kmh) {
      if (!finite(kmh)) return null;
      return `${Math.round(kmh)} km/h (${Math.round(kmh / 1.609)} mph)`;
    }
    function delayHtml(min) {
      if (!finite(min)) return null;
      if (Math.abs(min) < 1) return '<span class="live-ontime">On time</span>';
      return min > 0 ? `<span class="live-late">${Math.round(min)} min late</span>` : `${Math.round(-min)} min early`;
    }

    function vehicleInfo(v) {
      const r = v.rec;
      const now = Date.now();
      const rows = [];
      const add = (k, val, html = false) => {
        if (val !== null && val !== undefined && val !== '') rows.push([k, val, html]);
      };
      let title = r.label;
      let colour = MODE_COLOURS[r.mode];
      let badge = MODE_NAMES[r.mode];
      if (r.mode === 'bus') {
        title = `Bus ${r.label}${r.destination ? ` to ${r.destination}` : ''}`;
        add('Route', r.routeId || r.label);
        add('Operator', r.operator);
        add('Destination', r.destination);
        add('Status', delayHtml(r.delay), true);
        add('Speed', speedText(r.speed));
      } else if (r.mode === 'train') {
        add('Operator', r.operator);
        add('Destination', r.destination);
        add('Status', delayHtml(r.delay), true);
        add(r.event === 'Arrival' ? 'At' : 'Last reported at', r.location ? `${r.location}${r.event ? ` (${r.event.toLowerCase()})` : ''}` : null);
        add('Next stop', r.nextLocation);
        add('Platform', r.platform);
      } else if (r.mode === 'aircraft') {
        title = `Flight ${r.label}`;
        add(r.source === 'OpenSky Network' ? 'Country' : 'Operator', r.operator);
        add('Destination', r.destination);
        add('Altitude', r.onGround ? 'On the ground' : finite(r.alt) ? `${Math.round(r.alt * 3.28084).toLocaleString('en-GB')} ft (${Math.round(r.alt).toLocaleString('en-GB')} m)` : null);
        add('Speed', finite(r.speed) ? `${Math.round(r.speed / 1.852)} kn (${Math.round(r.speed)} km/h)` : null);
        add('Heading', finite(r.heading) ? `${Math.round(r.heading)}°` : null);
        add('Role', AIRSPACE_ROLE_LABELS[r.airspaceRole] || null);
        if (finite(r.metadata.vertical_rate_ms) && Math.abs(r.metadata.vertical_rate_ms) > 0.5) add('Vertical rate', `${Math.round(r.metadata.vertical_rate_ms * 196.85)} ft/min`);
        add('Squawk', r.metadata.squawk);
        add('ICAO 24-bit', r.metadata.icao24);
      } else if (r.mode === 'vessel') {
        const x = r.vessel;
        colour = VESSEL_COLOURS[r.category];
        badge = VESSEL_LABELS[r.category];
        add('Type', x.type);
        add('MMSI', x.mmsi);
        add('IMO', x.imo);
        add('Call sign', x.callsign);
        add('Flag', x.flag);
        add('Destination', r.destination);
        add('Status', x.status);
        add('Speed', finite(x.sogKn) ? `${x.sogKn.toFixed(1)} kn` : null);
        add('Course', finite(x.cog) ? `${Math.round(x.cog)}°` : null);
        add('Size', x.length ? `${x.length} × ${x.width ?? '?'} m` : null);
      }
      const age = ageOf(v, now);
      add('Last report', `${ageLabel(Math.max(0, age))}${age > STALE_AFTER_S[r.mode] ? ' (stale)' : ''}`);
      if (r.mode !== 'vessel' && r.basis) add('Position', POSITION_LABELS[r.basis] || r.basis);
      add('Source', `${r.source}${isDemo() ? ' (demo data)' : ''}`);
      const table = rows.map(([k, val, html]) => `<tr><th>${ui.escape(k)}</th><td>${html ? val : ui.escape(val)}</td></tr>`).join('');
      const html = `<div class="live-info" data-live-id="${ui.escape(r.id)}"><span class="live-badge" style="background:${colour}">${ui.escape(badge)}</span><table class="props">${table}</table></div>`;
      return { title, html };
    }
    function showVehicleInfo(v) {
      ui.showInfo(vehicleInfo(v));
    }
    /** Keep an open vehicle card current after each poll. */
    function refreshInfo() {
      if (!selectedId) return;
      const open = document.querySelector('.info:not(.hidden) .live-info');
      if (!open || open.dataset.liveId !== selectedId) return;
      const v = vehicles.get(selectedId);
      if (v) showVehicleInfo(v);
    }

    function segmentInfo(p) {
      const band = congestionBand(p);
      const ratio = finite(p.congestion_ratio) ? Math.round(p.congestion_ratio * 100) : null;
      const rows = { Road: [p.road, p.direction].filter(Boolean).join(' · ') };
      if (p.road_closure) rows.Status = 'Road closed';
      else if (finite(p.current_speed_mph) && finite(p.free_flow_speed_mph)) rows.Speed = `${p.current_speed_mph} mph (free flow ${p.free_flow_speed_mph} mph${ratio === null ? '' : `, ${ratio}%`})`;
      if (finite(p.current_travel_time_s) && finite(p.free_flow_travel_time_s)) {
        const extra = p.current_travel_time_s - p.free_flow_travel_time_s;
        if (extra > 0) rows.Delay = `+${Math.round(extra / 60) || '<1'} min over this stretch`;
      }
      const label = { free: 'Free flowing', slow: 'Slow', heavy: 'Heavy', closed: 'Closed', unknown: 'Unknown / out of date' }[band];
      const when = p.last_updated ? new Date(p.last_updated).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '—';
      rows.Updated = `${when} · TomTom${p.stale ? ' (out of date)' : ''}`;
      return {
        title: p.road_name || p.road || 'Road segment',
        html: `<div class="live-info"><span class="live-badge" style="background:${CONGESTION[band]};color:#fff">${label}</span>${ui.propertiesTable(rows)}</div>`,
      };
    }
    function eventInfo(p) {
      const planned = p.event_type === 'Closure' || p.event_type === 'Roadworks';
      const title = planned ? (p.event_type === 'Closure' ? 'Road closure' : 'Roadworks') : `${p.event_type} · ${p.severity}`;
      const rows = { Description: p.description, Roads: Array.isArray(p.road_numbers) ? p.road_numbers.join(', ') : null };
      if (p.delay_seconds) rows.Delay = `about ${Math.max(1, Math.round(p.delay_seconds / 60))} min`;
      if (p.lanes_open === 0) rows.Lanes = 'All lanes closed';
      else if (p.lanes_restricted) rows.Lanes = `${p.lanes_restricted} closed${p.lanes_open ? `, ${p.lanes_open} open` : ''}`;
      if (p.from || p.to) rows.Between = [p.from, p.to].filter(Boolean).join(' → ');
      const t = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null);
      rows.Since = t(p.start_time);
      rows.Until = t(p.end_time);
      rows['Last reported'] = `${t(p.last_seen) || '—'}${p.source_attribution ? ` · ${p.source_attribution}` : ''}`;
      const style = EVENT_STYLE[p.event_type] || EVENT_STYLE.Other;
      return { title, html: `<div class="live-info"><span class="live-badge" style="background:${style.color};color:#fff">${ui.escape(p.event_type)}</span>${ui.propertiesTable(rows)}</div>` };
    }

    events.on('pick', (picked) => {
      if (picked && billboards && picked.collection === billboards && picked.id?.liveId) {
        select(picked.id.liveId);
        return;
      }
      if (selectedId) deselect();
      if (picked && segmentPrimitive && picked.primitive === segmentPrimitive && picked.id?.liveSegment) {
        ui.showInfo(segmentInfo(picked.id.liveSegment));
      } else if (picked && incidentBillboards && picked.collection === incidentBillboards && picked.id?.liveEvent) {
        ui.showInfo(eventInfo(picked.id.liveEvent));
      }
    });

    // ---- traffic: congestion segments + incident markers ----
    let traffic = null; // { segments: [...], events: [...] }
    let segmentSignature = '';
    let segmentIds = []; // pick ids of the segment instances, by line index
    let kickTimer = null;
    /** Async primitives finish building between frames; keep requesting renders for a while. */
    function kickRenders(ms = 4000) {
      clearInterval(kickTimer);
      const until = Date.now() + ms;
      kickTimer = setInterval(() => {
        render.request();
        if (Date.now() > until) clearInterval(kickTimer);
      }, 200);
    }

    function clearSegments() {
      if (segmentPrimitive) scene.primitives.remove(segmentPrimitive);
      segmentPrimitive = null;
      segmentSignature = '';
      segmentIds = [];
    }
    function drawSegments() {
      if (!on('live.traffic') || !traffic) return clearSegments();
      const lines = [];
      for (const f of traffic.segments) {
        const p = record(f.properties);
        const g = record(f.geometry);
        const parts = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
        for (const coords of parts) {
          if (!Array.isArray(coords)) continue;
          const pts = coords.filter((c) => Array.isArray(c) && finite(c[0]) && finite(c[1]));
          if (pts.length >= 2 && new Path(pts).length > 1) lines.push({ pts, p, band: congestionBand(p) });
        }
      }
      // Rebuilding the batched primitive is not free: only when something changed.
      const signature = lines.map((l) => `${l.p.segment_id}:${l.band}:${l.pts.length}`).join('|');
      if (signature === segmentSignature && segmentPrimitive) {
        // Same colours: keep the primitive, just refresh the properties the info card shows.
        lines.forEach((l, i) => {
          if (segmentIds[i]) segmentIds[i].liveSegment = l.p;
        });
        return;
      }
      clearSegments();
      segmentSignature = signature;
      if (!lines.length) return;
      segmentIds = lines.map((l) => ({ liveSegment: l.p }));
      const ground = Cesium.GroundPolylinePrimitive.isSupported(scene);
      const instances = lines.map(
        (l, i) =>
          new Cesium.GeometryInstance({
            geometry: ground
              ? new Cesium.GroundPolylineGeometry({ positions: Cartesian3.fromDegreesArray(l.pts.flat()), width: 5 })
              : new Cesium.PolylineGeometry({
                  positions: Cartesian3.fromDegreesArrayHeights(l.pts.flatMap((c) => [c[0], c[1], GROUND_H + 2])),
                  width: 5,
                  vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT,
                }),
            attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(Color.fromCssColorString(CONGESTION[l.band]).withAlpha(0.92)) },
            id: segmentIds[i],
          }),
      );
      segmentPrimitive = scene.primitives.add(
        ground
          ? new Cesium.GroundPolylinePrimitive({ geometryInstances: instances, appearance: new Cesium.PolylineColorAppearance(), classificationType: Cesium.ClassificationType.BOTH })
          : new Cesium.Primitive({ geometryInstances: instances, appearance: new Cesium.PolylineColorAppearance() }),
      );
      kickRenders();
    }

    function clearIncidents() {
      if (incidentBillboards) scene.primitives.remove(incidentBillboards);
      incidentBillboards = null;
    }
    function drawIncidents() {
      clearIncidents();
      if (!on('live.incidents') || !traffic) return;
      incidentBillboards = scene.primitives.add(new Cesium.BillboardCollection());
      for (const f of traffic.events) {
        const p = record(f.properties);
        const g = record(f.geometry);
        let c = null;
        if (g.type === 'Point') c = g.coordinates;
        else if (g.type === 'LineString' && Array.isArray(g.coordinates) && g.coordinates.length) c = new Path(g.coordinates).pointAt(new Path(g.coordinates).length / 2);
        if (!Array.isArray(c) || !finite(c[0]) || !finite(c[1])) continue;
        const type = EVENT_STYLE[p.event_type] ? p.event_type : 'Other';
        const px = SEVERITY_PX[p.severity] || 24;
        const b = incidentBillboards.add({
          position: Cartesian3.fromDegrees(c[0], c[1], GROUND_H + 12),
          id: { liveEvent: p },
          width: px,
          height: px,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          scaleByDistance: SCALE_GROUND,
        });
        b.setImage(`event:${type}`, iconFor(`event:${type}`));
      }
      render.request();
    }
    function drawTraffic() {
      drawSegments();
      drawIncidents();
      updateLegend();
      render.request();
    }

    // ---- data sources and polling ----
    // Each source polls only while one of its layers is on, its backend is
    // configured (or demo mode is on) and the browser tab is visible.
    let openskyCredit = null;
    function setOpenSkyCredit(onFlag) {
      if (onFlag && !openskyCredit) {
        openskyCredit = new Cesium.Credit('Aircraft: <a href="https://opensky-network.org" target="_blank" rel="noopener">OpenSky Network</a>', true);
        viewer.creditDisplay.addStaticCredit(openskyCredit);
      } else if (!onFlag && openskyCredit) {
        viewer.creditDisplay.removeStaticCredit(openskyCredit);
        openskyCredit = null;
      }
    }

    async function getJson(url, signal) {
      const res = await fetch(url, { signal, cache: 'no-store' });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    }

    const SOURCES = {
      transport: {
        interval: POLL_MS.transport,
        label: 'Transport API',
        modes: () => ['bus', 'train', 'aircraft'].filter((m) => modeOn(m)),
        available: () => isDemo() || configured.transport,
        wanted() {
          return this.available() && this.modes().length > 0;
        },
        async poll(signal) {
          const modes = this.modes();
          const q = `mode=${modes.join(',')}&history_s=300&bbox=${BBOX.join(',')}`;
          const body = isDemo() ? demo.fleet(modes) : await getJson(`proxy/transport/transport/vehicles?${q}`, signal);
          const receivedAt = Date.now();
          const { vehicles: recs, serverTime } = parseFleet(body);
          applySnapshot('transport', modes, recs, serverTime ? serverTime - receivedAt : 0);
          return recs.length;
        },
      },
      opensky: {
        interval: POLL_MS.opensky,
        label: 'OpenSky',
        available: () => !isDemo() && !configured.transport && configured.opensky,
        wanted() {
          return this.available() && modeOn('aircraft');
        },
        async poll(signal) {
          const body = await getJson(`proxy/opensky/states/all?lamin=${BBOX[1]}&lomin=${BBOX[0]}&lamax=${BBOX[3]}&lomax=${BBOX[2]}`, signal);
          const { vehicles: recs } = parseFleet(openSkyToFleet(body));
          applySnapshot('opensky', ['aircraft'], recs, 0);
          return recs.length;
        },
      },
      marine: {
        interval: POLL_MS.marine,
        label: 'Marine API',
        available: () => isDemo() || configured.marine,
        wanted() {
          return this.available() && modeOn('vessel');
        },
        async poll(signal) {
          const body = isDemo() ? demo.vessels() : await getJson('proxy/marine/vessels/', signal);
          const recs = parseVessels(body);
          applySnapshot('marine', ['vessel'], recs, 0);
          return recs.length;
        },
      },
      traffic: {
        interval: POLL_MS.traffic,
        label: 'Traffic API',
        available: () => isDemo() || configured.traffic,
        wanted() {
          return this.available() && (on('live.traffic') || on('live.incidents'));
        },
        async poll(signal) {
          const [s, e] = isDemo() ? [demo.segments(), demo.events()] : await Promise.all([getJson('proxy/traffic/segments', signal), getJson('proxy/traffic/events', signal)]);
          const segments = featureCollection(s);
          const evs = featureCollection(e);
          if (!segments || !evs) throw new Error('unexpected traffic response');
          traffic = { segments, events: evs };
          drawTraffic();
          return segments.length;
        },
      },
    };
    const state = Object.fromEntries(Object.keys(SOURCES).map((k) => [k, { running: false, timer: null, abort: null, errors: 0, error: null, last: 0 }]));
    const anyVehicleSourceWanted = () => ['transport', 'opensky', 'marine'].some((k) => SOURCES[k].wanted());

    async function runSource(name) {
      const src = SOURCES[name];
      const st = state[name];
      clearTimeout(st.timer);
      st.abort?.abort();
      const ctl = new AbortController();
      st.abort = ctl;
      let delay = src.interval;
      try {
        await src.poll(ctl.signal);
        if (ctl.signal.aborted) return;
        st.errors = 0;
        st.error = null;
        st.last = Date.now();
      } catch (err) {
        if (ctl.signal.aborted) return;
        st.errors++;
        if (name === 'opensky' && err.status === 429) {
          delay = OPENSKY_BACKOFF_MS;
          st.error = 'OpenSky rate limit reached (anonymous quota); retrying in 5 min';
          if (st.errors === 1) ui.toast('OpenSky rate limit reached; aircraft will update again in a few minutes.', { kind: 'warn', timeout: 6000 });
        } else {
          // Back off gently on repeated failures (max 5 min).
          delay = Math.min(300000, src.interval * 2 ** Math.min(st.errors, 6));
          st.error = `${src.label} unavailable (${err.status ? `HTTP ${err.status}` : err.message})`;
          if (st.errors === 1) console.warn(`[live] ${name} poll failed:`, err.message);
        }
      }
      updateStatus();
      if (!st.running || ctl.signal.aborted) return;
      st.timer = setTimeout(() => runSource(name), delay);
    }
    function startSource(name) {
      const st = state[name];
      if (st.running) return;
      st.running = true;
      runSource(name);
    }
    function stopSource(name) {
      const st = state[name];
      st.running = false;
      clearTimeout(st.timer);
      st.abort?.abort();
      st.abort = null;
    }

    /** Start/stop sources and drop what is no longer wanted. Called on any relevant change. */
    function reconcile({ restart = [] } = {}) {
      const visible = document.visibilityState === 'visible';
      for (const [name, src] of Object.entries(SOURCES)) {
        const wanted = src.wanted();
        if (wanted && visible) {
          if (restart.includes(name)) stopSource(name);
          startSource(name);
        } else {
          stopSource(name);
        }
        if (!wanted) state[name].error = null;
      }
      // Drop vehicles whose layer or source is off (but keep them while the tab is just hidden).
      for (const v of [...vehicles.values()]) if (!modeOn(v.rec.mode) || !SOURCES[v.src].wanted()) removeVehicle(v);
      if (!SOURCES.traffic.wanted()) traffic = null;
      if (!on('live.traffic') || !traffic) clearSegments();
      if (!on('live.incidents') || !traffic) clearIncidents();
      setOpenSkyCredit(SOURCES.opensky.wanted());
      updateMotion();
      updateLegend();
      updateAvailability();
      updateStatus();
      render.request();
    }

    document.addEventListener('visibilitychange', () => reconcile());

    // ---- UI ----
    const sec = ui.section('live', 'Live Transport', { group: 'travel', icon: '🛰️', order: 58 });
    sec.note('Live buses, trains, aircraft, ships and road traffic from the MetaLiverpool backends. Click a vehicle for details.');
    const ENV_HINTS = {
      transport: 'Needs <code>META_LIVERPOOL_API_URL</code> (or <code>LIVE_TRANSPORT_URL</code>) in .env',
      marine: 'Needs <code>MARINE_API_URL</code> (…/api/marine/) in .env',
      traffic: 'Needs <code>LIVE_TRAFFIC_URL</code> in .env',
    };
    const layerRows = [];
    for (const l of LAYERS) {
      const { row, input } = sec.toggle(l.label, l.key, { cost: l.cost });
      const swatch = l.mode && l.mode !== 'vessel' ? MODE_COLOURS[l.mode] : l.mode === 'vessel' ? VESSEL_COLOURS.passenger : l.key === 'live.traffic' ? CONGESTION.slow : EVENT_STYLE.Accident.color;
      row.prepend(ui.el('span', { style: `width:10px;height:10px;border-radius:${l.mode === 'bus' ? '50%' : '2px'};flex:none;background:${swatch}` }));
      const hint = ui.el('div', { class: 'live-hint' });
      row.after(hint);
      layerRows.push({ l, input, hint });
      settings.onChange(l.key, () => {
        reconcile({ restart: l.mode && l.mode !== 'vessel' ? ['transport'] : [] });
        if (l.key === 'live.traffic' || l.key === 'live.incidents') drawTraffic();
      });
    }
    function backendFor(l) {
      if (l.mode === 'bus' || l.mode === 'train') return 'transport';
      if (l.mode === 'aircraft') return configured.transport ? 'transport' : 'opensky';
      if (l.mode === 'vessel') return 'marine';
      return 'traffic';
    }
    function updateAvailability() {
      for (const { l, input, hint } of layerRows) {
        const backend = backendFor(l);
        const ok = isDemo() || backend === 'opensky' || configured[backend];
        input.disabled = !ok;
        let text = '';
        if (!ok) text = ENV_HINTS[backend];
        else if (backend === 'opensky' && !isDemo()) text = 'From the OpenSky Network (keyless, every 30 s). Set <code>META_LIVERPOOL_API_URL</code> for the full feed.';
        hint.innerHTML = text;
        hint.style.display = text ? '' : 'none';
      }
    }

    sec.select(
      'Vehicle motion',
      'live.motion',
      [
        { value: 'smooth', label: 'Smooth (every frame)' },
        { value: 'balanced', label: 'Balanced (10 updates/s)' },
        { value: 'saver', label: 'Power saver (3 updates/s)' },
      ],
      { cost: 'medium', hint: 'How often moving vehicles are redrawn. Smooth keeps the scene rendering continuously while vehicles are shown.' },
    );
    const statusEl = sec.note('');
    statusEl.firstChild.className = 'live-status';
    sec.toggle('Demo mode (simulated vehicles)', 'live.demo', { hint: 'Synthesises a few buses, trains, aircraft, ships and traffic around Liverpool in the real API formats, to try the layers without a backend.' });
    settings.onChange('live.demo', () => {
      // Different data: forget everything and start again.
      for (const v of [...vehicles.values()]) removeVehicle(v);
      traffic = null;
      clearSegments();
      clearIncidents();
      reconcile({ restart: Object.keys(SOURCES) });
    });

    function updateStatus() {
      const counts = { bus: 0, train: 0, aircraft: 0, vessel: 0 };
      for (const v of vehicles.values()) counts[v.rec.mode]++;
      const parts = [];
      if (modeOn('bus') && SOURCES.transport.available()) parts.push(`${counts.bus} buses`);
      if (modeOn('train') && SOURCES.transport.available()) parts.push(`${counts.train} trains`);
      if (modeOn('aircraft') && (SOURCES.transport.available() || SOURCES.opensky.available())) parts.push(`${counts.aircraft} aircraft`);
      if (modeOn('vessel') && SOURCES.marine.available()) parts.push(`${counts.vessel} vessels`);
      if (traffic && SOURCES.traffic.wanted()) parts.push(`${traffic.segments.length} road segments, ${traffic.events.length} incidents`);
      const last = Math.max(...Object.values(state).map((s) => s.last));
      const errors = Object.values(state)
        .map((s) => s.error)
        .filter(Boolean);
      const node = statusEl.firstChild;
      node.replaceChildren();
      if (!parts.length && !errors.length) {
        node.textContent = Object.values(SOURCES).some((s) => s.wanted()) ? 'Connecting…' : 'No live layer is active.';
        return;
      }
      node.append(parts.join(' · ') + (last > 0 ? ` — updated ${new Date(last).toLocaleTimeString('en-GB')}` : ''));
      for (const e of errors) node.append(ui.el('div', { class: 'live-err', text: e }));
    }

    function updateLegend() {
      const modes = { title: '', items: [] };
      const ships = { title: 'Vessels', items: [] };
      const roads = { title: 'Roads', items: [] };
      const groups = [modes, ships, roads];
      if (modeOn('bus') && SOURCES.transport.available()) modes.items.push({ color: MODE_COLOURS.bus, label: 'Bus' });
      if (modeOn('train') && SOURCES.transport.available()) modes.items.push({ color: MODE_COLOURS.train, label: 'Train' });
      if (modeOn('aircraft') && (SOURCES.transport.available() || SOURCES.opensky.available())) modes.items.push({ color: MODE_COLOURS.aircraft, label: 'Aircraft' });
      if (modeOn('vessel') && SOURCES.marine.available()) for (const [k, label] of Object.entries(VESSEL_LABELS)) ships.items.push({ color: VESSEL_COLOURS[k], label });
      if (on('live.traffic') && SOURCES.traffic.available()) {
        roads.items.push({ color: CONGESTION.free, label: 'Free (≥80%)' }, { color: CONGESTION.slow, label: 'Slow' }, { color: CONGESTION.heavy, label: 'Heavy (<50%)' }, { color: CONGESTION.closed, label: 'Closed' }, { color: CONGESTION.unknown, label: 'No data' });
      }
      const items = groups.flatMap((g) => g.items);
      if (!items.length) return ui.removeLegend('live');
      // Compact: swatches wrap in rows (the full list is long once vessels and roads are on).
      const html = groups
        .filter((g) => g.items.length)
        .map((g) => `<div class="live-legend-group">${g.title ? `<span class="live-legend-title">${g.title}</span>` : ''}${g.items.map((i) => `<span class="live-legend-item"><span class="swatch" style="background:${i.color}"></span>${ui.escape(i.label)}</span>`).join('')}</div>`)
        .join('');
      ui.legend('live', { title: 'Live transport', html });
    }

    reconcile();
  },
};
