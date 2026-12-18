// Shared pieces of the "My data" importers: limits, errors, text decoding and
// the builder every parser feeds. No DOM and no Cesium, so it runs in a worker
// and in Node.
//
// A parsed layer is { columns: [{ name, type: 'number' | 'text' }], rows: [[...]], geoms: [...] }:
// row i belongs to geometry i. Values sit in arrays rather than objects, which
// is smaller for big files and means a property called "__proto__" is only text.

import { mercatorToLonLat, osgbGeoToLonLat, osgbToLonLat } from './osgb.js';

/** Everything here guards the browser tab against a huge or hostile file. */
export const LIMITS = {
  file: 200 * 1024 * 1024, // one file
  unzipped: 400 * 1024 * 1024, // everything inside one zip
  entries: 2000, // files in a zip
  features: 300000,
  vertices: 5000000,
  columns: 500,
  depth: 200, // nested XML elements / geometry collections
};

/** An error whose message is written for the person who dropped the file. */
export class ImportError extends Error {}

/** Collects problems that don't stop the import, keeping the list short. */
export class Issues {
  constructor() {
    this.notes = [];
    this.skipped = 0;
    this.examples = [];
  }
  note(text) {
    if (!this.notes.includes(text) && this.notes.length < 20) this.notes.push(text);
  }
  skip(where, why) {
    this.skipped++;
    if (this.examples.length < 8) this.examples.push(`${where}: ${why}`);
  }
}

/** Bytes -> text. UTF-8 (with or without BOM), UTF-16, else Windows-1252, which is what old Excel files use. */
export function decodeText(bytes, encoding) {
  if (encoding) {
    try {
      return new TextDecoder(encoding).decode(bytes);
    } catch {
      /* unknown name: work it out below */
    }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Number from text such as "1,234.5" or "-3e2"; NaN if it isn't plainly a number. */
export function toNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  const t = v.trim();
  if (/^[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?$/i.test(t)) return Number(t);
  if (/^[-+]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(t)) return Number(t.replace(/,/g, ''));
  return NaN;
}
const isMissing = (v) => v === null || v === undefined || (typeof v === 'string' && /^\s*(|-|n\/?a|null|none|nan|#n\/a)\s*$/i.test(v));
// "007" is a code, and 16+ digits don't fit in a number without losing some
const isCode = (v) => typeof v === 'string' && (/^\s*[-+]?0\d/.test(v) || v.replace(/\D/g, '').length > 15);

/** Decide which columns are numbers, and turn their text into numbers in place. */
export function inferTypes(names, rows) {
  return names.map((name, c) => {
    let seen = 0, numeric = true;
    for (const r of rows) {
      const v = r[c];
      if (isMissing(v)) continue;
      seen++;
      if (typeof v === 'boolean' || isCode(v) || !Number.isFinite(toNumber(v))) {
        numeric = false;
        break;
      }
    }
    if (!seen || !numeric) return { name, type: 'text' };
    for (const r of rows) r[c] = isMissing(r[c]) ? null : toNumber(r[c]);
    return { name, type: 'number' };
  });
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

const DEPTH = { Point: 0, MultiPoint: 1, LineString: 1, MultiLineString: 2, Polygon: 2, MultiPolygon: 3 };

/** Call fn([x, y, z?]) for every vertex. */
export function eachCoord(g, fn) {
  if (g.type === 'GeometryCollection') return g.geometries.forEach((x) => eachCoord(x, fn));
  const walk = (c, d) => {
    if (d === 0) fn(c);
    else for (const x of c) walk(x, d - 1);
  };
  walk(g.coordinates, DEPTH[g.type]);
}

/** Split any geometry into { points: [c], lines: [[c]], polygons: [[ring]] }. */
export function splitGeometry(g, out = { points: [], lines: [], polygons: [] }) {
  const c = g.coordinates;
  if (g.type === 'Point') out.points.push(c);
  else if (g.type === 'MultiPoint') out.points.push(...c);
  else if (g.type === 'LineString') out.lines.push(c);
  else if (g.type === 'MultiLineString') for (const x of c) out.lines.push(x);
  else if (g.type === 'Polygon') out.polygons.push(c);
  else if (g.type === 'MultiPolygon') for (const x of c) out.polygons.push(x);
  else if (g.type === 'GeometryCollection') for (const x of g.geometries) splitGeometry(x, out);
  return out;
}

const fail = (m) => {
  throw new ImportError(m);
};

/** Check and tidy a GeoJSON geometry (closes rings). Returns a fresh copy; throws ImportError saying what's wrong. */
export function cleanGeometry(g, level = 0) {
  if (!g || typeof g !== 'object') fail('it has no geometry');
  if (level > 20) fail('its geometry collections are nested too deeply');
  if (g.type === 'GeometryCollection') {
    if (!Array.isArray(g.geometries) || !g.geometries.length) fail('its geometry collection is empty');
    return { type: 'GeometryCollection', geometries: g.geometries.map((x) => cleanGeometry(x, level + 1)) };
  }
  if (!Object.hasOwn(DEPTH, g.type)) fail(`"${String(g.type).slice(0, 40)}" is not a geometry type`);
  const point = (c) => {
    if (!Array.isArray(c) || c.length < 2) fail('a coordinate is not an [x, y] pair');
    if (typeof c[0] !== 'number' || typeof c[1] !== 'number' || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) fail('a coordinate is not a number');
    return Number.isFinite(c[2]) ? [c[0], c[1], c[2]] : [c[0], c[1]];
  };
  const list = (c, min, what) => {
    if (!Array.isArray(c)) fail('its coordinates are not a list');
    if (c.length < min) fail(`${what} needs at least ${min} points`);
    return c.map(point);
  };
  const many = (c, fn) => {
    if (!Array.isArray(c) || !c.length) fail('its coordinates are empty');
    return c.map(fn);
  };
  const ring = (c) => {
    const r = list(c, 3, 'an area');
    const a = r[0], b = r[r.length - 1];
    if (a[0] !== b[0] || a[1] !== b[1]) r.push([...a]);
    if (r.length < 4) fail('an area needs at least 3 different corners');
    return r;
  };
  const line = (c) => list(c, 2, 'a line');
  const make = {
    Point: point,
    MultiPoint: (c) => many(c, point),
    LineString: line,
    MultiLineString: (c) => many(c, line),
    Polygon: (c) => many(c, ring),
    MultiPolygon: (c) => many(c, (p) => many(p, ring)),
  }[g.type];
  return { type: g.type, coordinates: make(g.coordinates) };
}

// ---------------------------------------------------------------------------
// Coordinate systems
// ---------------------------------------------------------------------------

export const CRS_NAMES = { wgs84: 'longitude / latitude', osgb: 'British National Grid', 'osgb-geo': 'OSGB36 latitude / longitude', mercator: 'Web Mercator' };
const PROJECT = { osgb: osgbToLonLat, 'osgb-geo': osgbGeoToLonLat, mercator: mercatorToLonLat };

/** 'wgs84' | 'osgb' | 'osgb-geo' | 'mercator' from an EPSG code or name; null if unknown. */
export function crsFromName(name) {
  const s = String(name || '');
  const code = /(?:EPSG|^)\D{0,12}?(\d{4,6})\s*$/i.exec(s.trim())?.[1];
  if (/CRS:?84/i.test(s) || ['4326', '4258', '4979'].includes(code)) return 'wgs84';
  if (code === '27700' || code === '7405') return 'osgb';
  if (code === '4277') return 'osgb-geo';
  if (['3857', '900913', '3785', '102100'].includes(code)) return 'mercator';
  return null;
}

/** The coordinate system that a bounding box [w, s, e, n] fits, or null. */
export function crsFromBounds([w, s, e, n]) {
  if (w >= -180 && e <= 180 && s >= -90 && n <= 90) return 'wgs84';
  if (w >= 0 && e <= 700000 && s >= 0 && n <= 1300000) return 'osgb';
  if (w >= -1300000 && e <= 400000 && s >= 6100000 && n <= 8900000) return 'mercator'; // the British Isles
  return null;
}

const inUk = (lon, lat) => lon > -9.5 && lon < 2.5 && lat > 49 && lat < 61.5;

export function boundsOf(geoms) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const g of geoms) {
    eachCoord(g, (c) => {
      if (c[0] < b[0]) b[0] = c[0];
      if (c[1] < b[1]) b[1] = c[1];
      if (c[0] > b[2]) b[2] = c[0];
      if (c[1] > b[3]) b[3] = c[1];
    });
  }
  return b;
}

/**
 * Bring geometries to WGS84 longitude / latitude in place. `declared` is what
 * the file says it uses (or null); coordinates that can't be that are believed
 * over the label, and latitude-first data is turned round.
 */
export function toWgs84(geoms, declared, issues) {
  const bounds = boundsOf(geoms);
  const looks = crsFromBounds(bounds);
  const degrees = (c) => c === 'wgs84' || c === 'osgb-geo';
  let crs = declared || looks;
  if (declared && looks && degrees(declared) !== degrees(looks)) {
    crs = looks;
    issues.note(`The file says it uses ${CRS_NAMES[declared]}, but the coordinates are ${CRS_NAMES[looks]}, so they were read as that.`);
  }
  if (!crs || (degrees(crs) && !looks)) {
    fail(`The coordinates (${bounds.map((v) => +v.toFixed(2)).join(', ')}) are not longitude / latitude, British National Grid or Web Mercator. Export the data again as WGS84 (EPSG:4326).`);
  }
  const fn = PROJECT[crs];
  if (fn) {
    for (const g of geoms) {
      eachCoord(g, (c) => {
        const [lon, lat] = fn(c[0], c[1]);
        c[0] = lon;
        c[1] = lat;
      });
    }
    issues.note(`Converted from ${CRS_NAMES[crs]}${crs.startsWith('osgb') ? ' (accurate to about 5 m)' : ''}.`);
  } else {
    let asIs = 0, swapped = 0, total = 0;
    for (const g of geoms) {
      eachCoord(g, (c) => {
        total++;
        if (inUk(c[0], c[1])) asIs++;
        else if (inUk(c[1], c[0])) swapped++;
      });
    }
    if (swapped > total * 0.9 && asIs < total * 0.05) {
      for (const g of geoms) eachCoord(g, (c) => ([c[0], c[1]] = [c[1], c[0]]));
      issues.note('Latitude and longitude were the wrong way round (the points only fall in Britain when swapped), so they were swapped.');
    }
  }
  return crs;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

const plain = (v) => {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') return JSON.stringify(v);
  return typeof v === 'number' && !Number.isFinite(v) ? null : v;
};

/** Parsers call add() per feature; finish() checks, reprojects and types the result. */
export class LayerBuilder {
  constructor(issues = new Issues()) {
    this.issues = issues;
    this.names = [];
    this.index = new Map();
    this.rows = [];
    this.geoms = [];
    this.vertices = 0;
  }
  column(name) {
    const key = String(name).slice(0, 200);
    let i = this.index.get(key);
    if (i === undefined) {
      if (this.names.length >= LIMITS.columns) {
        this.issues.note(`Only the first ${LIMITS.columns} columns were kept.`);
        return -1;
      }
      i = this.names.length;
      this.index.set(key, i);
      this.names.push(key);
    }
    return i;
  }
  /** props: iterable of [name, value]. `where` names the feature in messages, e.g. "Feature 12". */
  add(geometry, props, where) {
    let g;
    try {
      g = cleanGeometry(geometry);
    } catch (err) {
      if (!(err instanceof ImportError)) throw err;
      this.issues.skip(where, err.message);
      return false;
    }
    eachCoord(g, () => this.vertices++);
    if (this.geoms.length >= LIMITS.features) fail(`There are more than ${LIMITS.features.toLocaleString('en-GB')} features, which is too many for the browser. Filter or split the file first.`);
    if (this.vertices > LIMITS.vertices) fail(`The shapes have more than ${LIMITS.vertices / 1e6} million corners, which is too many for the browser. Simplify them first.`);
    const row = [];
    for (const [k, v] of props) {
      const i = this.column(k);
      if (i >= 0) row[i] = plain(v);
    }
    this.geoms.push(g);
    this.rows.push(row);
    return true;
  }
  /** -> { columns, rows, geoms, bounds, vertices, crs } */
  finish(declaredCrs = null) {
    if (!this.geoms.length) {
      const why = this.issues.examples[0];
      fail(this.issues.skipped ? `None of the ${this.issues.skipped} features could be used. ${why}.` : 'There are no features in this file.');
    }
    const crs = toWgs84(this.geoms, declaredCrs, this.issues);
    for (const r of this.rows) for (let i = 0; i < this.names.length; i++) if (r[i] === undefined) r[i] = null;
    return { columns: inferTypes(this.names, this.rows), rows: this.rows, geoms: this.geoms, bounds: boundsOf(this.geoms), vertices: this.vertices, crs };
  }
}
