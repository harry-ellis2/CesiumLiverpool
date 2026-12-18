// The census data in memory: areas, indicator values, adding areas up, filters,
// the plain-English summary and CSV. No Cesium and no DOM, so it's tested in Node.
//
// A "record" is anything an indicator can be worked out for: one area
// (model.areas), a district or England (model.refs), or several areas added up
// (model.aggregate()). value(indicator, record) works on all of them.

import { INDICATORS, TABLES, byId, shortLabel } from './indicators.js';
import { AGE_BANDS, bbox, contains, labelPoint, medianFromBands, overlap, quantile } from './stats.js';

/** Build the model from data/census.json and the features of data/lsoa_imd.geojson. */
export function createModel(census, features) {
  const { counts, tables } = census;
  const geo = new Map([...features, ...census.extra].map((f) => [f.properties.code, f]));
  // position of each category inside counts[table]
  const index = Object.fromEntries(Object.entries(tables).map(([id, t]) => [id, new Map(t.cats.map(([code], i) => [code, i]))]));

  const base = (row) => ({ row, area: census.area[row], density: census.density[row], medianAge: census.medianAge[row], price: census.price?.median[row] ?? null, sales: census.price?.n[row] ?? 0 });

  const areas = census.codes.map((code, row) => {
    const f = geo.get(code);
    if (!f) throw new Error(`No outline for ${code}`);
    const p = f.properties;
    const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    const [lon, lat] = labelPoint(polys);
    // "Liverpool 061C" -> "City Centre North 061C": the official name's number, with a name people know
    const [, msoa, number] = /^(.* (\d+))[A-Z]$/.exec(p.name);
    const title = `${census.places[msoa]} ${number}${p.name.slice(-1)}`;
    return { ...base(row), i: row, code, name: p.name, title, lad: p.lad, polys, bbox: bbox(polys), lon, lat, imd: p.imd === undefined ? null : p, ground: census.ground[row] };
  });
  const refs = Object.fromEntries(census.refs.map((r, k) => [r.name, { ...base(census.codes.length + k), code: r.code, name: r.name, title: r.name, isRef: true }]));
  const byCode = new Map(areas.map((a) => [a.code, a]));

  const count = (rec, table, k) => (rec.sums ? rec.sums[table][k] : counts[table][k][rec.row]);
  /** Everyone (or every household) counted in a table. */
  const total = (rec, table) => {
    let t = 0;
    for (let k = 0; k < tables[table].total; k++) t += count(rec, table, k);
    return t;
  };
  const sum = (rec, table, codes) => codes.reduce((a, c) => a + count(rec, table, index[table].get(c)), 0);
  const residents = (rec) => total(rec, 'TS001');
  const households = (rec) => total(rec, 'TS017');

  function value(ind, rec) {
    switch (ind.kind) {
      case 'share': {
        const t = total(rec, ind.table);
        return t ? (100 * sum(rec, ind.table, ind.num)) / t : NaN;
      }
      case 'density':
        return rec.density;
      case 'medianAge':
        return rec.medianAge;
      case 'hhSize':
        return sum(rec, 'TS001', [1]) / households(rec);
      case 'price':
        return rec.price ?? NaN;
      case 'imd':
        return (rec.imd?.[ind.key] ?? NaN) * ind.scale;
      default:
        return NaN;
    }
  }
  const values = (ind) => areas.map((a) => value(ind, a));

  /** Population-weighted mean of the IMD scores (there is no official score for anything but an LSOA). */
  function meanImd(parts) {
    const out = {};
    for (const { key } of INDICATORS.filter((i) => i.kind === 'imd')) {
      let s = 0, w = 0;
      for (const { rec, w: share } of parts) {
        const v = rec.imd?.[key], n = residents(rec) * share;
        if (Number.isFinite(v)) (s += v * n), (w += n);
      }
      out[key] = w ? s / w : NaN;
    }
    return out;
  }

  /**
   * Add up areas, each counted by the share `w` of it that is wanted.
   * Assumes people are spread evenly over an area, so it's an estimate unless
   * every share is 1. House prices can't be combined: a median of medians isn't one.
   */
  function aggregate(parts, name = 'Selection') {
    const sums = {};
    for (const t of Object.keys(tables)) sums[t] = tables[t].cats.map((_, k) => parts.reduce((a, p) => a + p.w * count(p.rec, t, k), 0));
    const rec = { name, title: name, sums, parts, estimate: true, area: parts.reduce((a, p) => a + p.w * p.rec.area, 0), price: null, sales: 0 };
    rec.density = residents(rec) / rec.area;
    const ages = tables.TS007A.cats.map((_, k) => sums.TS007A[k]);
    rec.medianAge = Math.floor(medianFromBands(ages, AGE_BANDS));
    rec.imd = meanImd(parts);
    return rec;
  }
  /** Areas touching a ring of [lon, lat], with the share of each that is inside it. */
  function inside(ring) {
    const shape = [[ring]];
    return areas.map((rec) => ({ rec, w: overlap(rec.polys, shape) })).filter((p) => p.w > 0.002);
  }
  for (const name of ['Liverpool', 'Wirral']) refs[name].imd = meanImd(areas.filter((a) => a.lad === name).map((rec) => ({ rec, w: 1 })));
  refs['Liverpool and Wirral'].imd = meanImd(areas.map((rec) => ({ rec, w: 1 })));
  const all = refs['Liverpool and Wirral'];

  /** The area at a point, or null (sea, river, or outside Liverpool and Wirral). */
  function areaAt(lon, lat) {
    for (const a of areas) {
      const b = a.bbox;
      if (lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3] && contains(a.polys, lon, lat)) return a;
    }
    return null;
  }

  /** Every category of a table as [{ code, label, value (%), count }]. */
  const breakdown = (rec, table) => {
    const t = total(rec, table);
    return tables[table].cats.slice(0, tables[table].total).map(([code, official], k) => ({ code, label: shortLabel(table, code, official), official, count: count(rec, table, k), value: t ? (100 * count(rec, table, k)) / t : NaN }));
  };

  /** Areas from highest to lowest (or lowest first); areas with no figure are left out. Ties share a rank. */
  function rank(ind, { asc = false, lad = '' } = {}) {
    const list = areas.filter((a) => !lad || a.lad === lad).map((area) => ({ area, value: value(ind, area) })).filter((r) => Number.isFinite(r.value));
    list.sort((a, b) => (asc ? a.value - b.value : b.value - a.value) || a.area.name.localeCompare(b.area.name));
    list.forEach((r, i) => (r.rank = i && list[i - 1].value === r.value ? list[i - 1].rank : i + 1));
    return list;
  }

  /** Areas meeting every condition. conditions: [{ id, op: 'over' | 'under', value }] */
  function find(conditions) {
    const c = conditions.map((q) => ({ ...q, ind: byId.get(q.id) })).filter((q) => q.ind && Number.isFinite(q.value));
    if (!c.length) return [];
    return areas.filter((a) =>
      c.every(({ ind, op, value: limit }) => {
        const v = value(ind, a);
        return Number.isFinite(v) && (op === 'under' ? v < limit : v > limit);
      }),
    );
  }

  return { census, tables, areas, refs, all, byCode, value, values, total, residents, households, aggregate, inside, areaAt, breakdown, rank, find };
}

/** "34.2%", "£185,000", "4,310 people/km²", "1.86 people". */
export function format(ind, v, { unit = true } = {}) {
  if (!Number.isFinite(v)) return 'No data';
  const n = v.toLocaleString('en-GB', { minimumFractionDigits: ind.kind === 'density' ? 0 : ind.dp, maximumFractionDigits: ind.kind === 'density' ? 0 : ind.dp });
  if (!unit) return n;
  return ind.unit === '£' ? `£${n}` : ind.unit === '%' ? `${n}%` : ind.unit === 'score' ? n : `${n} ${ind.unit}`;
}

/** Legend text for each class, with real break values. */
export function classLabels(ind, b) {
  const f = (v) => format(ind, v, { unit: ind.unit === '£' });
  return b.slice(1).map((hi, i) => {
    const lo = f(b[i]);
    if (b[i] === hi) return lo; // a class holding only the highest value
    if (ind.dp === 0 && ind.kind !== 'price' && i < b.length - 2) {
      // whole numbers: don't name the same year in two classes
      const top = f(Math.ceil(hi) - 1), bottom = f(Math.ceil(b[i]));
      return top === bottom ? top : `${bottom} – ${top}`;
    }
    return i === b.length - 2 ? `${ind.dp === 0 && ind.kind !== 'price' ? f(Math.ceil(b[i])) : lo} – ${f(hi)}` : `${lo} – under ${f(hi)}`;
  });
}

// ---- words ----

// What the summary may pick out as unusual. Ethnic group, religion and health
// are in the profile but never singled out by the program.
const NOTABLE = ['age0to15', 'age16to24', 'age65', 'onePerson', 'loneParent', 'terraced', 'flats', 'overcrowded', 'students', 'retired', 'professional', 'routine', 'noQuals', 'degree'];
const PHRASE = {
  age0to15: 'people aged 15 and under',
  age16to24: 'people aged 16 to 24',
  age65: 'people aged 65 and over',
  onePerson: 'one-person households',
  loneParent: 'lone parents with dependent children',
  terraced: 'terraced houses',
  flats: 'flats',
  overcrowded: 'homes with fewer bedrooms than needed',
  students: 'schoolchildren and full-time students',
  retired: 'retired people',
  professional: 'workers in managerial and professional jobs',
  routine: 'workers in operative and elementary jobs',
  noQuals: 'adults with no qualifications',
  degree: 'adults with a Level 4 qualification or above',
};

/** Standard deviation of an indicator across areas: how much it usually varies. */
function spread(model, ind) {
  const v = model.values(ind).filter(Number.isFinite);
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length) || 1;
}

const about = (n) => (n >= 10000 ? Math.round(n / 1000) * 1000 : n >= 1000 ? Math.round(n / 100) * 100 : Math.round(n / 10) * 10).toLocaleString('en-GB');

/** Two or three sentences about a record, compared with `ref`. Everything comes from the figures. */
export function summary(model, rec, ref) {
  const v = (id, r = rec) => model.value(byId.get(id), r);
  const pct = (id, r = rec) => `${Math.round(v(id, r))}%`;
  if (model.residents(rec) < 1) return 'Nobody was counted here in the census.';
  const years = rec.medianAge - ref.medianAge;
  const age = years === 0 ? `the same as in ${ref.name}` : `${Math.abs(years)} ${Math.abs(years) === 1 ? 'year' : 'years'} ${years < 0 ? 'younger' : 'older'} than in ${ref.name} (${ref.medianAge})`;
  const out = [`${rec.estimate ? 'The selected area' : rec.title} had ${rec.estimate ? 'an estimated' : 'about'} ${about(model.residents(rec))} residents in ${about(model.households(rec))} households on census day in 2021. The median age was ${rec.estimate ? 'about ' : ''}${rec.medianAge}, ${age}.`];

  const tenure = [['owned', 'owned by the people living in them'], ['socialRent', 'social rented'], ['privateRent', 'private rented']].sort((a, b) => v(b[0]) - v(a[0]))[0];
  out.push(`${v(tenure[0]) > 50 ? 'Most' : 'The largest share of'} homes were ${tenure[1]} (${pct(tenure[0])}), and ${pct('noCar')} of households had no car or van, against ${pct('noCar', ref)} in ${ref.name}.`);

  const odd = NOTABLE.map((id) => ({ id, z: (v(id) - v(id, ref)) / spread(model, byId.get(id)) }))
    .filter((o) => Math.abs(o.z) >= 1)
    .sort((a, b) => Math.abs(b.z) - Math.abs(a.z))
    .slice(0, 2);
  if (odd.length) {
    const say = (o) => `${o.z > 0 ? 'more' : 'fewer'} ${PHRASE[o.id]} (${pct(o.id)} against ${pct(o.id, ref)})`;
    out.push(`It stands out from ${ref.name} for having ${odd.map(say).join(' and ')}.`);
  } else out.push(`Its age, housing and work figures are close to those of ${ref.name}.`);
  return out.join(' ');
}

// ---- CSV ----

const cell = (v) => {
  let s = v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (head, rows) => [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';

/** CSV of areas with one column per indicator. */
export function areasCsv(model, areas, inds) {
  const head = ['LSOA code', 'LSOA name', 'Neighbourhood', 'District', ...inds.map((i) => `${i.label}${i.unit === 'score' ? '' : ` (${i.unit})`}`)];
  return toCsv(head, areas.map((a) => [a.code, a.name, a.title, a.lad, ...inds.map((i) => {
    const v = model.value(i, a);
    return Number.isFinite(v) ? +v.toFixed(Math.max(i.dp, 2)) : NaN;
  })]));
}

/** Values for a sensible first guess in the filter boxes: the value a quarter of areas are above. */
export const upperQuarter = (model, ind) => quantile(model.values(ind).filter(Number.isFinite).sort((a, b) => a - b), 0.75);

export { TABLES };
