// Tides and rivers: the Environment Agency's tide, river level and rain gauges
// around Liverpool, with the newest reading and a chart of the last two days
// for each, flood warnings and alerts in force, and the tide now (the
// Liverpool gauge, plus a model forecast of the next high and low water).
//
//   tides/model.js   reading the EA and Open-Meteo answers, high and low water,
//                    rain totals, UK clock times (tested)
//   citydata/        fetching with timeouts and retries, map points, panel pieces
//
// Data: data/tides.json (tools/build-tides.mjs) lists the gauges; the readings
// come live from the EA flood-monitoring API (one request for every gauge's
// newest reading, one per gauge for its history when its card opens), flood
// warnings from the same API, and the forecast from Open-Meteo's marine API.
// Every reading is shown with its time; the forecast is labelled as one.
//
// Cost: nothing while off (no requests, no timers, no primitives). On: nine
// points, four requests every 10 minutes (none while the tab is hidden), no
// work per frame.
//
// Heights: the tide gauge reports metres above Chart Datum, the datum tide
// tables use; ODN = Chart Datum - 4.93 m at Liverpool (as in flood.js), and
// "Show on the flood map" hands that level to the Flood scenarios section.
//
// For scripts and tests: ctx.tides.refresh(), .state, .stations(), .open(id).

import { fetchJson } from '../core/geo.js';
import {
  KINDS, SEVERITY, parseReadings, latestByMeasure, trend, turningPoints, hourlyTotals, totalSince, riverState, parseFloods, parseMarine,
  clock, ago, until, asWritten, hourTicks, cdToOdn, isLate, lagMs,
} from './tides/model.js';
import { getJson, lru } from './citydata/net.js';
import { heightFn, createPoints, pickedData, flyTo } from './citydata/map.js';
import { ensureCss, statusLine, propsTable, link, note } from './citydata/panel.js';

const ID = 'tides';
const EA = 'https://environment.data.gov.uk/flood-monitoring';
const MARINE = 'https://marine-api.open-meteo.com/v1/marine?latitude=53.45&longitude=-3.05&minutely_15=sea_level_height_msl&past_days=1&forecast_days=2&timezone=GMT&timeformat=unixtime';
const FLOODS = `${EA}/id/floods?lat=53.40&long=-3.00&dist=25`;
const REFRESH_MS = 10 * 60e3;
const HISTORY_MS = 48 * 3600e3;
const H = 3600e3;
const CREDIT_EA = 'Gauges and warnings: Environment Agency real-time flood-monitoring data. Open Government Licence v3.0.';
const CREDIT_OM = 'Tide forecast: Open-Meteo marine model (CC BY 4.0), not an official tide table.';

const CSS = `
.tides-block { display: flex; flex-direction: column; gap: 4px; width: 100%; }
.tides-block .chart { margin: 4px 0; }
.tides-warn { display: grid; grid-template-columns: auto 1fr; gap: 0 7px; align-items: center; padding: 5px 7px; margin-bottom: 4px; border: 0; border-left: 3px solid; border-radius: 5px; background: var(--bg-2); color: inherit; font: inherit; text-align: left; cursor: pointer; width: 100%; }
.tides-warn:hover, .tides-warn:focus-visible { background: var(--bg-3); }
.tides-warn b { font-size: 12px; }
.tides-warn small { grid-column: 1 / 3; color: var(--muted); font-size: 11px; }
.tides-msg { white-space: pre-line; font-size: 12.5px; line-height: 1.45; margin: 6px 0; }
.tides-state { font-weight: 600; }
`;

const nameOf = (s) => (s.kind === 'rain' && /^rainfall station$/i.test(s.name) ? `Rain gauge ${s.id}` : s.name);
const value = (s, v) => (!Number.isFinite(v) ? '–' : s.kind === 'rain' ? `${+v.toFixed(1)} mm` : `${v.toFixed(2)} m`);
const STATE_WORDS = { low: 'below its usual range', normal: 'within its usual range', high: 'above its usual range' };
const TREND_WORDS = { rising: 'rising', falling: 'falling', steady: 'steady' };
const isoSince = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const odn = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)} m ODN`;

export default {
  id: ID,
  title: 'Tides and rivers',
  async init(ctx) {
    const { settings, ui, charts, events, commands, render } = ctx;
    const { el } = ui;
    ensureCss(ui);
    document.head.append(el('style', { 'data-feature': ID, text: CSS }));

    settings.define('tides.enabled', false);

    const COLOR = { tide: charts.COLORS[0], river: charts.COLORS[2], rain: charts.COLORS[6] };

    // ---- section ----
    const sec = ui.section(ID, 'Tides and rivers', { icon: '🌊', order: 43, group: 'environment' });
    sec.toggle('Show gauges and flood warnings', 'tides.enabled', { cost: 'low', hint: 'Live tide, river and rain gauges and flood warnings (Environment Agency)' });
    const status = statusLine(ui, sec);
    const tideBox = el('div', { class: 'tides-block' });
    const warnBox = el('div', { class: 'tides-block' });
    const gaugeBox = el('div', { class: 'tides-block' });
    const blocks = [tideBox, warnBox, gaugeBox].map((b) => el('div', { class: 'row', style: 'display:none' }, b));
    sec.body.append(...blocks);
    sec.note('Readings arrive every 15 minutes, usually 15 to 60 minutes after they are taken; each shows its time (UK time). Not for flood-risk decisions: check gov.uk for warnings.');
    sec.note(`${CREDIT_EA} ${CREDIT_OM}`);

    // ---- state ----
    const state = { stations: [], latest: new Map(), floods: null, floodsAt: 0, tide: null, marine: null, checked: 0, error: '', pending: new Set() };
    const history = lru(24); // measure -> { at, series }
    let loading = null, layer = null, selected = null, ctrl = null, cardCtrl = null, timer = 0, marineAt = 0;

    function load() {
      loading ??= (async () => {
        const [d, h] = await Promise.all([fetchJson('data/tides.json'), heightFn(ctx)]);
        for (const s of d.stations) s.h = h(s.lon, s.lat, 'ground');
        state.stations = d.stations;
        return d;
      })().catch((err) => {
        loading = null;
        throw err;
      });
      return loading;
    }

    const opts = (service, signal) => ({ signal, service, timeout: 30000, retries: 1 });

    async function getHistory(s, signal) {
      const hit = history.get(s.measure);
      if (hit && Date.now() - hit.at < REFRESH_MS) return hit.series;
      const since = isoSince(Date.now() - (s.kind === 'tide' ? 30 * H : HISTORY_MS));
      const j = await getJson(`${EA}/id/measures/${encodeURIComponent(s.measure)}/readings?since=${since}&_sorted&_limit=2000`, opts('The Environment Agency', signal));
      const series = parseReadings(j.items);
      history.set(s.measure, { at: Date.now(), series });
      return series;
    }

    /** Fetch everything the panel shows. Each part fails on its own. */
    async function refresh() {
      if (!settings.get('tides.enabled')) return;
      ctrl?.abort();
      const c = (ctrl = new AbortController());
      const signal = c.signal;
      status.set('Fetching the latest readings…');
      try {
        await load();
      } catch (err) {
        console.error('[tides]', err);
        status.set('Could not load the list of gauges.', { error: true });
        return;
      }
      const tideStation = state.stations.find((s) => s.kind === 'tide');
      const refs = state.stations.map((s) => `stationReference=${encodeURIComponent(s.id)}`).join('&');
      // Draw the gauges straight away, then fill in each part as it arrives:
      // the EA can take half a minute for one request and answer the next in one second.
      const errors = [];
      state.pending = new Set();
      const part = (what, p, use) => {
        state.pending.add(what);
        return p.then(
          (v) => {
            if (signal.aborted) return;
            use(v);
            state.pending.delete(what);
            draw();
          },
          (err) => {
            if (signal.aborted) return;
            console.warn(`[tides] ${what}:`, err.message);
            errors.push(err.message);
            state.pending.delete(what);
            draw();
          },
        );
      };
      const marineDue = !state.marine || Date.now() - marineAt > H;
      const jobs = [
        part('latest', getJson(`${EA}/data/readings?latest&${refs}`, opts('The Environment Agency', signal)), (j) => (state.latest = latestByMeasure(j.items))),
        part('floods', getJson(FLOODS, opts('The Environment Agency', signal)), (j) => {
          state.floods = parseFloods(j.items);
          state.floodsAt = Date.now(); // the warnings show their own time: the rest may still be loading
        }),
        tideStation && part('tide', getHistory(tideStation, signal), (series) => (state.tide = series)),
        marineDue &&
          part('forecast', getJson(MARINE, opts('Open-Meteo', signal)), (j) => {
            state.marine = parseMarine(j);
            state.marineAt = { lat: j.latitude, lon: j.longitude };
            marineAt = Date.now();
          }),
      ];
      draw();
      await Promise.all(jobs);
      if (signal.aborted || !settings.get('tides.enabled')) return;
      state.checked = Date.now();
      state.error = errors[0] || '';
      draw();
    }

    // ---- drawing ----
    function draw() {
      if (!settings.get('tides.enabled')) return;
      const now = Date.now();
      layer ??= createPoints(ctx, ID);
      layer.set(
        state.stations.map((s) => {
          const r = state.latest.get(s.measure);
          return { lon: s.lon, lat: s.lat, h: s.h, size: 11, color: COLOR[s.kind], data: s, label: r ? value(s, r.v) : undefined };
        }),
      );
      if (selected) layer.select(selected);
      ui.legend(ID, { title: 'Gauges', items: ['tide', 'river', 'rain'].map((k) => ({ color: COLOR[k], label: KINDS[k].label })) });
      blocks.forEach((b) => (b.style.display = ''));
      drawTide(now);
      drawWarnings(now);
      drawGauges(now);
      status.set(
        state.pending.size
          ? 'Fetching the latest readings…'
          : state.error
            ? `Some data could not be fetched: ${state.error}`
            : `Checked at ${clock(state.checked, now)}. Updates every 10 minutes while this is on.`,
        { error: !state.pending.size && !!state.error },
      );
      render.request();
    }

    /** The tide now: newest gauge reading, last turns, and the model's next ones (shifted by the lag seen at the gauge). */
    function tideNow(now = Date.now()) {
      const s = state.tide || [];
      const last = s[s.length - 1];
      const gaugeTurns = turningPoints(s);
      const modelTurns = turningPoints(state.marine || []);
      const lag = lagMs(gaugeTurns, modelTurns);
      const shift = lag ?? 0;
      const next = modelTurns.filter((p) => p.t + shift > now).slice(0, 2);
      return { last, trend: trend(s), gaugeTurns, lag, next: next.map((p) => ({ ...p, t: p.t + shift })) };
    }

    function drawTide(now) {
      tideBox.replaceChildren(el('div', { class: 'subheading', text: 'Tide now, Liverpool (Gladstone Dock)' }));
      const t = tideNow(now);
      const figures = [];
      if (t.last) {
        figures.push({
          label: `Gauge at ${clock(t.last[0], now)}`,
          value: `${t.last[1].toFixed(2)} m`,
          note: `${t.trend ? `${TREND_WORDS[t.trend]}, ` : ''}≈ ${odn(cdToOdn(t.last[1]))}`,
        });
      }
      for (const p of t.next)
        figures.push({ label: `Next ${p.type} water (forecast)`, value: clock(p.t, now), note: until(p.t, now) });
      if (!figures.length) {
        tideBox.append(note(ui, state.pending.has('tide') || state.pending.has('forecast') ? 'Loading…' : 'No tide readings or forecast at the moment.'));
        return;
      }
      tideBox.append(charts.stats(figures));
      if (t.last && isLate(t.last[0], now, 900)) tideBox.append(note(ui, `The gauge has sent nothing since ${clock(t.last[0], now)} (${ago(t.last[0], now)}).`));
      const past = t.gaugeTurns.slice(-2).map((p) => `${p.type} water ${p.v.toFixed(2)} m at ${clock(p.t, now)}`);
      if (past.length) tideBox.append(note(ui, `Last ${past.join(', ')} (gauge).`));

      if (state.tide?.length) {
        const from = state.tide[0][0];
        tideBox.append(
          charts.line({
            title: 'Gauge, last 30 hours (m above Chart Datum)',
            series: [{ name: 'Gauge', values: state.tide.map(([ms, v]) => [(ms - now) / H, v]), color: COLOR.tide }],
            x: { ticks: hourTicks(from, now, now, 6).map((q) => q.x), tickFormat: (x) => clock(now + x * H, now).slice(0, 5), format: (x) => clock(now + x * H, now) },
            y: { unit: 'm' },
            height: 120,
          }),
        );
      }
      if (state.marine?.length) {
        const shift = t.lag ?? 0;
        const vals = state.marine.map(([ms, v]) => [ms + shift, v]).filter(([ms]) => ms >= now - H && ms <= now + 24 * H);
        if (vals.length > 1) {
          tideBox.append(
            charts.line({
              title: 'Forecast, next 24 hours (model, m from mean sea level)',
              series: [{ name: 'Forecast', values: vals.map(([ms, v]) => [(ms - now) / H, v]), color: COLOR.tide, dash: true }],
              x: { ticks: hourTicks(now - H, now + 24 * H, now, 6).map((q) => q.x), tickFormat: (x) => clock(now + x * H, now).slice(0, 5), format: (x) => clock(now + x * H, now) },
              y: { unit: 'm' },
              markers: [{ x: 0, label: 'now' }],
              height: 120,
            }),
          );
        }
        const where = state.marineAt ? ` for ${state.marineAt.lat.toFixed(2)}° N, ${Math.abs(state.marineAt.lon).toFixed(2)}° W in Liverpool Bay` : '';
        tideBox.append(
          note(
            ui,
            `The forecast is the Open-Meteo marine model${where}, not a tide table, and leaves out surges from the weather. ` +
              (t.lag != null
                ? `Its times are moved ${Math.round(t.lag / 60e3)} min later: that is how far its high and low waters came before the gauge's in the last day.`
                : 'Its times are the model’s own; at Gladstone Dock the tide usually turns about half an hour later.'),
          ),
        );
      }
      if (t.last && settings.get('flood.level') !== undefined) {
        tideBox.append(
          el('button', {
            class: 'btn small',
            text: `Show ${odn(cdToOdn(t.last[1]))} on the flood map`,
            title: 'Set the Flood scenarios level to the latest tide reading',
            onclick: () => {
              settings.set('flood.level', Math.round(cdToOdn(t.last[1]) * 10) / 10);
              settings.set('flood.enabled', true);
              ui.toast(`Flood scenarios: level set to the tide at ${clock(t.last[0])}, ${odn(cdToOdn(t.last[1]))}.`);
            },
          }),
        );
      }
    }

    function drawWarnings(now) {
      warnBox.replaceChildren(el('div', { class: 'subheading', text: 'Flood warnings within 25 km' }));
      if (!state.floods) {
        warnBox.append(note(ui, state.pending.has('floods') ? 'Loading…' : 'Flood warnings could not be fetched.'));
        return;
      }
      const live = state.floods.filter((f) => f.level <= 3);
      if (!live.length) warnBox.append(note(ui, state.floodsAt ? `No flood warnings or alerts in force (checked ${clock(state.floodsAt, now)}).` : 'No flood warnings or alerts in force.'));
      for (const f of state.floods) {
        const sev = SEVERITY[f.level];
        warnBox.append(
          el(
            'button',
            { type: 'button', class: 'tides-warn', style: `border-left-color:${charts.STATUS[sev.status]}`, onclick: () => warningCard(f) },
            el('b', { text: sev.short }),
            el('span', { text: f.area }),
            el('small', { text: `${f.severity}. Updated ${asWritten(f.changed || f.raised)}` }),
          ),
        );
      }
    }

    function drawGauges(now) {
      gaugeBox.replaceChildren(el('div', { class: 'subheading', text: 'Gauges' }));
      const list = el('div', { class: 'citydata-results' });
      for (const s of state.stations) {
        const r = state.latest.get(s.measure);
        const st = s.kind === 'river' && r ? riverState(r.v, s.typical) : null;
        const sub = r
          ? `${value(s, r.v)}${s.kind === 'rain' ? ' in 15 min' : ''} at ${clock(r.t, now)}${st && st !== 'normal' ? `, ${STATE_WORDS[st]}` : ''}`
          : state.pending.has('latest') ? 'Loading…' : 'No recent reading';
        list.append(
          el(
            'button',
            { type: 'button', onclick: () => open(s.id, true) },
            el('i', { style: `background:${COLOR[s.kind]}` }),
            el('span', { text: `${nameOf(s)}${s.river ? ` (${s.river})` : ''}` }),
            el('small', { text: sub }),
          ),
        );
      }
      gaugeBox.append(list);
    }

    // ---- cards ----
    let cardToken = 0;
    async function card(s) {
      selected = s;
      layer?.select(s);
      const token = ++cardToken;
      cardCtrl?.abort();
      const cc = (cardCtrl = new AbortController());
      const now = Date.now();
      const body = ui.showInfo({ title: `${nameOf(s)}${s.river ? `, ${s.river}` : ''}` });
      body.classList.add('citydata-card');
      const r = state.latest.get(s.measure);
      const figures = [];
      if (r) figures.push({ label: s.kind === 'rain' ? `Rain in the 15 min to ${clock(r.t, now)}` : `Level at ${clock(r.t, now)}`, value: value(s, r.v), note: ago(r.t, now) });
      else figures.push({ label: 'Latest reading', value: '–', note: 'none in the last update' });
      if (s.typical) figures.push({ label: 'Usual range', value: `${s.typical[0].toFixed(2)}–${s.typical[1].toFixed(2)} m`, note: 'set by the EA for this gauge' });
      body.append(charts.stats(figures));
      const st = r && s.kind === 'river' ? riverState(r.v, s.typical) : null;
      if (st) body.append(el('p', {}, 'The river is ', el('span', { class: 'tides-state', text: STATE_WORDS[st] }), '.'));
      if (r && isLate(r.t, now, s.period)) body.append(note(ui, `No reading since ${clock(r.t, now)}: the gauge may be offline.`));
      const chartBox = el('div', { class: 'citydata-chart' }, note(ui, 'Loading the last two days (the Environment Agency can take up to half a minute)…'));
      body.append(chartBox);
      body.append(
        propsTable(ui, [
          ['Kind', KINDS[s.kind].label],
          ['River', s.river],
          ['Town', s.town],
          ['Highest on record', s.max ? `${s.max.v.toFixed(2)} m (${s.max.t})` : ''],
          ['Measured', s.kind === 'tide' ? 'Metres above Chart Datum, 15-minute mean' : s.kind === 'rain' ? 'Millimetres per 15 minutes (tipping bucket)' : 'Metres above the gauge’s own zero (stage)'],
          ['Station', s.id],
        ]),
      );
      if (s.kind === 'river') body.append(note(ui, 'River levels are measured from the gauge’s own zero, so they can’t be compared between gauges or with sea level.'));
      if (s.kind === 'tide') body.append(note(ui, `Chart Datum is about 4.93 m below Ordnance Datum Newlyn here, so ${r ? `${r.v.toFixed(2)} m is about ${odn(cdToOdn(r.v))}` : 'subtract 4.93 m for ODN'}.`));
      const links = el('p', {});
      if (s.rloi) links.append(link(ui, `https://check-for-flooding.service.gov.uk/station/${encodeURIComponent(s.rloi)}`, 'Check for flooding (gov.uk)'), ' · ');
      links.append(link(ui, `${EA}/id/stations/${encodeURIComponent(s.id)}.html`, 'EA station record'));
      body.append(links, note(ui, CREDIT_EA));

      let series;
      try {
        series = await getHistory(s, cc.signal);
      } catch (err) {
        if (token === cardToken && !cc.signal.aborted) chartBox.replaceChildren(note(ui, `Could not fetch the history: ${err.message}`));
        return;
      }
      if (token !== cardToken) return; // another card opened meanwhile
      chartBox.replaceChildren();
      if (!series.length) return void chartBox.append(note(ui, 'No readings in the last two days.'));
      const from = series[0][0], to = now;
      const ticks = hourTicks(from, to, now, 12);
      const x = { ticks: ticks.map((q) => q.x), tickFormat: (v) => clock(now + v * H, now).replace(' yesterday', ''), format: (v) => clock(now + v * H, now) };
      if (s.kind === 'rain') {
        const hours = hourlyTotals(series, 24);
        const total = totalSince(series, now - 24 * H);
        chartBox.append(
          charts.stats([{ label: 'Rain in the last 24 hours', value: total == null ? '–' : `${total} mm`, note: `to ${clock(series[series.length - 1][0], now)}` }]),
          charts.columns({
            title: 'Rain each hour (mm, by UK clock hour)',
            items: hours.map((b) => ({ label: clock(b.start, now).slice(0, 2), value: b.total ?? 0, title: `${clock(b.start, now)} to ${clock(b.start + H, now)}: ${b.total == null ? 'no readings' : `${b.total} mm`}` })),
            unit: 'mm',
            color: COLOR.rain,
            height: 110,
          }),
        );
      } else {
        chartBox.append(
          charts.line({
            title: s.kind === 'tide' ? 'Last 30 hours (m above Chart Datum)' : 'Last 48 hours (m)',
            series: [{ name: 'Level', values: series.map(([ms, v]) => [(ms - now) / H, v]), color: COLOR[s.kind] }],
            x,
            y: { unit: 'm' },
            bands: s.typical ? [{ from: s.typical[0], to: s.typical[1], label: 'Usual range' }] : [],
            height: 140,
          }),
        );
        if (s.typical) chartBox.append(note(ui, 'The shaded band is the usual range.'));
      }
    }

    function warningCard(f) {
      const sev = SEVERITY[f.level];
      const body = ui.showInfo({ title: f.severity });
      body.classList.add('citydata-card');
      body.append(
        el('div', { class: 'citydata-big' }, el('i', { style: `background:${charts.STATUS[sev.status]}` }), el('span', { text: f.area })),
        note(ui, sev.meaning),
        propsTable(ui, [
          ['River or sea', f.river],
          ['County', f.county],
          ['Tidal', f.tidal ? 'Yes' : 'No'],
          ['Raised', asWritten(f.raised)],
          ['Message updated', asWritten(f.changed)],
        ]),
      );
      if (f.message) body.append(el('div', { class: 'tides-msg', text: f.message }));
      body.append(
        el('p', {}, link(ui, `https://check-for-flooding.service.gov.uk/target-area/${encodeURIComponent(f.id)}`, 'Full warning on gov.uk')),
        note(ui, `Times as published by the Environment Agency. ${CREDIT_EA}`),
      );
    }

    async function open(id, fly = false) {
      await load();
      const s = state.stations.find((q) => q.id === String(id));
      if (!s) return false;
      card(s);
      if (fly) flyTo(ctx, s.lon, s.lat, s.h, 900);
      return true;
    }

    // ---- on / off ----
    function apply(on) {
      clearInterval(timer);
      timer = 0;
      if (!on) {
        ctrl?.abort();
        cardCtrl?.abort();
        ctrl = cardCtrl = null;
        layer?.destroy();
        layer = null;
        selected = null;
        ui.removeLegend(ID);
        blocks.forEach((b) => (b.style.display = 'none'));
        status.clear();
        render.request();
        return;
      }
      timer = setInterval(() => {
        if (!document.hidden) refresh();
      }, REFRESH_MS);
      refresh();
    }

    events.on('pick', (picked) => {
      const s = pickedData(picked, ID);
      if (s) card(s);
      else if (selected) {
        selected = null;
        layer?.select(null);
      }
    });
    events.on('info:hidden', () => {
      if (!selected) return;
      selected = null;
      cardToken++;
      layer?.select(null);
    });
    // Back from a hidden tab with stale readings: fetch now rather than wait for the timer.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && settings.get('tides.enabled') && Date.now() - state.checked > REFRESH_MS) refresh();
    });

    settings.onChange('tides.enabled', apply);

    commands.add({
      id: 'tides.show',
      title: 'Tides, rivers and flood warnings',
      icon: '🌊',
      hint: 'Show or hide live tide, river and rain gauges and flood warnings',
      keywords: 'tide high water low water river level rain gauge flood warning alert environment agency',
      run: () => {
        settings.set('tides.enabled', !settings.get('tides.enabled'));
        if (settings.get('tides.enabled')) sec.reveal();
      },
    });

    ctx.tides = {
      refresh,
      open,
      tideNow,
      get state() {
        return state;
      },
      stations: () => state.stations,
      get shown() {
        return layer?.count || 0;
      },
    };

    if (settings.get('tides.enabled')) apply(true);
  },
};
