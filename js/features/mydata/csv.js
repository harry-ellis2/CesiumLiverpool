// CSV / TSV: splitting into records, guessing what the columns mean, and turning
// the table into map features once the user has agreed which columns hold the
// position. Pure: no DOM, no network (the caller looks postcodes up).

import { ImportError, Issues, LayerBuilder, LIMITS, crsFromName, toNumber } from './base.js';
import { parseWkt } from './wkt.js';

export const DELIM_NAMES = { ',': 'Comma', ';': 'Semicolon', '\t': 'Tab', '|': 'Pipe' };
const DELIMS = Object.keys(DELIM_NAMES);

/**
 * Split CSV text into { records: [[...]], lines: [n] } (lines = the line each
 * record starts on). Follows RFC 4180: quoted fields may hold the delimiter,
 * doubled quotes and line breaks. Wholly blank lines are dropped.
 */
export function parseCsv(text, delim, max = Infinity) {
  const records = [], lines = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  const sep = /^sep=(.)\r?\n/i.exec(text.slice(i, i + 8)); // Excel's own hint
  if (sep) {
    i += sep[0].length;
    line = 2;
  }
  const end = text.length;
  while (i < end && records.length < max) {
    const start = line, rec = [];
    let quoted = false;
    for (;;) {
      let field = '';
      if (text[i] === '"') {
        quoted = true;
        const open = line;
        i++;
        for (;;) {
          const k = text.indexOf('"', i);
          if (k < 0) throw new ImportError(`Line ${open}: a quotation mark is opened but never closed, so the rest of the file can't be read.`);
          const part = text.slice(i, k);
          for (let n = part.indexOf('\n'); n >= 0; n = part.indexOf('\n', n + 1)) line++;
          field += part;
          i = k + 1;
          if (text[i] !== '"') break;
          field += '"';
          i++;
        }
      }
      let k = i;
      while (k < end && text[k] !== delim && text[k] !== '\n' && text[k] !== '\r') k++;
      rec.push(field + text.slice(i, k));
      i = k;
      if (i < end && text[i] === delim) {
        i++;
        if (i < end) continue;
        rec.push('');
      }
      break;
    }
    if (text[i] === '\r') i++;
    if (text[i] === '\n') i++;
    line++;
    if (quoted || rec.length > 1 || rec[0].trim() !== '') {
      records.push(rec);
      lines.push(start);
    }
    if (records.length > LIMITS.features + 1) throw new ImportError(`There are more than ${LIMITS.features.toLocaleString('en-GB')} rows, which is too many for the browser. Filter or split the file first.`);
  }
  return { records, lines };
}

/** The delimiter that splits the first rows into the most, and most regular, columns. */
export function sniffDelimiter(text) {
  const sep = /^\ufeff?sep=(.)\r?\n/i.exec(text.slice(0, 10));
  if (sep && DELIMS.includes(sep[1])) return sep[1];
  let best = ',', top = 0;
  for (const d of DELIMS) {
    let recs;
    try {
      recs = parseCsv(text.slice(0, 200000), d, 30).records;
    } catch {
      continue; // a quote left open by the cut
    }
    const n = recs[0]?.length || 1;
    if (n < 2) continue;
    const score = (recs.filter((r) => r.length === n).length / recs.length) * (1 + Math.log2(n));
    if (score > top) (top = score), (best = d);
  }
  return best;
}

const key = (h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
const POSTCODE = /^\s*[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\s*$/i;
const WKT = /^\s*(SRID=\d+;)?\s*(MULTI)?(POINT|LINESTRING|POLYGON)\b|^\s*(SRID=\d+;)?\s*(POINT|LINESTRING|POLYGON)(Z|M|ZM)\b|^\s*(SRID=\d+;)?\s*GEOMETRYCOLLECTION\b/i;
const blank = (v) => v === undefined || v === null || String(v).trim() === '';

/** "53.4", "53,4084", `53°24'30"N`, "2.99W" -> decimal degrees (or metres); NaN if unreadable. */
export function parseCoord(v) {
  let t = String(v ?? '').trim();
  if (/^[-+]?\d{1,3},\d{4,}$/.test(t)) t = t.replace(',', '.'); // decimal comma
  const plain = toNumber(t);
  if (Number.isFinite(plain)) return plain;
  const m = /^([nsew])?\s*([-+]?\d+(?:[.,]\d+)?)\s*[°d:\s]?\s*(?:(\d+(?:\.\d+)?)\s*['′’m:\s]?\s*)?(?:(\d+(?:\.\d+)?)\s*(?:["″”s]|'')?)?\s*([nsew])?$/i.exec(t);
  if (!m || (m[1] && m[5])) return NaN;
  if (Number(m[3] || 0) >= 60 || Number(m[4] || 0) >= 60) return NaN;
  const abs = Math.abs(Number(m[2].replace(',', '.'))) + Number(m[3] || 0) / 60 + Number(m[4] || 0) / 3600;
  const hemi = (m[1] || m[5] || '').toLowerCase();
  return hemi === 's' || hemi === 'w' || m[2].startsWith('-') ? -abs : abs;
}

/** Headers, records and the best guess for a table: the starting point of the import dialog. */
export function readTable(text, { delimiter, header } = {}) {
  const delim = delimiter || sniffDelimiter(text);
  const { records, lines } = parseCsv(text, delim);
  if (!records.length) throw new ImportError('The file is empty.');
  const first = records[0];
  const hasHeader = header ?? guessHeader(records);
  const width = records.reduce((w, r) => Math.max(w, r.length), 0);
  if (width > LIMITS.columns) throw new ImportError(`There are ${width} columns; at most ${LIMITS.columns} can be read. Is the separator right?`);
  const names = [], used = new Set();
  for (let c = 0; c < width; c++) {
    const base = (hasHeader && first[c]?.trim()) || `Column ${c + 1}`;
    let name = base;
    for (let k = 2; used.has(name); k++) name = `${base} (${k})`;
    used.add(name);
    names.push(name);
  }
  if (hasHeader) {
    records.shift();
    lines.shift();
  }
  if (!records.length) throw new ImportError('There is a header row but no data under it.');
  const table = { delimiter: delim, header: hasHeader, names, width: hasHeader ? first.length : records[0].length, records, lines };
  return { ...table, guess: guessColumns(table) };
}

function guessHeader(records) {
  const first = records[0];
  if (first.every(blank)) return false;
  return !first.some((v) => Number.isFinite(toNumber(v)) || POSTCODE.test(v) || WKT.test(v));
}

/**
 * Which columns hold the position:
 * { mode: 'lonlat' | 'osgb' | 'postcode' | 'wkt' | 'none', x, y, postcode, wkt }
 * x / y are column numbers (longitude or easting, latitude or northing); -1 = none.
 */
export function guessColumns({ names, records }) {
  const step = Math.max(1, Math.floor(records.length / 200));
  const sample = records.filter((_, i) => i % step === 0).slice(0, 200);
  const K = names.map(key);
  const cols = names.map((_, c) => {
    const vals = sample.map((r) => r[c]).filter((v) => !blank(v));
    const nums = vals.map(parseCoord).filter(Number.isFinite);
    const share = (list, fn) => (vals.length ? list.filter(fn).length / vals.length : 0);
    return {
      wkt: share(vals, (v) => WKT.test(v)),
      postcode: share(vals, (v) => POSTCODE.test(v)),
      num: share(nums, () => true),
      ukLat: share(nums, (v) => v > 49 && v < 61.5 && !Number.isInteger(v)),
      ukLon: share(nums, (v) => v > -9.5 && v < 2.5 && !Number.isInteger(v)),
      degrees: share(nums, (v) => Math.abs(v) <= 180),
      metres: share(nums, (v) => v > 1000 && v < 1300000),
    };
  });
  const out = { mode: 'none', x: -1, y: -1, postcode: -1, wkt: -1 };
  const best = (f) => cols.reduce((b, c, i) => (c[f] > 0.7 && (b < 0 || c[f] > cols[b][f]) ? i : b), -1);
  const named = (re, ok) => K.findIndex((k, i) => re.test(k) && ok(cols[i]));
  out.wkt = best('wkt');
  out.postcode = best('postcode');

  const num = (c) => c.num > 0.5;
  const deg = (c) => num(c) && c.degrees > 0.5, met = (c) => num(c) && c.metres > 0.5;
  let lat = named(/^lat(itude)?/, deg), lon = named(/^(lon|lng)/, deg);
  if (lat < 0) lat = named(/(lat|latitude|latdd)$/, deg);
  if (lon < 0) lon = named(/(lon|lng|long|longitude|londd)$/, deg);
  let e = named(/^(east|oseast|e$|osx|gridx)|eastings?$/, met), n = named(/^(north|osnrth|osnorth|n$|osy|gridy)|northings?$/, met);
  const x = named(/^(x|xcoord|xcoordinate|pointx|coordx|geox)$/, num), y = named(/^(y|ycoord|ycoordinate|pointy|coordy|geoy)$/, num);
  if (x >= 0 && y >= 0) {
    if (deg(cols[x]) && deg(cols[y]) && (lat < 0 || lon < 0)) (lon = x), (lat = y);
    else if (met(cols[x]) && met(cols[y]) && (e < 0 || n < 0)) (e = x), (n = y);
  }
  if ((lat < 0 || lon < 0) && (e < 0 || n < 0) && out.wkt < 0) {
    // no helpful names: one column of British latitudes and one of longitudes is convincing enough
    const a = best('ukLat'), b = best('ukLon');
    if (a >= 0 && b >= 0 && a !== b) (lat = a), (lon = b);
  }
  if (out.wkt >= 0) out.mode = 'wkt';
  if (lat >= 0 && lon >= 0 && lat !== lon) {
    if (out.mode === 'none') out.mode = 'lonlat';
    (out.x = lon), (out.y = lat);
  } else if (e >= 0 && n >= 0 && e !== n) {
    if (out.mode === 'none') out.mode = 'osgb';
    (out.x = e), (out.y = n);
  } else if (out.postcode >= 0 && out.mode === 'none') out.mode = 'postcode';
  return out;
}

/** "l18jq" -> "L1 8JQ"; null if it isn't a full UK postcode. */
export const normalPostcode = (v) => {
  const t = String(v ?? '').toUpperCase().replace(/\s+/g, '');
  return POSTCODE.test(t) ? `${t.slice(0, -3)} ${t.slice(-3)}` : null;
};

/** The different valid postcodes in a column. */
export function postcodesIn(table, col) {
  const set = new Set();
  for (const r of table.records) {
    const p = normalPostcode(r[col]);
    if (p) set.add(p);
  }
  return [...set];
}

/**
 * Table + column choice -> layer. `found` maps "L1 8JQ" -> [lon, lat] for
 * postcode tables. Rows without a usable position are left out and reported by line.
 */
export function tableToLayer(table, choice, found) {
  const { mode } = choice;
  if (mode === 'none') throw new ImportError('Choose which columns hold the position.');
  if ((mode === 'lonlat' || mode === 'osgb') && (!(choice.x >= 0) || !(choice.y >= 0) || choice.x === choice.y)) throw new ImportError('Choose two different columns for the position.');
  if ((mode === 'wkt' || mode === 'postcode') && !(choice[mode] >= 0)) throw new ImportError('Choose the column that holds the position.');
  const issues = new Issues();
  const b = new LayerBuilder(issues);
  const drop = mode === 'wkt' ? choice.wkt : -1; // the shape itself isn't an attribute worth a column
  const axis = mode === 'osgb' ? ['easting', 'northing'] : ['longitude', 'latitude'];
  table.names.forEach((name, c) => c !== drop && b.column(name));
  let long = 0, srid = null;

  const position = (r, where) => {
    const skip = (why) => void issues.skip(where, why);
    if (mode === 'wkt') {
      if (blank(r[choice.wkt])) return skip('the shape is empty');
      try {
        const w = parseWkt(r[choice.wkt]);
        srid ??= w.srid;
        return w.geometry;
      } catch (err) {
        if (!(err instanceof ImportError)) throw err;
        return skip(err.message);
      }
    }
    if (mode === 'postcode') {
      const raw = r[choice.postcode];
      if (blank(raw)) return skip('the postcode is empty');
      const p = normalPostcode(raw);
      if (!p) return skip(`"${raw.trim().slice(0, 20)}" is not a full UK postcode`);
      const at = found?.get(p);
      return at ? { type: 'Point', coordinates: [...at] } : skip(`postcode ${p} was not found (it may be wrong or no longer used)`);
    }
    const raw = [r[choice.x], r[choice.y]];
    const xy = raw.map(parseCoord);
    const bad = xy.findIndex((v) => !Number.isFinite(v));
    if (bad >= 0) return skip(`${axis[bad]} ${blank(raw[bad]) ? 'is empty' : `"${raw[bad].trim().slice(0, 40)}" is not a number`}`);
    if (mode === 'lonlat' && (Math.abs(xy[0]) > 180 || Math.abs(xy[1]) > 180)) return skip(`${xy.join(', ')} is not a longitude and latitude`);
    if (mode === 'osgb' && !(xy[0] >= 0 && xy[0] <= 700000 && xy[1] >= 0 && xy[1] <= 1300000)) return skip(`${xy.join(', ')} is outside the British National Grid`);
    return { type: 'Point', coordinates: xy };
  };

  table.records.forEach((r, i) => {
    const where = `Line ${table.lines[i]}`;
    const g = position(r, where);
    if (!g) return;
    if (r.length > table.width) long++;
    b.add(g, r.map((v, c) => [table.names[c], blank(v) ? null : v]).filter((_, c) => c !== drop), where);
  });
  if (long) issues.note(`${long} row${long > 1 ? 's have' : ' has'} more values than the header has columns; the extra values are in unnamed columns. A comma inside an unquoted value is the usual cause.`);
  if (mode === 'postcode') issues.note('Each point is the middle of its postcode, not an exact address.');
  const declared = mode === 'wkt' ? (srid ? crsFromName(`EPSG:${srid}`) : null) : mode === 'osgb' ? 'osgb' : 'wgs84';
  return { ...b.finish(declared), issues };
}
