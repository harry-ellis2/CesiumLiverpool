// Food hygiene ratings: every food business the Food Standards Agency lists in
// Liverpool and Wirral, coloured by its rating. Filter by rating and type,
// search by name, click for the scores behind the rating and the inspection date.
// "Awaiting inspection" and "exempt" are shown as themselves, never as low scores.
//
//   food/model.js   ratings, scores and their words, filtering and search (tested)
//   citydata/       the drawing, panel and card pieces the city data features share
//
// Data: live from the FSA ratings API (api.ratings.food.gov.uk, keyless; it
// needs the header x-api-version: 2). Two requests, one per council, about 5 MB
// together, made the first time the layer is switched on and kept for the visit.
//
// Cost: nothing while off. On: one point collection of about 5,000 points, no
// work per frame. Filtering rebuilds the points (a few milliseconds).
//
// For scripts and tests: ctx.food.load(), .places(), .search(text), .show(id).

import { RATINGS, ratingLabel, ratingT, filter, search, countByRating, normalise } from './food/model.js';
import { getJson, pool } from './citydata/net.js';
import { heightFn, createPoints, pickedData, flyTo } from './citydata/map.js';
import { ensureCss, statusLine, chips, searchBox, propsTable, link, note } from './citydata/panel.js';

const ID = 'food';
const API = 'https://api.ratings.food.gov.uk';
// The FSA's own ids for the councils (from /Authorities/basic, 2026-12-17).
const AUTHORITIES = [
  { id: 179, name: 'Liverpool' },
  { id: 190, name: 'Wirral' },
];
const CREDIT = 'Source: Food Standards Agency food hygiene rating scheme, via its open API. Open Government Licence v3.0.';
const ALL_RATINGS = RATINGS.join(',');

export default {
  id: ID,
  title: 'Food hygiene',
  async init(ctx) {
    const { settings, ui, charts, events, commands, render } = ctx;
    const { el } = ui;
    ensureCss(ui);

    settings.define('food.enabled', false);
    settings.define('food.ratings', ALL_RATINGS); // comma-separated rating keys shown
    settings.define('food.type', 'all');

    const COLOR = {
      awaiting: charts.COLORS[6],
      exempt: '#6d6a7a',
    };
    const colorOf = (key) => (ratingT(key) != null ? charts.diverging(ratingT(key)) : COLOR[key] || COLOR.awaiting);

    const sec = ui.section(ID, 'Food hygiene', { icon: '🍽️', order: 63, group: 'data' });
    sec.toggle('Show food hygiene ratings', 'food.enabled', { cost: 'low', hint: 'Restaurants, takeaways, pubs, shops and more, coloured by their FSA rating' });

    const shown = new Set(String(settings.get('food.ratings')).split(',').filter(Boolean));
    const chipItems = RATINGS.map((k) => ({ key: k, label: /^[0-5]$/.test(k) ? k : ratingLabel(k).short, color: colorOf(k), hint: ratingLabel(k).long }));
    const ratingChips = chips(ui, chipItems, shown, (on) => settings.set('food.ratings', RATINGS.filter((k) => on.has(k)).join(',')), 'Ratings to show');
    sec.body.append(el('div', { class: 'row' }, el('div', { class: 'subheading', text: 'Ratings' })), el('div', { class: 'row' }, ratingChips.node));

    const typeSelect = el('select', { 'aria-label': 'Type of business' }, el('option', { value: 'all', text: 'All types' }));
    typeSelect.addEventListener('change', () => settings.set('food.type', typeSelect.value));
    sec.body.append(el('div', { class: 'row' }, el('label', { class: 'select' }, el('span', { class: 'label', text: 'Type' }), typeSelect)));

    const finder = searchBox(ui, {
      placeholder: 'Search by name or postcode…',
      label: 'Search food businesses',
      find: (q) => (places ? search(places, q, 30) : []),
      show: (p) => ({ label: p.name, sub: `${ratingLabel(p.rating, p).short}${/^[0-5]$/.test(p.rating) ? ' out of 5' : ''} · ${p.postcode || p.authority}`, color: colorOf(p.rating) }),
      pick: (p) => {
        if (!settings.get('food.enabled')) settings.set('food.enabled', true);
        open(p, { fly: true });
      },
    });
    sec.body.append(el('div', { class: 'row' }, finder.node));
    const status = statusLine(ui, sec);
    sec.note('A rating is how well a business met the law on the day it was inspected. It says nothing about the food itself. Some businesses, such as home caterers, have no published location and are only in the search.');
    sec.note(CREDIT);

    let places = null, loading = null, layer = null, selected = null;

    function load() {
      loading ??= (async () => {
        status.set('Loading ratings from the Food Standards Agency…');
        const [lists, h] = await Promise.all([
          pool(
            AUTHORITIES,
            2,
            (a) =>
              getJson(`${API}/Establishments?localAuthorityId=${a.id}&pageSize=5000`, {
                headers: { 'x-api-version': '2', Accept: 'application/json' },
                timeout: 90000,
                retries: 2,
                service: 'The Food Standards Agency',
              }),
          ),
          heightFn(ctx),
        ]);
        const all = lists.flatMap((j) => (j?.establishments || []).map(normalise));
        for (const p of all) p.h = Number.isFinite(p.lon) ? h(p.lon, p.lat, 'ground') : NaN;
        places = all;
        const types = [...new Set(all.map((p) => p.type))].sort();
        for (const t of types) typeSelect.append(el('option', { value: t, text: t }));
        typeSelect.value = settings.get('food.type');
        if (typeSelect.value !== settings.get('food.type')) typeSelect.value = 'all';
        finder.refresh();
        return all;
      })().catch((err) => {
        loading = null;
        throw err;
      });
      return loading;
    }

    function draw() {
      if (!layer || !places) return;
      const type = settings.get('food.type');
      const list = filter(places, { ratings: shown, type });
      const mapped = list.filter((p) => Number.isFinite(p.lon));
      // Best first, so the worse ratings are drawn on top where points crowd.
      const rank = (p) => (/^[0-5]$/.test(p.rating) ? +p.rating : 6);
      mapped.sort((a, b) => rank(b) - rank(a));
      layer.set(mapped.map((p) => ({ lon: p.lon, lat: p.lat, h: p.h, size: /^[0-5]$/.test(p.rating) ? 8 : 6, color: colorOf(p.rating), data: p })));
      if (selected) layer.select(selected);
      const c = countByRating(list);
      const rated = RATINGS.slice(0, 6).reduce((s, k) => s + c[k], 0);
      const unplaced = list.length - mapped.length;
      const everyRating = RATINGS.every((k) => shown.has(k));
      status.set(
        `${mapped.length.toLocaleString('en-GB')} ${mapped.length === 1 ? 'place' : 'places'} on the map` +
          (unplaced ? ` (${unplaced.toLocaleString('en-GB')} more ${unplaced === 1 ? 'has' : 'have'} no location)` : '') +
          '.' +
          (everyRating && rated ? ` ${Math.round(((c[5] + c[4]) / rated) * 100)}% of those rated have 4 or 5.` : ''),
      );
      ui.legend(ID, {
        title: 'Food hygiene rating',
        items: RATINGS.map((k) => ({ color: colorOf(k), label: ratingLabel(k).long })),
      });
    }

    async function apply(on) {
      if (!on) {
        layer?.destroy();
        layer = null;
        selected = null;
        ui.removeLegend(ID);
        status.clear();
        render.request();
        return;
      }
      try {
        await load();
      } catch (err) {
        console.warn('[food]', err);
        status.set(err?.message || 'Could not load the ratings.', { error: true });
        return;
      }
      if (!settings.get('food.enabled')) return;
      layer ??= createPoints(ctx, ID);
      draw();
    }

    function open(p, { fly = false } = {}) {
      selected = p;
      layer?.select(p);
      const r = ratingLabel(p.rating, p);
      const body = ui.showInfo({ title: p.name });
      body.classList.add('citydata-card');
      body.append(
        el('div', { class: 'citydata-big' }, el('i', { style: `background:${colorOf(p.rating)}` }), /^[0-5]$/.test(p.rating) ? `Rated ${r.long}` : r.long),
      );
      if (p.pending) body.append(el('p', { class: 'muted', text: 'A new rating is pending: an appeal or a re-inspection the business asked for.' }));
      body.append(
        propsTable(ui, [
          ['Inspected', p.date || (p.rating === 'awaiting' ? 'Not yet' : 'Not recorded')],
          ['Type', p.type],
          ['Address', [p.address, p.postcode].filter(Boolean).join(', ')],
          ['Council', p.authority],
          ['Location', Number.isFinite(p.lon) ? '' : 'No location published'],
        ]),
      );
      if (p.scores.length) {
        body.append(el('div', { class: 'subheading', text: 'What the inspector found' }));
        body.append(charts.table(['Area', 'Points', 'Finding'], p.scores.map((s) => [s.label, `${s.points} of ${s.max}`, s.words]), { max: 200 }));
        body.append(note(ui, 'Penalty points: lower is better. 0 means no problems found.'));
      }
      if (p.rightToReply) body.append(el('p', {}, el('b', { text: 'The business replies: ' }), p.rightToReply));
      body.append(el('p', {}, link(ui, `https://ratings.food.gov.uk/business/${encodeURIComponent(p.id)}`, 'Official record (Food Standards Agency)')));
      body.append(note(ui, CREDIT));
      if (fly && Number.isFinite(p.lon)) flyTo(ctx, p.lon, p.lat, p.h, 350);
    }

    events.on('pick', (picked) => {
      const p = pickedData(picked, ID);
      if (p) open(p);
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

    settings.onChange('food.enabled', apply);
    settings.onChange('food.ratings', (v) => {
      shown.clear();
      for (const k of String(v).split(',')) if (k) shown.add(k);
      ratingChips.sync();
      draw();
    });
    settings.onChange('food.type', (v) => {
      typeSelect.value = v;
      draw();
    });

    commands.add({
      id: 'food.show',
      title: 'Food hygiene ratings',
      icon: '🍽️',
      hint: 'Show or hide food hygiene ratings (FSA)',
      keywords: 'food hygiene rating fsa restaurant takeaway cafe pub inspection',
      run: () => {
        settings.set('food.enabled', !settings.get('food.enabled'));
        if (settings.get('food.enabled')) sec.reveal();
      },
    });
    commands.add({
      id: 'food.search',
      title: 'Find a food business',
      icon: '🔎',
      hint: 'Search food hygiene ratings by name',
      keywords: 'food hygiene rating search restaurant takeaway',
      run: () => {
        sec.reveal();
        if (!settings.get('food.enabled')) settings.set('food.enabled', true);
        finder.input.focus();
      },
    });

    ctx.food = {
      load,
      places: () => places || [],
      search: (q) => (places ? search(places, q) : []),
      async show(id) {
        await load();
        const p = places.find((x) => x.id === +id);
        if (!p) return false;
        open(p, { fly: true });
        return true;
      },
      get shown() {
        return layer?.count || 0;
      },
    };

    if (settings.get('food.enabled')) apply(true);
  },
};
