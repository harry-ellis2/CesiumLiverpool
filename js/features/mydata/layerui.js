// The two windows of an imported layer: style (colours, labels, height, filter)
// and table (sort, search, statistics). The table only builds the rows in view,
// so 20,000 rows scroll smoothly.

import { OPS, cleanStyle, columnStats, display, formatter, histogram, searchRows, sortRows } from './style.js';

const ROW = 24; // px
const MAX_COLS = 60;
const int = (n) => n.toLocaleString('en-GB');

/** Label + control on one line. */
function field(el, label, control, hint) {
  return el('label', { class: 'mydata-field', title: hint }, el('span', { text: label }), control);
}

/**
 * layer: the app's layer, with .data, .style, .view. apply() redraws and saves.
 * Returns the window, with .refresh() for the live count.
 */
export function openStyle(ctx, layer, { apply, rename, onClose }) {
  const { ui } = ctx;
  const { el } = ui;
  const win = ui.window('mydata-style', { title: `Style: ${layer.name}`, width: 320, onClose });
  const cols = layer.data.columns, nums = cols.filter((c) => c.type === 'number');
  const s = layer.style;
  const set = (k, v) => {
    s[k] = v;
    apply();
  };
  const select = (options, value, fn) => {
    const n = el('select', {});
    for (const [v, t] of options) n.append(el('option', { value: v, text: t.slice(0, 60) }));
    n.value = value;
    n.addEventListener('change', () => fn(n.value));
    return n;
  };
  const range = (k, min, max, step, unit) => {
    const out = el('output', { text: `${s[k]}${unit}` });
    const n = el('input', { type: 'range', min, max, step });
    n.value = s[k];
    n.addEventListener('input', () => {
      out.textContent = `${n.value}${unit}`;
      set(k, Number(n.value));
    });
    return el('span', { class: 'mydata-range' }, n, out);
  };
  const check = (k) => {
    const n = el('input', { type: 'checkbox' });
    n.checked = s[k];
    n.addEventListener('change', () => set(k, n.checked));
    return n;
  };
  const names = (list, none) => [['', none], ...list.map((c) => [c.name, c.name])];
  const count = el('p', { class: 'muted', role: 'status' });

  function draw() {
    const numeric = nums.some((c) => c.name === s.colorBy);
    const color = el('input', { type: 'color', value: s.color });
    color.addEventListener('input', () => set('color', color.value));
    const name = el('input', { type: 'text', value: layer.name, maxlength: 120 });
    name.addEventListener('change', () => {
      rename(name.value.trim() || layer.name);
      name.value = layer.name;
      win.setTitle(`Style: ${layer.name}`);
    });
    const value = el('input', { type: 'text', value: s.filter.value, placeholder: 'value', 'aria-label': 'Filter value' });
    value.addEventListener('input', () => set('filter', { ...s.filter, value: value.value }));
    const noValue = s.filter.op === 'empty' || s.filter.op === 'filled';
    const v = layer.view;
    win.body.replaceChildren(
      field(el, 'Name', name),
      el('div', { class: 'subheading', text: 'Colour' }),
      field(el, 'Colour by', select(names(cols, 'One colour'), s.colorBy, (x) => (set('colorBy', x), draw()))),
      ...(s.colorBy ? [] : [field(el, 'Colour', color)]),
      ...(numeric
        ? [
            field(el, 'Groups', select([['quantile', 'Same number in each (quantiles)'], ['equal', 'Equal steps']], s.method, (x) => set('method', x))),
            field(el, 'How many', range('classes', 2, 7, 1, '')),
          ]
        : []),
      field(el, 'Opacity', range('opacity', 0.1, 1, 0.05, '')),
      el('div', { class: 'subheading', text: 'Shape' }),
      ...(v?.hasPoints ? [field(el, 'Point size', range('size', 2, 30, 1, ' px')), field(el, 'Show through buildings', check('through'))] : []),
      ...(v?.hasLines || v?.hasAreas ? [field(el, 'Line width', range('width', 1, 12, 1, ' px'))] : []),
      ...(v?.hasAreas
        ? [
            field(el, 'Outline areas', check('outline')),
            ...(nums.length ? [field(el, 'Height by', select(names(nums, 'Flat on the city'), s.extrudeBy, (x) => (set('extrudeBy', x), draw())), 'Raises each area into a block. Heights are in proportion to the value, counting from zero.')] : []),
            ...(s.extrudeBy ? [field(el, 'Tallest block', range('extrudeMax', 20, 1000, 10, ' m'))] : []),
          ]
        : []),
      field(el, 'Label with', select(names(cols, 'No labels'), s.labelBy, (x) => set('labelBy', x))),
      el('div', { class: 'subheading', text: 'Show only' }),
      el(
        'div',
        { class: 'mydata-filter' },
        select(names(cols, 'Everything'), s.filter.column, (x) => (set('filter', { ...s.filter, column: x }), draw())),
        ...(s.filter.column ? [select(OPS.map((o) => [o.value, o.label]), s.filter.op, (x) => (set('filter', { ...s.filter, op: x }), draw())), noValue ? null : value] : []),
      ),
      count,
      el('div', { class: 'btn-group' }, el('button', { class: 'btn small', text: 'Reset style', onclick: () => {
        Object.assign(s, cleanStyle({ color: s.color }, cols));
        apply();
        draw();
      } })),
    );
    refresh();
  }
  function refresh() {
    const n = layer.view?.keep ? layer.view.keep.reduce((a, b) => a + b, 0) : 0;
    count.textContent = layer.view ? `Showing ${int(n)} of ${int(layer.data.rows.length)} features.` : '';
  }
  draw();
  return { win, refresh, close: win.close };
}

/** pick(i) flies to a row. Returns { win, refresh(), reveal(i) }. */
export function openTable(ctx, layer, { pick, onClose }) {
  const { ui, charts } = ctx;
  const { el } = ui;
  const win = ui.window('mydata-table', { title: layer.name, width: 760, position: 'bottom', onClose, className: 'mydata-tablewin' });
  const { columns, rows } = layer.data;
  const shown = columns.slice(0, MAX_COLS);
  let sort = { c: -1, dir: 1 }, query = '', list = [], selected = -1, frame = 0, statCol = Math.max(0, columns.findIndex((c) => c.type === 'number' && !/^((object|f|g|o)?id|.*lat(itude)?|.*(lon|lng)(gitude)?|x|y|easting|northing)$/i.test(c.name))); // the first one worth averaging

  // Widths from a sample of the values: measuring every cell would be slow
  const widths = shown.map((c, k) => {
    let w = Math.min(24, c.name.length + 3);
    for (let i = 0; i < rows.length; i += Math.max(1, Math.floor(rows.length / 100))) w = Math.max(w, Math.min(34, display(rows[i][k]).length));
    return Math.round(w * 7 + 18);
  });
  const total = widths.reduce((a, b) => a + b, 0);
  const cellStyle = (k) => `width:${widths[k]}px`;

  const search = el('input', { type: 'search', class: 'panel-filter mydata-search', placeholder: 'Search the table…', 'aria-label': 'Search the table' });
  search.addEventListener('input', () => {
    query = search.value;
    recompute();
  });
  const count = el('span', { class: 'muted', role: 'status' });
  const heads = shown.map((c, k) =>
    el('button', { class: 'mydata-th', style: cellStyle(k), title: `Sort by ${c.name}`, onclick: () => {
      sort = sort.c !== k ? { c: k, dir: 1 } : sort.dir > 0 ? { c: k, dir: -1 } : { c: -1, dir: 1 };
      recompute();
    } }, el('span', { text: c.name }), el('i', {})),
  );
  const spacer = el('div', { class: 'mydata-rows', role: 'rowgroup', style: `width:${total}px` });
  const scroller = el('div', { class: 'mydata-scroll', role: 'table', 'aria-label': layer.name, tabindex: 0 }, el('div', { class: 'mydata-head', style: `width:${total}px` }, heads), spacer);
  scroller.addEventListener('scroll', () => {
    frame ||= requestAnimationFrame(() => ((frame = 0), paint()));
  });
  spacer.addEventListener('click', (e) => {
    const r = e.target.closest('[data-i]');
    if (r) pick(Number(r.dataset.i));
  });
  scroller.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
    e.preventDefault();
    const at = list.indexOf(selected);
    if (e.key === 'Enter') return void (at >= 0 && pick(selected));
    const next = list[Math.max(0, Math.min(list.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next !== undefined) pick(next, false);
  });

  const statSelect = el('select', { 'aria-label': 'Column to summarise' }, columns.map((c, i) => el('option', { value: i, text: c.name.slice(0, 60) })));
  statSelect.value = String(statCol);
  statSelect.addEventListener('change', () => {
    statCol = Number(statSelect.value);
    drawStats();
  });
  const stats = el('div', { class: 'mydata-stats' });

  function drawStats() {
    if (!columns.length) return void stats.replaceChildren(el('p', { class: 'muted', text: 'These features have no columns.' }));
    const c = columns[statCol], s = columnStats(layer.data, statCol, list);
    const out = [];
    if (s.numeric && s.count) {
      const f = formatter([s.min, s.max, s.median]);
      const f2 = (v) => v.toLocaleString('en-GB', { maximumFractionDigits: Math.abs(v) >= 1000 ? 0 : Math.abs(v) >= 10 ? 1 : 3 });
      out.push(
        charts.stats([
          { label: 'Mean', value: f2(s.mean) },
          { label: 'Median', value: f2(s.median) },
          { label: 'Lowest', value: f(s.min) },
          { label: 'Highest', value: f(s.max) },
          { label: 'Std deviation', value: f2(s.sd) },
          { label: 'Sum', value: charts.num(s.sum) },
          { label: 'Values', value: int(s.count), note: s.missing ? `${int(s.missing)} empty` : '' },
        ]),
        charts.columns({
          title: `Number of features by ${c.name.slice(0, 60)}`,
          height: 120,
          items: histogram(s.values).map((b) => ({ label: f2(b.from), value: b.n, title: b.from === b.to ? f2(b.from) : `${f2(b.from)} to ${f2(b.to)}` })),
        }),
      );
    } else if (s.count) {
      out.push(charts.bars({ title: `${int(s.distinct)} different value${s.distinct === 1 ? '' : 's'}${s.distinct > s.top.length ? `; the ${s.top.length} commonest` : ''}${s.missing ? ` (${int(s.missing)} empty)` : ''}`, items: s.top.map((t) => ({ label: t.value.slice(0, 80), value: t.n })) }));
    } else out.push(el('p', { class: 'muted', text: 'There are no values in this column for these rows.' }));
    stats.replaceChildren(...out);
  }

  function recompute() {
    const keep = layer.view?.keep;
    let l = [];
    for (let i = 0; i < rows.length; i++) if (!keep || keep[i]) l.push(i);
    const before = l.length;
    l = searchRows(layer.data, query, l);
    if (sort.c >= 0) l = sortRows(layer.data, sort.c, sort.dir, l);
    list = l;
    count.textContent = l.length === rows.length ? `${int(rows.length)} rows` : `${int(l.length)} of ${int(rows.length)} rows${before < rows.length ? ' (the layer filter is on)' : ''}`;
    heads.forEach((h, k) => {
      h.lastChild.textContent = k === sort.c ? (sort.dir > 0 ? '▲' : '▼') : '';
      h.classList.toggle('on', k === sort.c);
    });
    spacer.style.height = `${list.length * ROW}px`;
    paint();
    drawStats();
  }

  function paint() {
    const from = Math.max(0, Math.floor(scroller.scrollTop / ROW) - 4);
    const to = Math.min(list.length, from + Math.ceil(scroller.clientHeight / ROW) + 10);
    const out = [];
    for (let n = from; n < to; n++) {
      const i = list[n];
      out.push(
        el(
          'div',
          { class: `mydata-tr${i === selected ? ' on' : ''}`, 'data-i': i, role: 'row', style: `top:${n * ROW}px` },
          shown.map((c, k) => {
            const t = display(rows[i][k]);
            return el('span', { class: c.type === 'number' ? 'n' : undefined, role: 'cell', style: cellStyle(k), title: t.length > 20 ? t.slice(0, 500) : undefined, text: t.slice(0, 200) });
          }),
        ),
      );
    }
    spacer.replaceChildren(...out);
  }

  win.body.append(
    el('div', { class: 'mydata-bar' }, search, count),
    scroller,
    columns.length > MAX_COLS ? el('p', { class: 'muted', text: `Showing the first ${MAX_COLS} of ${columns.length} columns.` }) : '',
    el('details', { class: 'mydata-sum', open: innerHeight > 1000 }, el('summary', { text: 'Statistics' }), field(el, 'Column', statSelect), stats),
  );
  recompute();
  return {
    win,
    close: win.close,
    refresh: recompute,
    /** Mark row i and scroll to it (i = -1 clears). */
    reveal(i) {
      selected = i;
      const n = list.indexOf(i);
      if (n >= 0) {
        const y = n * ROW, h = scroller.clientHeight - ROW; // the header covers one row
        if (y < scroller.scrollTop || y + ROW > scroller.scrollTop + h) scroller.scrollTop = Math.max(0, y - h / 2);
      }
      paint();
    },
  };
}
