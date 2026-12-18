// The census feature's windows: neighbourhood profile, compare, relationships,
// find areas and the ranked table. Each one only does work while it is open.
//
// `app` comes from js/features/census.js: { model, layer, settings, fly(areas),
// setIndicator(id), setMatches(set | null), needMap(), pick(hint),
// profileByClick(), pricePeriod, CREDIT }.

import { INDICATORS, TOPICS, byId, COVID_TRAVEL, COVID_WORK } from './indicators.js';
import { areasCsv, format, summary, toCsv, upperQuarter } from './model.js';
import { AGE_BANDS } from './stats.js';

const DECILES = [
  ['dec', 'Overall (IMD)'],
  ['incD', 'Income'],
  ['empD', 'Employment'],
  ['eduD', 'Education and skills'],
  ['heaD', 'Health and disability'],
  ['criD', 'Crime'],
  ['bhsD', 'Barriers to housing and services'],
  ['envD', 'Living environment'],
  ['idcD', 'Children, income deprivation'],
  ['idoD', 'Older people, income deprivation'],
];

const TABS = [
  ['overview', 'Overview'],
  ['homes', 'Homes'],
  ['work', 'Travel and work'],
  ['health', 'Health'],
  ['identity', 'Background'],
  ['imd', 'Deprivation'],
  ['all', 'All figures'],
];

export function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿', text], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

export function createPanels(ctx, app) {
  const { ui, charts } = ctx;
  const { el } = ui;
  const { model } = app;
  const { refs, all } = model;
  const { COLORS } = charts;
  const label = (i) => i.short || i.label;
  const button = (text, onclick, attrs = {}) => el('button', { class: 'btn small', text, onclick, ...attrs });
  const row = (...kids) => el('div', { class: 'census-row' }, ...kids);
  const note = (text) => el('p', { class: 'census-note', text });
  const credit = () => note(app.CREDIT);
  const options = (pairs) => pairs.map(([value, text]) => el('option', { value, text }));
  const dropdown = (pairs, value, onChange, name) => {
    const s = el('select', { 'aria-label': name, onchange: () => onChange(s.value) }, options(pairs));
    s.value = value;
    return s;
  };
  /** A dropdown of every indicator, grouped by topic. */
  const indicatorSelect = (value, onChange, name) => {
    const s = el('select', { 'aria-label': name, onchange: () => onChange(s.value) }, TOPICS.map((t) => el('optgroup', { label: t.label }, options(INDICATORS.filter((i) => i.topic === t.id).map((i) => [i.id, i.label])))));
    s.value = value;
    return s;
  };

  /**
   * Bars with one number per column: items [{ label, title, values: [here, ...comparisons] }].
   * The bar is the first value and the white mark the second.
   */
  function bars(title, items, cols, { max, onPick } = {}) {
    const root = el('div', { class: 'census-bars', style: `--cols:${cols.length}` });
    root.append(el('div', { class: 'census-bars-head' }, el('strong', { text: title }), cols.map((c) => el('span', { text: c, title: c }))));
    const chart = charts.bars({
      max: max ?? Math.max(1e-9, ...items.flatMap((i) => i.values.filter(Number.isFinite))),
      onPick,
      items: items.map((i) => ({ ...i, value: i.values[0], compare: i.values[1], compareLabel: `${cols[1]}: ${pct(i.values[1])}` })),
      format: pct,
    });
    // charts.bars prints one number; add the others beside it
    chart.querySelectorAll('.chart-bar-head').forEach((head, k) => head.append(...items[k].values.slice(1).map((v) => el('span', { class: 'census-ref', text: pct(v) }))));
    root.append(chart);
    return root;
  }
  const pct = (v) => (Number.isFinite(v) ? `${v < 10 ? v.toFixed(1) : Math.round(v)}%` : '–');

  /** What to compare a record with. An area: its district, then both together. */
  const comparisons = (rec) => (rec.lad ? [refs[rec.lad], all] : [all, refs.Liverpool, refs.Wirral]);
  const refName = (r) => (r === all ? 'Both' : r.name);

  function tableBars(title, rec, table, { hideZero = false, sort = false } = {}) {
    const others = comparisons(rec);
    const cols = [rec, ...others].map((r) => model.breakdown(r, table));
    let items = cols[0].map((c, k) => ({ label: c.label, title: c.official, values: cols.map((x) => x[k].value) }));
    if (hideZero) items = items.filter((i) => i.values.some((v) => v >= 0.5));
    if (sort) items.sort((a, b) => b.values[0] - a.values[0]);
    return bars(title, items, ['Here', ...others.map(refName)]);
  }
  function indicatorBars(title, rec, ids) {
    const others = comparisons(rec);
    const items = ids.map(byId.get, byId).map((i) => ({ id: i.id, label: label(i), title: `${i.label}. Click to map it`, values: [rec, ...others].map((r) => model.value(i, r)) }));
    return bars(title, items, ['Here', ...others.map(refName)], { max: 100, onPick: (it) => app.setIndicator(it.id) });
  }

  // =====================================================================
  // Profile
  // =====================================================================
  let profile = null; // { rec, tab, win }

  function ageChart(rec) {
    const ref = comparisons(rec)[0];
    const series = [[rec, 'Here'], [ref, ref.name]].map(([r, name], k) => ({
      name,
      area: k === 0,
      dash: k === 1,
      color: k ? '#c9c7d6' : COLORS[0],
      values: model.breakdown(r, 'TS007A').map((c, i) => [AGE_BANDS[i][0], c.value]),
    }));
    return charts.line({
      title: 'Age: share of residents in each five-year band',
      height: 140,
      series,
      x: { format: (v) => (v >= 85 ? 'Aged 85 and over' : `Aged ${v} to ${v + 4}`), ticks: [0, 20, 40, 60, 80], tickFormat: String },
      y: { unit: '%', zero: true, format: (v) => `${v.toFixed(1)}%` },
    });
  }

  const tabs = {
    overview(rec) {
      const current = byId.get(app.settings.get('census.indicator'));
      const whole = (v) => Math.round(v).toLocaleString('en-GB');
      const out = [
        el('p', { class: 'census-summary', text: summary(model, rec, comparisons(rec)[0]) }),
        charts.stats([
          { label: 'Residents', value: whole(model.residents(rec)) },
          { label: 'Households', value: whole(model.households(rec)) },
          { label: 'Median age (est.)', value: String(rec.medianAge) },
          { label: 'People per km²', value: whole(rec.density) },
        ]),
      ];
      const v = model.value(current, rec);
      if (rec.code && Number.isFinite(v)) {
        const list = model.rank(current);
        out.push(note(`On the map: ${current.label}, ${format(current, v)}. ${list.filter((r) => r.value > v).length} of the ${list.length} areas have a higher figure and ${list.filter((r) => r.value < v).length} a lower one.`));
      }
      out.push(ageChart(rec), indicatorBars('At a glance', rec, ['owned', 'noCar', 'onePerson', 'employed', 'students', 'degree', 'noQuals', 'goodHealth']));
      if (rec.price) {
        const price = byId.get('price');
        out.push(note(`Median price paid for a home: ${format(price, rec.price)}, from ${rec.sales} sales, ${app.pricePeriod} (${rec.lad}: ${format(price, refs[rec.lad].price)}). Source: HM Land Registry, not the census.`));
      }
      out.push(credit());
      return out;
    },
    homes: (rec) => [
      tableBars('Tenure', rec, 'TS054', { hideZero: true }),
      tableBars('Type of home', rec, 'TS044', { hideZero: true }),
      tableBars('Household size', rec, 'TS017', { hideZero: true }),
      tableBars('Who lives together', rec, 'TS003'),
      tableBars('Bedroom occupancy rating', rec, 'TS052'),
      note('+1 means one bedroom more than the household needs by the official standard, -1 one fewer.'),
      tableBars('Central heating', rec, 'TS046', { hideZero: true, sort: true }),
    ],
    work: (rec) => [
      tableBars('Cars and vans', rec, 'TS045'),
      tableBars('Travel to work', rec, 'TS061', { hideZero: true, sort: true }),
      note(COVID_TRAVEL),
      tableBars('Work, aged 16 and over', rec, 'TS066'),
      tableBars('Hours worked', rec, 'TS059'),
      tableBars('Occupation', rec, 'TS063'),
      note(COVID_WORK),
      tableBars('Highest qualification', rec, 'TS067'),
    ],
    health: (rec) => [
      tableBars('General health (self-reported)', rec, 'TS037'),
      tableBars('Disability (Equality Act)', rec, 'TS038'),
      tableBars('Unpaid care, aged 5 and over', rec, 'TS039'),
      note('These shares are not adjusted for age. An area with more older residents will usually have more people with health conditions, so look at the age chart too.'),
    ],
    identity: (rec) => [
      tableBars('Ethnic group', rec, 'TS021'),
      tableBars('Country of birth', rec, 'TS004', { hideZero: true }),
      tableBars('Main language', rec, 'TS029'),
      tableBars('Religion', rec, 'TS030'),
      note('These are the census’s own categories, and people chose their own answers. The religion question was voluntary. Language is for people aged 3 and over. ONS changes very small counts slightly to protect privacy.'),
    ],
    imd(rec) {
      if (rec.estimate) return [note('Deciles are only published for single areas, so a drawn shape has none. The scores under “All figures” are averages weighted by population.')];
      if (!rec.imd) return [note('No deprivation figures for this area.')];
      return [
        note('Index of Multiple Deprivation 2019. Decile 1 means the area is in the most deprived 10% of areas in England, decile 10 in the least deprived 10%. It describes areas, not the people in them.'),
        charts.bars({ title: 'Decile, 1 to 10', max: 10, format: String, items: DECILES.map(([k, text]) => ({ label: text, value: rec.imd[k] })) }),
        rec.imd.from ? note(`Approximate: the index uses 2011 areas and this one was redrawn for 2021, so its figures come from ${rec.imd.from}.`) : null,
      ];
    },
    all(rec) {
      const cols = [rec, ...comparisons(rec), refs.England];
      const signed = (i) => i.unit === '%' || i.unit === '£';
      const cell = (i, r) => (Number.isFinite(model.value(i, r)) ? format(i, model.value(i, r), { unit: signed(i) }) : '–');
      const tables = TOPICS.map((t) => {
        const rows = INDICATORS.filter((i) => i.topic === t.id).map((i) => [signed(i) || i.unit === 'score' ? label(i) : `${label(i)} (${i.unit})`, ...cols.map((r) => cell(i, r))]);
        return el('div', { class: 'census-figures' }, charts.table([t.label, 'Here', ...cols.slice(1).map(refName)], rows, { max: 2000 }));
      });
      return [...tables, note('“Both” is Liverpool and Wirral together. Deprivation figures for anything bigger than one area are averages weighted by population.'), credit()];
    },
  };

  function drawProfile() {
    const { rec, tab, win } = profile;
    win.setTitle(rec.title);
    const actions = rec.code
      ? [button('Fly there', () => app.fly([rec])), button('Add to compare', () => openCompare(rec)), button('Pick another', app.profileByClick)]
      : [button('Fly there', () => app.fly(rec.parts.map((p) => p.rec)))];
    win.body.replaceChildren(
      el('div', { class: 'census-where', text: rec.code ? `${rec.name} · ${rec.code}` : `Estimate from ${rec.parts.length} areas · ${rec.area.toFixed(2)} km²` }),
      row(...actions, button('CSV', () => exportProfile(rec), { title: 'Download every figure' })),
      ...(rec.estimate ? [note('Areas partly inside the shape count by the share of their land that is inside, as if people were spread evenly. Treat these figures as estimates.')] : []),
      el('div', { class: 'census-tabs', role: 'tablist' }, TABS.map(([id, text]) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(id === tab), text, onclick: () => ((profile.tab = id), drawProfile(), (win.body.scrollTop = 0)) }))),
      ...tabs[tab](rec).filter(Boolean),
    );
  }
  function exportProfile(rec) {
    const cols = [rec, ...comparisons(rec), refs.England];
    const rows = INDICATORS.map((i) => [i.label, i.unit, i.source, ...cols.map((r) => {
      const v = model.value(i, r);
      return Number.isFinite(v) ? +v.toFixed(Math.max(2, i.dp)) : null;
    })]);
    download(`census-${(rec.code || 'selection').toLowerCase()}.csv`, toCsv(['Figure', 'Unit', 'Source', ...cols.map((r) => r.title)], rows));
  }
  /** ring: the shape that was drawn, for a selection. */
  function openProfile(rec, ring = null) {
    const win = ui.window('census-profile', {
      title: rec.title,
      width: 410,
      className: 'census-window',
      onClose: () => {
        profile = null;
        app.layer.outline('profile', null);
      },
    });
    profile = { rec, win, tab: profile?.tab || 'overview' };
    app.layer.outline('profile', ring ? [{ polys: [[ring]], color: '#0fe580' }] : [{ polys: rec.polys, color: '#ffffff', i: rec.i }]);
    drawProfile();
    win.body.scrollTop = 0;
    return win;
  }

  // =====================================================================
  // Compare
  // =====================================================================
  const compare = { areas: [], topic: 'households', win: null };
  const outlineCompare = () => app.layer.outline('compare', compare.win ? compare.areas.map((a, k) => ({ polys: a.polys, color: COLORS[k], i: a.i })) : null);

  function compareBars(i) {
    const { areas } = compare;
    const f = (v) => format(i, v);
    const v = areas.map((a) => model.value(i, a)), ref = model.value(i, all);
    const title = `${i.label} (both districts: ${f(ref)})`;
    // a bar can't show less than nothing, and some deprivation scores are negative
    if (v.some((x) => x < 0) || ref < 0) return el('div', { class: 'census-figures' }, charts.table([title, ''], areas.map((a, k) => [a.title, f(v[k])])));
    return charts.bars({
      title,
      format: f,
      max: Math.max(1e-9, ...[...v, ref].filter(Number.isFinite)),
      items: areas.map((a, k) => ({ label: a.title, value: v[k], color: COLORS[k], compare: ref, compareLabel: `Liverpool and Wirral: ${f(ref)}` })),
    });
  }
  function drawCompare() {
    const { areas, win } = compare;
    const body = [
      el('div', { class: 'census-chips' }, areas.map((a, k) => el('span', { class: 'census-chip' },
        el('i', { style: `background:${COLORS[k]}` }),
        el('button', { type: 'button', text: a.title, title: 'Open its profile', onclick: () => openProfile(a) }),
        el('button', { type: 'button', text: '✕', 'aria-label': `Remove ${a.title}`, onclick: () => ((compare.areas = areas.filter((x) => x !== a)), drawCompare()) }),
      ))),
      row(
        areas.length < 3 && button(areas.length ? 'Add an area' : 'Pick the first area', async () => {
          const a = await app.pick('Click an area to compare');
          if (a && compare.win) openCompare(a);
        }),
        areas.length > 0 && button('Fly to them', () => app.fly(areas)),
        areas.length > 0 && button('CSV', () => download('census-compare.csv', areasCsv(model, areas, INDICATORS))),
      ),
    ];
    if (!areas.length) body.push(note('Choose two or three areas to see their figures side by side.'));
    else {
      const topic = dropdown(TOPICS.map((t) => [t.id, t.label]), compare.topic, (id) => ((compare.topic = id), drawCompare()), 'Topic');
      body.push(el('label', { class: 'select' }, el('span', { class: 'label', text: 'Topic' }), topic), note('The white mark is Liverpool and Wirral together.'));
      const list = INDICATORS.filter((i) => i.topic === compare.topic);
      for (const n of new Set(list.map((i) => i.note).filter(Boolean))) body.push(note(n));
      body.push(...list.map(compareBars), credit());
    }
    win.body.replaceChildren(...body);
    outlineCompare();
  }
  function openCompare(area) {
    compare.win = ui.window('census-compare', {
      title: 'Compare areas',
      width: 360,
      position: 'right',
      className: 'census-window',
      onClose: () => {
        compare.win = null;
        outlineCompare();
      },
    });
    if (area && !compare.areas.includes(area)) compare.areas = [...compare.areas, area].slice(-3);
    drawCompare();
    return compare.win;
  }

  // =====================================================================
  // Relationships
  // =====================================================================
  const explore = { x: 'noCar', y: 'imd_inc', win: null, chart: null, hover: null };
  function strength(r) {
    const a = Math.abs(r);
    if (a < 0.1) return 'almost no straight-line relationship';
    return `a ${a < 0.3 ? 'weak' : a < 0.5 ? 'moderate' : a < 0.8 ? 'strong' : 'very strong'} ${r > 0 ? 'positive' : 'negative'} relationship`;
  }
  function drawExplore() {
    const ix = byId.get(explore.x), iy = byId.get(explore.y);
    const points = model.areas
      .map((a) => ({ x: model.value(ix, a), y: model.value(iy, a), label: a.title, data: a, color: COLORS[a.lad === 'Liverpool' ? 0 : 1] }))
      .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    const { r } = charts.regression(points);
    const axis = (i) => ({ label: `${label(i)}${i.unit === 'score' ? '' : ` (${i.unit})`}`, name: label(i), format: (v) => format(i, v) });
    explore.chart = charts.scatter({
      points,
      height: 250,
      trend: true,
      x: axis(ix),
      y: axis(iy),
      label: `Scatter plot of ${iy.label} against ${ix.label}`,
      highlight: (p) => p.data === explore.hover,
      onHover: (p) => app.layer.highlight(p?.data ?? null),
      onPick: (p) => {
        app.fly([p.data]);
        openProfile(p.data);
      },
    });
    const axisRow = (text, which) => el('label', { class: 'select' }, el('span', { class: 'label', text }), indicatorSelect(explore[which], (id) => ((explore[which] = id), drawExplore()), text));
    const key = (name, k) => el('span', { class: 'chart-key' }, el('i', { style: `background:${COLORS[k]}` }), name);
    explore.win.body.replaceChildren(
      axisRow('Up', 'y'),
      axisRow('Across', 'x'),
      row(
        button('Swap', () => (([explore.x, explore.y] = [explore.y, explore.x]), drawExplore())),
        button('Map “up”', () => app.setIndicator(explore.y)),
        button('Map “across”', () => app.setIndicator(explore.x)),
        button('CSV', () => download('census-relationship.csv', areasCsv(model, points.map((p) => p.data), [ix, iy]))),
      ),
      el('div', { class: 'chart-legend' }, key('Liverpool areas', 0), key('Wirral areas', 1)),
      explore.chart,
      ix === iy ? note('Both axes show the same figure. Choose another one.') : el('p', {}, el('b', { text: `r = ${r.toFixed(2).replace('-', '−')}` }), `: ${strength(r)} across ${points.length} areas.`),
      note('Correlation isn’t causation. Both can follow from something else, and this compares areas, not people.'),
      note('Point at a dot to light up its area, or at the map to find its dot. Click a dot to go there.'),
      credit(),
    );
  }
  function openExplore(x, y) {
    if (byId.has(x)) explore.x = x;
    if (byId.has(y)) explore.y = y;
    app.needMap();
    explore.win = ui.window('census-explore', {
      title: 'Explore relationships',
      width: 440,
      position: 'right',
      className: 'census-window',
      onClose: () => {
        explore.win = explore.chart = explore.hover = null;
        app.layer.highlight(null);
      },
    });
    drawExplore();
    return explore.win;
  }

  // =====================================================================
  // Find areas
  // =====================================================================
  const find = { conditions: [{ id: 'noCar', op: 'over', value: 50 }, { id: 'age65', op: 'over', value: 20 }], win: null, out: null, hits: [] };
  const openRow = (r) => {
    app.fly([r.area]);
    openProfile(r.area);
  };
  function runFind() {
    const inds = [...new Set(find.conditions.map((c) => c.id))].map((id) => byId.get(id));
    find.hits = model.find(find.conditions).sort((a, b) => model.value(inds[0], b) - model.value(inds[0], a));
    app.setMatches(new Set(find.hits));
    const n = find.hits.length;
    const people = find.hits.reduce((a, h) => a + model.residents(h), 0);
    const rows = find.hits.map((a) => Object.assign([a.title, ...inds.map((i) => format(i, model.value(i, a)))], { area: a }));
    find.out.replaceChildren(
      el('p', {}, el('b', { text: `${n} of ${model.areas.length} areas match` }), n ? `, where about ${Math.round(people).toLocaleString('en-GB')} people live.` : '. Try other limits.'),
      ...(n
        ? [
            row(button('Fly to them', () => app.fly(find.hits)), button('CSV', () => download('census-areas.csv', areasCsv(model, find.hits, inds)))),
            el('div', { class: 'census-figures' }, charts.table(['Area', ...inds.map(label)], rows, { max: 300, onPick: openRow })),
          ]
        : []),
    );
  }
  function drawFind() {
    let timer = 0;
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => find.win && runFind(), 200);
    };
    const conditions = find.conditions.map((c, k) => {
      const { unit } = byId.get(c.id);
      const limit = el('input', { type: 'number', step: 'any', value: c.value, 'aria-label': 'Limit', oninput: () => ((c.value = limit.value === '' ? NaN : Number(limit.value)), later()) });
      const choose = (id) => {
        // a limit for one figure rarely suits another: start where a quarter of areas are above it
        const i = byId.get(id), q = upperQuarter(model, i);
        Object.assign(c, { id, value: i.kind === 'price' ? Math.round(q / 1000) * 1000 : +q.toFixed(i.unit === '%' ? 0 : i.dp) });
        drawFind();
      };
      return el('div', { class: 'census-condition' },
        el('div', { class: 'census-condition-top' },
          el('span', { text: k ? 'and' : 'where' }),
          indicatorSelect(c.id, choose, `Condition ${k + 1}`),
          find.conditions.length > 1 && el('button', { type: 'button', class: 'census-x', text: '✕', 'aria-label': 'Remove this condition', onclick: () => (find.conditions.splice(k, 1), drawFind()) }),
        ),
        el('div', { class: 'census-condition-limit' }, 'is', dropdown([['over', 'over'], ['under', 'under']], c.op, (op) => ((c.op = op), later()), 'Over or under'), limit, unit === 'score' ? '' : unit),
      );
    });
    find.out = el('div');
    find.win.body.replaceChildren(
      ...conditions,
      row(find.conditions.length < 3 && button('Add a condition', () => (find.conditions.push({ id: 'degree', op: 'over', value: 30 }), drawFind()))),
      find.out,
      note('Areas that match keep their colour on the map and the rest fade. Closing this window brings them back.'),
      credit(),
    );
    runFind();
  }
  function openFind(conditions) {
    if (conditions?.length) find.conditions = conditions.slice(0, 3).map((c) => ({ ...c }));
    app.needMap();
    find.win = ui.window('census-find', {
      title: 'Find areas',
      width: 400,
      position: 'right',
      className: 'census-window',
      onClose: () => {
        find.win = null;
        app.setMatches(null);
      },
    });
    drawFind();
    return find.win;
  }

  // =====================================================================
  // Ranked table of the figure on the map
  // =====================================================================
  const table = { asc: false, lad: '', win: null };
  function drawTable() {
    const ind = byId.get(app.settings.get('census.indicator'));
    const list = model.rank(ind, table);
    const rows = list.map((r) => Object.assign([r.rank, r.area.title, r.area.lad, format(ind, r.value)], { area: r.area }));
    const missing = model.areas.filter((a) => !table.lad || a.lad === table.lad).length - list.length;
    table.win.setTitle(ind.label);
    table.win.body.replaceChildren(
      ...(ind.of ? [note(`${ind.of}.`)] : []),
      row(
        dropdown([['desc', 'Highest first'], ['asc', 'Lowest first']], table.asc ? 'asc' : 'desc', (v) => ((table.asc = v === 'asc'), drawTable()), 'Order'),
        dropdown([['', 'Both districts'], ['Liverpool', 'Liverpool'], ['Wirral', 'Wirral']], table.lad, (v) => ((table.lad = v), drawTable()), 'District'),
        button('CSV', () => download(`census-${ind.id}.csv`, areasCsv(model, list.map((r) => r.area), [ind]))),
      ),
      el('div', { class: 'census-figures census-ranked' }, charts.table(['', 'Area', 'District', ind.unit === '%' ? 'Share' : ind.unit === 'score' ? 'Score' : 'Figure'], rows, { max: 300, onPick: openRow })),
      ...(missing ? [note(`${missing} areas have no figure and are left out.`)] : []),
      note('The order is by size only: high or low isn’t good or bad, and small gaps between areas may not mean much.'),
      credit(),
    );
  }
  function openTable() {
    table.win = ui.window('census-table', { title: 'Ranked table', width: 400, position: 'right', className: 'census-window', onClose: () => (table.win = null) });
    drawTable();
    return table.win;
  }

  return {
    openProfile,
    openCompare,
    openExplore,
    openFind,
    openTable,
    /** The area under the mouse on the map changed. */
    hovered(area) {
      if (!explore.chart || explore.hover === area) return;
      explore.hover = area;
      explore.chart.redraw();
    },
    indicatorChanged() {
      if (table.win) drawTable();
      if (profile?.tab === 'overview') drawProfile();
    },
    get profile() {
      return profile?.rec ?? null;
    },
    state: { compare, explore, find, table },
  };
}
