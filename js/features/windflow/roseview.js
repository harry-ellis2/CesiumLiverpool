// The wind rose drawing for windflow.js: a stacked polar bar chart in SVG, with
// a legend, compass labels, a marker for the wind now and a fixed readout under
// the rose that says what the pointed-at (or tapped) wedge holds. The readout is
// outside the chart and keeps its height, so it never covers the wedges or
// makes the window jump. It uses the shared chart classes from css/app.css
// (chart, chart-box, chart-legend, chart-axis, chart-grid) so it reads like ctx.charts.
//
//   const view = createRoseView({ charts, onPick(sector, band), onRetry });
//   win.body.append(view.root);
//   view.loading('…'); view.error('…'); view.show(rose, meta); view.setCurrent({ from, speed, label });

import { SECTORS, SECTOR_NAMES, BANDS, CALM_KMH, wedgePath, polar, prevailing, pctText, describeWedge } from './rose.js';

const NS = 'http://www.w3.org/2000/svg';
const SIZE = 300; // viewBox
const C = SIZE / 2;
const R = 112; // outer ring
const R0 = 12; // the calm hole in the middle
const HALF = 360 / SECTORS / 2;
const PAD = 1.4; // degrees left empty each side of a sector
const MARK = '#0fe580'; // --accent: the wind now
const SURFACE = '#25232d'; // --bg: the gap between stacked segments

function s(tag, attrs = {}) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}
function h(tag, cls, text, style) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  if (style) n.style.cssText = style;
  return n;
}
const LIT = 'rgba(255,255,255,0.07)'; // the pointed-at wedge's hit area

export function createRoseView({ charts, onPick, onRetry }) {
  const colour = (b) => charts.sequential(1 / 6 + (b * (5 / 6)) / (BANDS.length - 1)); // no darker than step 600 on the dark panel
  const root = h('div', 'windrose');
  const place = h('div', 'note', '', 'margin-bottom:4px');
  const msg = h('div', 'note', '', 'padding:24px 4px;text-align:center');
  const retry = h('button', 'btn small', 'Try again', 'display:none;margin:0 auto 12px');
  retry.addEventListener('click', () => onRetry?.());

  const fig = h('figure', 'chart', undefined, 'margin:4px 0 0');
  const legend = h('div', 'chart-legend', undefined, 'justify-content:center');
  BANDS.forEach((b, i) => {
    const key = h('span', 'chart-key');
    const sw = h('i');
    sw.style.background = colour(i);
    key.append(sw, b.label);
    legend.append(key);
  });
  const nowKey = h('span', 'chart-key');
  const nowSw = h('i', '', undefined, `background:${MARK};width:12px;height:3px`);
  nowKey.append(nowSw, 'wind now');
  legend.append(nowKey);
  const box = h('div', 'chart-box');
  const svg = s('svg', { viewBox: `0 0 ${SIZE} ${SIZE}`, role: 'img', 'aria-label': 'Wind rose', style: 'width:100%;height:auto;max-width:320px;margin:0 auto;display:block;overflow:visible' });
  box.append(svg);
  // the readout: a head line, a two-row table (band / % of the time) and a note,
  // all one line each, in a box of fixed height
  const one = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
  const readout = h('div', '', undefined, 'margin-top:8px;padding:5px 8px;height:76px;box-sizing:border-box;overflow:hidden;background:#17151d;border:1px solid var(--bg-3);border-radius:5px;font-size:11px;line-height:15px');
  const rHead = h('div', '', '', `${one};color:var(--text)`);
  const rTable = h('div', '', undefined, 'display:grid;grid-template-columns:auto repeat(5,1fr);column-gap:6px;font-variant-numeric:tabular-nums');
  const rNote = h('div', '', '', `${one};color:var(--muted)`);
  const rLabels = [], rValues = [];
  rTable.append(h('span', '', 'km/h', 'color:var(--muted)'));
  BANDS.forEach((b, k) => {
    const lab = h('span', '', undefined, `${one};color:var(--muted);display:flex;align-items:center;gap:4px`);
    lab.append(h('i', '', undefined, `flex:none;width:8px;height:8px;border-radius:2px;background:${colour(k)}`), h('span', '', ''));
    rLabels.push(lab);
    rTable.append(lab);
  });
  rTable.append(h('span', '', 'time', 'color:var(--muted)'));
  BANDS.forEach(() => {
    const v = h('b', '', '', one);
    rValues.push(v);
    rTable.append(v);
  });
  readout.append(rHead, rTable, rNote);
  fig.append(legend, box, readout);
  const caption = h('div', 'note', '', 'margin-top:6px');
  const nowLine = h('div', 'note', '', 'margin-top:4px');
  const source = h('div', 'note', '', 'margin-top:6px;font-size:10.5px');
  root.append(place, msg, retry, fig, caption, nowLine, source);

  let rose = null;
  let current = null;
  const marker = s('g', { 'pointer-events': 'none' });

  // what is lit now: { i, k, hit, seg }; sector -1 = nothing, the readout shows all directions
  let lit = { i: -1, k: -1 };
  function point(i = -1, k = -1, hit = null, seg = null) {
    if (lit.i === i && lit.k === k) return;
    lit.hit?.setAttribute('fill', 'transparent');
    lit.seg?.setAttribute('stroke', SURFACE);
    lit = { i, k, hit, seg };
    hit?.setAttribute('fill', LIT);
    seg?.setAttribute('stroke', '#fff');
    if (!rose) return;
    const d = describeWedge(rose, i, k);
    rHead.textContent = d.head;
    d.cells.forEach((c, n) => {
      rLabels[n].lastChild.textContent = c.label;
      rValues[n].textContent = c.value;
      rLabels[n].style.opacity = rValues[n].style.opacity = c.on ? '' : '0.4';
    });
    rNote.textContent = d.note;
  }
  // a touch pointer "leaves" as the finger lifts: keep what was tapped on show
  box.addEventListener('pointerleave', (e) => e.pointerType !== 'touch' && point());

  function draw() {
    svg.replaceChildren();
    lit = { i: NaN, k: NaN }; // forget the old elements; point() below refills the readout
    point();
    if (!rose) return;
    const max = Math.max(1, ...rose.sectorPct);
    const t = charts.ticks(0, max, 3).filter((v) => v > 0);
    while (t[t.length - 1] < max) t.push(t[t.length - 1] + (t[1] - t[0] || t[0]));
    const top = t[t.length - 1];
    const rad = (p) => R0 + ((R - R0) * p) / top;

    // grid: rings with % labels, 16 spokes
    const grid = s('g', { 'pointer-events': 'none' });
    for (const v of t) grid.append(s('circle', { cx: C, cy: C, r: rad(v), fill: 'none', class: 'chart-grid' }));
    grid.append(s('circle', { cx: C, cy: C, r: R0, fill: 'none', class: 'chart-grid' }));
    for (let i = 0; i < SECTORS; i++) {
      const [x0, y0] = polar(C, C, R0, i * 22.5 + HALF), [x1, y1] = polar(C, C, R, i * 22.5 + HALF);
      grid.append(s('line', { x1: x0, y1: y0, x2: x1, y2: y1, class: 'chart-grid' }));
    }
    svg.append(grid);

    // one see-through hit area per sector (bigger than its bars), then the stacked bars
    for (let i = 0; i < SECTORS; i++) {
      const a0 = i * 22.5 - HALF, a1 = i * 22.5 + HALF;
      const hit = s('path', { d: wedgePath(C, C, R0, R + 6, a0, a1), fill: 'transparent', style: 'cursor:pointer' });
      const onHit = () => point(i, -1, hit);
      hit.addEventListener('pointerenter', onHit);
      hit.addEventListener('pointerdown', onHit);
      hit.addEventListener('click', () => onPick?.(i, -1));
      svg.append(hit);
      let acc = 0;
      for (let k = 0; k < BANDS.length; k++) {
        const p = rose.pct[i][k];
        if (!(p > 0)) continue;
        const r0 = rad(acc), r1 = rad(acc + p);
        acc += p;
        const seg = s('path', {
          d: wedgePath(C, C, r0, r1, a0 + PAD, a1 - PAD),
          fill: colour(k),
          stroke: SURFACE,
          'stroke-width': 1,
          'stroke-linejoin': 'round',
          style: 'cursor:pointer',
        });
        const onSeg = () => point(i, k, hit, seg);
        seg.addEventListener('pointerenter', onSeg);
        seg.addEventListener('pointerdown', onSeg);
        seg.addEventListener('click', (e) => {
          e.stopPropagation();
          onPick?.(i, k);
        });
        svg.append(seg);
      }
    }

    // labels on top: % on the rings (along the ESE-SE gap, away from Liverpool's usual winds), compass points
    for (const v of t) {
      const [x, y] = polar(C, C, rad(v), 123.75);
      const lab = s('text', { x: x + 2, y: y + 3, class: 'chart-axis', 'pointer-events': 'none', 'paint-order': 'stroke', stroke: SURFACE, 'stroke-width': 3 });
      lab.textContent = `${v}%`;
      svg.append(lab);
    }
    for (let i = 0; i < SECTORS; i += 2) {
      const [x, y] = polar(C, C, R + 24, i * 22.5); // clear of the wind-now arrowhead
      const lab = s('text', { x, y: y + 4, 'text-anchor': 'middle', class: 'chart-axis', 'pointer-events': 'none', style: i % 4 ? '' : 'fill:var(--text);font-weight:600;font-size:11px' });
      lab.textContent = SECTOR_NAMES[i];
      svg.append(lab);
    }
    svg.append(marker);
    drawMarker();
  }

  function drawMarker() {
    marker.replaceChildren();
    if (!current || !rose) return;
    const a = current.from;
    const [x0, y0] = polar(C, C, R0, a), [x1, y1] = polar(C, C, R + 2, a);
    marker.append(s('line', { x1: x0, y1: y0, x2: x1, y2: y1, stroke: MARK, 'stroke-width': 1.5, 'stroke-dasharray': '4 3' }));
    // an arrowhead just outside the rose, pointing in the way the wind blows
    const [tx, ty] = polar(C, C, R + 1, a), [bx1, by1] = polar(C, C, R + 11, a - 4.5), [bx2, by2] = polar(C, C, R + 11, a + 4.5);
    marker.append(s('path', { d: `M${tx} ${ty}L${bx1} ${by1}L${bx2} ${by2}Z`, fill: MARK, stroke: SURFACE, 'stroke-width': 1 }));
  }

  function state(mode, text) {
    msg.textContent = text || '';
    msg.style.display = mode === 'ready' ? 'none' : '';
    retry.style.display = mode === 'error' ? '' : 'none';
    for (const n of [fig, caption, nowLine, source]) n.style.display = mode === 'ready' ? '' : 'none';
    point();
  }

  return {
    root,
    setPlace(text) {
      place.textContent = text;
    },
    loading(text = 'Fetching five years of hourly wind for this spot…') {
      state('loading', text);
    },
    error(text) {
      state('error', text);
    },
    show(r, meta) {
      rose = r;
      state('ready');
      const p = prevailing(r);
      caption.textContent =
        `How often the wind blew from each direction at 10 m, ${meta.period}, ${r.hours.toLocaleString('en-GB')} hours. ` +
        `Most often from the ${p.name} (${pctText(p.pct)}); average ${Math.round(r.meanKmh)} km/h; calm (under ${CALM_KMH} km/h) ${pctText(r.calmPct)}. ` +
        'Click a wedge to show that wind on the map.';
      source.textContent = meta.source;
      svg.setAttribute('aria-label', `Wind rose: most often from the ${p.name}, ${pctText(p.pct)} of the time`);
      draw();
    },
    setCurrent(cur) {
      current = cur;
      nowLine.replaceChildren();
      if (cur) {
        nowLine.append(h('b', '', '▼ ', `color:${MARK}`), `Wind now: from the ${SECTOR_NAMES[Math.round((((cur.from % 360) + 360) % 360) / 22.5) % 16]} (${Math.round(cur.from)}°) at ${Math.round(cur.speed)} km/h, ${cur.label}.`);
      }
      drawMarker();
    },
  };
}
