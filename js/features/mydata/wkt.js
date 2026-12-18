// Well-known text: "POLYGON ((30 10, 40 40, ...))", with the Z / M / EMPTY
// variants and PostGIS's "SRID=27700;" prefix. Pure.

import { ImportError } from './base.js';

const TYPES = { POINT: 'Point', MULTIPOINT: 'MultiPoint', LINESTRING: 'LineString', MULTILINESTRING: 'MultiLineString', POLYGON: 'Polygon', MULTIPOLYGON: 'MultiPolygon', GEOMETRYCOLLECTION: 'GeometryCollection' };

/** -> { geometry, srid | null }; throws ImportError. */
export function parseWkt(text) {
  const re = /\s*([A-Za-z]+|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|[(),;=])/y;
  let token = null, at = 0;
  const next = () => {
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) {
      const rest = text.slice(at).trim();
      if (rest) throw new ImportError(`the shape text is not valid near "${rest.slice(0, 20)}"`);
      token = null;
    } else {
      at = re.lastIndex;
      token = m[1];
    }
  };
  const expect = (t) => {
    if (token !== t) throw new ImportError(`the shape text is not valid: expected "${t}" but found ${token === null ? 'the end' : `"${token.slice(0, 20)}"`}`);
    next();
  };
  let dropM = false; // "POINT M (x y m)": the third number is not a height

  const point = () => {
    const c = [];
    while (token !== null && /^[-+.\d]/.test(token)) {
      c.push(Number(token));
      next();
    }
    if (c.length < 2 || c.length > 4) throw new ImportError('the shape text has a point without two coordinates');
    return c.slice(0, dropM ? 2 : 3);
  };
  const list = (item) => {
    expect('(');
    const out = [item()];
    while (token === ',') {
      next();
      out.push(item());
    }
    expect(')');
    return out;
  };
  // MULTIPOINT (1 2, 3 4) and MULTIPOINT ((1 2), (3 4)) are both in use
  const loosePoint = () => {
    if (token !== '(') return point();
    next();
    const p = point();
    expect(')');
    return p;
  };
  const line = () => list(point), rings = () => list(line);
  const read = { Point: line, MultiPoint: () => list(loosePoint), LineString: line, MultiLineString: rings, Polygon: rings, MultiPolygon: () => list(rings) };

  const geometry = (level) => {
    if (level > 20) throw new ImportError('its geometry collections are nested too deeply');
    const word = String(token).toUpperCase();
    let dims = '', type = Object.hasOwn(TYPES, word) ? TYPES[word] : null;
    if (!type) {
      const m = /^(.+?)(ZM|Z|M)$/.exec(word); // POINTZ, written as one word
      if (m && Object.hasOwn(TYPES, m[1])) (type = TYPES[m[1]]), (dims = m[2]);
    }
    if (!type) throw new ImportError(`"${String(token).slice(0, 20)}" is not a kind of shape`);
    next();
    if (/^(ZM|Z|M)$/i.test(token || '')) {
      dims = token.toUpperCase();
      next();
    }
    if (/^EMPTY$/i.test(token || '')) throw new ImportError('the shape is empty');
    if (type === 'GeometryCollection') return { type, geometries: list(() => geometry(level + 1)) };
    dropM = dims === 'M';
    const c = read[type]();
    if (type === 'Point' && c.length !== 1) throw new ImportError('a POINT should have one pair of coordinates');
    return { type, coordinates: type === 'Point' ? c[0] : c };
  };

  next();
  let srid = null;
  if (/^SRID$/i.test(token || '')) {
    next();
    expect('=');
    srid = Number(token);
    next();
    expect(';');
  }
  const g = geometry(0);
  if (token === ';') next();
  if (token !== null) throw new ImportError(`there is extra text after the shape: "${token.slice(0, 20)}"`);
  return { geometry: g, srid };
}

/** GeoJSON geometry -> WKT (2D), rounded to about a centimetre. */
export function toWkt(g) {
  const n = (v) => String(+v.toFixed(7));
  const p = (c) => `${n(c[0])} ${n(c[1])}`;
  const l = (c) => `(${c.map(p).join(', ')})`;
  const r = (c) => `(${c.map(l).join(', ')})`;
  switch (g.type) {
    case 'Point': return `POINT (${p(g.coordinates)})`;
    case 'MultiPoint': return `MULTIPOINT ${l(g.coordinates)}`;
    case 'LineString': return `LINESTRING ${l(g.coordinates)}`;
    case 'MultiLineString': return `MULTILINESTRING ${r(g.coordinates)}`;
    case 'Polygon': return `POLYGON ${r(g.coordinates)}`;
    case 'MultiPolygon': return `MULTIPOLYGON (${g.coordinates.map(r).join(', ')})`;
    default: return `GEOMETRYCOLLECTION (${g.geometries.map(toWkt).join(', ')})`;
  }
}
