// The city surface model: ground height, height of whatever stands on it, and
// what that is, for any point in the 3D city. Built from the photogrammetry by
// tools/build-surface.mjs (data/surface.bin.gz: 25 m ground, 5 m surface).
//
// There's no Cesium in here, so web workers and Node scripts can import it too.
// The file (a few MB) is only fetched the first time load() is called.
//
//   const t = await terrain.load();          // also ctx.terrain
//   t.ground(lon, lat)                       // ellipsoid height of the ground (m)
//   t.surface(lon, lat)                      // ... of the roof / tree top / ground
//   t.odn(h)                                 // ellipsoid height -> above sea level
//   const [x, y] = t.frame.toLocal(lon, lat) // metres east / north of the origin
//   t.groundXY(x, y), t.aboveXY(x, y), t.kindXY(x, y)
//   t.buffers()                              // plain data to postMessage to a worker
//   createTerrain(data)                      // ... and back again inside it
//
// Outside the model everything returns NaN (kind: KIND.NONE).

const A = 6378137;
const E2 = 6.69437999014e-3;
const RAD = Math.PI / 180;

/** Ellipsoid height minus this = height above Ordnance Datum Newlyn, near enough (see measure.js). */
export const GEOID_N = 51.8;

export const KIND = { OPEN: 0, BUILDING: 1, CANOPY: 2, WATER: 3, NONE: 255 };

/**
 * Local east/north metres on the tangent plane at `origin`, the frame every
 * baked grid in data/ uses. `curvature` turns tangent-plane heights into
 * ellipsoid heights (the plane rises about 7 m above the ellipsoid at 9 km).
 */
export function makeFrame(origin, curvature) {
  const ecef = (lon, lat, h) => {
    const l = lon * RAD, p = lat * RAD;
    const n = A / Math.sqrt(1 - E2 * Math.sin(p) ** 2);
    return [(n + h) * Math.cos(p) * Math.cos(l), (n + h) * Math.cos(p) * Math.sin(l), (n * (1 - E2) + h) * Math.sin(p)];
  };
  const O = ecef(origin.lon, origin.lat, 0);
  const l0 = origin.lon * RAD, p0 = origin.lat * RAD;
  const E = [-Math.sin(l0), Math.cos(l0), 0];
  const N = [-Math.sin(p0) * Math.cos(l0), -Math.sin(p0) * Math.sin(l0), Math.cos(p0)];
  const s2 = 1 - E2 * Math.sin(p0) ** 2;
  const mLat = (A * (1 - E2)) / s2 ** 1.5; // radius of curvature along the meridian
  const mLon = (A / Math.sqrt(s2)) * Math.cos(p0);

  const frame = {
    origin,
    curvature,
    toLocal(lon, lat) {
      const p = ecef(lon, lat, 0);
      const dx = p[0] - O[0], dy = p[1] - O[1], dz = p[2] - O[2];
      return [dx * E[0] + dy * E[1] + dz * E[2], dx * N[0] + dy * N[1] + dz * N[2]];
    },
    /** Inverse of toLocal (Newton steps from a flat-earth guess; sub-millimetre). */
    toLonLat(x, y) {
      let lon = origin.lon + x / mLon / RAD;
      let lat = origin.lat + y / mLat / RAD;
      for (let i = 0; i < 4; i++) {
        const [cx, cy] = frame.toLocal(lon, lat);
        const ex = x - cx, ey = y - cy;
        if (Math.abs(ex) < 1e-5 && Math.abs(ey) < 1e-5) break;
        lon += ex / mLon / RAD;
        lat += ey / mLat / RAD;
      }
      return [lon, lat];
    },
  };
  return frame;
}

/** Height above ground (m) -> the byte stored in surface.bin.gz. */
export function encodeAbove(h) {
  if (!(h > 0)) return 0;
  return h < 50 ? Math.min(199, Math.round(h * 4)) : Math.min(254, 200 + Math.round((h - 50) / 2));
}
/** The byte stored in surface.bin.gz -> height above ground (m); NaN outside the tiles. */
export const decodeAbove = (v) => (v === 255 ? NaN : v < 200 ? v / 4 : 50 + (v - 200) * 2);

const ABOVE = Float32Array.from({ length: 256 }, (_, v) => decodeAbove(v));

/** Build the query object from { meta, ground: Float32Array, above: Uint8Array, kind: Uint8Array }. */
export function createTerrain({ meta, ground, above, kind }) {
  const frame = makeFrame(meta.origin, meta.curvature);
  const G = meta.ground, S = meta.above;
  const { x0, y0 } = meta;
  const width = S.nx * S.cell, height = S.ny * S.cell;

  const inside = (x, y) => x >= x0 && y >= y0 && x < x0 + width && y < y0 + height;
  /** Index of the 5 m cell holding local point (x, y), or -1. */
  const cellXY = (x, y) => (inside(x, y) ? Math.floor((y - y0) / S.cell) * S.nx + Math.floor((x - x0) / S.cell) : -1);

  function groundXY(x, y) {
    if (!inside(x, y)) return NaN;
    const gx = (x - x0) / G.cell - 0.5, gy = (y - y0) / G.cell - 0.5;
    const i = Math.max(0, Math.min(G.nx - 2, Math.floor(gx))), j = Math.max(0, Math.min(G.ny - 2, Math.floor(gy)));
    const u = Math.max(0, Math.min(1, gx - i)), v = Math.max(0, Math.min(1, gy - j));
    const k = j * G.nx + i;
    return (ground[k] * (1 - u) + ground[k + 1] * u) * (1 - v) + (ground[k + G.nx] * (1 - u) + ground[k + G.nx + 1] * u) * v;
  }
  /** Height of the roof / canopy above the ground at (x, y); 0 in the open. */
  const aboveXY = (x, y) => {
    const k = cellXY(x, y);
    return k < 0 ? NaN : ABOVE[above[k]];
  };
  const kindXY = (x, y) => {
    const k = cellXY(x, y);
    return k < 0 || above[k] === 255 ? KIND.NONE : kind[k];
  };
  const surfaceXY = (x, y) => groundXY(x, y) + aboveXY(x, y);
  const at = (fn) => (lon, lat) => fn(...frame.toLocal(lon, lat));

  return {
    meta,
    frame,
    bounds: { x0, y0, x1: x0 + width, y1: y0 + height },
    cell: S.cell,
    nx: S.nx,
    ny: S.ny,
    cellXY,
    groundXY,
    aboveXY,
    kindXY,
    surfaceXY,
    ground: at(groundXY),
    above: at(aboveXY),
    surface: at(surfaceXY),
    kind: at(kindXY),
    contains: at((x, y) => kindXY(x, y) !== KIND.NONE),
    odn: (h) => h - GEOID_N,
    /** Structured-cloneable contents, for handing to a worker (copies on postMessage). */
    buffers: () => ({ meta, ground, above, kind }),
  };
}

/** Undo the packing done by tools/build-surface.mjs. `raw` = the gunzipped bytes. */
export function decodeSurface(meta, raw) {
  const { ground: G, above: S, kind: K } = meta;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const ground = new Float32Array(G.nx * G.ny);
  for (let j = 0; j < G.ny; j++) {
    let v = 0;
    for (let i = 0; i < G.nx; i++) {
      v += view.getInt16(G.offset + (j * G.nx + i) * 2, true);
      ground[j * G.nx + i] = v / 10;
    }
  }
  const above = new Uint8Array(S.nx * S.ny);
  for (let j = 0; j < S.ny; j++) {
    let v = 0;
    for (let i = 0; i < S.nx; i++) {
      const k = j * S.nx + i;
      v = (v + raw[S.offset + k]) & 255;
      above[k] = v;
    }
  }
  return { meta, ground, above, kind: raw.slice(K.offset, K.offset + K.nx * K.ny) };
}

let loading = null;
let loaded = null;

export const terrain = {
  /** The query object if it has finished loading, else null. */
  get ready() {
    return loaded;
  },
  /** Fetch and decode the surface model (once); resolves to the query object. */
  load(base = '') {
    loading ??= (async () => {
      const [meta, res] = await Promise.all([
        fetch(`${base}data/surface.json`).then((r) => {
          if (!r.ok) throw new Error(`data/surface.json: HTTP ${r.status}`);
          return r.json();
        }),
        fetch(`${base}data/surface.bin.gz`),
      ]);
      if (!res.ok) throw new Error(`data/surface.bin.gz: HTTP ${res.status}`);
      const raw = new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
      loaded = createTerrain(decodeSurface(meta, raw));
      return loaded;
    })().catch((err) => {
      loading = null; // let a later call try again
      throw err;
    });
    return loading;
  },
};
