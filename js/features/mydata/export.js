// Layers (and notes, see notes.js notesToLayer) -> GeoJSON, KML or CSV text. Pure.
// `rows` picks which features to write; leave it out for all of them.

import { toWkt } from './wkt.js';

const round = (c) => (Array.isArray(c[0]) ? c.map(round) : [+c[0].toFixed(7), +c[1].toFixed(7), ...(c.length > 2 ? [+c[2].toFixed(2)] : [])]);
const tidy = (g) => (g.type === 'GeometryCollection' ? { type: g.type, geometries: g.geometries.map(tidy) } : { type: g.type, coordinates: round(g.coordinates) });
const every = (layer) => layer.rows.map((_, i) => i);

/** extra: members for the top of the file, e.g. { metaliverpool: 'notes' }. */
export function toGeoJson(layer, rows = every(layer), extra = {}) {
  const features = rows.map((i) => {
    // fromEntries defines plain properties, so a column called "__proto__" stays one
    const properties = Object.fromEntries(layer.columns.map((c, k) => [c.name, layer.rows[i][k] ?? null]));
    return { type: 'Feature', properties, geometry: tidy(layer.geoms[i]) };
  });
  return JSON.stringify({ type: 'FeatureCollection', ...extra, features });
}

// Control characters are not allowed in XML at all, even escaped
const xml = (v) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
/** '#rrggbb' and opacity -> KML's aabbggrr. */
export const kmlColor = (css, alpha = 1) => {
  const [, r, g, b] = /^#(..)(..)(..)$/.exec(css) || [, 'ff', 'ff', 'ff'];
  return `${Math.round(alpha * 255).toString(16).padStart(2, '0')}${b}${g}${r}`.toLowerCase();
};

function kmlGeometry(g) {
  // Draped: heights in the data may be above sea level or the ellipsoid, and KML can't say which
  const list = (cs) => `<coordinates>${cs.map((c) => `${+c[0].toFixed(7)},${+c[1].toFixed(7)}`).join(' ')}</coordinates>`;
  const ring = (r) => `<LinearRing>${list(r)}</LinearRing>`;
  const multi = (parts) => `<MultiGeometry>${parts.join('')}</MultiGeometry>`;
  const one = (type, c) => kmlGeometry({ type, coordinates: c });
  switch (g.type) {
    case 'Point': return `<Point>${list([g.coordinates])}</Point>`;
    case 'LineString': return `<LineString><tessellate>1</tessellate>${list(g.coordinates)}</LineString>`;
    case 'Polygon': return `<Polygon><tessellate>1</tessellate><outerBoundaryIs>${ring(g.coordinates[0])}</outerBoundaryIs>${g.coordinates.slice(1).map((r) => `<innerBoundaryIs>${ring(r)}</innerBoundaryIs>`).join('')}</Polygon>`;
    case 'GeometryCollection': return multi(g.geometries.map(kmlGeometry));
    default: return multi(g.coordinates.map((c) => one(g.type.slice(5), c)));
  }
}

/**
 * name: document title; title(i) / text(i): a placemark's name and description
 * (default: the first of name / title / label, and nothing); color(i): '#rrggbb'.
 */
export function toKml(layer, rows = every(layer), { name = 'Layer', title, text, color = () => '#338ced', opacity = 0.7 } = {}) {
  const at = layer.columns.findIndex((c) => /^(name|title|label)$/i.test(c.name));
  title ??= (i) => (at >= 0 ? layer.rows[i][at] : '');
  const styles = [...new Set(rows.map(color))];
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${xml(name)}</name>`,
    ...styles.map((c, k) => `<Style id="s${k}"><IconStyle><color>${kmlColor(c)}</color></IconStyle><LineStyle><color>${kmlColor(c)}</color><width>3</width></LineStyle><PolyStyle><color>${kmlColor(c, opacity)}</color></PolyStyle></Style>`),
  ];
  for (const i of rows) {
    const data = layer.columns.map((c, k) => (layer.rows[i][k] === null || layer.rows[i][k] === undefined ? '' : `<Data name="${xml(c.name)}"><value>${xml(layer.rows[i][k])}</value></Data>`)).join('');
    const desc = text?.(i);
    out.push(`<Placemark><name>${xml(title(i))}</name>${desc ? `<description>${xml(desc)}</description>` : ''}<styleUrl>#s${styles.indexOf(color(i))}</styleUrl>${data ? `<ExtendedData>${data}</ExtendedData>` : ''}${kmlGeometry(layer.geoms[i])}</Placemark>`);
  }
  out.push('</Document></kml>');
  return out.join('\n');
}

const cell = (v) => {
  const t = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]|^\s|\s$/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

/** Points get longitude / latitude columns; anything else gets one WKT column. Starts with a BOM so Excel reads accents. */
export function toCsv(layer, rows = every(layer)) {
  const points = rows.every((i) => layer.geoms[i].type === 'Point');
  const taken = new Set(layer.columns.map((c) => c.name.toLowerCase()));
  const free = (n) => {
    let name = n;
    for (let k = 2; taken.has(name); k++) name = `${n}_${k}`;
    return name;
  };
  const extra = points ? [free('longitude'), free('latitude')] : [free('wkt')];
  const lines = [[...layer.columns.map((c) => c.name), ...extra]];
  for (const i of rows) {
    const g = layer.geoms[i];
    lines.push([...layer.columns.map((_, k) => layer.rows[i][k]), ...(points ? g.coordinates.slice(0, 2).map((v) => +v.toFixed(7)) : [toWkt(g)])]);
  }
  return `﻿${lines.map((l) => l.map(cell).join(',')).join('\r\n')}\r\n`;
}
