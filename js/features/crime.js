// Street-level crime from data.police.uk: pick a month and a category, see how
// many crimes were recorded at each map point in view, and a chart by category
// for the area in view. The police publish approximate locations only ("on or
// near" a street), never addresses; the section and every card say so.
//
//   crime/model.js   the grid of areas fetched, grouping and counting (tested)
//   citydata/        the drawing, panel and fetching pieces the city data features share
//
// Data: live from data.police.uk (keyless). The view is covered by a grid of
// about 2 km squares; each square and month is one request (up to about 300 KB,
// a few seconds) kept in memory for the visit. Requests start only when the
// camera has stopped, at most three at once, and are dropped if the view moves on.
//
// Cost: nothing while off. On: one point collection and labels (a few hundred
// to a few thousand points), redrawn when the camera stops; no work per frame.
//
// For scripts and tests: ctx.crime.refresh(), .state(), .month().

import { CATEGORIES, categoryName, tilesFor, polyParam, normalise, merge, groupByPlace, countByCategory, inBox, monthLabel, placeName } from './crime/model.js';
import { getJson, pool, lru } from './citydata/net.js';
import { heightFn, createPoints, pickedData, viewBox, onCameraIdle } from './citydata/map.js';
import { ensureCss, statusLine, link, note } from './citydata/panel.js';
import { markerSize } from './citydata/scale.js';

const ID = 'crime';
const API = 'https://data.police.uk/api';
const RADIUS = 2500; // m around the middle of the view
const MAX_TILES = 12;
const MAX_LABELS = 200;
const SERVICE = 'data.police.uk';
const CREDIT = 'Source: data.police.uk (Home Office and police forces). Open Government Licence v3.0.';
const APPROX =
  'Locations are approximate. The police place each crime at the nearest of a set of anonymous map points ' +
  '(the middle of a street, a park, a station) so that victims cannot be identified. A number on the map is ' +
  'every crime placed at that point, not at one address.';

export default {
  id: ID,
  title: 'Street crime',
  async init(ctx) {
    const { settings, ui, charts, events, commands, render } = ctx;
    const { el } = ui;
    ensureCss(ui);

    settings.define('crime.enabled', false);
    settings.define('crime.month', 'latest'); // 'latest' or 'YYYY-MM'
    settings.define('crime.category', 'all');

    const COLOR = charts.COLORS[1];

    const sec = ui.section(ID, 'Street crime', { icon: '🚨', order: 62, group: 'data' });
    sec.toggle('Show street crime', 'crime.enabled', { cost: 'low', hint: 'Crimes recorded by the police, at approximate locations, for the area in view' });
    const monthSelect = el('select', { 'aria-label': 'Month' }, el('option', { value: 'latest', text: 'Newest available' }));
    monthSelect.addEventListener('change', () => settings.set('crime.month', monthSelect.value));
    sec.body.append(el('div', { class: 'row' }, el('label', { class: 'select' }, el('span', { class: 'label', text: 'Month' }), monthSelect)));
    sec.select('Category', 'crime.category', [{ value: 'all', label: 'All crime' }, ...CATEGORIES.map((c) => ({ value: c.id, label: c.name }))]);
    const status = statusLine(ui, sec);
    const chartBox = el('div', { class: 'citydata-chart' });
    sec.body.append(el('div', { class: 'row' }, chartBox));
    sec.note(APPROX);
    sec.note(CREDIT);

    const tiles = lru(120); // 'YYYY-MM|x:y' -> crimes
    let months = null, monthsLoading = null, layer = null, heights = null, stopIdle = null, run = null, selected = null;
    let last = { box: null, crimes: [], inView: [], month: '' };

    function loadMonths() {
      monthsLoading ??= getJson(`${API}/crimes-street-dates`, { service: SERVICE, retries: 2 })
        .then((list) => {
          months = list.map((m) => m.date).filter((d) => /^\d{4}-\d\d$/.test(d)).sort().reverse();
          for (const m of months) monthSelect.append(el('option', { value: m, text: monthLabel(m) }));
          monthSelect.options[0].textContent = `Newest (${monthLabel(months[0])})`;
          monthSelect.value = settings.get('crime.month');
          if (monthSelect.value !== settings.get('crime.month')) monthSelect.value = 'latest';
          return months;
        })
        .catch((err) => {
          monthsLoading = null;
          throw err;
        });
      return monthsLoading;
    }
    const month = () => {
      const m = settings.get('crime.month');
      return m === 'latest' || !months?.includes(m) ? months?.[0] : m;
    };

    async function fetchTile(t, ym, signal) {
      const key = `${ym}|${t.key}`;
      if (tiles.has(key)) return tiles.get(key);
      const list = await getJson(`${API}/crimes-street/all-crime?poly=${polyParam(t)}&date=${ym}`, { signal, service: SERVICE, timeout: 60000, retries: 2 });
      const crimes = list.map(normalise);
      tiles.set(key, crimes);
      return crimes;
    }

    /** Load what the view needs (if anything is missing) and redraw. */
    async function refresh() {
      if (!settings.get('crime.enabled')) return;
      run?.abort();
      const me = (run = new AbortController());
      try {
        await loadMonths();
      } catch (err) {
        status.set(`Could not get the list of months. ${err.message || ''}`, { error: true });
        return;
      }
      heights ??= await heightFn(ctx);
      if (me.signal.aborted) return;
      const box = viewBox(ctx, RADIUS);
      if (!box) {
        status.set('Turn the camera towards the ground to see crime there.');
        return;
      }
      const ym = month();
      const need = tilesFor(box).slice(0, MAX_TILES);
      const missing = need.filter((t) => !tiles.has(`${ym}|${t.key}`)).length;
      let done = 0, failed = null;
      if (missing) status.set(`Loading ${monthLabel(ym)}: 0 of ${missing} areas…`);
      const lists = await pool(
        need,
        3,
        async (t) => {
          const cached = tiles.has(`${ym}|${t.key}`);
          try {
            const r = await fetchTile(t, ym, me.signal);
            if (!cached && !me.signal.aborted) status.set(`Loading ${monthLabel(ym)}: ${++done} of ${missing} areas…`);
            return r;
          } catch (err) {
            if (!me.signal.aborted) {
              failed = err;
              console.warn(`[crime] area ${t.key}, ${ym}:`, err.message, err.cause || '');
            }
            return [];
          }
        },
        me.signal,
      );
      if (me.signal.aborted || !settings.get('crime.enabled')) return;
      const crimes = merge(lists);
      const inView = crimes.filter((c) => inBox(box, c.lon, c.lat));
      last = { box, crimes, inView, month: ym, failed };
      draw();
    }

    function draw() {
      if (!layer || !heights || !last.month) return;
      const { crimes, inView, box, month: ym, failed } = last;
      const cat = settings.get('crime.category');
      const pick = (list) => (cat === 'all' ? list : list.filter((c) => c.cat === cat));
      const places = groupByPlace(pick(crimes));
      const max = places.length ? places[0].crimes.length : 1;
      layer.set(
        places.map((p, i) => ({
          lon: p.lon,
          lat: p.lat,
          h: heights(p.lon, p.lat, 'ground'),
          size: markerSize(p.crimes.length, max, { min: 6, top: 26 }),
          color: COLOR,
          label: p.crimes.length > 1 && i < MAX_LABELS ? String(p.crimes.length) : '',
          data: p,
        })),
      );
      selected = null;
      const shown = pick(inView).length;
      const what = cat === 'all' ? 'crimes' : `${categoryName(cat).toLowerCase()} crimes`;
      status.set(
        `${shown.toLocaleString('en-GB')} ${what} in view in ${monthLabel(ym)}.` +
          (box?.clipped ? ' Only about 2.5 km around the middle of the view is counted; zoom in to see elsewhere.' : '') +
          (failed ? ` Some areas did not load: ${failed.message}` : ''),
        { error: !!failed },
      );
      const counts = countByCategory(inView);
      chartBox.replaceChildren(
        counts.length
          ? charts.bars({
              title: `Crimes in view by category, ${monthLabel(ym)}`,
              items: counts.map((c) => ({ label: c.name, value: c.count, color: cat === 'all' || cat === c.id ? COLOR : '#6d6a7a', id: c.id })),
              onPick: (it) => settings.set('crime.category', settings.get('crime.category') === it.id ? 'all' : it.id),
            })
          : el('div', { class: 'note', text: `No crimes recorded in view in ${monthLabel(ym)}.` }),
      );
      ui.legend(ID, {
        title: 'Street crime',
        html: `<ul><li><span class="swatch" style="background:${COLOR}"></span><span>Crimes at a map point (approximate)</span></li></ul><div class="muted" style="font-size:11px;margin-top:3px">${ui.escape(monthLabel(ym))}. Bigger = more crimes</div>`,
      });
    }

    function card(p) {
      selected = p;
      layer?.select(p);
      const body = ui.showInfo({ title: `On or near ${placeName(p.street)}` });
      body.classList.add('citydata-card');
      const counts = countByCategory(p.crimes);
      body.append(
        charts.stats([{ label: monthLabel(last.month), value: String(p.crimes.length), note: p.crimes.length === 1 ? 'crime at this point' : 'crimes at this point' }]),
        charts.table(
          ['Category', 'Outcome'],
          [...p.crimes].sort((a, b) => categoryName(a.cat).localeCompare(categoryName(b.cat))).map((c) => [categoryName(c.cat), c.outcome || (c.cat === 'anti-social-behaviour' ? 'Not recorded for anti-social behaviour' : 'Not yet known')]),
          { max: 240 },
        ),
        counts.length > 1 ? charts.bars({ items: counts.map((c) => ({ label: c.name, value: c.count, color: COLOR })) }) : '',
        note(ui, APPROX),
        el('p', {}, link(ui, 'https://data.police.uk/about/#location-anonymisation', 'How the police anonymise locations')),
        note(ui, CREDIT),
      );
    }

    async function apply(on) {
      if (!on) {
        run?.abort();
        run = null;
        stopIdle?.();
        stopIdle = null;
        layer?.destroy();
        layer = null;
        selected = null;
        ui.removeLegend(ID);
        status.clear();
        chartBox.replaceChildren();
        render.request();
        return;
      }
      layer ??= createPoints(ctx, ID);
      stopIdle ??= onCameraIdle(ctx, refresh, 700);
      status.set('Loading…');
      await refresh();
    }

    events.on('pick', (picked) => {
      const p = pickedData(picked, ID);
      if (p) card(p);
      else if (selected) {
        selected = null;
        layer?.select(null);
      }
    });
    events.on('info:hidden', () => {
      if (!selected) return;
      selected = null;
      layer?.select(null);
    });

    settings.onChange('crime.enabled', apply);
    settings.onChange('crime.month', (v) => {
      monthSelect.value = v;
      refresh();
    });
    settings.onChange('crime.category', () => draw());

    commands.add({
      id: 'crime.show',
      title: 'Street crime',
      icon: '🚨',
      hint: 'Show or hide crimes recorded by the police for the area in view',
      keywords: 'crime police street burglary anti-social behaviour safety',
      run: () => {
        settings.set('crime.enabled', !settings.get('crime.enabled'));
        if (settings.get('crime.enabled')) sec.reveal();
      },
    });

    ctx.crime = {
      refresh,
      month,
      state: () => ({ month: last.month, inView: last.inView.length, loaded: last.crimes.length, points: layer?.count || 0, clipped: !!last.box?.clipped }),
      places: () => groupByPlace(last.crimes),
      open: (p) => card(p),
    };

    if (settings.get('crime.enabled')) apply(true);
  },
};
