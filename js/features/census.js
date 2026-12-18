// Census 2021 maps and neighbourhood profiles for the 511 small areas (LSOAs) of
// Liverpool and Wirral.
//
//  - A choropleth of about 50 figures, draped over the city or raised into blocks
//    (js/features/census/layer.js: one primitive, recoloured in place).
//  - Windows: a profile of any area or drawn shape, a side-by-side comparison,
//    a scatter plot linked to the map, a search by conditions and a ranked table
//    (js/features/census/panels.js).
//
// Data: data/census.json, built by tools/build-census.mjs, plus the outlines and
// IMD scores in data/lsoa_imd.geojson (tools/build-lsoa.mjs). Both are fetched the
// first time something here is used. The maths is in census/model.js and stats.js.
//
// Cost: nothing while off. On: one translucent layer, no work per frame.

import { fetchJson } from '../core/geo.js';
import { INDICATORS, TOPICS, byId } from './census/indicators.js';
import { createModel, classLabels, format } from './census/model.js';
import { breaks, classify, circleRing } from './census/stats.js';
import { createLayer } from './census/layer.js';
import { createPanels } from './census/panels.js';

const NO_DATA = '#77747f';
// Dark to light = low to high, like the charts, but running through several hues
// (viridis): the charts' blues look like haze and water when laid over the city.
const RAMP = ['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725'];
const FADED = '#2a2833'; // areas that don't match the "find" conditions
const CREDIT =
  'Source: ONS Census 2021 via Nomis, Open Government Licence v3.0. Area names: House of Commons Library. ' +
  'House prices: contains HM Land Registry data © Crown copyright and database right. Deprivation: IMD 2019, MHCLG.';
const OUTSIDE = 'There is no census area there. The data covers Liverpool and Wirral.';

const CSS = `
.census-tip { position: fixed; z-index: 900; pointer-events: none; max-width: 240px; padding: 6px 9px; border-radius: 6px; background: rgba(37, 35, 45, 0.95); color: var(--text); font-size: 12px; line-height: 1.35; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4); }
.census-tip b { display: block; font-size: 14px; }
.census-tip span { color: var(--muted); }
.census-window select, .census-window input[type='number'] { background: var(--bg-3); color: inherit; border: 0; border-radius: 4px; padding: 4px 6px; font: inherit; font-size: 12px; min-width: 0; max-width: 100%; }
.census-window .select { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
.census-window .select .label { flex: none; width: 48px; }
.census-window .select select { flex: 1; }
.census-window p { margin: 8px 0; }
.census-window p.census-note { color: var(--muted); font-size: 11.5px; }
.census-window p.census-summary { font-size: 13px; }
/* leave room for the legend under windows on the right */
.census-window.window-right { max-height: max(340px, calc(100% - 275px)); }
.census-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 8px 0; }
.census-row .btn { width: auto; }
.census-where { color: var(--muted); font-size: 11.5px; }
.census-tabs { display: flex; flex-wrap: wrap; gap: 4px; margin: 10px 0; }
.census-tabs button { padding: 4px 8px; border: 0; border-radius: 12px; background: var(--bg-3); color: var(--text); font: inherit; font-size: 11.5px; cursor: pointer; }
.census-tabs button[aria-selected='true'] { background: var(--primary); }
.census-bars { margin: 14px 0; }
.census-bars-head, .census-bars .chart-bar-head { display: grid; grid-template-columns: minmax(0, 1fr) repeat(var(--cols), 54px); gap: 4px; align-items: baseline; }
.census-bars-head { padding-bottom: 3px; border-bottom: 1px solid var(--bg-3); font-size: 11px; }
.census-bars-head strong { font-size: 12px; }
.census-bars-head span { color: var(--muted); text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.census-bars .chart { margin: 6px 0; }
.census-bars .chart-bar-head b, .census-ref { text-align: right; font-variant-numeric: tabular-nums; }
.census-ref { color: var(--muted); }
.census-figures td:not(:first-child), .census-figures th:not(:first-child) { text-align: right; font-variant-numeric: tabular-nums; }
.census-figures td:not(:first-child) { white-space: nowrap; }
.census-ranked td:nth-child(2), .census-ranked th:nth-child(2), .census-ranked td:nth-child(3), .census-ranked th:nth-child(3) { text-align: left; white-space: normal; }
.census-chips { display: flex; flex-direction: column; align-items: flex-start; gap: 5px; }
.census-chip { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 3px 8px; border-radius: 12px; background: var(--bg-3); }
.census-chip i { flex: none; width: 10px; height: 10px; border-radius: 50%; }
.census-chip button, .census-x { padding: 0; border: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
.census-chip button:hover, .census-x:hover { color: var(--accent); }
.census-condition { margin: 6px 0; padding: 7px 8px; border-radius: 6px; background: var(--bg-2); }
.census-condition-top { display: flex; align-items: center; gap: 8px; }
.census-condition-top > span { flex: none; width: 36px; color: var(--muted); }
.census-condition-top select { flex: 1; }
.census-condition-limit { display: flex; align-items: center; gap: 6px; margin: 6px 0 0 44px; }
.census-condition-limit input { width: 84px; }
.census-legend-note { margin-top: 5px; color: var(--muted); font-size: 11px; }
`;

export default {
  id: 'census',
  title: 'Census & neighbourhoods',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, commands } = ctx;
    const { el } = ui;
    document.head.append(el('style', { 'data-feature': 'census', text: CSS }));

    settings.define('census.enabled', false);
    settings.define('census.indicator', 'noCar');
    settings.define('census.mode', 'draped'); // 'draped' | 'raised'
    settings.define('census.method', 'quantile'); // 'quantile' | 'equal' | 'natural'
    settings.define('census.classes', 5);
    settings.define('census.opacity', 0.7);
    settings.define('census.height', 350);
    settings.define('census.click', true);
    const indicator = () => byId.get(settings.get('census.indicator')) || byId.get('noCar');

    // ---- data, loaded on first use ----
    let model = null;
    let layer = null;
    let panels = null;
    let loading = null;
    let values = []; // the current figure for each area
    let cuts = []; // class breaks
    let top = 1;
    let floor = 0;
    let matches = null; // Set of areas meeting the "find" conditions, or null

    const app = {
      settings,
      CREDIT,
      pricePeriod: '',
      fly,
      pick,
      profileByClick,
      setIndicator: (id) => settings.set('census.indicator', id),
      setMatches(set) {
        matches = set;
        layer.update();
        drawLegend();
      },
      needMap: () => settings.set('census.enabled', true),
    };
    /** What tests and the browser console can use: app.census. */
    const api = (ctx.census = { load, fly, profileRing: withData(profileRing) });

    function load() {
      loading ??= Promise.all([fetchJson('data/census.json'), fetchJson('data/lsoa_imd.geojson')])
        .then(([census, geo]) => {
          model = app.model = createModel(census, geo.features);
          if (census.price) {
            const month = (m) => new Date(`${m}-15`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
            app.pricePeriod = `${month(census.price.from)} to ${month(census.price.to)}`;
          }
          classes();
          layer = app.layer = createLayer(ctx, model, { colorOf, levelOf, onHover, onClick: (a) => settings.get('census.click') && panels.openProfile(a) });
          panels = createPanels(ctx, app);
          Object.assign(api, { model, layer, panels });
        })
        .catch((err) => {
          loading = null; // try again next time
          console.error('[census]', err);
          ui.toast('The census data could not be loaded.', { kind: 'warn' });
          throw err;
        });
      return loading;
    }
    /** Wrap something that needs the data. A failure to load has already been reported. */
    function withData(fn) {
      return (...args) => load().then(() => fn(...args), () => {});
    }

    // ---- colours and heights ----
    function classes() {
      values = model.values(indicator());
      cuts = breaks(values, settings.get('census.method'), settings.get('census.classes'));
      const v = values.filter(Number.isFinite);
      top = Math.max(...v);
      floor = Math.min(0, ...v); // blocks start from zero, so twice the figure is twice the height
    }
    const classColor = (c) => {
      const t = (cuts.length > 2 ? c / (cuts.length - 2) : 0.5) * (RAMP.length - 1);
      const k = Math.min(RAMP.length - 2, Math.floor(t));
      const [a, b] = [RAMP[k], RAMP[k + 1]].map((h) => Cesium.Color.fromCssColorString(h));
      return Cesium.Color.lerp(a, b, t - k, new Cesium.Color()).toCssHexString();
    };
    function colorOf(i) {
      const alpha = settings.get('census.opacity');
      if (matches && !matches.has(model.areas[i])) return { css: FADED, alpha: Math.min(0.35, alpha) };
      const c = classify(values[i], cuts);
      return c < 0 ? { css: NO_DATA, alpha: alpha * 0.6 } : { css: classColor(c), alpha };
    }
    function levelOf(i) {
      if (!Number.isFinite(values[i]) || (matches && !matches.has(model.areas[i]))) return 4;
      return 4 + ((values[i] - floor) / (top - floor || 1)) * settings.get('census.height');
    }

    function drawLegend() {
      if (!settings.get('census.enabled') || !model) return ui.removeLegend('census');
      const ind = indicator();
      const items = classLabels(ind, cuts).map((label, c) => ({ color: classColor(c), label })).reverse(); // high at the top
      if (!values.every(Number.isFinite)) items.push({ color: NO_DATA, label: ind.kind === 'price' ? `Fewer than ${model.census.price.minSales} sales` : 'No data' });
      const unit = ind.unit === 'score' || ind.unit === '£' ? '' : ` (${ind.unit})`;
      ui.legend('census', { title: `${ind.label}${unit}`, items });
      const source = ind.kind === 'imd' ? ind.source : ind.kind === 'price' ? `Land Registry, ${app.pricePeriod}` : `Census 2021, ${ind.source}`;
      const shown = matches ? `. ${matches.size} matching areas in colour` : '';
      document.querySelector('[data-legend="census"]')?.append(el('div', { class: 'census-legend-note', text: source + shown }));
    }

    // ---- label beside the mouse ----
    const tip = el('div', { class: 'census-tip', hidden: true });
    document.getElementById('app-ui').append(tip);
    function onHover(area, win) {
      panels.hovered(area);
      tip.hidden = !area || !win;
      if (tip.hidden) return;
      const ind = indicator();
      tip.replaceChildren(area.title, el('b', { text: format(ind, values[area.i]) }), el('span', { text: ind.label }));
      const r = scene.canvas.getBoundingClientRect();
      const x = r.left + win.x;
      tip.style.left = `${x + 16 + tip.offsetWidth > innerWidth ? x - 12 - tip.offsetWidth : x + 16}px`;
      tip.style.top = `${Math.min(innerHeight - tip.offsetHeight - 8, r.top + win.y + 14)}px`;
    }

    // ---- camera ----
    function fly(areas) {
      if (!areas.length) return;
      const points = areas.flatMap((a) => {
        const h = (a.ground ?? 60) + (layer.raised ? levelOf(a.i) : 0);
        const [x0, y0, x1, y1] = a.bbox;
        return [Cesium.Cartesian3.fromDegrees(x0, y0, h), Cesium.Cartesian3.fromDegrees(x1, y1, h)];
      });
      const sphere = Cesium.BoundingSphere.fromPoints(points);
      viewer.camera.flyToBoundingSphere(sphere, {
        duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1.5,
        offset: new Cesium.HeadingPitchRange(viewer.camera.heading, Cesium.Math.toRadians(-50), Math.max(700, sphere.radius * 3)),
      });
    }

    // ---- choosing on the map ----
    async function pick(hint) {
      const pts = await ctx.sketch.draw('census', { type: 'point', hint });
      if (!pts) return null;
      const area = model.areaAt(pts[0].lon, pts[0].lat);
      if (!area) ui.toast(OUTSIDE, { kind: 'warn' });
      return area;
    }
    async function profileByClick() {
      const area = await pick('Click an area to see its profile');
      if (area) panels.openProfile(area);
    }
    /** Profile of everything inside a circle or polygon drawn on the map. */
    async function profileShape(type) {
      const pts = await ctx.sketch.draw('census', { type });
      if (!pts) return;
      if (type === 'polygon') return profileRing(pts.map((p) => [p.lon, p.lat]), 'Drawn area');
      const r = pts.radius;
      profileRing(circleRing(pts[0].lon, pts[0].lat, r), `Within ${r < 1000 ? `${Math.round(r)} m` : `${(r / 1000).toFixed(1)} km`}`);
    }
    function profileRing(ring, name) {
      const rec = model.aggregate(model.inside(ring), name);
      if (!(model.residents(rec) >= 1)) return ui.toast(OUTSIDE, { kind: 'warn' });
      panels.openProfile(rec, ring);
    }

    // ---- side panel ----
    const sec = ui.section('census', 'Census & neighbourhoods', { group: 'data', icon: '👥', order: 54 });
    sec.toggle('Census map', 'census.enabled', { cost: 'medium', hint: 'Colour 511 small areas of Liverpool and Wirral by a figure from Census 2021' });
    const topic = el('select', { onchange: () => app.setIndicator(INDICATORS.find((i) => i.topic === topic.value).id) }, TOPICS.map((t) => el('option', { value: t.id, text: t.label })));
    const figure = el('select', { onchange: () => app.setIndicator(figure.value) });
    const about = el('div', { class: 'note' });
    const addRow = (...kids) => sec.body.append(el('div', { class: 'row' }, ...kids));
    addRow(el('label', { class: 'select' }, el('span', { class: 'label', text: 'Topic' }), topic));
    addRow(el('label', { class: 'select' }, el('span', { class: 'label', text: 'Figure' }), figure));
    addRow(about);
    function syncSelects() {
      const ind = indicator();
      topic.value = ind.topic;
      figure.replaceChildren(...INDICATORS.filter((i) => i.topic === ind.topic).map((i) => el('option', { value: i.id, text: i.label })));
      figure.value = ind.id;
      about.textContent = [ind.of, ind.universe && `Share of ${ind.universe}`, ind.note].filter(Boolean).map((t) => t.replace(/\.?$/, '.')).join(' ');
    }
    sec.select('Show as', 'census.mode', [{ value: 'draped', label: 'Colours on the city' }, { value: 'raised', label: 'Raised blocks' }]);
    const height = sec.slider('Tallest block', 'census.height', { min: 50, max: 900, step: 25, unit: 'm' });
    sec.slider('Opacity', 'census.opacity', { min: 0.1, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%` });
    sec.select('Colour classes', 'census.method', [
      { value: 'quantile', label: 'Equal numbers of areas' },
      { value: 'equal', label: 'Equal steps' },
      { value: 'natural', label: 'Natural breaks' },
    ], { hint: 'Where one colour ends and the next begins. Equal numbers (quantiles) shows the most contrast, equal steps is the plainest, natural breaks groups similar areas.' });
    sec.slider('Number of classes', 'census.classes', { min: 3, max: 7, step: 1 });
    sec.toggle('Click an area for its profile', 'census.click', { hint: 'While the census map is on' });
    sec.heading('Neighbourhoods');
    sec.buttons([
      { label: 'Profile an area', onClick: withData(profileByClick), hint: 'Click an area to see who lives there and how it compares' },
      { label: 'Compare areas', onClick: withData(() => panels.openCompare(panels.profile?.code ? panels.profile : null)), hint: 'Two or three areas side by side' },
    ]);
    sec.buttons([
      { label: 'Profile a circle', onClick: withData(() => profileShape('circle')), hint: 'Add up everything inside a circle (an estimate)' },
      { label: 'Profile a shape', onClick: withData(() => profileShape('polygon')), hint: 'Add up everything inside a shape you draw (an estimate)' },
    ]);
    sec.heading('Explore');
    sec.buttons([
      { label: 'Find areas', onClick: withData(() => panels.openFind()), hint: 'Filter by up to three conditions' },
      { label: 'Relationships', onClick: withData(() => panels.openExplore()), hint: 'Plot one figure against another' },
      { label: 'Ranked table', onClick: withData(() => panels.openTable()), hint: 'Every area in order of the figure on the map' },
    ]);
    sec.note(`Areas are Lower layer Super Output Areas, most with 1,000 to 3,000 people, as counted on 21 March 2021. ${CREDIT}`);

    // ---- keep the map in step with the settings ----
    async function apply() {
      if (!settings.get('census.enabled')) {
        layer?.hide();
        return drawLegend();
      }
      try {
        await load();
      } catch {
        return settings.set('census.enabled', false);
      }
      if (!settings.get('census.enabled')) return; // switched off again while loading
      layer.show(settings.get('census.mode') === 'raised');
      drawLegend();
    }
    const syncHeight = () => (height.row.style.display = settings.get('census.mode') === 'raised' ? '' : 'none');
    function recolour() {
      if (!model) return;
      classes();
      layer.update();
      drawLegend();
    }
    settings.onChange('census.enabled', (on) => {
      if (on && settings.keys().includes('data.lsoa.enabled') && settings.get('data.lsoa.enabled')) {
        ui.toast('The deprivation map in City Data is on too. Turn one of them off to read the colours.', { timeout: 6000 });
      }
      apply();
    });
    settings.onChange('census.mode', () => {
      syncHeight();
      apply();
    });
    settings.onChange('census.indicator', () => {
      syncSelects();
      recolour();
      panels?.indicatorChanged();
    });
    settings.onChange('census.method', recolour);
    settings.onChange('census.classes', recolour);
    let frame = 0; // sliders send many values a second
    const soon = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        layer?.update();
      });
    };
    settings.onChange('census.opacity', soon);
    settings.onChange('census.height', soon);
    syncSelects();
    syncHeight();

    commands.add({
      id: 'census.map',
      title: 'Census map',
      icon: '👥',
      hint: 'Show or hide Census 2021 figures on the city',
      keywords: 'population demographics choropleth lsoa neighbourhood',
      run: () => settings.set('census.enabled', !settings.get('census.enabled')),
    });
    commands.add({ id: 'census.profile', title: 'Profile this area', icon: '👥', hint: 'Click a neighbourhood to see who lives there', keywords: 'census demographics neighbourhood age housing', run: withData(profileByClick) });
    commands.add({ id: 'census.find', title: 'Find areas', icon: '🔎', hint: 'Areas that meet up to three census conditions', keywords: 'census filter search neighbourhood', run: withData(() => panels.openFind()) });

    if (settings.get('census.enabled')) apply(); // not awaited: the other features needn't wait for it
  },
};
