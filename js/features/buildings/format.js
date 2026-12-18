// The layout of data/buildings.bin.gz (written by tools/build-buildings.mjs,
// read by the building explorer). Pure: Node and the browser both use it.
//
// Every building is stored as columns of unsigned LEB128 varints, one column
// after another (offsets in data/buildings.json), because separate columns of
// small numbers gzip far better than one record per building:
//
//   id       OSM id * 2 + 1 for a relation, as a zigzag delta from the previous building
//   rings    number of rings (outer and inner, filled even-odd)
//   counts   vertices per ring (the closing vertex is not repeated)
//   coords   x, y in `quantum` metres on the local frame of data/surface.json.
//            A building's first vertex is a zigzag delta from the previous
//            building's first vertex, every other one from the vertex before.
//   use      index into USES (js/features/buildings/tags.js)
//   label    index into strings.labels (0 = '')
//   name     index into strings.names (0 = '')
//   date     index into strings.dates (0 = not recorded)
//   height   recorded height tag in decimetres + 1 (0 = none)
//   levels   recorded building:levels (0 = none)

export const COLUMNS = ['id', 'rings', 'counts', 'coords', 'use', 'label', 'name', 'date', 'height', 'levels'];

const zig = (n) => (n >= 0 ? n * 2 : -n * 2 - 1);
const unzig = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);

/** Growable byte buffer of varints. */
class Writer {
  constructor() {
    this.buf = new Uint8Array(1 << 16);
    this.n = 0;
  }
  uint(v) {
    if (!(v >= 0) || !Number.isSafeInteger(v)) throw new Error(`varint out of range: ${v}`);
    if (this.n + 10 > this.buf.length) {
      const b = new Uint8Array(this.buf.length * 2);
      b.set(this.buf);
      this.buf = b;
    }
    while (v >= 128) {
      this.buf[this.n++] = (v % 128) | 128;
      v = Math.floor(v / 128);
    }
    this.buf[this.n++] = v;
  }
  int(v) {
    this.uint(zig(v));
  }
  bytes() {
    return this.buf.subarray(0, this.n);
  }
}

/**
 * buildings: [{ id, relation, rings: [[[x, y], ...]] (metres, open), use, label, name, date, height, levels }]
 * -> { bytes: Uint8Array, columns: { name: [offset, length] }, strings }
 */
export function encodeBuildings(buildings, quantum) {
  const tables = { labels: [''], names: [''], dates: [''] };
  const lookup = { labels: new Map([['', 0]]), names: new Map([['', 0]]), dates: new Map([['', 0]]) };
  const str = (t, s) => {
    s = s || '';
    let i = lookup[t].get(s);
    if (i === undefined) {
      i = tables[t].length;
      tables[t].push(s);
      lookup[t].set(s, i);
    }
    return i;
  };
  const w = Object.fromEntries(COLUMNS.map((c) => [c, new Writer()]));
  let prevId = 0, px = 0, py = 0;
  for (const b of buildings) {
    const id = b.id * 2 + (b.relation ? 1 : 0);
    w.id.int(id - prevId);
    prevId = id;
    w.rings.uint(b.rings.length);
    let first = true, lx = 0, ly = 0;
    for (const ring of b.rings) {
      w.counts.uint(ring.length);
      for (const [x, y] of ring) {
        const qx = Math.round(x / quantum), qy = Math.round(y / quantum);
        if (first) {
          w.coords.int(qx - px);
          w.coords.int(qy - py);
          px = qx;
          py = qy;
          first = false;
        } else {
          w.coords.int(qx - lx);
          w.coords.int(qy - ly);
        }
        lx = qx;
        ly = qy;
      }
    }
    w.use.uint(b.use);
    w.label.uint(str('labels', b.label));
    w.name.uint(str('names', b.name));
    w.date.uint(str('dates', b.date));
    w.height.uint(b.height > 0 ? Math.round(b.height * 10) + 1 : 0);
    w.levels.uint(b.levels || 0);
  }
  const parts = COLUMNS.map((c) => w[c].bytes());
  const bytes = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  const columns = {};
  let o = 0;
  COLUMNS.forEach((c, i) => {
    bytes.set(parts[i], o);
    columns[c] = [o, parts[i].length];
    o += parts[i].length;
  });
  return { bytes, columns, strings: tables };
}

/**
 * meta = data/buildings.json, bytes = the gunzipped data/buildings.bin.gz ->
 * flat typed arrays:
 *   count, id (Float64Array), relation (Uint8Array),
 *   ringStart (Uint32Array, count + 1: building b owns rings ringStart[b]..ringStart[b+1]),
 *   vertStart (Uint32Array, rings + 1), xy (Float32Array, local metres),
 *   box (Float32Array, 4 per building: minX, minY, maxX, maxY),
 *   use (Uint8Array), label, name, date (Uint32Array, into meta.strings), height (Float32Array, NaN = none), levels (Uint8Array)
 */
export function decodeBuildings(meta, bytes) {
  const N = meta.count;
  const col = (c) => {
    let p = meta.columns[c][0];
    return {
      uint() {
        let v = 0, mul = 1, b;
        do {
          b = bytes[p++];
          v += (b & 127) * mul;
          mul *= 128;
        } while (b & 128);
        return v;
      },
      int() {
        return unzig(this.uint());
      },
    };
  };
  const cId = col('id'), cRings = col('rings'), cCounts = col('counts'), cXY = col('coords');
  const cUse = col('use'), cLabel = col('label'), cName = col('name'), cDate = col('date'), cH = col('height'), cLev = col('levels');
  const q = meta.quantum;
  const id = new Float64Array(N), relation = new Uint8Array(N);
  const ringStart = new Uint32Array(N + 1), vertStart = new Uint32Array(meta.rings + 1);
  const xy = new Float32Array(meta.vertices * 2), box = new Float32Array(N * 4);
  const use = new Uint8Array(N), label = new Uint32Array(N), name = new Uint32Array(N), date = new Uint32Array(N);
  const height = new Float32Array(N), levels = new Uint8Array(N);
  let prevId = 0, px = 0, py = 0, r = 0, v = 0;
  for (let b = 0; b < N; b++) {
    const raw = prevId + cId.int();
    prevId = raw;
    id[b] = Math.floor(raw / 2);
    relation[b] = raw % 2;
    ringStart[b] = r;
    const nr = cRings.uint();
    let lx = 0, ly = 0, first = true;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k < nr; k++, r++) {
      vertStart[r] = v;
      const nv = cCounts.uint();
      for (let i = 0; i < nv; i++, v++) {
        const dx = cXY.int(), dy = cXY.int();
        if (first) {
          px += dx;
          py += dy;
          lx = px;
          ly = py;
          first = false;
        } else {
          lx += dx;
          ly += dy;
        }
        const x = lx * q, y = ly * q;
        xy[v * 2] = x;
        xy[v * 2 + 1] = y;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    box[b * 4] = x0;
    box[b * 4 + 1] = y0;
    box[b * 4 + 2] = x1;
    box[b * 4 + 3] = y1;
    use[b] = cUse.uint();
    label[b] = cLabel.uint();
    name[b] = cName.uint();
    date[b] = cDate.uint();
    const h = cH.uint();
    height[b] = h ? (h - 1) / 10 : NaN;
    levels[b] = cLev.uint();
  }
  ringStart[N] = r;
  vertStart[r] = v;
  return { count: N, id, relation, ringStart, vertStart, xy, box, use, label, name, date, height, levels, strings: meta.strings };
}

/** Building b's rings as arrays of [x, y] (for tests and one-off use, not for loops over the city). */
export function ringsOf(d, b) {
  const out = [];
  for (let r = d.ringStart[b]; r < d.ringStart[b + 1]; r++) {
    const ring = [];
    for (let v = d.vertStart[r]; v < d.vertStart[r + 1]; v++) ring.push([d.xy[v * 2], d.xy[v * 2 + 1]]);
    out.push(ring);
  }
  return out;
}
