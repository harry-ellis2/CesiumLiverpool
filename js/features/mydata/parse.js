// From dropped files to layers: works out what each file is (by its contents
// first, its name second), opens archives, puts shapefile parts together and
// calls the right parser. Runs on the page for small files and in worker.js for
// big ones. No DOM, no Cesium.
//
// parseFiles([{ name, bytes: Uint8Array }]) -> a result per dataset:
//   { kind: 'layer', name, format, layer: { columns, rows, geoms, bounds }, notes: [text], skipped, examples }
//   { kind: 'table', name, format, table }        CSV: the user confirms the columns
//   { kind: 'notes', name, collection }           notes exported from this viewer
//   { kind: 'error', name, message }

import { ImportError, Issues, LIMITS, LayerBuilder, crsFromName, decodeText } from './base.js';
import { parseGeoJson, parseGeoJsonLines, parseJson } from './json.js';
import { parseGpx, parseKml } from './kml.js';
import { readTable, tableToLayer } from './csv.js';
import { parseShapefile } from './shapefile.js';
import { parseWkt } from './wkt.js';
import { unzip } from './zip.js';

export const SUPPORTED = 'GeoJSON, TopoJSON, KML, KMZ, GPX, CSV, TSV, WKT and shapefiles';
const SIDECAR = /\.(dbf|prj|cpg)$/i;
const IGNORED = /\.(shx|sbn|sbx|qix|qmd|qml|cst|sld|lyr|xml|md|png|jpe?g|gif|svg|pdf|html?)$/i;
const WKT_START = /^\s*(SRID=\d+;)?\s*(MULTI)?(POINT|LINESTRING|POLYGON|GEOMETRYCOLLECTION)\s*(ZM?|M)?\s*\(/i;

const extOf = (name) => /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() || '';
const stem = (name) => name.replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]{1,8}$/i, '');
const pathStem = (name) => name.replace(/\.[a-z0-9]{1,8}$/i, '').toLowerCase();

/** A parser's return value -> a result for the page. */
function done(name, format, { columns, rows, geoms, bounds, vertices, issues }) {
  return { kind: 'layer', name, format, layer: { columns, rows, geoms, bounds, vertices }, notes: issues.notes, skipped: issues.skipped, examples: issues.examples };
}

const starts = (b, ...sig) => sig.every((v, i) => b[i] === v);

/** Files this viewer can't read but people will try: say what to do instead. */
function refuse(name, b) {
  if (starts(b, 0xd0, 0xcf, 0x11, 0xe0) || /^xlsx?$/.test(extOf(name))) return 'This is an Excel workbook. In Excel, use Save as and choose "CSV UTF-8", then drop that file here.';
  if (starts(b, 0x53, 0x51, 0x4c, 0x69, 0x74, 0x65)) return 'This is a database file (such as a GeoPackage). Export the layer as GeoJSON from QGIS, then drop that here.';
  if (starts(b, 0x25, 0x50, 0x44, 0x46)) return 'This is a PDF, which holds no map data that can be read.';
  if (starts(b, 0x1f, 0x8b)) return 'This is a gzip file. Unpack it first, then drop the file inside.';
  if (starts(b, 0x50, 0x41, 0x52, 0x31)) return 'This is a Parquet file. Export it as GeoJSON or CSV first.';
  const utf16 = starts(b, 0xff, 0xfe) || starts(b, 0xfe, 0xff);
  if (!utf16 && b.subarray(0, 2000).includes(0)) return `This kind of file can't be read. Use ${SUPPORTED}.`;
  return null;
}

function parseWktText(text) {
  // One shape per line, but a long shape may itself run over several lines
  const shapes = [];
  text.split(/\r?\n/).forEach((l, i) => {
    if (!l.trim()) return;
    if (WKT_START.test(l) || !shapes.length) shapes.push({ line: i + 1, text: l });
    else shapes[shapes.length - 1].text += ` ${l}`;
  });
  const issues = new Issues(), b = new LayerBuilder(issues);
  let srid = null;
  for (const s of shapes) {
    try {
      const w = parseWkt(s.text);
      srid ??= w.srid;
      b.add(w.geometry, [], `Line ${s.line}`);
    } catch (err) {
      if (!(err instanceof ImportError)) throw err;
      issues.skip(`Line ${s.line}`, err.message);
    }
  }
  return { ...b.finish(srid ? crsFromName(`EPSG:${srid}`) : null), issues };
}

/** One text file -> result. */
export function parseText(name, text) {
  const t = text.trimStart();
  const title = stem(name);
  if (!t) throw new ImportError('The file is empty.');
  if (/^(<!doctype html|<html)/i.test(t)) throw new ImportError('This is a web page, not a data file. If you saved it from a link, use the download button on that page instead.');
  if (t[0] === '<') {
    const gpx = /<(?:[\w-]+:)?gpx[\s>]/.test(t.slice(0, 5000));
    return done(title, gpx ? 'GPX' : 'KML', gpx ? parseGpx(text) : parseKml(text));
  }
  if (t[0] === '\x1e') return done(title, 'GeoJSON', parseGeoJsonLines(t));
  if (t[0] === '{' || t[0] === '[') {
    const eol = t.indexOf('\n');
    const first = eol > 0 ? t.slice(0, eol).trim() : '';
    if (/^\{.*"type"\s*:\s*"Feature".*\}$/.test(first) && t.slice(eol).trimStart()[0] === '{') return done(title, 'GeoJSON', parseGeoJsonLines(t));
    const root = parseJson(t);
    if (root?.metaliverpool === 'notes') return { kind: 'notes', name: title, collection: root };
    return done(title, root?.type === 'Topology' ? 'TopoJSON' : 'GeoJSON', parseGeoJson(root));
  }
  if (WKT_START.test(t)) return done(title, 'WKT', parseWktText(t));
  const noTable = () => new ImportError(`This doesn't look like map data or a table. Use ${SUPPORTED}.`);
  if (!/[\r\n]/.test(t.trimEnd()) && !/[,;\t|]/.test(t)) throw noTable();
  const table = readTable(text);
  if (table.names.length < 2 && table.guess.mode === 'none') throw noTable();
  return { kind: 'table', name: title, format: table.delimiter === '\t' ? 'TSV' : 'CSV', table, text };
}

async function parseOne(file, inZip) {
  const { name, bytes } = file;
  if (!bytes.length) throw new ImportError('The file is empty.');
  if (bytes.length > LIMITS.file) throw new ImportError(`The file is ${Math.round(bytes.length / 1048576)} MB. The most this can open is ${LIMITS.file / 1048576} MB.`);
  if (starts(bytes, 0x50, 0x4b) && (bytes[2] === 3 || bytes[2] === 5)) {
    if (inZip) throw new ImportError('There is a zip file inside this zip file. Unzip the outer one first.');
    if (/^xls[xm]$/.test(extOf(name))) throw new ImportError(refuse(name, bytes));
    const inner = await unzip(bytes, (n) => !IGNORED.test(n));
    if (!inner.length) throw new ImportError(`There is nothing in this zip file that can be read. Use ${SUPPORTED}.`);
    let results = await parseFiles(inner, true);
    // A readme or licence next to the data isn't a failed import
    const useful = (r) => r.kind !== 'error' && (r.kind !== 'table' || r.table.guess.mode !== 'none');
    if (results.some(useful)) results = results.filter((r) => useful(r) || !r.plainText);
    // "doc.kml" is what every KMZ calls its file: the archive has the better name
    if (results.length === 1 && results[0].kind !== 'error') results[0].name = stem(name);
    if (/\.kmz$/i.test(name)) for (const r of results) if (r.format === 'KML') r.format = 'KMZ';
    return results;
  }
  if (starts(bytes, 0, 0, 0x27, 0x0a)) return [done(stem(name), 'Shapefile', parseShapefile({ shp: bytes, ...file.parts }))];
  const no = refuse(name, bytes);
  if (no) throw new ImportError(no);
  const enc = bytes[0] === 0x3c ? /encoding\s*=\s*["']([\w-]+)["']/.exec(new TextDecoder('windows-1252').decode(bytes.subarray(0, 200)))?.[1] : undefined;
  return [parseText(name, decodeText(bytes, enc))];
}

/** Every dataset in `files`, in order. Never throws for a bad file: that becomes an 'error' result. */
export async function parseFiles(files, inZip = false) {
  const shapes = new Map(files.filter((f) => extOf(f.name) === 'shp').map((f) => [pathStem(f.name), { ...f, parts: {} }]));
  const queue = [];
  for (const f of files) {
    const ext = extOf(f.name);
    const shp = shapes.get(pathStem(f.name));
    if (ext === 'shp') queue.push(shp);
    else if (SIDECAR.test(f.name) && shp) shp.parts[ext] = f.bytes;
    else if (SIDECAR.test(f.name)) queue.push({ name: f.name, problem: `The .${ext} file is one part of a shapefile. Drop it together with its .shp file.` });
    else if (/\.(shx|sbn|sbx|qix|shp\.xml)$/i.test(f.name) && files.length > 1) continue; // indexes: not needed
    else queue.push(f);
  }
  const out = [];
  for (const f of queue) {
    const plain = inZip && /\.txt$/i.test(f.name);
    try {
      if (f.problem) throw new ImportError(f.problem);
      const got = await parseOne(f, inZip);
      if (plain) for (const r of got) r.plainText = true;
      out.push(...got);
    } catch (err) {
      if (!(err instanceof ImportError)) console.error(`[mydata] ${f.name}`, err);
      const why = err instanceof ImportError ? err.message : err instanceof RangeError ? 'The file is too big or too deeply nested for the browser to open.' : `The file could not be read (${err.message}).`;
      out.push({ kind: 'error', name: f.name, message: why, plainText: plain });
    }
  }
  return out;
}

/** The second half of a CSV import, once the columns are agreed. */
export function finishTable({ name, format, table }, choice, found) {
  return done(name, format, tableToLayer(table, choice, found));
}
