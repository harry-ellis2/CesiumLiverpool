// Site analysis: elevation profile, line of sight, viewshed (both ways), sun
// hours over an area, the sun at one spot, and the skyline from a point. All of
// it is worked out on the 5 m city surface model (ctx.terrain).
//
//   analysis/core.js    the geometry (visibility, horizon, sunlight, profile)
//   analysis/sun.js     where the sun is, and UK clock times
//   analysis/raster.js  a grid of results -> a picture that lands on the right cells
//   analysis/worker.js  runs the above off the main thread; analysis/jobs.js talks to it
//   analysis/draw.js    everything drawn on the map
//   this file           the tools, their windows and the list of results
//
// Every run makes a result: a layer on the map, a row in the panel (show, open,
// opacity, remove) and a window with its figures, where its heights, radius or
// date can be changed and it is worked out again. Results last until removed or
// the page is closed.
//
// Cost: nothing until a tool is used; then the model is loaded and a worker
// started, which shuts down when idle. A result is a static draped picture, so
// nothing is redrawn per frame. Typical times: viewshed 0.2 s at 1.5 km, up to
// about 2 s at 3 km from a tower; sun hours 0.2 s at 500 m, 1 s at 1 km.
//
// For scripts and tests: ctx.analysis.profile / lineOfSight / viewshed /
// visibleFrom / sunHours / sunAt / skyline take { lon, lat, height? } points
// (height = the ellipsoid height clicked, if known) and resolve to a result.

import { fetchJson } from '../core/geo.js';
import { KIND } from '../core/terrain.js';
import { createJobs } from './analysis/jobs.js';
import { createDraw } from './analysis/draw.js';
import { resolvePoint, profile as measureProfile, litPeriods, gridNorth, compass, isSolid, CURV, CLASS } from './analysis/core.js';
import { londonToday, londonHour, londonOffset, sunTimes, clock, duration } from './analysis/sun.js';

const ID = 'analysis';
const MAX_VIEW = 3000; // m
const MAX_SUN = 1000;
const GOOD = '#0fe580';
const BAD = '#ff5a5f';

const CSS = `
.analysis-tools { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; width: 100%; }
.analysis-tools .btn { text-align: left; padding: 6px 8px; line-height: 1.25; }
.analysis-list { display: flex; flex-direction: column; gap: 6px; width: 100%; }
.analysis-item { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 2px 7px; padding: 5px 7px; border-radius: 6px; background: var(--bg-2); }
.analysis-item .analysis-name { padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.analysis-item .analysis-name:hover { color: var(--accent); }
.analysis-item .analysis-x { padding: 0 3px; border: 0; background: none; color: var(--muted); cursor: pointer; }
.analysis-item .analysis-x:hover { color: var(--danger); }
.analysis-item input[type='range'] { grid-column: 2 / 4; }
.analysis-item input[type='checkbox'] { accent-color: var(--primary); margin: 0; }
.analysis-controls { display: flex; flex-direction: column; gap: 7px; margin-bottom: 8px; }
.analysis-check { display: flex; align-items: center; gap: 7px; }
.analysis-check input { accent-color: var(--primary); margin: 0; }
.analysis-controls input[type='date'] { padding: 3px 6px; font: inherit; color: var(--text); background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px; color-scheme: dark; }
.analysis-progress { height: 6px; margin: 10px 0 6px; border-radius: 3px; background: var(--bg-3); overflow: hidden; }
.analysis-progress i { display: block; height: 100%; width: 0; background: var(--accent); }
.analysis-verdict { display: flex; align-items: baseline; gap: 8px; margin: 2px 0 6px; font-size: 14px; font-weight: 600; }
.analysis-verdict i { flex: none; width: 10px; height: 10px; border-radius: 50%; }
.analysis-out p { margin: 5px 0; }
.analysis-out .note { margin-top: 8px; }
.analysis-busy { opacity: 0.45; pointer-events: none; }
.analysis-ramp { height: 10px; border-radius: 3px; margin-top: 5px; }
.analysis-ramp-ticks { position: relative; height: 14px; font-size: 10.5px; color: var(--muted); }
.analysis-ramp-ticks span { position: absolute; transform: translateX(-50%); white-space: nowrap; }
.analysis-ramp-ticks span:first-child { transform: none; }
.analysis-ramp-ticks span:last-child { transform: translateX(-100%); }
.analysis-key { display: flex; align-items: center; gap: 6px; margin-top: 4px; }
.analysis-key i { flex: none; width: 12px; height: 12px; border-radius: 3px; }
`;

// The tall things people steer by. places.json gives most of them; these two
// are left out of it, and the model has both (126 m). Places that are areas
// rather than one building would put the wrong name on a tower, so they're skipped.
const EXTRA_LANDMARKS = [
  { name: 'St Johns Beacon (Radio City Tower)', lon: -2.98202, lat: 53.40626 },
  { name: 'West Tower', lon: -2.99652, lat: 53.40998 },
];
const NOT_LANDMARKS = new Set(['pier-head', 'liverpool-one', 'lime-street', 'albert-dock', 'ferry-terminal', 'airport', 'sefton-park', 'carnatic']);
const GROUNDS = new Set(['anfield', 'goodison-park']); // the place is the pitch; the stands are around it

const DATES = [
  { value: 'mar21', label: '21 March (equinox)', m: 3, d: 21 },
  { value: 'jun21', label: '21 June (longest day)', m: 6, d: 21 },
  { value: 'dec21', label: '21 December (shortest day)', m: 12, d: 21 },
  { value: 'today', label: 'Today' },
  { value: 'other', label: 'Another date' },
];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** 'mar21' | 'today' | '2026-05-01' -> { y, m, d } */
function dateOf(key) {
  const today = londonToday();
  const preset = DATES.find((x) => x.value === key && x.m);
  if (preset) return { y: today.y, m: preset.m, d: preset.d };
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(key);
  return iso ? { y: +iso[1], m: +iso[2], d: +iso[3] } : today;
}
const isoDate = ({ y, m, d }) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const sayDate = ({ y, m, d }) => `${d} ${MONTHS[m - 1]} ${y}`;

/** Something the user can put right, so it gets a toast but isn't logged as a fault. */
class BadInput extends Error {}

const metres = (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 1e4 ? 1 : 2)} km` : `${Math.round(v)} m`);
const height = (v) => `${v.toFixed(Math.abs(v) < 10 ? 1 : 0)} m`;
const percent = (a, b) => (!b ? '–' : a && a / b < 0.01 ? 'under 1%' : `${Math.round((a / b) * 100)}%`);
const area = (cells) => {
  const m2 = cells * 25;
  return m2 >= 1e6 ? `${(m2 / 1e6).toFixed(1)} km²` : m2 >= 1e4 ? `${(m2 / 1e4).toFixed(1)} ha` : `${m2.toLocaleString('en-GB')} m²`;
};
const WHAT = { 0: 'the ground', 1: 'a building', 2: 'trees or another tall object', 3: 'the water', 4: 'the ground' };
const hhmm = (ms) => clock(londonHour(ms));

export default {
  id: ID,
  title: 'Site analysis',
  async init(ctx) {
    const { Cesium, settings, ui, charts, commands, terrain } = ctx;
    const { el } = ui;
    document.head.append(el('style', { 'data-feature': ID, text: CSS }));

    settings.define('analysis.eye', 1.6); // m above where the person stands
    settings.define('analysis.target', 1.6); // m above the target clicked, and above open ground in a viewshed
    settings.define('analysis.radius', 1500); // viewshed radius, m
    settings.define('analysis.date', 'mar21'); // 'mar21' | 'jun21' | 'dec21' | 'today' | 'YYYY-MM-DD'
    settings.define('analysis.trees', true); // trees block views and sun
    settings.define('analysis.opacity', 0.6); // of new draped results

    // Orange first: the usual first colour, blue, looks like water on the map.
    const MAP_COLORS = [1, 0, 2].map((i) => charts.COLORS[i]);

    const run = createJobs(terrain);
    const draw = createDraw(ctx);
    const results = [];
    const windows = new Map(); // window kind -> { win, result, out, controls }
    const counts = {};
    let places = null;

    // ---- section ----
    const sec = ui.section(ID, 'Site analysis', { icon: '🔭', order: 26, group: 'tools' });
    const tool = (label, hint, fn) => el('button', { class: 'btn small', title: hint, text: label, onclick: fn });
    sec.body.append(
      el(
        'div',
        { class: 'row' },
        el(
          'div',
          { class: 'analysis-tools' },
          tool('⛰️ Elevation profile', 'Draw a line and chart the ground, roofs and trees along it (Shift+P)', () => start.profile()),
          tool('👁️ Line of sight', 'Can a person here see that? What is in the way? (Shift+L)', () => start.lineOfSight()),
          tool('🟢 What can I see?', 'Shade everything visible from a point (Shift+V)', () => start.viewshed()),
          tool('🎯 Seen from where?', 'Shade everywhere a building or a planned height can be seen from', () => start.visibleFrom()),
          tool('☀️ Sun hours: circle', 'Hours of direct sun around a point (Shift+U)', () => start.sunHours('circle')),
          tool('🔷 Sun hours: area', 'Hours of direct sun in an area you draw', () => start.sunHours('polygon')),
          tool('🌤️ Sun at a spot', 'When one spot is in sun and in shade', () => start.sunAt()),
          tool('🏙️ Skyline', 'The horizon all the way round, with landmarks', () => start.skyline()),
        ),
      ),
    );
    const dateRow = el('div', { class: 'row' });
    sec.slider('Eye height', 'analysis.eye', { min: 0, max: 50, step: 0.1, unit: 'm', hint: 'Above the ground, or above the roof if you click one' });
    sec.slider('Viewshed radius', 'analysis.radius', { min: 250, max: MAX_VIEW, step: 250, format: metres });
    sec.body.append(dateRow);
    dateRow.append(dateControl(() => settings.get('analysis.date'), (v) => settings.set('analysis.date', v)));
    sec.toggle('Trees block views and sun', 'analysis.trees', {
      hint: 'Off: as if the trees were gone. Bare winter branches are somewhere between the two. This also ignores structures without a building outline, such as cranes and bridges.',
    });
    const listEl = el('div', { class: 'analysis-list' });
    const listRow = el('div', { class: 'row', style: 'display:none' }, listEl);
    sec.body.append(listRow);
    sec.note(
      'Estimates from a 5 m model of the city made from the 3D tiles, with building outlines from OpenStreetMap. Not a survey. Heights are above sea level (Ordnance Datum Newlyn, approximate).',
    );

    // ---- small controls ----
    const debounce = (fn, ms) => {
      let timer;
      return (...a) => (clearTimeout(timer), (timer = setTimeout(() => fn(...a), ms)));
    };
    function slider(label, value, { min, max, step, format }, onInput) {
      const out = el('span', { class: 'value', text: format(value) });
      const input = el('input', { type: 'range', min, max, step, 'aria-label': label });
      input.value = value;
      input.addEventListener('input', () => {
        out.textContent = format(+input.value);
        onInput(+input.value);
      });
      return el('div', { class: 'slider' }, el('div', { class: 'slider-head' }, el('span', { class: 'label', text: label }), out), input);
    }
    function check(label, value, onChange, hint) {
      const input = el('input', { type: 'checkbox' });
      input.checked = value;
      input.addEventListener('change', () => onChange(input.checked));
      return el('label', { class: 'analysis-check', title: hint }, input, label);
    }
    function dateControl(get, set) {
      const select = el('select', { 'aria-label': 'Date for the sun' }, DATES.map((x) => el('option', { value: x.value, text: x.label })));
      const input = el('input', { type: 'date', 'aria-label': 'Another date', min: '1950-01-01', max: '2099-12-31' });
      const sync = () => {
        const v = get();
        const preset = DATES.some((x) => x.value === v);
        select.value = preset ? v : 'other';
        input.hidden = preset;
        if (!preset) input.value = v;
      };
      select.addEventListener('change', () => {
        set(select.value === 'other' ? isoDate(dateOf(get())) : select.value);
        sync();
      });
      input.addEventListener('change', () => input.value && set(input.value));
      sync();
      return el('div', {}, el('label', { class: 'select' }, el('span', { class: 'label', text: 'Sun on' }), select), input);
    }
    const note = (text) => el('div', { class: 'note', text });
    const para = (text) => el('p', { text });

    // ---- results ----
    const visibleOnMap = (r) => r.show && results.includes(r);

    function addResult(type, params, { draped = false } = {}) {
      const spec = TYPES[type];
      counts[type] = (counts[type] || 0) + 1;
      const r = {
        id: `${type}-${counts[type]}`,
        type,
        title: `${spec.title} ${counts[type]}`,
        color: MAP_COLORS[(counts[type] - 1) % 3],
        params: { trees: settings.get('analysis.trees'), ...params },
        draped,
        show: true,
        opacity: settings.get('analysis.opacity'),
        layer: draw.layer(),
        data: null,
        job: null,
      };
      results.push(r);
      refreshList();
      open(r);
      return update(r);
    }

    /** Work a result out (again) from its params. Resolves to the result, or null if it was cancelled or failed. */
    async function update(r) {
      r.job?.cancel();
      const turn = (r.turn = (r.turn || 0) + 1);
      const stale = () => r.turn !== turn || !results.includes(r);
      busy(r, 0);
      try {
        const data = await TYPES[r.type].compute(r, (type, params) => {
          r.job = run(type, params, (p) => !stale() && busy(r, p));
          return r.job.promise;
        });
        if (stale()) return null;
        r.job = null;
        if (!data) {
          // Cancelled. With nothing to go back to, the result goes too.
          if (r.data) showOutput(r);
          else remove(r);
          return null;
        }
        r.data = data;
        r.layer.clear();
        TYPES[r.type].draw(r);
        r.layer.show(r.show);
        showOutput(r);
        refreshLegend();
        return r;
      } catch (err) {
        if (stale()) return null;
        r.job = null;
        const theirs = err instanceof BadInput;
        if (!theirs) console.error(`[${ID}] ${r.type} failed`, err);
        ui.toast(`Couldn't work that out: ${err.message}.`, { kind: theirs ? 'warn' : 'error', timeout: 6000 });
        if (r.data) showOutput(r);
        else remove(r);
        return null;
      }
    }
    const updateSoon = debounce((r) => results.includes(r) && update(r), 200);

    function remove(r) {
      const i = results.indexOf(r);
      if (i < 0) return;
      r.job?.cancel();
      results.splice(i, 1);
      for (const w of [...windows.values()]) if (w.result === r) w.win.close();
      r.layer.destroy();
      refreshList();
      refreshLegend();
    }

    function setShown(r, on) {
      r.show = on;
      r.layer.show(on);
      refreshLegend();
    }

    function refreshList() {
      listRow.style.display = results.length ? '' : 'none';
      listEl.replaceChildren(
        el('div', { class: 'subheading', text: 'Results' }),
        ...results.map((r) => {
          const box = el('input', { type: 'checkbox', title: 'Show on the map', 'aria-label': `Show ${r.title} on the map` });
          box.checked = r.show;
          box.addEventListener('change', () => setShown(r, box.checked));
          const fade = r.draped && el('input', { type: 'range', min: 0.1, max: 1, step: 0.05, title: 'Opacity', 'aria-label': `Opacity of ${r.title}` });
          if (fade) {
            fade.value = r.opacity;
            fade.addEventListener('input', () => {
              r.opacity = +fade.value;
              settings.set('analysis.opacity', r.opacity);
              r.layer.opacity(r.opacity);
            });
          }
          return el(
            'div',
            { class: 'analysis-item' },
            box,
            el('button', { class: 'analysis-name', type: 'button', title: 'Open the figures', text: r.title, onclick: () => open(r) }),
            el('button', { class: 'analysis-x', type: 'button', title: 'Remove', 'aria-label': `Remove ${r.title}`, text: '✕', onclick: () => remove(r) }),
            fade,
          );
        }),
        ...(results.length > 1 ? [el('button', { class: 'btn small', text: 'Remove all', onclick: clear })] : []),
      );
    }

    /** One legend for every draped result that is showing. */
    function refreshLegend() {
      const shown = results.filter((r) => r.draped && r.data && visibleOnMap(r));
      if (!shown.length) return ui.removeLegend(ID);
      ui.legend(ID, { title: 'Site analysis', html: '<div></div>' });
      const body = document.querySelector(`.legend[data-legend="${ID}"] > div`);
      body.replaceChildren(
        ...shown.flatMap((r) =>
          r.type === 'sunHours'
            ? [el('div', { class: 'analysis-key', text: `${r.title}, ${sayDate(dateOf(r.params.date))}` }), ramp(r.data.dayLength)]
            : [el('div', { class: 'analysis-key' }, el('i', { style: `background:${r.color}` }), r.type === 'viewshed' ? `${r.title}: visible` : `${r.title}: sees it from here`)],
        ),
      );
    }
    function ramp(hours) {
      const stops = Array.from({ length: 11 }, (_, i) => charts.sequential(i / 10)).join(',');
      const tick = (h, text) => el('span', { style: `left:${(h / hours) * 100}%`, text });
      return el(
        'div',
        {},
        el('div', { class: 'analysis-ramp', style: `background:linear-gradient(90deg,${stops})` }),
        el('div', { class: 'analysis-ramp-ticks' }, tick(0, '0'), tick(hours / 2, `${Math.round(hours / 2)}`), tick(hours, `${hours.toFixed(1)} h of sun`)),
      );
    }

    function clear() {
      for (const r of [...results]) remove(r);
    }

    // ---- windows: one for each kind of result ----
    function open(r) {
      const spec = TYPES[r.type];
      let w = windows.get(r.type);
      if (!w) {
        w = { result: r, controls: el('div', { class: 'analysis-controls' }), out: el('div', { class: 'analysis-out' }), status: el('div'), bar: null };
        w.win = ui.window(`${ID}-${r.type}`, {
          title: r.title,
          width: spec.width || 360,
          position: spec.position || 'left',
          onClose: () => {
            windows.delete(r.type);
            w.result.layer.point(null);
            if (w.result.job && !w.result.data) remove(w.result); // closed before it had anything to show
          },
        });
        w.win.body.append(w.controls, w.out, w.status);
        windows.set(r.type, w);
      }
      if (w.result !== r && results.includes(w.result)) w.result.layer.point(null);
      w.result = r;
      w.win.setTitle(r.title);
      w.controls.replaceChildren(...(spec.controls?.(r) || []));
      idle(w);
      w.out.replaceChildren();
      if (r.data) showOutput(r);
    }
    function idle(w) {
      w.bar = null;
      w.status.replaceChildren();
      w.out.classList.remove('analysis-busy');
    }
    function showOutput(r) {
      const w = windows.get(r.type);
      if (w?.result !== r) return;
      idle(w);
      w.out.replaceChildren(...TYPES[r.type].render(r).filter(Boolean));
    }
    function busy(r, p) {
      const w = windows.get(r.type);
      if (w?.result !== r) return;
      if (!w.bar) {
        w.bar = el('i');
        const text = terrain.ready ? 'Working it out…' : 'Loading the city model…';
        w.status.replaceChildren(
          el('div', { class: 'analysis-progress' }, w.bar),
          el('div', { class: 'analysis-check' }, el('span', { class: 'muted', text }), el('button', { class: 'btn small', style: 'width:auto', text: 'Cancel', onclick: () => cancel(r) })),
        );
        // While a slider is dragged the old figures stay, dimmed, instead of flickering away.
        if (r.data) w.out.classList.add('analysis-busy');
      }
      w.bar.style.width = `${Math.round(p * 100)}%`;
    }
    function cancel(r) {
      if (r.data) return r.job?.cancel();
      remove(r);
    }

    // ---- points ----
    const city = async () => {
      try {
        return await terrain.load();
      } catch (err) {
        throw new Error(`the city model didn't load (${err.message})`);
      }
    };
    /** A clicked { lon, lat, height } as a point on the model, with `extra` metres added. Throws outside it. */
    function place(t, p, role, trees, extra = 0) {
      const q = resolvePoint(t, ...t.frame.toLocal(p.lon, p.lat), { clicked: p.height ?? NaN, role, trees });
      if (!q) throw new BadInput('that point is outside the city model');
      const [lon, lat] = t.frame.toLonLat(q.x, q.y);
      return { ...q, lon, lat, base: q.z, z: q.z + extra };
    }
    const standing = (p) => (p.on === 'roof' ? `on a roof ${Math.round(p.base - p.ground)} m above the ground` : p.kind === KIND.CANOPY ? 'on the ground under trees' : p.kind === KIND.WATER ? 'on the water' : 'on the ground');
    const treeCheck = (r) =>
      check('Trees block the view', r.params.trees, (v) => ((r.params.trees = v), update(r)), 'Off: ignore trees, and structures without a building outline such as cranes and bridges');
    const heightSlider = (r, label, key, max = 50) =>
      slider(label, r.params[key], { min: 0, max, step: max > 60 ? 1 : 0.1, format: (v) => height(v) }, (v) => ((r.params[key] = v), updateSoon(r)));
    const radiusSlider = (r, max) =>
      slider('Radius', r.params.radius, { min: max === MAX_SUN ? 25 : 100, max, step: 5, format: metres }, (v) => ((r.params.radius = v), updateSoon(r)));

    // ---- what each tool computes, draws and says ----
    const CURVE_NOTE = "Includes the curve of the Earth and the usual bending of light by the air (a coefficient of 0.13).";
    const TYPES = {
      profile: {
        title: 'Elevation profile',
        width: 560,
        position: 'bottom',
        async compute(r) {
          const t = await city();
          const p = measureProfile(t, r.params.points.map((q) => t.frame.toLocal(q.lon, q.lat)));
          if (!p.high) throw new BadInput('that line is outside the city model');
          return p;
        },
        draw(r) {
          r.layer.groundLine(r.params.points, GOOD);
          r.layer.dot(draw.at(...place3(r.data.samples[0])), GOOD);
          r.layer.dot(draw.at(...place3(r.data.samples.at(-1))), GOOD);
        },
        render(r) {
          const t = terrain.ready, p = r.data;
          const odn = (h) => height(t.odn(h));
          const gaps = (v) => (Number.isFinite(v) ? t.odn(v) : null);
          const s = Math.abs(p.steepest);
          return [
            charts.stats([
              { label: 'Length', value: metres(p.length) },
              { label: 'Climb', value: height(p.climb), note: `down ${height(p.descent)}` },
              { label: 'Highest ground', value: odn(p.high.ground), note: `${metres(p.high.s)} along` },
              { label: 'Lowest ground', value: odn(p.low.ground), note: `${metres(p.low.s)} along` },
              s > 0.002 && { label: 'Steepest 50 m', value: `1 in ${Math.round(1 / s)}`, note: `${(s * 100).toFixed(1)}% ${p.steepest > 0 ? 'up' : 'down'}` },
            ].filter(Boolean)),
            charts.line({
              series: [
                { name: 'Roofs and trees', values: p.samples.map((q) => [q.s, gaps(q.surface)]), area: true },
                { name: 'Ground', values: p.samples.map((q) => [q.s, gaps(q.ground)]) },
              ],
              height: 170,
              x: { format: metres },
              y: { unit: 'm' },
              markers: p.corners.slice(1, -1).map((x) => ({ x })),
              label: 'Height above sea level along the line',
              onHover: (x) => {
                const q = x === null ? null : nearest(p.samples, x);
                r.layer.point(q && Number.isFinite(q.surface) ? draw.at(...place3(q)) : null);
              },
            }),
            p.outside > 0 && para(`${metres(p.outside)} of the line is outside the city model. It is left blank and not counted in the climb.`),
            p.tallest.surface - p.tallest.ground > 3 &&
              para(`Tallest thing on the line: ${WHAT[p.tallest.kind]}, ${height(p.tallest.surface - p.tallest.ground)} high, ${metres(p.tallest.s)} along.`),
            note('Metres above sea level. The ground comes from a 25 m grid, so kerbs, steps and short banks are smoothed out, and climbs under 1 m are ignored.'),
          ];
        },
      },

      lineOfSight: {
        title: 'Line of sight',
        width: 440,
        controls: (r) => [heightSlider(r, 'Eye height', 'eye'), heightSlider(r, 'Target height (above what you clicked)', 'target', 150), treeCheck(r)],
        async compute(r, job) {
          const { from, to, eye, target, trees } = r.params;
          const t = await city();
          const a = place(t, from, 'eye', trees, eye), b = place(t, to, 'target', trees, target);
          if (Math.hypot(a.x - b.x, a.y - b.y) < 5) throw new BadInput('the two points are in the same 5 m cell');
          const los = await job('lineOfSight', { trees, eye: a, target: b });
          return los && Object.assign(los, { a, b });
        },
        draw(r) {
          const { a, b, blocks, distance } = r.data;
          const A = draw.at(a.lon, a.lat, a.z), B = draw.at(b.lon, b.lat, b.z);
          const first = blocks[0];
          const stop = first && Cesium.Cartesian3.lerp(A, B, first.from / distance, new Cesium.Cartesian3());
          r.layer.airLines(first ? [{ from: A, to: stop, color: GOOD }, { from: stop, to: B, color: BAD }] : [{ from: A, to: B, color: GOOD }]);
          r.layer.dot(A, GOOD);
          r.layer.dot(B, first ? BAD : GOOD);
          if (first) r.layer.dot(stop, '#ffffff', 8);
        },
        render(r) {
          const t = terrain.ready, d = r.data, { a, b, blocks } = d;
          const first = blocks[0];
          const worst = blocks.reduce((m, q) => (!m || q.over > m.over ? q : m), null);
          const surface = [];
          for (const q of d.samples) {
            const h = Number.isFinite(q.h) ? t.odn(q.h) : null;
            if (isSolid(q.cls)) surface.push([q.s0, h], [q.s1, h]);
            else surface.push([q.s, h]);
          }
          // The line as it runs over a flat sea: it dips where the Earth bulges.
          const sight = Array.from({ length: 41 }, (_, i) => {
            const s = (d.distance * i) / 40;
            return [s, t.odn(a.z + ((b.z - a.z) * i) / 40 - CURV * s * (d.distance - s))];
          });
          const own = a.on === 'roof' && first?.cls === KIND.BUILDING && first.from < 10; // the edge of the roof underfoot
          const lift = (v) => (v > 500 ? 'more than 500 m' : height(Math.ceil(v * 10) / 10));
          const targetIs = { ground: 'a point above the ground', roof: 'the top of a building', wall: 'a spot on a wall', top: 'the top of trees or another tall object' }[b.on];
          return [
            el('div', { class: 'analysis-verdict' }, el('i', { style: `background:${first ? BAD : GOOD}` }), first ? `Blocked by ${own ? 'the roof it stands on' : WHAT[first.cls]} after ${metres(first.from)}` : 'Clear line of sight'),
            charts.stats([
              { label: 'Distance', value: metres(d.distance) },
              { label: 'Eye', value: height(t.odn(a.z)), note: 'above sea level' },
              { label: 'Target', value: height(t.odn(b.z)), note: 'above sea level' },
            ]),
            first && para(`It stands ${height(first.over)} above the sight line.${blocks.length > 1 ? ` ${blocks.length} things are in the way in all; the highest is ${WHAT[worst.cls]} ${metres(worst.from)} away, ${height(worst.over)} above the line.` : ''}`),
            first && para(`To see the target from here, the eye would have to be ${lift(d.raiseEye)} higher, or the target ${lift(d.raiseTarget)} taller.`),
            charts.line({
              series: [
                { name: 'Ground, roofs and trees', values: surface, area: true },
                { name: 'Sight line', values: sight },
              ],
              x: { format: metres },
              y: { unit: 'm' },
              markers: first ? [{ x: first.from, label: 'Blocked here' }] : [],
              label: 'Section along the sight line',
              onHover: (s) => r.layer.point(s === null ? null : Cesium.Cartesian3.lerp(draw.at(a.lon, a.lat, a.z), draw.at(b.lon, b.lat, b.z), s / d.distance, new Cesium.Cartesian3())),
            }),
            d.outside > 1 && para(`${metres(d.outside)} of the line has no data, so something there could still be in the way.`),
            note(
              `The eye is ${height(r.params.eye)} up, ${standing(a)}. The target is ${targetIs}${r.params.target ? ` plus ${height(r.params.target)}` : ''}${b.on === 'roof' || b.on === 'top' ? '; seeing any of its top 10 m counts' : ''}. ${CURVE_NOTE} Trees are treated as solid down to the ground.`,
            ),
          ];
        },
      },

      viewshed: {
        title: 'Viewshed',
        controls: (r) => [heightSlider(r, 'Eye height', 'eye'), radiusSlider(r, MAX_VIEW), heightSlider(r, 'Look at (above open ground)', 'target'), treeCheck(r)],
        async compute(r, job) {
          const { point, eye, target, radius, trees } = r.params;
          const p = place(await city(), point, 'eye', trees, eye);
          const v = await job('viewshed', { trees, point: p, radius, cellHeight: target, color: r.color });
          return v && Object.assign(v, { p });
        },
        draw: drawView,
        render(r) {
          const v = r.data;
          return [
            charts.stats([
              { label: 'Visible', value: percent(v.visible, v.total), note: `of the model within ${metres(r.params.radius)}` },
              { label: 'Area', value: area(v.visible), note: `of ${area(v.total)}` },
            ]),
            shares(v.by, 'How much of each can be seen'),
            edgeNote(v, r.params.radius),
            note(
              `Seen from ${height(r.params.eye)} up, ${standing(v.p)}. Open ground counts as visible if something ${height(r.params.target)} high there could be seen; buildings and trees if their top could. ${CURVE_NOTE} Trees are treated as solid down to the ground.`,
            ),
          ];
        },
      },

      visibleFrom: {
        title: 'Seen from where',
        controls: (r) => [heightSlider(r, 'Extra height (a taller or planned building)', 'extra', 200), radiusSlider(r, MAX_VIEW), heightSlider(r, "Viewers' eye height", 'eye'), treeCheck(r)],
        async compute(r, job) {
          const { point, eye, extra, radius, trees } = r.params;
          const p = place(await city(), point, 'target', trees, extra);
          const v = await job('viewshed', { trees, point: p, radius, cellHeight: eye, color: r.color, isTarget: true });
          return v && Object.assign(v, { p });
        },
        draw: drawView,
        render(r) {
          const v = r.data, p = v.p;
          const what = { ground: 'A point above the ground', roof: 'The top of a building', wall: 'A spot on a wall', top: 'The top of trees or another tall object' }[p.on];
          return [
            charts.stats([
              { label: 'Streets and open ground', value: percent(...v.by.open), note: 'of it can see the point' },
              { label: 'Everywhere', value: percent(v.visible, v.total), note: `${area(v.visible)} within ${metres(r.params.radius)}` },
              { label: 'Height', value: height(p.z - p.ground), note: 'above the ground' },
            ]),
            shares(v.by, 'Where it can be seen from'),
            edgeNote(v, r.params.radius),
            note(
              `${what}${r.params.extra ? ` plus ${height(r.params.extra)}` : ''}, for people with their eyes ${height(r.params.eye)} above open ground; for buildings and trees, from the top of them.${p.on === 'roof' || p.on === 'top' ? ' Seeing any of its top 10 m counts.' : ''} ${CURVE_NOTE} Trees are treated as solid down to the ground.`,
            ),
          ];
        },
      },

      sunHours: {
        title: 'Sun hours',
        controls: (r) => [
          dateControl(() => r.params.date, (v) => ((r.params.date = v), update(r))),
          r.params.center && radiusSlider(r, MAX_SUN),
          treeCheckSun(r),
        ].filter(Boolean),
        async compute(r, job) {
          const { center, polygon, radius, date, trees } = r.params;
          const t = await city();
          let shape, mid;
          if (center) {
            const [x, y] = t.frame.toLocal(center.lon, center.lat);
            shape = { x, y, radius };
            mid = center;
          } else {
            shape = { ring: polygon.map((p) => t.frame.toLocal(p.lon, p.lat)) };
            mid = { lon: polygon.reduce((s, p) => s + p.lon, 0) / polygon.length, lat: polygon.reduce((s, p) => s + p.lat, 0) / polygon.length };
          }
          const v = await job('sunHours', { trees, area: shape, date: dateOf(date), minutes: 10, lon: mid.lon, lat: mid.lat });
          if (v && !Object.values(v.by).some((b) => b.cells)) throw new BadInput('that area is outside the city model');
          return v;
        },
        draw(r) {
          r.layer.drape(r.data.image, r.opacity);
        },
        render(r) {
          const v = r.data, { open: ground, building } = v.by;
          const date = dateOf(r.params.date);
          const mean = (b) => (b.cells ? duration(b.sum / b.cells) : '–');
          const n = Math.max(1, Math.ceil(v.dayLength));
          return [
            ramp(v.dayLength),
            charts.stats([
              { label: 'Open ground', value: mean(ground), note: 'of direct sun on average' },
              { label: 'Two hours or more', value: percent(ground.two, ground.cells), note: 'of the open ground' },
              building.cells > 0 && { label: 'Roofs', value: mean(building), note: 'on average' },
            ].filter(Boolean)),
            ground.cells > 0 &&
              charts.columns({
                title: 'Open ground by hours of sun (m²)',
                items: Array.from({ length: n }, (_, i) => ({ label: String(i), value: (ground.hist[i] || 0) * 25, title: `${i} to ${i + 1} hours`, color: charts.sequential((i + 0.5) / n) })),
                unit: 'm²',
              }),
            date.m === 3 &&
              date.d === 21 &&
              para(
                'The BRE guide BR 209 suggests that a garden or open space should look well sunlit through the year if at least half of it gets two hours or more of sun on 21 March. This is a quick check of that kind, not a BR 209 assessment.',
              ),
            note(
              `${sayDate(date)}: ${duration(v.dayLength)} from sunrise to sunset, checked every ${Math.round(v.step)} minutes, 1 m above the ground or roof. Assumes a clear sky. Hills and buildings outside the model are not counted. Trees are treated as solid, with leaves on.`,
            ),
          ];
        },
      },

      sunAt: {
        title: 'Sun at a spot',
        width: 440,
        controls: (r) => [dateControl(() => r.params.date, (v) => ((r.params.date = v), update(r))), treeCheckSun(r)],
        async compute(r, job) {
          const { point, date, trees } = r.params;
          const p = place(await city(), point, 'eye', trees, 1);
          const day = dateOf(date);
          const v = await job('sunPath', { trees, point: p, date: day, lon: p.lon, lat: p.lat });
          return v && Object.assign(v, { p, day, times: sunTimes(day, p.lon, p.lat) });
        },
        draw(r) {
          const { p } = r.data;
          r.layer.dot(draw.at(p.lon, p.lat, p.z), '#f2a600');
        },
        render(r) {
          const { p, path, times, day } = r.data;
          const zone = londonOffset(times.noon) ? 'BST' : 'GMT';
          const spells = litPeriods(path);
          const sun = spells.reduce((s, [a, b]) => s + b - a, 0) / 3600e3;
          const here = draw.at(p.lon, p.lat, p.z);
          const at = (x) => path.reduce((m, q) => (Math.abs(q.x - x) < Math.abs(m.x - x) ? q : m));
          for (const q of path) q.x = londonHour(q.t);
          // Beside a wall the skyline is nearly overhead; cut it off above the sun's range instead of squashing the sun.
          const ceiling = Math.min(90, Math.max(...path.map((q) => q.elevation)) * 1.5 + 5);
          return [
            charts.stats([
              { label: 'Direct sun here', value: duration(sun), note: `of ${duration((times.sunset - times.sunrise) / 3600e3)} of daylight` },
              { label: 'Sunrise', value: hhmm(times.sunrise), note: zone },
              { label: 'Sunset', value: hhmm(times.sunset), note: zone },
              { label: 'Highest', value: `${Math.max(...path.map((q) => q.elevation)).toFixed(0)}°`, note: `at ${hhmm(times.noon)}` },
            ]),
            para(spells.length ? `In sun ${spells.map(([a, b]) => `${hhmm(a)} to ${hhmm(b)}`).join(', ')}.` : 'This spot gets no direct sun on this date.'),
            charts.line({
              series: [
                { name: 'Sun', values: path.map((q) => [q.x, Math.max(0, q.elevation)]), color: charts.COLORS[3] },
                { name: 'Skyline in its direction', values: path.map((q) => [q.x, Math.min(ceiling, Math.max(0, q.skyline))]), color: charts.COLORS[0], area: true },
              ],
              height: 170,
              x: { format: clock, tickFormat: clock, ticks: Array.from({ length: 12 }, (_, i) => i * 2) },
              y: { min: 0, max: ceiling, format: (v) => (v >= ceiling ? `over ${Math.floor(v)}°` : `${v.toFixed(1)}°`) },
              label: 'Height of the sun and of the skyline through the day',
              onHover: (x) => {
                const q = x === null ? null : at(x);
                r.layer.point(q && towards(p, q.azimuth, Math.max(0, q.elevation), 250), here, q?.lit ? '#ffd24a' : '#8f8d9c');
              },
              onPick: (x) => showTime(day, at(x).x),
            }),
            para('The spot is in sun while the sun line is above the skyline. Click the chart to see that time of day in the 3D view.'),
            para(`Golden hour: ${hhmm(times.goldenMorning[0])} to ${hhmm(times.goldenMorning[1])} and ${hhmm(times.goldenEvening[0])} to ${hhmm(times.goldenEvening[1])} (sun between 4° below and 6° above the horizon).`),
            note(`${sayDate(day)}, times in ${zone}. Measured 1 m up, ${standing(p)}.${p.kind === KIND.CANOPY && r.params.trees ? ' The tree directly overhead is not counted, so real sun here is less.' : ''} Assumes a clear sky. Sunrise and sunset are for a flat horizon; hills outside the model are not counted.`),
          ];
        },
      },

      skyline: {
        title: 'Skyline',
        width: 680,
        position: 'bottom',
        controls: (r) => [heightSlider(r, 'Eye height', 'eye'), treeCheck(r)],
        async compute(r, job) {
          const { point, eye, trees } = r.params;
          const t = await city();
          const p = place(t, point, 'eye', trees, eye);
          const landmarks = (await landmarkList()).map((l) => {
            const [x, y] = t.frame.toLocal(l.lon, l.lat);
            return { name: l.name, x, y, radius: l.radius };
          });
          const v = await job('skyline', { trees, point: p, lon: p.lon, lat: p.lat, landmarks });
          return v && Object.assign(v, { p });
        },
        draw(r) {
          const { p } = r.data;
          r.layer.dot(draw.at(p.lon, p.lat, p.z), GOOD);
        },
        render(r) {
          const { p, line, marks } = r.data;
          const here = draw.at(p.lon, p.lat, p.z);
          const top = line.reduce((m, q) => (q.angle > m.angle ? q : m));
          const far = line.reduce((m, q) => (q.distance > (m?.distance ?? 0) ? q : m), null);
                    // Every landmark in view gets its number from the table on the chart, and its
          // name too where that fits before the next one (names share one row).
          marks.sort((m, n) => m.bearing - n.bearing);
          marks.forEach((m, i) => (m.n = i + 1));
          const onChart = marks.filter((m) => m.visible);
          const label = (m, i) => {
            const name = m.name.replace(/ \(.*/, '');
            const leftward = m.bearing > 252; // the chart writes labels near its right edge to the left of their line
            const room = leftward ? m.bearing - (onChart[i - 1]?.bearing ?? 0) : (onChart[i + 1]?.bearing ?? 360) - m.bearing;
            return room > (name.length + 3) * (leftward ? 6.2 : 3.1) ? `${m.n} ${name}` : String(m.n);
          };
          const ticks = [0, 45, 90, 135, 180, 225, 270, 315, 360];
          return [
            charts.stats([
              { label: 'Highest', value: `${top.angle.toFixed(0)}°`, note: `${compass(top.az)}, ${WHAT[top.cls] || 'edge of the model'} ${metres(top.distance || 0)} away` },
              far && { label: 'Furthest on the skyline', value: metres(far.distance), note: `to the ${compass(far.az)}` },
              { label: 'Landmarks in view', value: `${onChart.length} of ${marks.length}` },
            ].filter(Boolean)),
            charts.line({
              series: [{ name: 'Skyline', values: line.map((q) => [q.az, q.angle]), area: true }],
              height: 180,
              x: { ticks, tickFormat: (v) => compass(v), format: (v) => `${Math.round(v)}° ${compass(v)}` },
              y: { format: (v) => `${v.toFixed(1)}°`, zero: true },
              markers: onChart.map((m, i) => ({ x: m.bearing, label: label(m, i) })),
              label: 'Height of the skyline all the way round, in degrees above level',
              onHover: (x) => {
                const q = x === null ? null : nearest(line, x, 'az');
                r.layer.point(q && q.distance ? towards(p, q.az, q.angle, q.distance) : null, here);
              },
            }),
            marks.length > 0 &&
              charts.table(
                ['', 'Landmark', 'Direction', 'Distance', 'In view'],
                marks.map((m) => [String(m.n), m.name, `${Math.round(m.bearing)}° ${compass(m.bearing)}`, metres(m.distance), m.visible ? 'Yes' : 'Hidden']),
                {
                  max: 150,
                  onPick: ([n]) => {
                    const m = marks[n - 1];
                    const [lon, lat] = terrain.ready.frame.toLonLat(m.x, m.y);
                    r.layer.point(draw.at(lon, lat, m.z), here, m.visible ? GOOD : BAD);
                  },
                },
              ),
            note(`Degrees above level, seen from ${height(r.params.eye)} up, ${standing(p)}. Numbers on the chart match the table; click a landmark to point at it on the map. Landmarks under 30 m are left out. Hills outside the model, such as those in Wales, are not shown.`),
          ];
        },
      },
    };

    function treeCheckSun(r) {
      return check('Trees cast shade', r.params.trees, (v) => ((r.params.trees = v), update(r)), 'Off: ignore trees (bare winter branches are somewhere between the two), and structures without a building outline such as cranes and bridges');
    }
    function drawView(r) {
      r.layer.drape(r.data.image, r.opacity);
      const { p } = r.data;
      r.layer.dot(draw.at(p.lon, p.lat, p.z), r.color);
    }
    function shares(by, title) {
      const names = { open: 'Streets and open ground', building: 'Buildings', canopy: 'Trees and other tall objects', water: 'Water' };
      return charts.bars({
        title,
        max: 100,
        items: Object.entries(names).filter(([k]) => by[k][1] > 0).map(([k, label]) => ({ label, value: (by[k][0] / by[k][1]) * 100, title: `${label}: ${area(by[k][0])} of ${area(by[k][1])}` })),
        format: (v) => (v > 0 && v < 1 ? 'under 1%' : `${Math.round(v)}%`),
      });
    }
    /** Says so when a good part of the circle has no data. */
    function edgeNote(v, radius) {
      const share = 1 - (v.total * 25) / (Math.PI * radius * radius);
      return share > 0.02 && para(`${Math.round(share * 100)}% of the circle is outside the city model and is left out.`);
    }
    const place3 = (q) => {
      const t = terrain.ready;
      const [lon, lat] = t.frame.toLonLat(q.x, q.y);
      const h = Number.isFinite(q.surface) ? q.surface : 60;
      return [lon, lat, h + 0.5];
    };
    /** The point `distance` metres from p in a direction (true bearing) and at an angle above level. */
    function towards(p, bearing, angle, distance) {
      const { frame } = terrain.ready;
      const a = ((bearing + gridNorth(frame, p.lon, p.lat)) * Math.PI) / 180;
      const [lon, lat] = frame.toLonLat(p.x + Math.sin(a) * distance, p.y + Math.cos(a) * distance);
      return draw.at(lon, lat, p.z + Math.tan((angle * Math.PI) / 180) * distance);
    }
    function nearest(list, v, key = 's') {
      let lo = 0, hi = list.length - 1;
      while (hi - lo > 1) {
        const m = (lo + hi) >> 1;
        if (list[m][key] < v) lo = m;
        else hi = m;
      }
      return Math.abs(list[lo][key] - v) <= Math.abs(list[hi][key] - v) ? list[lo] : list[hi];
    }
    /** Set the 3D view's clock (the lighting feature's settings) to a date and hour. */
    function showTime(day, hour) {
      if (!settings.keys().includes('lighting.hour')) return;
      const today = londonToday();
      // lighting.day is a day of *this* year (lighting reads it with today's year), so count
      // the same month and day in this year: a date in a leap year could otherwise land a day out
      const n = Math.round((Date.UTC(today.y, day.m - 1, day.d) - Date.UTC(today.y, 0, 1)) / 86400e3) + 1;
      // a running time-lapse would carry the view away from the chosen hour
      settings.set('lighting.timelapse', false);
      settings.set('lighting.day', isoDate(day) === isoDate(today) ? 0 : n);
      settings.set('lighting.hour', hour);
      ui.toast(`3D view set to ${clock(hour)} on ${day.d} ${MONTHS[day.m - 1]}. Time and lighting puts it back to live.`);
    }
    async function landmarkList() {
      places ??= (async () => {
        let list = [];
        try {
          list = (await fetchJson('data/places.json')).places;
        } catch (err) {
          console.warn(`[${ID}] landmarks`, err); // the skyline is still worth having
        }
        return [
          ...list.filter((p) => !NOT_LANDMARKS.has(p.id)).map((p) => ({ name: p.name, lon: p.lon, lat: p.lat, radius: GROUNDS.has(p.id) ? 110 : 45 })),
          ...EXTRA_LANDMARKS.map((p) => ({ ...p, radius: 30 })),
        ];
      })();
      return places;
    }

    // ---- running them, from code or from clicks ----
    const pt = ({ lon, lat, height: h }) => ({ lon, lat, height: h });
    const defaults = () => ({ eye: settings.get('analysis.eye'), target: settings.get('analysis.target'), radius: settings.get('analysis.radius') });
    const api = {
      results,
      remove,
      clear,
      open,
      update,
      profile: (points) => addResult('profile', { points: points.map(pt) }),
      lineOfSight: (from, to, o = {}) => addResult('lineOfSight', { eye: defaults().eye, target: defaults().target, ...o, from: pt(from), to: pt(to) }),
      viewshed: (point, o = {}) => addResult('viewshed', { ...defaults(), ...o, point: pt(point) }, { draped: true }),
      visibleFrom: (point, o = {}) => addResult('visibleFrom', { eye: defaults().eye, extra: 0, radius: defaults().radius, ...o, point: pt(point) }, { draped: true }),
      /** { center, radius } or { polygon: [{ lon, lat }] }; date as in the analysis.date setting. */
      sunHours: ({ center, radius = 200, polygon, ...o }) =>
        addResult('sunHours', { date: settings.get('analysis.date'), ...o, center: center && pt(center), radius: Math.min(MAX_SUN, radius), polygon: polygon?.map(pt) }, { draped: true }),
      sunAt: (point, o = {}) => addResult('sunAt', { date: settings.get('analysis.date'), ...o, point: pt(point) }),
      skyline: (point, o = {}) => addResult('skyline', { eye: defaults().eye, ...o, point: pt(point) }),
    };
    const ask = (opts) => {
      terrain.load().catch(() => {}); // start loading while the user is clicking; the tool reports a failure
      return ctx.sketch.draw(ID, opts);
    };
    const onePoint = (hint, fn) => async () => {
      const p = await ask({ type: 'point', hint });
      return p && fn(p[0]);
    };
    const start = {
      profile: async () => {
        const p = await ask({ type: 'line', hint: 'Click along the line to measure; double-click to finish' });
        return p && api.profile(p);
      },
      lineOfSight: async () => {
        const p = await ask({ type: 'line', max: 2, hint: 'Click where the person stands, then what they look at' });
        return p && api.lineOfSight(p[0], p[1]);
      },
      viewshed: onePoint('Click where the person stands (a street or a roof)', (p) => api.viewshed(p)),
      visibleFrom: onePoint('Click the building or spot people would see', (p) => api.visibleFrom(p)),
      sunHours: async (shape = 'circle') => {
        if (shape === 'polygon') {
          const p = await ask({ type: 'polygon', hint: 'Click around the area; double-click to finish' });
          if (!p) return null;
          const t = await terrain.load().catch(() => null);
          const xy = t && p.map((q) => t.frame.toLocal(q.lon, q.lat));
          const span = (i) => Math.max(...xy.map((q) => q[i])) - Math.min(...xy.map((q) => q[i]));
          if (xy && Math.max(span(0), span(1)) > 2 * MAX_SUN) return void ui.toast('That area is too big. Keep it within 2 km across.', { kind: 'warn' });
          return api.sunHours({ polygon: p });
        }
        const c = await ask({ type: 'circle', hint: 'Click the middle, then the edge of the circle' });
        if (!c) return null;
        if (c.radius > MAX_SUN) ui.toast(`Radius limited to ${metres(MAX_SUN)}.`);
        return api.sunHours({ center: c[0], radius: Math.max(25, Math.round(c.radius)) });
      },
      sunAt: onePoint('Click the spot to check for sun', (p) => api.sunAt(p)),
      skyline: onePoint('Click where the person stands', (p) => api.skyline(p)),
    };
    api.start = start;
    ctx.analysis = api;

    commands.add({ id: 'analysis.profile', title: 'Elevation profile', icon: '⛰️', hint: 'Ground, roofs and trees along a line', keywords: 'height slope hill climb section gradient', keys: 'Shift+P', run: start.profile });
    commands.add({ id: 'analysis.sight', title: 'Line of sight', icon: '👁️', hint: 'Can you see one point from another?', keywords: 'view visible blocked', keys: 'Shift+L', run: start.lineOfSight });
    commands.add({ id: 'analysis.viewshed', title: 'Viewshed: what can be seen from here', icon: '🟢', hint: 'Shade everything visible from a point', keywords: 'visibility view panorama zone of theoretical visibility', keys: 'Shift+V', run: start.viewshed });
    commands.add({ id: 'analysis.sun', title: 'Sun hours', icon: '☀️', hint: 'Hours of direct sun around a point', keywords: 'shade shadow sunlight daylight overshadowing', keys: 'Shift+U', run: () => start.sunHours('circle') });
  },
};
