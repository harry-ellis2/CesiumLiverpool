// Road traffic counts: reading data/counts.json and the sums the feature shows.
// No Cesium, so tools/build-counts.mjs and the tests use it too.
//
// The file holds, for each DfT count point in Liverpool and Wirral, one row per
// year: [year, method index, ...one number per vehicle type in VEHICLES]. AADF =
// annual average daily flow: vehicles passing the point on an average day of
// that year, both directions together.

/** Vehicle types in the order the rows store them; `key` is the DfT API field. */
export const VEHICLES = [
  { key: 'cars_and_taxis', label: 'Cars and taxis' },
  { key: 'lgvs', label: 'Vans (light goods)' },
  { key: 'all_hgvs', label: 'Lorries (heavy goods)' },
  { key: 'buses_and_coaches', label: 'Buses and coaches' },
  { key: 'two_wheeled_motor_vehicles', label: 'Motorcycles' },
  { key: 'pedal_cycles', label: 'Pedal cycles' },
  { key: 'all_motor_vehicles', label: 'All motor vehicles' },
];
export const ALL = VEHICLES.length - 1; // index of all motor vehicles

/** DfT road categories (the API's road_category codes). */
export const ROAD_CATEGORY = {
  TM: 'Trunk motorway',
  PM: 'Principal motorway',
  TA: 'Trunk A road',
  PA: 'Principal A road',
  MB: 'B road',
  MCU: 'Minor road (C or unclassified)',
};

/** One API row -> a compact row, given the method list it adds new methods to. */
export function compactRow(r, methods) {
  let m = methods.indexOf(r.estimation_method_detailed || r.estimation_method || '');
  if (m < 0) m = methods.push(r.estimation_method_detailed || r.estimation_method || '') - 1;
  return [+r.year, m, ...VEHICLES.map((v) => (r[v.key] == null || r[v.key] === '' ? null : +r[v.key]))];
}

/**
 * API rows (any order, many points) -> points with their rows sorted by year.
 * The point's road and junctions are those of its latest year.
 */
export function groupRows(rows, laNames = {}) {
  const methods = [];
  const byId = new Map();
  for (const r of rows) {
    const id = +r.count_point_id;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(r);
  }
  const points = [];
  for (const [id, list] of byId) {
    list.sort((a, b) => a.year - b.year);
    const last = list[list.length - 1];
    const lon = +last.longitude, lat = +last.latitude;
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    // A year can appear twice if the API repeats a row; keep the last one.
    const years = new Map();
    for (const r of list) years.set(+r.year, compactRow(r, methods));
    points.push({
      id,
      road: last.road_name || '',
      cat: last.road_category || '',
      major: last.road_type === 'Major',
      from: last.start_junction_road_name || '',
      to: last.end_junction_road_name || '',
      la: laNames[last.local_authority_id] || '',
      km: last.link_length_km == null || last.link_length_km === '' ? null : +last.link_length_km,
      lon: +lon.toFixed(6),
      lat: +lat.toFixed(6),
      rows: [...years.values()],
    });
  }
  points.sort((a, b) => a.id - b.id);
  return { methods, points };
}

/** Is this method an actual count (rather than an estimate)? */
export const isCounted = (method) => /count/i.test(method || '') && !/estimat/i.test(method || '');

/** The row for a year, or null. year 'latest' -> the point's newest row. */
export function rowFor(point, year) {
  if (!point.rows.length) return null;
  if (year === 'latest') return point.rows[point.rows.length - 1];
  return point.rows.find((r) => r[0] === +year) || null;
}

/** All motor vehicles per day at a point for a year, or NaN. */
export function flow(point, year) {
  const r = rowFor(point, year);
  const v = r ? r[2 + ALL] : null;
  return v == null ? NaN : v;
}

/**
 * Chart series for one point: one per vehicle type (not the total), each
 * [[year, value]], skipping years with no figure.
 */
export function series(point, { withTotal = false } = {}) {
  const out = [];
  VEHICLES.forEach((v, i) => {
    if (i === ALL && !withTotal) return;
    const values = point.rows.filter((r) => r[2 + i] != null).map((r) => [r[0], r[2 + i]]);
    if (values.length) out.push({ name: v.label, values });
  });
  return out;
}

/** How many of a point's years were counted, and how many estimated. */
export function methodSummary(point, methods) {
  let counted = 0;
  for (const r of point.rows) if (isCounted(methods[r[1]])) counted++;
  return { counted, estimated: point.rows.length - counted };
}

/** Change in all motor vehicles from the first to the last year with a figure, as a fraction. */
export function change(point) {
  const v = point.rows.filter((r) => r[2 + ALL] != null);
  if (v.length < 2 || !v[0][2 + ALL]) return null;
  return { from: v[0][0], to: v[v.length - 1][0], ratio: v[v.length - 1][2 + ALL] / v[0][2 + ALL] - 1 };
}
