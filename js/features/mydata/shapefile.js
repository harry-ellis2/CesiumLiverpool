// ESRI shapefiles: shapes (.shp), attributes (.dbf), coordinate system (.prj)
// and text encoding (.cpg). Heights and measures are read past, not kept. Pure.

import { ImportError, Issues, LayerBuilder, crsFromName, decodeText } from './base.js';

const KINDS = { 0: 'null', 1: 'point', 3: 'line', 5: 'polygon', 8: 'multipoint', 11: 'point', 13: 'line', 15: 'polygon', 18: 'multipoint', 21: 'point', 23: 'line', 25: 'polygon', 28: 'multipoint' };

/** Twice the signed area: negative for the clockwise rings that shapefiles use for outer edges. */
const area2 = (r) => {
  let a = 0;
  for (let i = 1; i < r.length; i++) a += r[i - 1][0] * r[i][1] - r[i][0] * r[i - 1][1];
  return a;
};
export function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The rings of one shapefile polygon -> MultiPolygon coordinates, each hole with the outer edge around it. */
export function assembleRings(rings) {
  let outers = rings.filter((r) => area2(r) < 0), holes = rings.filter((r) => area2(r) > 0);
  if (!outers.length) (outers = holes), (holes = []); // written the wrong way round by some tools
  const polys = outers.map((r) => ({ rings: [r], size: Math.abs(area2(r)) }));
  for (const h of holes) {
    // A corner may lie exactly on the outer edge, so ask about several
    const around = polys.filter((p) => h.filter((c) => inRing(c, p.rings[0])).length > h.length / 2);
    if (around.length) around.reduce((a, b) => (b.size < a.size ? b : a)).rings.push(h);
    else polys.push({ rings: [h], size: 0 });
  }
  return polys.map((p) => p.rings);
}

/** .shp bytes -> [geometry | null] in record order. */
export function readShp(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 100 || v.getInt32(0) !== 9994) throw new ImportError('The .shp file is not a shapefile.');
  const out = [];
  let p = 100;
  while (p + 12 <= bytes.length) {
    const number = v.getInt32(p), len = v.getInt32(p + 4) * 2;
    const start = p + 8, end = start + len;
    const cut = () => new ImportError(`The .shp file is damaged or cut short at shape ${number}.`);
    if (len < 4 || end > bytes.length) throw cut();
    const type = v.getInt32(start, true), kind = KINDS[type];
    if (type === 31) throw new ImportError('This shapefile holds 3D surfaces (MultiPatch), which are not supported. Export it as polygons.');
    if (!kind) throw new ImportError(`Shape ${number} has an unknown type (${type}). The .shp file may be damaged.`);
    const xy = (at) => [v.getFloat64(at, true), v.getFloat64(at + 8, true)];
    if (kind === 'null') out.push(null);
    else if (kind === 'point') {
      if (len < 20) throw cut();
      out.push({ type: 'Point', coordinates: xy(start + 4) });
    } else if (kind === 'multipoint') {
      const n = len < 40 ? -1 : v.getInt32(start + 36, true);
      if (n < 0 || 40 + n * 16 > len) throw cut();
      out.push({ type: 'MultiPoint', coordinates: Array.from({ length: n }, (_, i) => xy(start + 40 + i * 16)) });
    } else {
      const parts = len < 44 ? -1 : v.getInt32(start + 36, true), n = len < 44 ? -1 : v.getInt32(start + 40, true);
      if (parts < 0 || n < 0 || 44 + parts * 4 + n * 16 > len) throw cut();
      const at = start + 44 + parts * 4;
      const lists = [];
      for (let i = 0; i < parts; i++) {
        const a = v.getInt32(start + 44 + i * 4, true), b = i + 1 < parts ? v.getInt32(start + 48 + i * 4, true) : n;
        if (a < 0 || b < a || b > n) throw cut();
        const list = [];
        for (let k = a; k < b; k++) list.push(xy(at + k * 16));
        if (list.length > 1) lists.push(list);
      }
      if (!lists.length) out.push(null);
      else if (kind === 'line') out.push(lists.length === 1 ? { type: 'LineString', coordinates: lists[0] } : { type: 'MultiLineString', coordinates: lists });
      else {
        const polys = assembleRings(lists);
        out.push(!polys.length ? null : polys.length === 1 ? { type: 'Polygon', coordinates: polys[0] } : { type: 'MultiPolygon', coordinates: polys });
      }
    }
    p = end;
  }
  return out;
}

/** .dbf bytes -> { names, rows }. Rows line up with the shapes. */
export function readDbf(bytes, encoding) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 33) throw new ImportError('The .dbf file is empty or damaged.');
  const count = v.getUint32(4, true), head = v.getUint16(8, true), size = v.getUint16(10, true);
  if (!size || head > bytes.length) throw new ImportError('The .dbf file is damaged.');
  // One guess for the whole file: a single accented name decides it for every row
  let enc = encoding;
  if (!enc) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(head));
      enc = 'utf-8';
    } catch {
      enc = 'windows-1252';
    }
  }
  const fields = [], used = new Set();
  let offset = 1;
  for (let p = 32; p + 32 <= head && bytes[p] !== 0x0d; p += 32) {
    const raw = bytes.subarray(p, p + 11), nul = raw.indexOf(0);
    const base = decodeText(nul < 0 ? raw : raw.subarray(0, nul), enc).trim() || `Column ${fields.length + 1}`;
    let name = base;
    for (let k = 2; used.has(name); k++) name = `${base} (${k})`;
    used.add(name);
    fields.push({ name, type: String.fromCharCode(bytes[p + 11]), offset, len: bytes[p + 16] });
    offset += bytes[p + 16];
  }
  const value = (f, at) => {
    const part = bytes.subarray(at + f.offset, at + f.offset + f.len);
    if (f.type === 'I' && f.len === 4) return v.getInt32(at + f.offset, true);
    if (f.type === 'O' && f.len === 8) return v.getFloat64(at + f.offset, true);
    const t = decodeText(part, enc).replace(/\0[\s\S]*$/, '').trim();
    if (t === '') return null;
    if (f.type === 'N' || f.type === 'F') return Number.isFinite(Number(t)) ? Number(t) : null; // "****" = too big for the field
    if (f.type === 'D' && /^0*$/.test(t)) return null; // an empty date, as some tools write it
    if (f.type === 'D') return /^\d{8}$/.test(t) ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6)}` : t;
    if (f.type === 'L') return /^[ty]/i.test(t) ? true : /^[nf]/i.test(t) ? false : null;
    return t;
  };
  const kept = fields.filter((f) => f.type !== 'M' && f.type !== 'G'); // memo text lives in another file
  const rows = [];
  for (let i = 0; i < count && head + (i + 1) * size <= bytes.length; i++) rows.push(kept.map((f) => value(f, head + i * size)));
  return { names: kept.map((f) => f.name), rows, count };
}

/** What a .prj says: one of base.js's systems, or an ImportError naming the one it can't handle. */
export function readPrj(text) {
  const t = text.trim();
  if (!t) return null;
  const name = /^\s*\w+\s*\[\s*"([^"]*)"/.exec(t)?.[1] || t.slice(0, 60);
  const code = /(?:AUTHORITY|ID)\s*\[\s*"EPSG"\s*,\s*"?(\d+)"?\s*\]\s*\]\s*$/i.exec(t)?.[1];
  const known = code && crsFromName(`EPSG:${code}`);
  if (known) return known;
  if (/^(GEOGCS|GEOGCRS|GEODCRS)/i.test(t)) return /OSGB|Airy/i.test(t) ? 'osgb-geo' : 'wgs84';
  if (/British_?\s?National_?\s?Grid|OSGB/i.test(name)) return 'osgb';
  if (/Web_?\s?Mercator|Pseudo.?Mercator|Popular.?Visualisation/i.test(t)) return 'mercator';
  throw new ImportError(`The shapefile uses the coordinate system "${name.replace(/_/g, ' ').slice(0, 60)}", which is not supported. Export it again as WGS84 (EPSG:4326) or British National Grid (EPSG:27700).`);
}

/** { shp, dbf?, prj?, cpg? } as bytes -> layer. */
export function parseShapefile({ shp, dbf, prj, cpg }) {
  const issues = new Issues();
  const geoms = readShp(shp);
  const crs = prj ? readPrj(decodeText(prj)) : null;
  let table = { names: [], rows: [], count: 0 };
  if (dbf) {
    const label = cpg ? decodeText(cpg).trim() : '';
    table = readDbf(dbf, /^\d{3,5}$/.test(label) ? (label === '65001' ? 'utf-8' : `windows-${label}`) : label);
    if (table.rows.length !== geoms.length) issues.note(`There are ${geoms.length} shapes but ${table.rows.length} rows of attributes, so some may be missing or mismatched.`);
  } else issues.note('There was no .dbf file with the .shp, so the shapes have no attributes. Drop the files together, or zipped.');
  if (!prj) issues.note('There was no .prj file, so the coordinate system was worked out from the numbers.');
  const b = new LayerBuilder(issues);
  for (const n of table.names) b.column(n);
  geoms.forEach((g, i) => {
    const where = `Shape ${i + 1}`;
    if (!g) issues.skip(where, 'it has no geometry');
    else b.add(g, table.names.map((n, c) => [n, table.rows[i]?.[c] ?? null]), where);
  });
  return { ...b.finish(crs), issues };
}
