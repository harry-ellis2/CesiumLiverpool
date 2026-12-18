// Styling, filtering and summarising a layer's table. Pure: colours come in as
// arguments (ctx.charts.COLORS / sequential) so the map matches the charts.

export const DEFAULT_STYLE = {
  color: '#338ced',
  size: 8, // points, pixels
  width: 3, // lines, pixels
  opacity: 0.7,
  outline: true, // around areas
  through: true, // points show through buildings
  colorBy: '', // column name, '' = one colour
  method: 'quantile', // 'quantile' | 'equal'
  classes: 5,
  labelBy: '',
  extrudeBy: '',
  extrudeMax: 200, // metres for the largest value
  filter: { column: '', op: '=', value: '' },
};

export const NO_DATA = '#8f8d9c';
export const OTHER = '#c9c6d6';

export const OPS = [
  { value: '=', label: 'is' },
  { value: '!=', label: 'is not' },
  { value: '>', label: 'is more than' },
  { value: '>=', label: 'is at least' },
  { value: '<', label: 'is less than' },
  { value: '<=', label: 'is at most' },
  { value: 'has', label: 'contains' },
  { value: 'empty', label: 'is empty' },
  { value: 'filled', label: 'is not empty' },
];

/** A stored or hand-made style with every value checked; unknown columns are dropped. */
export function cleanStyle(s, columns) {
  const d = DEFAULT_STYLE, q = s || {};
  const num = (v, lo, hi, def) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def);
  const col = (v) => (columns.some((c) => c.name === v) ? v : '');
  const f = q.filter || {};
  return {
    color: /^#[0-9a-f]{6}$/i.test(q.color) ? q.color : d.color,
    size: num(q.size, 2, 40, d.size),
    width: num(q.width, 1, 20, d.width),
    opacity: num(q.opacity, 0.05, 1, d.opacity),
    outline: q.outline ?? d.outline,
    through: q.through ?? d.through,
    colorBy: col(q.colorBy),
    method: q.method === 'equal' ? 'equal' : 'quantile',
    classes: Math.round(num(q.classes, 2, 7, d.classes)),
    labelBy: col(q.labelBy),
    extrudeBy: col(q.extrudeBy),
    extrudeMax: num(q.extrudeMax, 1, 5000, d.extrudeMax),
    filter: { column: col(f.column), op: OPS.some((o) => o.value === f.op) ? f.op : '=', value: String(f.value ?? '').slice(0, 200) },
  };
}

const empty = (v) => v === null || v === undefined || v === '';
/** How a value reads in the table, a label or a legend. */
export const display = (v) => (empty(v) ? '' : typeof v === 'number' ? String(+v.toPrecision(12)) : String(v));

/** Row i -> 1 if it passes the filter. A filter with no column (or no value yet) passes everything. */
export function filterRows(layer, filter) {
  const keep = new Uint8Array(layer.rows.length).fill(1);
  const c = layer.columns.findIndex((x) => x.name === filter?.column);
  if (c < 0) return keep;
  const { op } = filter, text = String(filter.value ?? '').trim().toLowerCase();
  if (!text && op !== 'empty' && op !== 'filled') return keep;
  const n = text === '' ? NaN : Number(text.replace(/,/g, ''));
  const numeric = layer.columns[c].type === 'number' && Number.isFinite(n);
  layer.rows.forEach((r, i) => {
    const v = r[c];
    let ok;
    if (op === 'empty') ok = empty(v);
    else if (op === 'filled') ok = !empty(v);
    else if (empty(v)) ok = op === '!=';
    else if (op === 'has') ok = display(v).toLowerCase().includes(text);
    else {
      const d = numeric ? v - n : compareText(display(v).toLowerCase(), text);
      ok = { '=': d === 0, '!=': d !== 0, '>': d > 0, '>=': d >= 0, '<': d < 0, '<=': d <= 0 }[op];
    }
    keep[i] = ok ? 1 : 0;
  });
  return keep;
}

const collator = new Intl.Collator('en-GB', { numeric: true });
const compareText = (a, b) => (a === b ? 0 : collator.compare(a, b));

/** Row numbers in order of a column (empty values last, whichever way it is sorted). */
export function sortRows(layer, c, dir, list) {
  const num = layer.columns[c]?.type === 'number';
  return [...list].sort((a, b) => {
    const x = layer.rows[a][c], y = layer.rows[b][c];
    if (empty(x) || empty(y)) return empty(x) && empty(y) ? a - b : empty(x) ? 1 : -1;
    return (num ? x - y : compareText(display(x), display(y))) * dir || a - b;
  });
}

/** Row numbers whose values mention every word of `query`. */
export function searchRows(layer, query, list) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  return list.filter((i) => {
    const t = layer.rows[i].map(display).join('\n').toLowerCase();
    return words.every((w) => t.includes(w));
  });
}

/** Upper bounds between classes: at most n - 1 of them, fewer if values repeat. */
export function breaksOf(values, n, method) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return [];
  const lo = v[0], hi = v[v.length - 1];
  const out = [];
  for (let k = 1; k < n; k++) {
    const b = method === 'equal' ? lo + ((hi - lo) * k) / n : v[Math.floor((k * v.length) / n)];
    if (b > lo && b > (out[out.length - 1] ?? -Infinity)) out.push(b);
  }
  return out;
}

/** Number formatter for a set of values: no thousands commas in years, no needless decimals. */
export function formatter(values) {
  const years = values.length && values.every((v) => Number.isInteger(v) && v >= 1000 && v <= 2200);
  const big = values.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const digits = values.every(Number.isInteger) ? 0 : big >= 1000 ? 0 : big >= 100 ? 1 : big >= 1 ? 2 : 4;
  return (v) => v.toLocaleString('en-GB', { useGrouping: !years, maximumFractionDigits: digits });
}

/**
 * The colour of every row: { palette: [css], cls: Uint8Array, legend: [{ color, label }] }.
 * Numbers get a light-to-dark ramp; text gets one colour for each of its 8
 * commonest values and "Other" for the rest.
 */
export function classify(layer, style, { COLORS, sequential }) {
  const cls = new Uint8Array(layer.rows.length);
  const c = layer.columns.findIndex((x) => x.name === style.colorBy);
  if (c < 0) return { palette: [style.color], cls, legend: [] };
  const vals = layer.rows.map((r) => r[c]);
  const palette = [], legend = [];
  const add = (color, label) => {
    palette.push(color);
    legend.push({ color, label });
    return palette.length - 1;
  };
  const count = new Map();
  let missing = 0;
  for (const v of vals) empty(v) ? missing++ : count.set(v, (count.get(v) || 0) + 1);

  if (layer.columns[c].type === 'number' && count.size) {
    const keys = [...count.keys()];
    const breaks = breaksOf(vals.filter((v) => !empty(v)), style.classes, style.method);
    const lo = keys.reduce((a, b) => Math.min(a, b)), hi = keys.reduce((a, b) => Math.max(a, b));
    const f = formatter([lo, hi, ...breaks]);
    const edges = [lo, ...breaks, hi];
    for (let k = 0; k <= breaks.length; k++) add(sequential(breaks.length ? 0.12 + (0.88 * k) / breaks.length : 0.6), edges[k] === edges[k + 1] ? f(edges[k]) : `${f(edges[k])} to ${f(edges[k + 1])}`);
    vals.forEach((v, i) => {
      if (empty(v)) return;
      let k = 0;
      while (k < breaks.length && v >= breaks[k]) k++;
      cls[i] = k;
    });
  } else {
    const ranked = [...count.entries()].sort((a, b) => b[1] - a[1] || compareText(display(a[0]), display(b[0])));
    const at = new Map(ranked.slice(0, COLORS.length).map(([v, n], k) => [v, add(COLORS[k], `${display(v).slice(0, 60)} (${n.toLocaleString('en-GB')})`)]));
    const rest = ranked.slice(COLORS.length);
    const other = rest.length ? add(OTHER, `Other: ${rest.length.toLocaleString('en-GB')} more value${rest.length > 1 ? 's' : ''} (${rest.reduce((a, [, n]) => a + n, 0).toLocaleString('en-GB')})`) : 0;
    vals.forEach((v, i) => !empty(v) && (cls[i] = at.get(v) ?? other));
  }
  if (missing) {
    const none = add(NO_DATA, `No data (${missing.toLocaleString('en-GB')})`);
    vals.forEach((v, i) => empty(v) && (cls[i] = none));
  }
  return { palette, cls, legend };
}

/** Summary of a column over the rows in `list`. */
export function columnStats(layer, c, list) {
  const all = list.map((i) => layer.rows[i][c]);
  const vals = all.filter((v) => !empty(v));
  const out = { count: vals.length, missing: all.length - vals.length, numeric: layer.columns[c].type === 'number' };
  if (!out.numeric) {
    const count = new Map();
    for (const v of vals) count.set(display(v), (count.get(display(v)) || 0) + 1);
    out.distinct = count.size;
    out.top = [...count.entries()].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0])).slice(0, 10).map(([value, n]) => ({ value, n }));
    return out;
  }
  if (!vals.length) return out;
  const v = vals.sort((a, b) => a - b), n = v.length;
  const at = (q) => {
    const k = (n - 1) * q, f = Math.floor(k);
    return v[f] + (v[Math.min(n - 1, f + 1)] - v[f]) * (k - f);
  };
  out.sum = v.reduce((a, b) => a + b, 0);
  out.mean = out.sum / n;
  out.sd = n > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - out.mean) ** 2, 0) / (n - 1)) : 0;
  Object.assign(out, { min: v[0], max: v[n - 1], median: at(0.5), q1: at(0.25), q3: at(0.75), values: v });
  return out;
}

/** Histogram with round bin edges: [{ from, to, n }]. `sorted` is columnStats().values. */
export function histogram(sorted, want = 12) {
  if (!sorted?.length) return [];
  const lo = sorted[0], hi = sorted[sorted.length - 1];
  if (hi === lo) return [{ from: lo, to: hi, n: sorted.length }];
  const raw = (hi - lo) / want, mag = 10 ** Math.floor(Math.log10(raw));
  let step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw * 0.999);
  if (sorted.every(Number.isInteger)) step = Math.max(1, Math.round(step));
  const first = Math.floor(lo / step + 1e-9);
  const bins = Array.from({ length: Math.floor(hi / step + 1e-9) - first + 1 }, (_, k) => ({ from: +((first + k) * step).toPrecision(12), to: +((first + k + 1) * step).toPrecision(12), n: 0 }));
  for (const v of sorted) bins[Math.min(bins.length - 1, Math.max(0, Math.floor(v / step + 1e-9) - first))].n++;
  return bins;
}
