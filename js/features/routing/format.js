// The street graph file, data/routes.bin.gz: written by tools/build-routes.mjs,
// read by worker.js. No Cesium and no DOM, so Node can test the round trip.
//
// Layout before gzip: "LRG1", a uint32 header length, a JSON header, then one
// block per column. A column of varints next to its own kind compresses far
// better than records would. The header lists each block's byte length.
//
//   nodes  (junctions, way ends, barriers) sorted along a Z-order curve
//     lon, lat   zigzag varint deltas, 1e-6 degrees (about 0.1 m)
//     h          zigzag varint deltas, decimetres above sea level; NO_HEIGHT outside the city model
//     nflags     byte: NODE bits
//   edges  (a stretch of street between two nodes) sorted by first node
//     a          varint deltas;  b: zigzag varint of b - a
//     cls        byte: index into CLASSES
//     flags      uint16, low bytes then high bytes: EDGE bits
//     speed      byte: speed limit in mph, 0 = not tagged
//     name       varint: index into header.names, 0 = no name
//     dip        varint: decimetres climbed AND lost again between the ends
//     shape      varint count, then zigzag varint deltas from node a

export const CLASSES = [
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link', 'secondary', 'secondary_link',
  'tertiary', 'tertiary_link', 'unclassified', 'residential', 'living_street', 'service', 'track',
  'pedestrian', 'footway', 'path', 'cycleway', 'bridleway', 'steps', 'corridor', 'ferry', 'busway',
];
export const CLASS = Object.fromEntries(CLASSES.map((c, i) => [c, i]));

// Who may use an edge. BIKE_* hold two bits: 0 no, 1 ride, 2 get off and push.
export const EDGE = {
  FOOT: 1,
  CAR_F: 2, // a -> b
  CAR_B: 4, // b -> a
  BIKE_F: 8, // two bits: (flags >> 3) & 3
  BIKE_B: 32, // two bits: (flags >> 5) & 3
  DEST: 128, // customers / destination only: not for passing through
  TUNNEL: 256,
  BRIDGE: 512,
  ROUNDABOUT: 1024,
  ROUGH: 2048, // unpaved
  COBBLES: 4096,
  TOLL: 8192,
  TIMED: 16384, // open at certain times only
  NO_PAVEMENT: 32768, // sidewalk=no on a main road
};
export const NODE = { NO_CAR: 1, SIGNALS: 2, NO_BIKE: 4 };
export const NO_HEIGHT = -32768;
export const SCALE = 1e6;

const MAGIC = 0x3147524c; // "LRG1"
const zig = (v) => (v << 1) ^ (v >> 31);
const zag = (v) => (v >>> 1) ^ -(v & 1);

class Writer {
  constructor() {
    this.b = new Uint8Array(1 << 16);
    this.n = 0;
  }
  byte(v) {
    if (this.n === this.b.length) {
      const b = new Uint8Array(this.b.length * 2);
      b.set(this.b);
      this.b = b;
    }
    this.b[this.n++] = v;
  }
  uint(v) {
    v >>>= 0;
    while (v > 127) {
      this.byte((v & 127) | 128);
      v >>>= 7;
    }
    this.byte(v);
  }
  int(v) {
    this.uint(zig(v));
  }
  done() {
    return this.b.slice(0, this.n);
  }
}

/**
 * G = { header, lon, lat, h, nflags, a, b, cls, flags, speed, name, dip, shapeStart, shape }
 * lon/lat/shape are integers in 1e-6 degrees; shape holds x, y pairs of the
 * points between the two end nodes, edge e using points shapeStart[e]..shapeStart[e + 1].
 */
export function encodeGraph(G) {
  const N = G.lon.length, E = G.a.length;
  const blocks = {};
  const column = (id, fill) => {
    const w = new Writer();
    fill(w);
    blocks[id] = w.done();
  };
  const deltas = (arr, n) => (w) => {
    for (let i = 0, p = 0; i < n; i++) (w.int(arr[i] - p), (p = arr[i]));
  };
  const bytes = (arr, n, shift = 0) => (w) => {
    for (let i = 0; i < n; i++) w.byte((arr[i] >> shift) & 255);
  };
  column('lon', deltas(G.lon, N));
  column('lat', deltas(G.lat, N));
  column('h', deltas(G.h, N));
  column('nflags', bytes(G.nflags, N));
  column('a', (w) => {
    for (let e = 0, p = 0; e < E; e++) {
      if (G.a[e] < p) throw new Error('edges must be sorted by their first node');
      w.uint(G.a[e] - p);
      p = G.a[e];
    }
  });
  column('b', (w) => {
    for (let e = 0; e < E; e++) w.int(G.b[e] - G.a[e]);
  });
  column('cls', bytes(G.cls, E));
  column('flagsLo', bytes(G.flags, E));
  column('flagsHi', bytes(G.flags, E, 8));
  column('speed', bytes(G.speed, E));
  for (const id of ['name', 'dip']) {
    column(id, (w) => {
      for (let e = 0; e < E; e++) w.uint(G[id][e]);
    });
  }
  column('shapeN', (w) => {
    for (let e = 0; e < E; e++) w.uint(G.shapeStart[e + 1] - G.shapeStart[e]);
  });
  column('shape', (w) => {
    for (let e = 0; e < E; e++) {
      let x = G.lon[G.a[e]], y = G.lat[G.a[e]];
      for (let k = G.shapeStart[e]; k < G.shapeStart[e + 1]; k++) {
        w.int(G.shape[k * 2] - x);
        w.int(G.shape[k * 2 + 1] - y);
        x = G.shape[k * 2];
        y = G.shape[k * 2 + 1];
      }
    }
  });

  const header = new TextEncoder().encode(
    JSON.stringify({ ...G.header, nodes: N, edges: E, points: G.shape.length / 2, blocks: Object.entries(blocks).map(([id, b]) => [id, b.length]) }),
  );
  const out = new Uint8Array(8 + header.length + Object.values(blocks).reduce((s, b) => s + b.length, 0));
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, header.length, true);
  out.set(header, 8);
  let at = 8 + header.length;
  for (const b of Object.values(blocks)) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

export function decodeGraph(raw) {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw.length < 8 || view.getUint32(0, true) !== MAGIC) throw new Error('not a street graph file');
  const hl = view.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + hl)));
  const { nodes: N, edges: E, points: P } = header;
  let at = 0;
  const start = {};
  let off = 8 + hl;
  for (const [id, len] of header.blocks) {
    start[id] = off;
    off += len;
  }
  const uint = () => {
    let v = 0, s = 0, c;
    do {
      c = raw[at++];
      v |= (c & 127) << s;
      s += 7;
    } while (c > 127);
    return v >>> 0;
  };
  const int = () => zag(uint());
  const deltas = (id, arr) => {
    at = start[id];
    for (let i = 0, p = 0; i < N; i++) arr[i] = p += int();
    return arr;
  };
  const bytes = (id, n) => raw.slice(start[id], start[id] + n);

  const G = {
    header,
    lon: deltas('lon', new Int32Array(N)),
    lat: deltas('lat', new Int32Array(N)),
    h: deltas('h', new Int16Array(N)),
    nflags: bytes('nflags', N),
    a: new Int32Array(E),
    b: new Int32Array(E),
    cls: bytes('cls', E),
    flags: new Uint16Array(E),
    speed: bytes('speed', E),
    name: new Int32Array(E),
    dip: new Int32Array(E),
    shapeStart: new Int32Array(E + 1),
    shape: new Int32Array(P * 2),
  };
  at = start.a;
  for (let e = 0, p = 0; e < E; e++) G.a[e] = p += uint();
  at = start.b;
  for (let e = 0; e < E; e++) G.b[e] = G.a[e] + int();
  for (let e = 0; e < E; e++) G.flags[e] = raw[start.flagsLo + e] | (raw[start.flagsHi + e] << 8);
  for (const id of ['name', 'dip']) {
    at = start[id];
    for (let e = 0; e < E; e++) G[id][e] = uint();
  }
  at = start.shapeN;
  for (let e = 0; e < E; e++) G.shapeStart[e + 1] = G.shapeStart[e] + uint();
  at = start.shape;
  for (let e = 0; e < E; e++) {
    let x = G.lon[G.a[e]], y = G.lat[G.a[e]];
    for (let k = G.shapeStart[e]; k < G.shapeStart[e + 1]; k++) {
      G.shape[k * 2] = x += int();
      G.shape[k * 2 + 1] = y += int();
    }
  }
  return G;
}
