// Small SVG charts for info cards, side-panel sections and floating dashboards.
// No library: each function returns an element you append, and redraws itself
// when its container changes width.
//
//   const { charts } = ctx;
//   card.append(charts.line({ series: [{ name: 'Ground', values: [[0, 5], [10, 7]] }], x: { label: 'm' }, y: { unit: 'm' } }));
//   card.append(charts.bars({ items: [{ label: 'Walk', value: 12 }], unit: 'min' }));
//   card.append(charts.columns({ items: [{ label: 'Jan', value: 12 }] }));
//   card.append(charts.scatter({ points: [{ x: 1, y: 2, label: 'Anfield', data }], onPick }));
//   card.append(charts.stat({ label: 'Climb', value: '42 m', note: 'along the route' }));
//   card.append(charts.table(['Area', 'People'], [['Anfield', 14000]]));
//   charts.spark([1, 4, 2, 8])
//
// House rules (so every feature's charts read as one system):
//   - Colours come from charts.COLORS in order, the same colour for the same
//     thing every time. The order is what keeps neighbours apart for
//     colour-blind readers. At most 8 series, and 3 on a map or scatter plot.
//   - Magnitude uses charts.sequential(t), better/worse charts.diverging(t).
//   - Never two y axes: draw two charts instead.
//   - All text is set with textContent, so labels from data files are safe.

const NS = 'http://www.w3.org/2000/svg';

/** Categorical colours, checked for colour-blind separation against the panel background. */
export const COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
/** State colours. Pair them with a word or an icon, never colour alone. */
export const STATUS = { good: '#0aac23', warning: '#f2a600', serious: '#e76624', critical: '#e5484d' };

const SEQ = ['#0e3d7e', '#1757ac', '#2370cd', '#338ced', '#6aabf1', '#9dc8f7', '#cce3fd'];
const DIV = ['#338ced', '#84b9f3', '#8f8d9c', '#f3a27c', '#e76624'];

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
function ramp(stops, t) {
  const c = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(c));
  const a = rgb(stops[i]), b = rgb(stops[i + 1]);
  return `#${a.map((v, k) => Math.round(v + (b[k] - v) * (c - i)).toString(16).padStart(2, '0')).join('')}`;
}
/** 0..1 -> dark to light blue (on a dark background, light = more). */
export const sequential = (t) => ramp(SEQ, t);
/** 0..1 -> blue, grey at 0.5, orange. */
export const diverging = (t) => ramp(DIV, t);

/** Round tick values covering [lo, hi]. */
export function ticks(lo, hi, count = 4) {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw * 0.999) || 10 * mag;
  const out = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-6; v += step) out.push(+v.toPrecision(12));
  return out;
}

/** Compact number: 1,234 / 12.3k / 4.5M, with sensible decimals. */
export function num(v) {
  if (!Number.isFinite(v)) return '–';
  const a = Math.abs(v);
  if (a >= 1e6) return `${+(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e4) return `${+(v / 1e3).toFixed(a >= 1e5 ? 0 : 1)}k`;
  return v.toLocaleString('en-GB', { maximumFractionDigits: a >= 100 ? 0 : a >= 10 ? 1 : 2 });
}

function s(tag, attrs = {}, ...kids) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) n.setAttribute(k, v);
  for (const k of kids) if (k) n.append(k);
  return n;
}
function h(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function text(str, attrs) {
  const n = s('text', attrs);
  n.textContent = str;
  return n;
}

/** The shared shell: title, legend, an SVG that redraws on resize, and a tooltip. */
function frame({ title, height, label, legend }, draw) {
  const root = h('figure', 'chart');
  if (title) root.append(h('figcaption', 'chart-title', title));
  if (legend?.length > 1) {
    const l = h('div', 'chart-legend');
    for (const { name, color, line } of legend) {
      const item = h('span', 'chart-key');
      const sw = h('i', line ? 'chart-key-line' : '');
      sw.style.background = color;
      item.append(sw, name);
      l.append(item);
    }
    root.append(l);
  }
  const box = h('div', 'chart-box');
  const svg = s('svg', { height, role: 'img', 'aria-label': label || title || 'Chart' });
  const tip = h('div', 'chart-tip');
  tip.hidden = true;
  box.append(svg, tip);
  root.append(box);

  const showTip = (x, y, head, rows) => {
    tip.replaceChildren();
    if (head) tip.append(h('div', 'chart-tip-head', head));
    for (const r of rows) {
      const row = h('div', 'chart-tip-row');
      if (r.color) {
        const k = h('i', 'chart-key-line');
        k.style.background = r.color;
        row.append(k);
      }
      row.append(h('b', '', r.value), h('span', '', r.name || ''));
      tip.append(row);
    }
    tip.hidden = false;
    const w = box.clientWidth, tw = tip.offsetWidth;
    tip.style.left = `${Math.max(0, Math.min(w - tw, x + (x > w / 2 ? -tw - 10 : 10)))}px`;
    tip.style.top = `${Math.max(0, y - tip.offsetHeight / 2)}px`;
  };
  const hideTip = () => (tip.hidden = true);

  let last = 0;
  const redraw = () => {
    const w = Math.floor(box.clientWidth) || 260;
    if (w === last) return;
    last = w;
    hideTip();
    svg.setAttribute('width', w);
    svg.setAttribute('viewBox', `0 0 ${w} ${height}`);
    svg.replaceChildren();
    draw({ svg, w, h: height, showTip, hideTip });
  };
  // Observing also fires once on attach, which is the first draw.
  new ResizeObserver(redraw).observe(box);
  root.redraw = () => ((last = 0), redraw());
  return root;
}

const extent = (vals) => vals.reduce(([a, b], v) => (Number.isFinite(v) ? [Math.min(a, v), Math.max(b, v)] : [a, b]), [Infinity, -Infinity]);

/**
 * Line / area chart.
 * series: [{ name, values: [[x, y], ...], color, area, dash }]  (y null = gap)
 * x: { label, format, ticks: [values] }, y: { label, unit, format, min, max, zero }
 * markers: [{ x, label }] vertical rules; bands: [{ from, to, label }] on the y axis
 * onHover(x | null) lets the caller mirror the crosshair on the map; onPick(x) on click.
 */
export function line({ series, title, height = 150, x = {}, y = {}, markers = [], bands = [], onHover, onPick, label }) {
  const S = series.map((q, i) => ({ ...q, color: q.color || COLORS[i % COLORS.length], values: q.values || [] }));
  const unit = y.unit ? ` ${y.unit}` : '';
  const fy = y.format || ((v) => num(v) + unit);
  const fx = x.format || ((v) => num(v) + (x.label ? ` ${x.label}` : ''));
  const root = frame({ title, height, label, legend: S.map((q) => ({ name: q.name, color: q.color, line: !q.area })) }, ({ svg, w, h: H, showTip, hideTip }) => {
    const all = S.flatMap((q) => q.values);
    const [x0, x1] = extent(all.map((p) => p[0]));
    let [y0, y1] = extent([...all.map((p) => p[1]), ...markers.map((m) => m.y ?? NaN)]);
    if (!Number.isFinite(x0) || !Number.isFinite(y0)) {
      svg.append(text('No data', { x: w / 2, y: H / 2, class: 'chart-axis', 'text-anchor': 'middle' }));
      return;
    }
    if (y.zero) (y0 = Math.min(0, y0)), (y1 = Math.max(0, y1));
    if (y.min !== undefined) y0 = y.min;
    if (y.max !== undefined) y1 = y.max;
    if (y1 - y0 < 1e-9) (y0 -= 1), (y1 += 1);
    else {
      const pad = (y1 - y0) * 0.06;
      if (y.max === undefined) y1 += pad;
      if (y.min === undefined && !(y.zero && y0 === 0)) y0 -= pad;
    }
    const yt = ticks(y0, y1, Math.max(2, Math.round(H / 45)));
    const yl = yt.map((v) => (y.tickFormat || num)(v));
    const L = Math.max(22, 8 + Math.max(...yl.map((t) => t.length)) * 6), R = 8, T = 8, B = 20;
    const X = (v) => L + ((v - x0) / (x1 - x0 || 1)) * (w - L - R);
    const Y = (v) => H - B - ((v - y0) / (y1 - y0)) * (H - T - B);

    for (const b of bands) {
      const a = Math.max(y0, b.from), c = Math.min(y1, b.to);
      if (c > a) svg.append(s('rect', { x: L, width: w - L - R, y: Y(c), height: Y(a) - Y(c), fill: b.color || 'rgba(255,255,255,0.06)' }));
    }
    yt.forEach((v, i) => {
      svg.append(s('line', { x1: L, x2: w - R, y1: Y(v), y2: Y(v), class: 'chart-grid' }));
      svg.append(text(yl[i], { x: L - 5, y: Y(v) + 3.5, class: 'chart-axis', 'text-anchor': 'end' }));
    });
    const xt = x.ticks?.filter((v) => v >= x0 && v <= x1) || ticks(x0, x1, Math.max(2, Math.floor((w - L) / 75)));
    for (const v of xt) {
      const px = X(v);
      svg.append(text((x.tickFormat || x.format || num)(v), { x: px, y: H - 5, class: 'chart-axis', 'text-anchor': px < L + 14 ? 'start' : px > w - 24 ? 'end' : 'middle' }));
    }
    for (const q of S) {
      let d = '', start = null, prev = null, areaD = '';
      const base = Y(Math.max(y0, Math.min(y1, 0)));
      const foot = y.zero ? base : H - B;
      for (const p of q.values) {
        if (!Number.isFinite(p[1])) {
          if (start !== null) areaD += `L${X(prev)},${foot}L${X(start)},${foot}Z`;
          start = null;
          continue;
        }
        const cmd = `${start === null ? 'M' : 'L'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`;
        d += cmd;
        areaD += cmd;
        if (start === null) start = p[0];
        prev = p[0];
      }
      if (start !== null) areaD += `L${X(prev)},${foot}L${X(start)},${foot}Z`;
      if (q.area) svg.append(s('path', { d: areaD, fill: q.color, 'fill-opacity': 0.22 }));
      svg.append(s('path', { d, fill: 'none', stroke: q.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'stroke-dasharray': q.dash ? '5 4' : null }));
    }
    for (const m of markers) {
      if (!(m.x >= x0 && m.x <= x1)) continue;
      const px = X(m.x);
      svg.append(s('line', { x1: px, x2: px, y1: T, y2: H - B, class: 'chart-marker' }));
      if (m.label) svg.append(text(m.label, { x: px + (px > w * 0.7 ? -4 : 4), y: T + 9, class: 'chart-axis', 'text-anchor': px > w * 0.7 ? 'end' : 'start' }));
    }

    const cross = s('line', { y1: T, y2: H - B, class: 'chart-cross', visibility: 'hidden' });
    const dots = S.map((q) => s('circle', { r: 4, fill: q.color, class: 'chart-dot', visibility: 'hidden' }));
    const hit = s('rect', { x: L, y: 0, width: Math.max(1, w - L - R), height: H, fill: 'transparent', style: onPick ? 'cursor:pointer' : null });
    svg.append(cross, ...dots, hit);
    const nearest = (vals, v) => {
      let lo = 0, hi = vals.length - 1;
      while (hi - lo > 1) {
        const m = (lo + hi) >> 1;
        if (vals[m][0] < v) lo = m;
        else hi = m;
      }
      return Math.abs(vals[lo][0] - v) <= Math.abs(vals[hi][0] - v) ? vals[lo] : vals[hi];
    };
    const valueAt = (e) => x0 + ((e.clientX - svg.getBoundingClientRect().left - L) / Math.max(1, w - L - R)) * (x1 - x0);
    hit.addEventListener('pointermove', (e) => {
      const v = valueAt(e);
      const near = S.map((q) => (q.values.length ? nearest(q.values, v) : null));
      const lead = near.filter(Boolean).sort((a, b) => Math.abs(a[0] - v) - Math.abs(b[0] - v))[0];
      if (!lead) return;
      const px = X(lead[0]);
      cross.setAttribute('x1', px);
      cross.setAttribute('x2', px);
      cross.setAttribute('visibility', 'visible');
      near.forEach((p, i) => {
        const ok = p && Number.isFinite(p[1]);
        dots[i].setAttribute('visibility', ok ? 'visible' : 'hidden');
        if (ok) (dots[i].setAttribute('cx', X(p[0])), dots[i].setAttribute('cy', Y(p[1])));
      });
      showTip(px, e.clientY - svg.getBoundingClientRect().top, fx(lead[0]), S.map((q, i) => ({ color: q.color, name: S.length > 1 ? q.name : '', value: near[i] && Number.isFinite(near[i][1]) ? fy(near[i][1]) : '–' })));
      onHover?.(lead[0]);
    });
    hit.addEventListener('pointerleave', () => {
      cross.setAttribute('visibility', 'hidden');
      dots.forEach((d) => d.setAttribute('visibility', 'hidden'));
      hideTip();
      onHover?.(null);
    });
    if (onPick) hit.addEventListener('click', (e) => onPick(valueAt(e)));
  });
  return root;
}

/** Horizontal bars with the label above and the value at the end; good for long names. */
export function bars({ items, title, unit = '', format, max, color, onPick }) {
  const f = format || ((v) => num(v) + (unit ? ` ${unit}` : ''));
  const top = max ?? Math.max(1e-9, ...items.map((i) => Math.abs(i.value) || 0));
  const root = h('figure', 'chart');
  if (title) root.append(h('figcaption', 'chart-title', title));
  const list = h('div', 'chart-bars');
  for (const it of items) {
    const row = h(onPick ? 'button' : 'div', 'chart-bar');
    if (onPick) (row.type = 'button'), row.addEventListener('click', () => onPick(it));
    const head = h('span', 'chart-bar-head');
    head.append(h('span', 'chart-bar-label', it.label), h('b', '', Number.isFinite(it.value) ? f(it.value) : '–'));
    const track = h('span', 'chart-bar-track');
    const fill = h('i');
    fill.style.width = `${Math.max(0, Math.min(100, (Math.abs(it.value || 0) / top) * 100))}%`;
    fill.style.background = it.color || color || COLORS[0];
    track.append(fill);
    if (Number.isFinite(it.compare)) {
      const mark = h('em');
      mark.style.left = `${Math.max(0, Math.min(100, (it.compare / top) * 100))}%`;
      mark.title = it.compareLabel || f(it.compare);
      track.append(mark);
    }
    row.append(head, track);
    row.title = it.title || `${it.label}: ${Number.isFinite(it.value) ? f(it.value) : 'no data'}`;
    list.append(row);
  }
  root.append(list);
  return root;
}

/** Vertical columns: time buckets, histograms. items: [{ label, value, color, title }] */
export function columns({ items, title, height = 130, unit = '', format, color = COLORS[0], onPick, label }) {
  const f = format || ((v) => num(v) + (unit ? ` ${unit}` : ''));
  return frame({ title, height, label }, ({ svg, w, h: H, showTip, hideTip }) => {
    if (!items.length) return void svg.append(text('No data', { x: w / 2, y: H / 2, class: 'chart-axis', 'text-anchor': 'middle' }));
    const lo = Math.min(0, ...items.map((i) => i.value || 0));
    const hi = Math.max(lo + 1e-9, ...items.map((i) => i.value || 0));
    const yt = ticks(lo, hi, 3);
    const L = Math.max(20, 8 + Math.max(...yt.map((v) => num(v).length)) * 6), T = 8, B = 18;
    const Y = (v) => H - B - ((v - lo) / (hi - lo)) * (H - T - B);
    for (const v of yt) {
      svg.append(s('line', { x1: L, x2: w, y1: Y(v), y2: Y(v), class: 'chart-grid' }));
      svg.append(text(num(v), { x: L - 5, y: Y(v) + 3.5, class: 'chart-axis', 'text-anchor': 'end' }));
    }
    const step = (w - L) / items.length;
    const bw = Math.max(1, Math.min(34, step - 2));
    const every = Math.ceil((Math.max(...items.map((i) => String(i.label ?? '').length)) * 6 + 6) / step) || 1;
    items.forEach((it, i) => {
      const cx = L + step * (i + 0.5);
      const v = it.value || 0;
      const y0 = Y(Math.max(0, v)), y1 = Y(Math.min(0, v));
      const r = Math.min(4, bw / 2, Math.max(0, y1 - y0));
      const x0 = cx - bw / 2;
      const d = v >= 0 ? `M${x0},${y1}V${y0 + r}q0,${-r} ${r},${-r}h${bw - 2 * r}q${r},0 ${r},${r}V${y1}Z` : `M${x0},${y0}V${y1 - r}q0,${r} ${r},${r}h${bw - 2 * r}q${r},0 ${r},${-r}V${y0}Z`;
      const bar = s('path', { d, fill: it.color || color, class: 'chart-col' });
      const hit = s('rect', { x: cx - step / 2, y: 0, width: step, height: H - B, fill: 'transparent', style: onPick ? 'cursor:pointer' : null });
      hit.addEventListener('pointerenter', () => {
        bar.classList.add('on');
        showTip(cx, y0, it.title || String(it.label ?? ''), [{ value: Number.isFinite(it.value) ? f(it.value) : '–' }]);
      });
      hit.addEventListener('pointerleave', () => (bar.classList.remove('on'), hideTip()));
      if (onPick) hit.addEventListener('click', () => onPick(it));
      svg.append(bar, hit);
      if (i % every === 0) svg.append(text(String(it.label ?? ''), { x: cx, y: H - 4, class: 'chart-axis', 'text-anchor': 'middle' }));
    });
  });
}

/** Scatter plot; hovering picks the nearest point. points: [{ x, y, label, color, data }] */
export function scatter({ points, title, height = 200, x = {}, y = {}, highlight, trend = false, onPick, onHover, label }) {
  const P = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  const fx = x.format || ((v) => num(v) + (x.unit ? ` ${x.unit}` : ''));
  const fy = y.format || ((v) => num(v) + (y.unit ? ` ${y.unit}` : ''));
  return frame({ title, height, label }, ({ svg, w, h: H, showTip, hideTip }) => {
    if (!P.length) return void svg.append(text('No data', { x: w / 2, y: H / 2, class: 'chart-axis', 'text-anchor': 'middle' }));
    let [x0, x1] = extent(P.map((p) => p.x)), [y0, y1] = extent(P.map((p) => p.y));
    const px = (x1 - x0 || 1) * 0.04, py = (y1 - y0 || 1) * 0.06;
    (x0 -= px), (x1 += px), (y0 -= py), (y1 += py);
    const yt = ticks(y0, y1, 4), xt = ticks(x0, x1, Math.max(2, Math.floor(w / 75)));
    const L = Math.max(22, 8 + Math.max(...yt.map((v) => num(v).length)) * 6), R = 8, T = y.label ? 16 : 8, B = x.label ? 32 : 20;
    const X = (v) => L + ((v - x0) / (x1 - x0)) * (w - L - R), Y = (v) => H - B - ((v - y0) / (y1 - y0)) * (H - T - B);
    for (const v of yt) {
      svg.append(s('line', { x1: L, x2: w - R, y1: Y(v), y2: Y(v), class: 'chart-grid' }), text(num(v), { x: L - 5, y: Y(v) + 3.5, class: 'chart-axis', 'text-anchor': 'end' }));
    }
    for (const v of xt) svg.append(text(num(v), { x: X(v), y: H - B + 14, class: 'chart-axis', 'text-anchor': 'middle' }));
    if (x.label) svg.append(text(x.label, { x: w - R, y: H - 4, class: 'chart-axis', 'text-anchor': 'end' }));
    if (y.label) svg.append(text(y.label, { x: 2, y: 9, class: 'chart-axis' }));
    for (const p of P) svg.append(s('circle', { cx: X(p.x), cy: Y(p.y), r: 3.5, fill: p.color || COLORS[0], 'fill-opacity': 0.65 }));
    if (trend && P.length > 2) {
      const { slope, intercept } = regression(P);
      const ends = [x0, x1].map((v) => [v, slope * v + intercept]);
      const clip = `c${Math.random().toString(36).slice(2)}`;
      svg.append(s('clipPath', { id: clip }, s('rect', { x: L, y: T, width: w - L - R, height: H - T - B })));
      svg.append(s('line', { x1: X(ends[0][0]), y1: Y(ends[0][1]), x2: X(ends[1][0]), y2: Y(ends[1][1]), class: 'chart-trend', 'clip-path': `url(#${clip})` }));
    }
    const ring = s('circle', { r: 6, class: 'chart-ring', visibility: 'hidden' });
    svg.append(ring);
    const mark = (p) => {
      if (!p) return ring.setAttribute('visibility', 'hidden');
      ring.setAttribute('cx', X(p.x));
      ring.setAttribute('cy', Y(p.y));
      ring.setAttribute('visibility', 'visible');
    };
    const sel = highlight ? P.find(highlight) : null;
    mark(sel);
    const hit = s('rect', { width: w, height: H, fill: 'transparent', style: onPick ? 'cursor:pointer' : null });
    svg.append(hit);
    const nearest = (e) => {
      const b = svg.getBoundingClientRect();
      const mx = e.clientX - b.left, my = e.clientY - b.top;
      let best = null, bd = 24 * 24;
      for (const p of P) {
        const d = (X(p.x) - mx) ** 2 + (Y(p.y) - my) ** 2;
        if (d < bd) (bd = d), (best = p);
      }
      return best;
    };
    hit.addEventListener('pointermove', (e) => {
      const p = nearest(e);
      mark(p || sel);
      if (p) showTip(X(p.x), Y(p.y), p.label, [{ value: fy(p.y), name: y.name || y.label }, { value: fx(p.x), name: x.name || x.label }]);
      else hideTip();
      onHover?.(p);
    });
    hit.addEventListener('pointerleave', () => (mark(sel), hideTip(), onHover?.(null)));
    if (onPick) hit.addEventListener('click', (e) => {
      const p = nearest(e);
      if (p) onPick(p);
    });
  });
}

/** Least-squares line and Pearson's r for [{ x, y }]. */
export function regression(points) {
  const n = points.length;
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (const { x, y } of points) (sx += x), (sy += y), (sxx += x * x), (syy += y * y), (sxy += x * y);
  const cov = n * sxy - sx * sy, vx = n * sxx - sx * sx, vy = n * syy - sy * sy;
  const slope = vx ? cov / vx : 0;
  return { slope, intercept: n ? (sy - slope * sx) / n : 0, r: vx && vy ? cov / Math.sqrt(vx * vy) : 0, n };
}

/** A headline number. */
export function stat({ label, value, note }) {
  const root = h('div', 'chart-stat');
  root.append(h('span', 'chart-stat-label', label), h('b', '', value));
  if (note) root.append(h('span', 'chart-stat-note', note));
  return root;
}
/** Headline numbers side by side: charts.stats([{ label, value, note }]) */
export function stats(items) {
  const root = h('div', 'chart-stats');
  root.append(...items.map(stat));
  return root;
}

/** A plain data table with a scrolling body. Numbers are right-aligned. */
export function table(head, rows, { onPick, max = 220 } = {}) {
  const wrap = h('div', 'chart-table');
  wrap.style.maxHeight = `${max}px`;
  const t = h('table');
  const tr = h('tr');
  tr.append(...head.map((c) => h('th', '', c)));
  const thead = h('thead');
  thead.append(tr);
  const body = h('tbody');
  for (const r of rows) {
    const row = h('tr');
    for (const c of r) row.append(h('td', typeof c === 'number' ? 'n' : '', typeof c === 'number' ? num(c) : String(c ?? '–')));
    if (onPick) (row.className = 'pick'), row.addEventListener('click', () => onPick(r));
    body.append(row);
  }
  t.append(thead, body);
  wrap.append(t);
  return wrap;
}

/** A word-sized line with no axes. */
export function spark(values, { width = 80, height = 20, color = COLORS[0] } = {}) {
  const v = values.filter(Number.isFinite);
  const [lo, hi] = extent(v);
  const svg = s('svg', { width, height, class: 'chart-spark', 'aria-hidden': 'true' });
  if (v.length < 2) return svg;
  const d = v.map((q, i) => `${i ? 'L' : 'M'}${((i / (v.length - 1)) * (width - 4) + 2).toFixed(1)},${(height - 3 - ((q - lo) / (hi - lo || 1)) * (height - 6)).toFixed(1)}`).join('');
  svg.append(s('path', { d, fill: 'none', stroke: color, 'stroke-width': 1.5, 'stroke-linejoin': 'round' }));
  return svg;
}

export const charts = { COLORS, STATUS, sequential, diverging, ticks, num, line, bars, columns, scatter, regression, stat, stats, table, spark };
