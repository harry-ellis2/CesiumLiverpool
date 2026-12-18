// "My data": every importer against awkward files, the National Grid inverse
// against proj4 and measure.js, styling, export round trips and note links.
// The binary fixtures were written by other tools (Python's zipfile and pyshp).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lonLatToOsgb, mercatorToLonLat, osgbToLonLat } from '../js/features/mydata/osgb.js';
import { ImportError, cleanGeometry, crsFromName, toNumber } from '../js/features/mydata/base.js';
import { guessColumns, normalPostcode, parseCoord, parseCsv, postcodesIn, readTable, sniffDelimiter } from '../js/features/mydata/csv.js';
import { parseWkt, toWkt } from '../js/features/mydata/wkt.js';
import { htmlToText, parseXml } from '../js/features/mydata/xml.js';
import { unzip } from '../js/features/mydata/zip.js';
import { readPrj } from '../js/features/mydata/shapefile.js';
import { finishTable, parseFiles } from '../js/features/mydata/parse.js';
import * as style from '../js/features/mydata/style.js';
import { kmlColor, toCsv, toGeoJson, toKml } from '../js/features/mydata/export.js';
import * as notes from '../js/features/mydata/notes.js';
import { toOsgb } from '../js/features/measure.js';

const read = (n) => new Uint8Array(readFileSync(new URL(`./fixtures/mydata/${n}`, import.meta.url)));
const file = (name, text) => ({ name, bytes: new TextEncoder().encode(text) });
const one = async (f) => {
  const r = await parseFiles([typeof f === 'string' ? { name: f, bytes: read(f) } : f]);
  assert.equal(r.length, 1, JSON.stringify(r.map((x) => [x.name, x.kind])));
  return r[0];
};
const table = async (f, choice) => {
  const t = await one(f);
  assert.equal(t.kind, 'table', t.message);
  return finishTable(t, choice || t.table.guess);
};
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);
const col = (l, name) => l.rows.map((r) => r[l.columns.findIndex((c) => c.name === name)]);

// --- projection ------------------------------------------------------------

test('British National Grid to WGS84 matches proj4 to a few millimetres', () => {
  for (const [e, n, lon, lat] of [
    [334000, 390500, -2.994270082307024, 53.407170003428085],
    [651409.903, 313177.27, 1.7160519461335335, 52.65797860683904],
    [400000, 100000, -2.0013671564623547, 50.799560611864045],
    [530000, 180000, -0.12835398194886904, 51.5039908341991],
  ]) {
    const [x, y] = osgbToLonLat(e, n);
    near(x, lon, 1e-7);
    near(y, lat, 1e-7);
  }
});

test('the inverse undoes measure.js over the whole of Britain', () => {
  for (let e = 100000; e <= 650000; e += 110000) {
    for (let n = 20000; n <= 1200000; n += 118000) {
      const [lon, lat] = osgbToLonLat(e, n);
      const back = toOsgb(lat, lon);
      near(back.easting, e, 0.001);
      near(back.northing, n, 0.001);
      const [e2, n2] = lonLatToOsgb(lon, lat);
      near(e2, back.easting, 1e-4);
      near(n2, back.northing, 1e-4);
    }
  }
});

test('Web Mercator and EPSG names', () => {
  const [lon, lat] = mercatorToLonLat(-333024.08, 7059262.85);
  near(lon, -2.9916, 1e-4);
  near(lat, 53.4084, 0.01);
  assert.equal(crsFromName('urn:ogc:def:crs:EPSG::27700'), 'osgb');
  assert.equal(crsFromName('EPSG:4326'), 'wgs84');
  assert.equal(crsFromName('urn:ogc:def:crs:OGC:1.3:CRS84'), 'wgs84');
  assert.equal(crsFromName('EPSG:32630'), null);
});

// --- CSV -------------------------------------------------------------------

test('CSV: quotes, line breaks, CR only, trailing delimiter, line numbers', () => {
  const { records, lines } = parseCsv('a,b\r\n"x\r\ny","he said ""hi"""\r\n\r\n1,\r\n', ',');
  assert.deepEqual(records, [['a', 'b'], ['x\r\ny', 'he said "hi"'], ['1', '']]);
  assert.deepEqual(lines, [1, 2, 5]);
  assert.deepEqual(parseCsv('a,b\r1,2\r3,4', ',').records, [['a', 'b'], ['1', '2'], ['3', '4']]);
  assert.deepEqual(parseCsv('a,b,', ',').records, [['a', 'b', '']]);
  assert.throws(() => parseCsv('a,b\n1,"oops\n2,3\n', ','), /Line 2: a quotation mark/);
});

test('CSV: delimiters', () => {
  assert.equal(sniffDelimiter('a;b;c\n1,5;2;3\n'), ';');
  assert.equal(sniffDelimiter('a\tb\n1, 2\t3\n'), '\t');
  assert.equal(sniffDelimiter('sep=|\na|b\n'), '|');
});

test('CSV: numbers and coordinates', () => {
  assert.equal(toNumber('1,234.5'), 1234.5);
  assert.ok(Number.isNaN(toNumber('12 High St')));
  assert.ok(Number.isNaN(toNumber('')));
  near(parseCoord('53°24\'30"N'), 53.408333, 1e-5);
  near(parseCoord('2.99W'), -2.99, 1e-9);
  assert.equal(parseCoord('53,40841'), 53.40841);
  assert.ok(Number.isNaN(parseCoord('abc')));
});

test('CSV: an awkward file end to end', async () => {
  const r = await table('awkward.csv');
  assert.deepEqual(r.layer.columns.map((c) => [c.name, c.type]), [['Name', 'text'], ['Latitude', 'number'], ['Longitude', 'number'], ['Notes', 'text'], ['Count', 'number'], ['Code', 'text']]);
  assert.deepEqual(col(r.layer, 'Name'), ['Pier Head', 'The "Cavern"', 'Café']);
  assert.equal(col(r.layer, 'Notes')[0], 'Line one\r\nline two, with a comma');
  assert.deepEqual(col(r.layer, 'Count'), [1200, 35, null]);
  assert.equal(col(r.layer, 'Code')[0], '007');
  assert.deepEqual(r.layer.geoms[0], { type: 'Point', coordinates: [-2.9963, 53.4045] });
  assert.equal(r.skipped, 1);
  assert.match(r.examples[0], /^Line 6: latitude "abc" is not a number$/);
});

test('CSV: grid references in metres, decimal commas, swapped columns', async () => {
  const os = await table('osgb.tsv');
  assert.equal(os.format, 'TSV');
  near(os.layer.geoms[0].coordinates[0], -2.99427, 1e-5);
  near(os.layer.geoms[0].coordinates[1], 53.40717, 1e-5);

  const t = await one('semicolon.csv');
  assert.deepEqual(t.table.names, ['ort', 'breite', 'länge']); // Windows-1252
  assert.equal(t.table.guess.mode, 'lonlat'); // from the values alone
  assert.deepEqual(finishTable(t, t.table.guess).layer.geoms[0].coordinates, [-2.99161, 53.40841]);

  const s = await table('swapped.csv');
  assert.deepEqual(s.layer.geoms[0].coordinates, [-2.99, 53.4]);
  assert.match(s.notes.join(), /wrong way round/);
});

test('CSV: shapes in a WKT column', async () => {
  const r = await table('wkt.csv');
  assert.deepEqual(r.layer.columns.map((c) => c.name), ['id']);
  assert.equal(r.layer.geoms[0].coordinates.length, 2); // keeps the hole
  assert.equal(r.layer.geoms[1].type, 'LineString');
  assert.match(r.examples[0], /Line 4: the shape is empty/);
});

test('CSV: postcodes', async () => {
  const t = await one('postcodes.csv');
  assert.equal(t.table.guess.mode, 'postcode');
  assert.deepEqual(postcodesIn(t.table, t.table.guess.postcode), ['L1 8JQ', 'L69 3BX', 'L99 9ZZ']);
  const r = finishTable(t, t.table.guess, new Map([['L1 8JQ', [-2.98, 53.4]], ['L69 3BX', [-2.96, 53.41]]]));
  assert.equal(r.layer.geoms.length, 2);
  assert.equal(r.skipped, 2);
  assert.match(r.examples[0], /Line 4: "nonsense" is not a full UK postcode/);
  assert.match(r.examples[1], /postcode L99 9ZZ was not found/);
  assert.equal(normalPostcode(' ec1a1bb '), 'EC1A 1BB');
  assert.equal(normalPostcode('L1'), null);
});

test('CSV: the guess needs sensible values, not only names', () => {
  const t = readTable('id,x,y\na,334000,390000\nb,335000,391000\n');
  assert.deepEqual([t.guess.mode, t.guess.x, t.guess.y], ['osgb', 1, 2]);
  assert.equal(readTable('stop_id,stop_lat,stop_lon\n1,53.4,-2.9\n').guess.mode, 'lonlat');
  assert.equal(guessColumns({ names: ['a', 'b'], records: [['1', '2'], ['3', '4']] }).mode, 'none');
  assert.equal(readTable('53.4,-2.99\n53.5,-2.98\n').header, false);
});

// --- WKT -------------------------------------------------------------------

test('WKT: variants, errors and writing', () => {
  assert.deepEqual(parseWkt('SRID=27700;POINT(1 2)'), { geometry: { type: 'Point', coordinates: [1, 2] }, srid: 27700 });
  assert.deepEqual(parseWkt('MULTIPOINT ((1 2), (3 4))').geometry, parseWkt('multipoint(1 2, 3 4)').geometry);
  assert.deepEqual(parseWkt('POINT M (1 2 99)').geometry.coordinates, [1, 2]);
  assert.deepEqual(parseWkt('POINTZ(1 2 3)').geometry.coordinates, [1, 2, 3]);
  assert.equal(parseWkt('GEOMETRYCOLLECTION(POINT(1 2),LINESTRING(0 0,1 1))').geometry.geometries.length, 2);
  assert.throws(() => parseWkt('POLYGON((0 0, 1 1'), ImportError);
  assert.throws(() => parseWkt('POINT(1)'), /without two coordinates/);
  assert.throws(() => parseWkt('CIRCLE(1 2)'), /not a kind of shape/);
  const s = 'MULTIPOLYGON (((0 0, 4 0, 4 4, 0 0), (1 1, 2 1, 2 2, 1 1)), ((5 5, 6 5, 6 6, 5 5)))';
  assert.equal(toWkt(parseWkt(s).geometry), s);
});

// --- GeoJSON / TopoJSON -----------------------------------------------------

test('GeoJSON: MultiPolygon with a hole, in National Grid, with broken features', async () => {
  const r = await one('multi_holes_27700.geojson');
  assert.equal(r.layer.geoms.length, 1);
  assert.deepEqual(r.layer.geoms[0].coordinates.map((p) => p.length), [2, 1]);
  near(r.layer.geoms[0].coordinates[0][0][0][0], -2.99416, 1e-4);
  assert.equal(r.skipped, 2);
  assert.match(r.examples[0], /Feature 2: a coordinate is not a number/);
  assert.match(r.notes.join(), /Converted from British National Grid/);
  // "__proto__" in a file is only a column name
  assert.ok(r.layer.columns.some((c) => c.name === '__proto__'));
  assert.equal({}.x, undefined);
});

test('GeoJSON: bare geometry, one per line, wrong label, wrong kind, cut short', async () => {
  assert.equal((await one(file('a.json', '{"type":"Point","coordinates":[-2.99,53.4]}'))).layer.geoms.length, 1);
  const line = '{"type":"Feature","properties":{"a":1},"geometry":{"type":"Point","coordinates":[-2.99,53.4]}}';
  assert.equal((await one(file('a.geojsonl', `${line}\n${line}\n`))).layer.geoms.length, 2);
  const mislabelled = await one(file('b.geojson', '{"type":"FeatureCollection","crs":{"properties":{"name":"EPSG:4326"}},"features":[{"type":"Feature","geometry":{"type":"Point","coordinates":[334000,390500]}}]}'));
  near(mislabelled.layer.geoms[0].coordinates[1], 53.40717, 1e-4);
  assert.match((await one(file('c.json', '{"hello":1}'))).message, /no "type"/);
  assert.match((await one(file('d.geojson', '{"type":"FeatureCollection",\n"features":[{'))).message, /not valid JSON/);
  assert.match((await one(file('e.geojson', '{"type":"Point","coordinates":[9000000,-9000000]}'))).message, /Export the data again as WGS84/);
});

test('cleanGeometry closes rings and refuses nonsense', () => {
  assert.equal(cleanGeometry({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1]]] }).coordinates[0].length, 4);
  assert.throws(() => cleanGeometry({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [0, 0]]] }), /3 different corners/);
  assert.throws(() => cleanGeometry({ type: 'constructor', coordinates: [] }), /not a geometry type/);
  assert.throws(() => cleanGeometry({ type: 'Point', coordinates: ['1', '2'] }), /not a number/);
});

test('TopoJSON: shared arcs forwards and backwards', async () => {
  const r = await one('squares.topojson');
  assert.equal(r.format, 'TopoJSON');
  assert.deepEqual(col(r.layer, 'id'), ['west', 'east']);
  const [w, e] = r.layer.geoms.map((g) => g.coordinates[0].map((c) => c.map((v) => +v.toFixed(3))));
  assert.deepEqual(w, [[-2.99, 53.4], [-2.99, 53.41], [-3, 53.41], [-3, 53.4], [-2.99, 53.4]]);
  assert.deepEqual(e, [[-2.99, 53.41], [-2.98, 53.41], [-2.98, 53.4], [-2.99, 53.4], [-2.99, 53.41]]);
});

// --- XML -------------------------------------------------------------------

test('XML: entities are never expanded, errors name the line', () => {
  const x = parseXml('<!DOCTYPE a [<!ENTITY e "<b/>">]><a t="1 &gt; 0">&e; &amp;&#65;<![CDATA[<i>]]></a>');
  assert.equal(x.text, '&e; &A<i>');
  assert.equal(x.attrs.get('t'), '1 > 0');
  assert.equal(x.children.length, 0);
  assert.throws(() => parseXml('<a>\n<b>\n</a>'), /Line 3: found <\/a> where <\/b> was expected/);
  assert.throws(() => parseXml('<a><b>'), /never closed/);
  assert.throws(() => parseXml('<a>'.repeat(5000)), /nested too deeply/);
});

test('HTML descriptions become plain text', () => {
  assert.equal(htmlToText('<b>A</b> &amp; B<br>C<script>x()</script><img src=x onerror=y()>'), 'A & B\nC');
  assert.equal(htmlToText('1 < 2'), '1 < 2');
});

test('KML: namespaces, folders, holes, tracks, links not followed', async () => {
  const r = await one('places.kml');
  assert.equal(r.format, 'KML');
  assert.deepEqual(r.layer.geoms.map((g) => g.type), ['Point', 'MultiPolygon', 'LineString']);
  assert.deepEqual(r.layer.geoms[1].coordinates.map((p) => p.length), [2, 1]);
  assert.deepEqual(r.layer.geoms[0].coordinates, [-2.9927, 53.3999, 12]);
  assert.equal(col(r.layer, 'description')[0], 'Built 1846\nGrade I');
  assert.equal(col(r.layer, 'folder')[0], 'Docks & piers');
  assert.equal(col(r.layer, 'visits')[0], 6000000);
  assert.equal(col(r.layer, 'name')[1], 'Donut &secret;');
  assert.match(r.examples[0], /Placemark 4 \("Empty"\): it has no geometry/);
  assert.match(r.notes.join(), /not followed/);
});

test('GPX: waypoints, routes and separate track segments', async () => {
  const r = await one('run.gpx');
  assert.deepEqual(col(r.layer, 'kind'), ['waypoint', 'route', 'track']);
  assert.deepEqual(r.layer.geoms[2].coordinates.map((s) => s.length), [2, 2]);
  assert.equal(col(r.layer, 'elevation_m')[0], 7.5);
  assert.equal(col(r.layer, 'end')[2], '2024-05-01T11:00:00Z');
  assert.match(r.notes.join(), /fewer than two points/);
});

// --- archives and shapefiles -------------------------------------------------

test('KMZ takes the name of the archive', async () => {
  const r = await one('places.kmz');
  assert.deepEqual([r.kind, r.name, r.format, r.layer.geoms.length], ['layer', 'places', 'KMZ', 3]);
});

test('zips: bombs, damage and not-zips', async () => {
  await assert.rejects(unzip(read('bomb.zip'), () => true, 1e6), /unpacks to more than 1 MB/);
  const bad = read('places.kmz');
  bad[bad.length >> 1] ^= 0xff;
  assert.equal((await one({ name: 'x.kmz', bytes: bad })).kind, 'error');
  assert.match((await one({ name: 'x.zip', bytes: read('places.kmz').slice(0, 200) })).message, /damaged/);
});

test('Shapefile: zipped, with a hole, two parts, types, encoding and projection', async () => {
  const r = await one('zones.zip');
  assert.equal(r.format, 'Shapefile');
  assert.deepEqual(r.layer.columns.map((c) => c.name), ['NAME', 'POP', 'RATE', 'SURVEYED', 'OPEN']);
  assert.deepEqual(r.layer.rows, [['Café quarter', 1234, 1.5, '2024-02-29', true], ['Plain', null, -2.25, null, false]]);
  assert.equal(r.layer.geoms[0].type, 'MultiPolygon');
  assert.deepEqual(r.layer.geoms[0].coordinates.map((p) => p.length), [2, 1]);
  const [lon, lat] = osgbToLonLat(334000, 390000);
  near(r.layer.geoms[0].coordinates[0][0][0][0], lon, 1e-9);
  near(r.layer.geoms[0].coordinates[0][0][0][1], lat, 1e-9);
});

test('Shapefile: alone, with heights, and a stray part', async () => {
  const r = await one('linesz.shp');
  assert.deepEqual(r.layer.geoms[0], { type: 'MultiLineString', coordinates: [[[-2.99, 53.4], [-2.98, 53.41]], [[-2.97, 53.42], [-2.96, 53.43]]] });
  assert.match(r.notes.join(), /no \.dbf/);
  assert.match((await one({ name: 'a.dbf', bytes: new Uint8Array(40) })).message, /one part of a shapefile/);
  assert.match((await one({ name: 'a.shp', bytes: read('linesz.shp').slice(0, 150) })).message, /cut short at shape 1/);
  assert.throws(() => readPrj('PROJCS["WGS_1984_UTM_Zone_30N",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984"]]]'), /WGS 1984 UTM Zone 30N/);
  assert.equal(readPrj('GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984"]]'), 'wgs84');
});

test('files that can not work say what to do', async () => {
  assert.match((await one({ name: 'a.xls', bytes: Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 1) })).message, /Excel/);
  assert.match((await one(file('a.csv', '<!DOCTYPE html><html>'))).message, /web page/);
  assert.match((await one(file('a.csv', ''))).message, /empty/);
  assert.match((await one(file('a.txt', 'just some words'))).message, /doesn't look like map data/);
  assert.match((await one({ name: 'a.bin', bytes: Uint8Array.of(1, 2, 0, 4) })).message, /can't be read/);
});

// --- styling ----------------------------------------------------------------

const L = (columns, rows) => ({ columns: columns.map(([name, type]) => ({ name, type })), rows, geoms: rows.map((_, i) => ({ type: 'Point', coordinates: [-3 + i / 1000, 53.4] })) });
const charts = { COLORS: ['#1', '#2', '#3', '#4', '#5', '#6', '#7', '#8'], sequential: (t) => `s${t.toFixed(2)}` };

test('quantile and equal breaks', () => {
  assert.deepEqual(style.breaksOf([1, 2, 3, 4, 5, 6, 7, 8], 4, 'quantile'), [3, 5, 7]);
  assert.deepEqual(style.breaksOf([0, 1, 1, 100], 4, 'equal'), [25, 50, 75]);
  assert.deepEqual(style.breaksOf([5, 5, 5, 5], 4, 'quantile'), []);
  assert.deepEqual(style.breaksOf([0, 0, 0, 0, 0, 1, 2, 3], 4, 'quantile'), [2]);
});

test('colour by column: numbers, categories with Other, and no data', () => {
  const n = style.classify(L([['v', 'number']], [[1], [2], [3], [4], [null]]), { ...style.DEFAULT_STYLE, colorBy: 'v', classes: 2 }, charts);
  assert.deepEqual([...n.cls], [0, 0, 1, 1, 2]);
  assert.deepEqual(n.legend.map((l) => l.label), ['1 to 3', '3 to 4', 'No data (1)']);
  const names = 'aaabbcdefghij'.split('').map((c) => [c]);
  const t = style.classify(L([['v', 'text']], names), { ...style.DEFAULT_STYLE, colorBy: 'v' }, charts);
  assert.equal(t.legend.length, 9);
  assert.equal(t.legend[0].label, 'a (3)');
  assert.match(t.legend[8].label, /Other: 2 more values \(2\)/);
  assert.equal(t.cls[12], 8);
});

test('filter, sort and search', () => {
  const l = L([['name', 'text'], ['v', 'number']], [['Anfield', 10], ['Everton', 2], ['Toxteth', null], ['anfield road', 30]]);
  const f = (column, op, value) => [...style.filterRows(l, { column, op, value })].join('');
  assert.equal(f('v', '>', '5'), '1001');
  assert.equal(f('v', '!=', '10'), '0111');
  assert.equal(f('v', 'empty', ''), '0010');
  assert.equal(f('name', 'has', 'ANF'), '1001');
  assert.equal(f('name', '=', 'everton'), '0100');
  assert.equal(f('gone', '=', 'x'), '1111');
  assert.equal(f('v', '>', ''), '1111');
  assert.deepEqual(style.sortRows(l, 1, 1, [0, 1, 2, 3]), [1, 0, 3, 2]);
  assert.deepEqual(style.sortRows(l, 1, -1, [0, 1, 2, 3]), [3, 0, 1, 2]);
  assert.deepEqual(style.searchRows(l, 'road 30', [0, 1, 2, 3]), [3]);
});

test('statistics and histogram', () => {
  const l = L([['v', 'number'], ['t', 'text']], [[2, 'a'], [4, 'a'], [4, 'b'], [4, null], [5, 'c'], [5, 'c'], [7, 'c'], [9, 'c'], [null, 'c']]);
  const s = style.columnStats(l, 0, l.rows.map((_, i) => i));
  assert.deepEqual([s.count, s.missing, s.mean, s.median, s.min, s.max], [8, 1, 5, 4.5, 2, 9]);
  near(s.sd, 2.13809, 1e-5);
  const h = style.histogram(s.values, 4);
  assert.equal(h.reduce((a, b) => a + b.n, 0), 8);
  assert.deepEqual(h[0], { from: 2, to: 4, n: 1 });
  assert.deepEqual(style.columnStats(l, 1, [0, 1, 2, 3]).top[0], { value: 'a', n: 2 });
});

test('a stored style is checked', () => {
  const s = style.cleanStyle({ color: 'red;background:url(x)', size: 1e9, colorBy: 'nope', filter: { column: 'v', op: 'evil', value: 3 } }, [{ name: 'v' }]);
  assert.deepEqual([s.color, s.size, s.colorBy, s.filter.op, s.filter.value], [style.DEFAULT_STYLE.color, 40, '', '=', '3']);
});

// --- export -----------------------------------------------------------------

test('GeoJSON, KML and CSV come back the same', async () => {
  const src = (await one('multi_holes_27700.geojson')).layer;
  const pts = (await table('awkward.csv')).layer;
  const g = await one(file('x.geojson', toGeoJson(src)));
  assert.deepEqual(col(g.layer, 'value'), [3.5]);
  assert.deepEqual(g.layer.geoms[0].coordinates.map((p) => p.map((r) => r.length)), src.geoms[0].coordinates.map((p) => p.map((r) => r.length)));
  const k = await one(file('x.kml', toKml(src, undefined, { name: 'A & <B>' })));
  assert.deepEqual(k.layer.geoms[0].coordinates.map((p) => p.length), [2, 1]);
  assert.equal(col(k.layer, 'name')[0], 'two parts');
  const c = await table(file('x.csv', toCsv(pts)));
  assert.deepEqual(col(c.layer, 'Notes'), col(pts, 'Notes'));
  assert.deepEqual(col(c.layer, 'Code'), col(pts, 'Code'));
  assert.deepEqual(c.layer.geoms.map((x) => x.coordinates), pts.geoms.map((x) => x.coordinates));
  const w = await table(file('x.csv', toCsv(src)));
  assert.equal(w.layer.geoms[0].type, 'MultiPolygon');
  assert.equal(toCsv(pts, [1]).trim().split('\r\n').length, 2);
});

test('exported text can not break out of XML', () => {
  const l = L([['name', 'text'], ['a"b', 'text']], [['</name><script>\u0001', ']]>']]);
  const k = toKml(l);
  assert.ok(!k.includes('<script>') && !k.includes('\u0001'));
  assert.equal(parseXml(k).name, 'kml');
  assert.equal(kmlColor('#112233', 0.5), '80332211');
});

// --- notes -------------------------------------------------------------------

const NOTES = [
  { type: 'pin', title: 'Tower "X" <b>', text: 'Line\nüñ', color: '#e24d8b', coords: [-2.991612, 53.408411], height: 71.3 },
  { type: 'line', title: 'L', text: '', color: '#338ced', coords: [[-2.99, 53.4], [-2.98, 53.41]] },
  { type: 'area', title: 'A', text: 't', color: '#00a888', coords: [[-2.99, 53.4], [-2.98, 53.4], [-2.98, 53.41]] },
  { type: 'circle', title: 'C', text: '', color: '#ffffff', coords: [-2.97, 53.42], radius: 250.5 },
  { type: 'sketch', title: '', text: '', color: '#f2a600', coords: [[[-2.99, 53.4], [-2.991, 53.401]], [[-2.95, 53.39], [-2.951, 53.391], [-2.952, 53.39]]] },
].map(notes.cleanNote);
const bare = (n) => ({ ...n, id: 0, at: 0 });

test('notes survive a link', async () => {
  const s = await notes.encodeNotes(NOTES);
  assert.match(s, /^[\w-]+$/);
  assert.deepEqual((await notes.decodeNotes(s)).map(bare), NOTES.map(bare));
  await assert.rejects(notes.decodeNotes(s.slice(0, 40)), /damaged/);
  await assert.rejects(notes.decodeNotes('!!'), /damaged/);
  const forty = Array.from({ length: 40 }, (_, i) => notes.cleanNote({ ...NOTES[0], coords: [-2.99 + i * 0.0013, 53.4] }));
  assert.ok((await notes.encodeNotes(forty)).length < notes.MAX_LINK);
});

test('notes share the hash with the camera', () => {
  const h = notes.setHashNotes('#cam=-2.99,53.4,900,0,-30&other=1', 'AbC-_9');
  assert.equal(h, '#cam=-2.99,53.4,900,0,-30&other=1&notes=AbC-_9');
  assert.equal(notes.getHashNotes(h), 'AbC-_9');
  assert.equal(new URLSearchParams(h.slice(1)).get('cam'), '-2.99,53.4,900,0,-30');
  assert.equal(notes.setHashNotes(h, ''), '#cam=-2.99,53.4,900,0,-30&other=1');
  assert.equal(notes.getHashNotes('#footnotes=abc'), null);
});

test('notes survive a file', async () => {
  const r = await one(file('n.geojson', toGeoJson(notes.notesToLayer(NOTES), undefined, { metaliverpool: 'notes' })));
  assert.equal(r.kind, 'notes');
  assert.deepEqual(notes.notesFromGeoJson(r.collection).map(bare), NOTES.map(bare));
});

test('untrusted notes are refused or trimmed', () => {
  assert.equal(notes.cleanNote({ type: 'toString', coords: [0, 0] }), null);
  assert.equal(notes.cleanNote({ type: 'pin', coords: [0, 1e9] }), null);
  assert.equal(notes.cleanNote({ type: 'circle', coords: [0, 0], radius: -1 }), null);
  assert.equal(notes.cleanNote({ type: 'area', coords: [[0, 0], [1, 1]] }), null);
  const n = notes.cleanNote({ type: 'pin', coords: [0, 0], color: 'url(x)', title: 'x'.repeat(999), id: '"><img>' });
  assert.equal(n.color, notes.NOTE_COLORS[0]);
  assert.equal(n.title.length, 120);
  assert.notEqual(n.id, '"><img>');
});

test('notes: measuring, moving and simplifying', () => {
  // a 0.01 x 0.01 degree box at Liverpool is about 665 m by 1113 m
  const box = notes.cleanNote({ type: 'area', coords: [[-3, 53.4], [-2.99, 53.4], [-2.99, 53.41], [-3, 53.41]] });
  const m = notes.measureNote(box);
  near(m.area, 665.1 * 1113, 3000);
  near(m.perimeter, 2 * (665.1 + 1113), 5);
  const moved = notes.moveNote(box, [-2.9, 53.45]);
  near(notes.centreOf(moved)[0], -2.9, 1e-9);
  near(notes.measureNote(moved).area, m.area, 200);
  const ring = notes.circleRing([-2.99, 53.4], 100);
  assert.deepEqual(ring[0], ring[ring.length - 1]);
  near(notes.measureNote({ type: 'line', coords: ring }).length, 628, 2);
  const wobble = Array.from({ length: 101 }, (_, i) => [-3 + i * 1e-4, 53.4 + (i % 2) * 1e-7]);
  assert.equal(notes.simplify(wobble, 0.5).length, 2);
  assert.equal(notes.simplify([[-3, 53.4], [-2.99, 53.41], [-2.98, 53.4]], 0.5).length, 3);
});
