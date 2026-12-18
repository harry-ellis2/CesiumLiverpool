// Road traffic counts: the Department for Transport's count points in Liverpool
// and Wirral, sized by the traffic on an average day, with each point's history
// from 2000 split by vehicle type. These are road traffic counts, not pedestrian
// counts.
//
//   counts/model.js   reading the baked file, the series and sums (tested)
//   citydata/         the drawing, panel and card pieces the city data features share
//
// Data: data/counts.json, built by tools/build-counts.mjs from the DfT road
// traffic API (about 400 KB, fetched the first time the layer is switched on).
//
// Cost: nothing while off. On: one point collection of about 600 points, no
// work per frame.
//
// For scripts and tests: ctx.counts.load(), .points(), .show(id) (opens a card).

import { fetchJson } from '../core/geo.js';
import { ALL, ROAD_CATEGORY, rowFor, flow, series, methodSummary, isCounted, change } from './counts/model.js';
import { heightFn, createPoints, pickedData, flyTo } from './citydata/map.js';
import { markerSize } from './citydata/scale.js';
import { ensureCss, statusLine, propsTable, link, note } from './citydata/panel.js';

const ID = 'counts';
const CREDIT = 'Source: Department for Transport road traffic statistics. Open Government Licence v3.0.';

export default {
  id: ID,
  title: 'Traffic counts',
  async init(ctx) {
    const { settings, ui, charts, events, commands, render } = ctx;
    const { el } = ui;
    ensureCss(ui);

    settings.define('counts.enabled', false);
    settings.define('counts.year', 'latest'); // 'latest' (each point's newest year) or a year

    const MAJOR = charts.COLORS[1];
    const MINOR = charts.COLORS[3];

    const sec = ui.section(ID, 'Traffic counts', { icon: '🚦', order: 64, group: 'travel' });
    sec.toggle('Show count points', 'counts.enabled', { cost: 'low', hint: 'Road traffic count points, sized by vehicles per day' });
    const yearSelect = el('select', { 'aria-label': 'Year' }, el('option', { value: 'latest', text: 'Latest for each point' }));
    yearSelect.addEventListener('change', () => settings.set('counts.year', yearSelect.value === 'latest' ? 'latest' : +yearSelect.value));
    sec.body.append(el('div', { class: 'row' }, el('label', { class: 'select' }, el('span', { class: 'label', text: 'Year' }), yearSelect)));
    const status = statusLine(ui, sec);
    sec.note(
      'Road traffic, not people on foot: motor vehicles passing each point on an average day of the year, both directions together. ' +
        'Many years are DfT estimates rather than counts; each card says which. Click a point for its history.',
    );
    sec.note(CREDIT);

    let data = null, loading = null, layer = null, selected = null;

    function load() {
      loading ??= (async () => {
        const [d, h] = await Promise.all([fetchJson('data/counts.json'), heightFn(ctx)]);
        for (const p of d.points) p.h = h(p.lon, p.lat, 'ground');
        data = d;
        for (let y = d.last; y >= d.first; y--) yearSelect.append(el('option', { value: y, text: String(y) }));
        yearSelect.value = String(settings.get('counts.year'));
        return d;
      })().catch((err) => {
        loading = null;
        throw err;
      });
      return loading;
    }

    function draw() {
      if (!layer || !data) return;
      const year = settings.get('counts.year');
      const values = data.points.map((p) => flow(p, year));
      const max = Math.max(1, ...values.filter(Number.isFinite));
      const items = [];
      data.points.forEach((p, i) => {
        if (!Number.isFinite(values[i])) return;
        items.push({ lon: p.lon, lat: p.lat, h: p.h, size: markerSize(values[i], max, { min: 5, top: 24 }), color: p.major ? MAJOR : MINOR, data: p });
      });
      layer.set(items);
      if (selected) layer.select(selected);
      const missing = data.points.length - items.length;
      status.set(
        `${items.length} count points${year === 'latest' ? ', each at its newest year' : ` in ${year}`}.` +
          (missing ? ` ${missing} have no figure for that year.` : '') +
          ` Biggest: ${charts.num(max)} vehicles a day.`,
      );
      ui.legend(ID, {
        title: 'Traffic counts',
        html:
          `<ul><li><span class="swatch" style="background:${MAJOR}"></span><span>Motorway or A road</span></li>` +
          `<li><span class="swatch" style="background:${MINOR}"></span><span>B, C or unclassified road</span></li></ul>` +
          '<div class="muted" style="font-size:11px;margin-top:3px">Bigger = more vehicles a day</div>',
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
      status.set('Loading count points…');
      try {
        await load();
      } catch (err) {
        console.error('[counts]', err);
        status.set('Could not load the count points.', { error: true });
        return;
      }
      if (!settings.get('counts.enabled')) return; // switched off while loading
      layer ??= createPoints(ctx, ID);
      draw();
    }

    function card(p) {
      selected = p;
      layer?.select(p);
      const year = settings.get('counts.year');
      const latest = rowFor(p, 'latest');
      const chosen = year === 'latest' ? latest : rowFor(p, year);
      const m = methodSummary(p, data.methods);
      const counted = p.rows.filter((r) => isCounted(data.methods[r[1]])).map((r) => r[0]);
      const ch = change(p);
      const body = ui.showInfo({ title: `${p.road || 'Road'} count point` });
      body.classList.add('citydata-card');
      const figures = [];
      if (chosen) figures.push({ label: `Vehicles a day, ${chosen[0]}`, value: charts.num(chosen[2 + ALL]), note: isCounted(data.methods[chosen[1]]) ? 'counted' : 'estimate' });
      if (ch) figures.push({ label: `Change ${ch.from} to ${ch.to}`, value: `${ch.ratio >= 0 ? '+' : ''}${Math.round(ch.ratio * 100)}%`, note: 'all motor vehicles' });
      body.append(charts.stats(figures));
      body.append(
        propsTable(ui, [
          ['Road', `${p.road}${ROAD_CATEGORY[p.cat] ? ` (${ROAD_CATEGORY[p.cat]})` : ''}`],
          ['Between', p.from && p.to ? `${p.from} and ${p.to}` : p.from || p.to],
          ['Length of link', p.km != null ? `${p.km} km` : ''],
          ['Council', p.la],
          ['Years', `${p.rows[0][0]} to ${latest[0]}: ${m.counted} counted, ${m.estimated} estimated`],
          ['Count point', String(p.id)],
        ]),
      );
      const chart = el('div', { class: 'citydata-chart' });
      chart.append(
        charts.line({
          title: 'Vehicles on an average day, by type',
          series: series(p),
          x: { format: String, tickFormat: String },
          y: { zero: true },
          height: 170,
          markers: year !== 'latest' && chosen ? [{ x: chosen[0], label: String(chosen[0]) }] : [],
        }),
      );
      body.append(chart);
      body.append(
        note(
          ui,
          counted.length
            ? `Counted by people or automatic counters in ${counted.join(', ')}. Other years are DfT estimates made from earlier counts on the same stretch of road.`
            : 'Every year here is a DfT estimate; this point was not counted in these years.',
        ),
      );
      body.append(el('p', {}, link(ui, `https://roadtraffic.dft.gov.uk/count-points/${encodeURIComponent(p.id)}`, 'Official record (DfT)')));
      body.append(note(ui, CREDIT));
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

    settings.onChange('counts.enabled', apply);
    settings.onChange('counts.year', (v) => {
      yearSelect.value = String(v);
      draw();
    });

    commands.add({
      id: 'counts.show',
      title: 'Traffic count points',
      icon: '🚦',
      hint: 'Show or hide road traffic count points (DfT)',
      keywords: 'traffic counts aadf vehicles road dft flow',
      run: () => {
        settings.set('counts.enabled', !settings.get('counts.enabled'));
        if (settings.get('counts.enabled')) sec.reveal();
      },
    });

    ctx.counts = {
      load,
      points: () => data?.points || [],
      async show(id) {
        await load();
        const p = data.points.find((q) => q.id === +id);
        if (!p) return false;
        card(p);
        flyTo(ctx, p.lon, p.lat, p.h, 600);
        return true;
      },
      get shown() {
        return layer?.count || 0;
      },
    };

    if (settings.get('counts.enabled')) apply(true);
  },
};
