// Route planner: walking, cycling and driving directions, and travel-time areas,
// worked out in the browser from OpenStreetMap streets (data/routes.bin.gz).
//
//   routing/worker.js     the street graph and every calculation, off the main thread
//   routing/planner.js    routes, climb and directions;  areas.js: travel-time areas
//   routing/profiles.js   who may use which street, and how fast (the assumptions)
//   routing/view.js       what is drawn on the city;  flyalong.js: the following camera
//   routing/find.js       typing a place, street or postcode
//
// Cost: nothing until the first route. Then one worker (about 30 MB), one draped
// line and one dashed one. Nothing is redrawn per frame except during "Fly along
// route". Clearing everything stops the worker too.
//
// For other code and tests: ctx.routing.{ plan(stops, mode), area(point, mode, minutes), clear() }.

import { BAND_COLORS, MINUTES } from './routing/areas.js';
import { formatDistance, formatTime, stepsAsText, toGPX } from './routing/directions.js';
import { createFinder } from './routing/find.js';
import { createFlyer } from './routing/flyalong.js';
import { FERRY, MODES, VARIANTS } from './routing/profiles.js';
import { createView, densify } from './routing/view.js';

const CSS = `
.routing-stop { display: flex; align-items: center; gap: 5px; margin: 4px 0; position: relative; }
.routing-letter {
  flex: none; width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center;
  font-size: 11px; font-weight: 700; color: #fff;
}
.routing-stop input {
  flex: 1; min-width: 0; padding: 6px 8px; font: inherit; color: var(--text); background: var(--bg-2);
  border: 1px solid var(--bg-3); border-radius: 6px; outline: none;
}
.routing-stop input:focus { border-color: var(--primary); }
.routing-icon {
  flex: none; width: 26px; height: 28px; padding: 0; font-size: 13px; color: var(--text);
  background: var(--bg-3); border: 0; border-radius: 6px; cursor: pointer;
}
.routing-icon:hover, .routing-icon:focus-visible { background: var(--primary); }
.routing-found {
  list-style: none; margin: 2px 0 6px 25px; padding: 0; max-height: 220px; overflow-y: auto;
  background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px;
}
.routing-found li { display: flex; gap: 6px; align-items: baseline; padding: 5px 8px; cursor: pointer; }
.routing-found li span:first-child { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.routing-found li span:last-child { color: var(--muted); font-size: 11px; white-space: nowrap; }
.routing-found li.on, .routing-found li:hover { background: rgba(99, 91, 255, 0.25); }
.routing-found li.msg { color: var(--muted); cursor: default; background: none; white-space: normal; }
.routing-found li.msg span:first-child { white-space: normal; }
.routing-modes { display: flex; gap: 4px; margin-bottom: 8px; }
.routing-modes button, .routing-choice {
  font: inherit; color: var(--text); background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px; cursor: pointer;
}
.routing-modes button { flex: 1; padding: 5px 4px; }
.routing-modes button[aria-pressed="true"], .routing-choice[aria-pressed="true"] { border-color: var(--primary); background: rgba(99, 91, 255, 0.28); }
.routing-choice { display: block; width: 100%; text-align: left; padding: 6px 9px; margin-bottom: 5px; }
.routing-choice b { font-size: 14px; }
.routing-choice .routing-sub { display: block; color: var(--muted); font-size: 11.5px; }
.routing-steps { list-style: none; margin: 6px 0; padding: 0; max-height: 250px; overflow-y: auto; border-top: 1px solid var(--bg-3); }
.routing-steps button {
  display: flex; gap: 8px; width: 100%; padding: 5px 4px; text-align: left; font: inherit; color: var(--text);
  background: none; border: 0; border-bottom: 1px solid rgba(255, 255, 255, 0.06); cursor: pointer;
}
.routing-steps button:hover { background: rgba(99, 91, 255, 0.2); }
.routing-steps li.on button { background: rgba(51, 140, 237, 0.28); }
.routing-steps .routing-turn { flex: none; width: 18px; text-align: center; font-weight: 700; }
.routing-steps .routing-text { flex: 1; }
.routing-steps .routing-text em { display: block; font-style: normal; color: var(--muted); font-size: 11px; }
.routing-steps .routing-far { flex: none; color: var(--muted); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.routing-fly { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
.routing-fly input { flex: 1; min-width: 0; accent-color: var(--primary); }
.routing-fly span { width: 62px; text-align: right; color: var(--muted); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.routing-fly .btn { width: auto; flex: none; }
.routing-note { color: var(--muted); font-size: 11px; margin: 6px 0 0; }
.routing-error { color: var(--text); border-left: 3px solid var(--warn); padding: 5px 9px; background: var(--bg-2); border-radius: 4px; }
`;

const PIN = { start: '#0c8f4c', via: '#635bff', end: '#d13f3f' };
const about = (n) => (n < 1000 ? Math.round(n / 50) * 50 : Math.round(n / 100) * 100).toLocaleString('en-GB');

export default {
  id: 'routing',
  title: 'Route planner',

  async init(ctx) {
    const { settings, ui, charts, commands, terrain } = ctx;
    const { el } = ui;
    document.head.append(el('style', { 'data-feature': 'routing', text: CSS }));

    settings.define('routing.mode', 'walk');
    settings.define('routing.ferry', false);
    settings.define('routing.through', true);
    settings.define('routing.minutes', 15);
    settings.define('routing.flySpeed', 150); // km/h
    if (!MODES[settings.get('routing.mode')]) settings.set('routing.mode', 'walk');

    const view = createView(ctx);
    const mode = () => settings.get('routing.mode');
    const ferry = () => settings.get('routing.ferry') && mode() !== 'drive';

    // =====================================================================
    // Worker
    // =====================================================================
    let worker = null, heights = null, nextId = 0;
    const waiting = new Map();

    function ask(job, args = {}) {
      if (!worker) {
        worker = new Worker(new URL('./routing/worker.js', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }) => {
          const w = waiting.get(data.id);
          waiting.delete(data.id);
          if (data.ok) w?.resolve(data);
          else w?.reject(Object.assign(new Error(data.error), { friendly: data.friendly }));
        };
        worker.onerror = (e) => {
          e.preventDefault?.();
          stopWorker(new Error(e.message || 'the route worker stopped'));
        };
      }
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        waiting.set(id, { resolve, reject });
        worker.postMessage({ id, do: job, ...args });
      });
    }
    function stopWorker(reason = Object.assign(new Error('cancelled'), { cancelled: true })) {
      worker?.terminate();
      worker = heights = null;
      for (const w of waiting.values()) w.reject(reason);
      waiting.clear();
    }
    /** Hand the ground model to the worker, once. Routes still work without it, with rougher heights. */
    function shareHeights() {
      if (heights) return heights;
      const mine = terrain
        .load()
        .then((t) => {
          if (heights !== mine) return; // everything was cleared while this loaded
          const { meta, ground, above } = t.buffers();
          return ask('terrain', { buffers: { meta, ground, above } });
        })
        .catch((err) => {
          if (!err.cancelled) console.warn('[routing] no ground model, using the heights in the street file', err);
        });
      return (heights = mine);
    }

    let area = null; // { place, result }: the travel-time area on screen

    // =====================================================================
    // Stops
    // =====================================================================
    /** { text, place: { lon, lat, label } | null }: start, any stops on the way, end */
    let stops = [{ text: '', place: null }, { text: '', place: null }];
    const role = (i) => (i === 0 ? 'start' : i === stops.length - 1 ? 'end' : 'via');
    const letter = (i) => String.fromCharCode(65 + i);
    const ready = () => stops.length > 1 && stops.every((s) => s.place);

    const sec = ui.section('routing', 'Route planner', { group: 'travel', order: 61, icon: '🧭' });
    sec.note('Directions on foot, by bike or by car. Type a place, street or postcode, or pick points on the map.');
    sec.select('Travel', 'routing.mode', Object.values(MODES).map((m) => ({ value: m.id, label: `${m.icon} ${m.label}` })));
    const stopList = el('div', { class: 'row', style: 'display:block' });
    sec.body.append(stopList);

    const viewCentre = () => {
      const c = ctx.viewer.camera.positionCartographic;
      return { lon: (c.longitude * 180) / Math.PI, lat: (c.latitude * 180) / Math.PI };
    };
    // Street names live in the worker's street graph (about 30 MB once loaded), so typing
    // starts the worker. When it was only wanted for that, stop it again: when the section
    // is closed, or after a few idle minutes. Planning loads it again when needed.
    const unused = () => !plans && !area && !stops.some((s) => s.place) && !waiting.size;
    let idleTimer = 0;
    const stopIfUnused = () => {
      clearTimeout(idleTimer);
      idleTimer = 0;
      if (worker && unused()) stopWorker();
    };
    const finder = createFinder({
      askStreets: async (q) => {
        clearTimeout(idleTimer);
        try {
          return (await ask('streets', { q, near: viewCentre() })).streets.map((s) => ({ ...s, kind: `Street, ${formatDistance(s.away)} away` }));
        } finally {
          idleTimer = setTimeout(stopIfUnused, 3 * 60e3);
        }
      },
    });
    sec.root.addEventListener('toggle', () => !sec.root.open && stopIfUnused());

    function drawStops() {
      const pins = stops.map((s, i) => s.place && { ...s.place, letter: letter(i), color: PIN[role(i)] }).filter(Boolean);
      if (area) pins.push({ ...area.place, letter: '●', color: '#8c5cf0' });
      view.showStops(pins);
    }

    function renderStops() {
      stopList.replaceChildren();
      stops.forEach((stop, i) => {
        const found = el('ul', { class: 'routing-found', hidden: true, role: 'listbox' });
        let items = [], active = 0, timer = 0;
        const label = { start: 'From', via: 'Stop on the way', end: 'To' }[role(i)];
        const mark = () => [...found.children].forEach((li, k) => li.classList.toggle('on', k === active && items.length > 0));
        const choose = (item) => {
          clearTimeout(timer);
          stop.text = item.label;
          stop.place = { lon: item.lon, lat: item.lat, label: item.label };
          changed();
        };
        const search = async () => {
          const q = input.value;
          const res = await finder.search(q);
          if (!res || !input.isConnected || input.value !== q) return;
          items = res.items;
          active = 0;
          const message = res.message || (items.length ? '' : q.trim().length > 1 ? 'Nothing found. Try a postcode, a street or a landmark.' : '');
          found.replaceChildren(
            ...items.map((it) => el('li', { role: 'option', onpointerdown: (e) => (e.preventDefault(), choose(it)) }, el('span', { text: it.label }), el('span', { text: it.kind }))),
            ...(message ? [el('li', { class: 'msg' }, el('span', { text: message }))] : []),
          );
          found.hidden = !found.children.length;
          mark();
        };
        const input = el('input', {
          type: 'text', placeholder: label, 'aria-label': label, autocomplete: 'off', spellcheck: 'false',
          oninput: () => {
            stop.text = input.value;
            stop.place = null;
            clearTimeout(timer);
            timer = setTimeout(search, 300);
          },
          onkeydown: (e) => {
            e.stopPropagation();
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              if (!items.length) return;
              active = (active + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
              mark();
              e.preventDefault();
            } else if (e.key === 'Enter') {
              if (items.length && !found.hidden) choose(items[active]);
              else search();
            } else if (e.key === 'Escape') found.hidden = true;
          },
          onblur: () => (found.hidden = true),
          onfocus: () => {
            if (found.children.length && !stop.place) found.hidden = false;
          },
        });
        input.value = stop.text;
        stopList.append(
          el(
            'div',
            { class: 'routing-stop' },
            el('span', { class: 'routing-letter', style: `background:${PIN[role(i)]}`, text: letter(i) }),
            input,
            el('button', { class: 'routing-icon', title: 'Pick on the map', 'aria-label': `${label}: pick on the map`, text: '📍', onclick: () => pick(i) }),
            role(i) === 'via' ? el('button', { class: 'routing-icon', title: 'Remove this stop', 'aria-label': 'Remove this stop', text: '✕', onclick: () => (stops.splice(i, 1), changed()) }) : null,
          ),
          found,
        );
      });
    }

    async function fromMap(p) {
      const fallback = `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;
      const { name } = await ask('name', { lon: p.lon, lat: p.lat }).catch(() => ({ name: '' }));
      return { text: name || fallback, place: { lon: p.lon, lat: p.lat, height: p.height, label: name || fallback } };
    }
    async function pick(i) {
      const stop = stops[i];
      const pts = await ctx.sketch.draw('routing', { type: 'point', hint: { start: 'Click where the route starts', via: 'Click a stop on the way', end: 'Click where the route ends' }[role(i)] });
      if (!pts || !stops.includes(stop)) return;
      Object.assign(stop, await fromMap(pts[0]));
      changed();
    }
    async function pickBoth() {
      sec.reveal();
      if (ready()) return openWindow();
      const pts = await ctx.sketch.draw('routing', { type: 'line', max: 2, hint: 'Click the start, then the end (or type places in the panel)' });
      if (!pts) return;
      stops = await Promise.all(pts.map(fromMap));
      changed();
    }
    /** The stops were edited: redraw them, and plan again if they're all known. */
    function changed() {
      renderStops();
      drawStops();
      if (ready()) plan();
      else dropRoute();
    }

    sec.buttons([
      { label: 'Add a stop', hint: 'Go through somewhere on the way', onClick: () => (stops.splice(stops.length - 1, 0, { text: '', place: null }), renderStops(), stopList.querySelectorAll('input')[stops.length - 2].focus()) },
      { label: 'Reverse', hint: 'Swap the start and the end', onClick: () => (stops.reverse(), changed()) },
      { label: 'Clear route', onClick: clearRoute },
    ]);
    sec.toggle('Allow the Mersey Ferry', 'routing.ferry', { hint: 'Walking and cycling only. Pier Head to Seacombe, about hourly: 10 minutes to cross, and 15 allowed for waiting. Check merseyferries.co.uk before you go.' });
    sec.toggle('Show the route behind buildings', 'routing.through', { hint: 'A dashed line where something stands in front of the route' });
    const summary = el('div', { class: 'row', style: 'display:block' });
    sec.body.append(summary);

    // =====================================================================
    // Directions
    // =====================================================================
    let plans = null; // the worker's answer for the stops on screen
    let chosen = 0, path = null, turn = 0, win = null, stepItems = [];
    const route = () => plans?.routes[chosen];
    const title = () => `${stops[0].place?.label ?? 'Start'} to ${stops[stops.length - 1].place?.label ?? 'end'}`;

    const flyer = createFlyer(ctx, {
      speed: () => settings.get('routing.flySpeed') / 3.6,
      onTick(d, mark) {
        view.showMarker(mark);
        highlight(d);
      },
      onEnd() {
        view.showMarker(null);
        highlight(null);
        syncFly();
      },
    });

    function fly() {
      flyer.start(path, { covered: view.covered() });
      syncFly();
    }

    function problem(err) {
      if (err.cancelled) return;
      if (!err.friendly) console.error('[routing]', err);
      const text = err.friendly ? err.message : "The route couldn't be worked out. The street data may not have loaded: try again.";
      summary.replaceChildren(el('div', { class: 'routing-error', role: 'alert', text }));
      ui.toast(text, { kind: 'warn', timeout: 6000 });
    }

    async function plan({ look = true } = {}) {
      const me = ++turn;
      flyer.stop();
      summary.replaceChildren(el('div', { class: 'note', text: 'Finding the way…' }));
      try {
        await shareHeights();
        if (me !== turn) return null; // cleared while loading: don't start the worker again
        const places = stops.map((s) => ({ lon: s.place.lon, lat: s.place.lat, label: s.place.label }));
        const res = await ask('plan', { stops: places, mode: mode(), ferry: ferry() });
        if (me !== turn) return null; // the stops changed in the meantime
        plans = res;
        drawStops(); // now that the ground is known
        choose(0);
        openWindow();
        if (look) view.frame(path);
        return res;
      } catch (err) {
        if (me !== turn) return null;
        dropRoute();
        problem(err);
        return null;
      }
    }

    function choose(i) {
      flyer.stop();
      chosen = i;
      path = densify(route(), terrain);
      view.showRoute(path, { through: settings.get('routing.through') });
      const r = route();
      summary.replaceChildren(
        el('div', { class: 'note', text: `${MODES[plans.mode].icon} ${formatDistance(r.distance)}, about ${formatTime(r.time)}` }),
        el('button', { class: 'btn small', style: 'margin-top:5px', text: 'Show directions', onclick: openWindow }),
      );
      if (win) renderWindow();
    }

    function dropRoute() {
      turn++;
      flyer.stop();
      plans = path = null;
      view.hideRoute();
      view.showMarker(null);
      summary.replaceChildren();
      win?.close();
    }
    function clearRoute() {
      stops = [{ text: '', place: null }, { text: '', place: null }];
      ctx.sketch.cancel('routing');
      changed();
      if (!area) stopWorker();
    }

    function openWindow() {
      if (!plans) return;
      win = ui.window('routing', {
        title: 'Directions',
        width: 350,
        onClose() {
          flyer.stop();
          win = null;
        },
      });
      renderWindow();
    }

    /** How a choice compares with the fastest one, in words. */
    function tradeOff(r, best) {
      if (r === best) return '';
      const bits = [];
      const min = Math.round(r.time / 60) - Math.round(best.time / 60); // as shown on the cards
      bits.push(min > 0 ? `${min} min longer` : min < 0 ? `${-min} min quicker` : 'about the same time');
      if (r.variant === 'flat') bits.push(`${Math.round(best.up - r.up)} m less climbing`);
      if (r.variant === 'short') bits.push(`${formatDistance(best.distance - r.distance)} shorter`);
      if (r.variant === 'quiet') bits.push(`${Math.round(r.busy * 100)}% on main roads instead of ${Math.round(best.busy * 100)}%`);
      return bits.join(', ');
    }

    let flyBtn = null;
    const syncFly = () => flyBtn && (flyBtn.textContent = flyer.flying ? '■ Stop' : '▶ Fly along');

    function renderWindow() {
      const r = route(), { routes, offsets } = plans;
      const names = Object.fromEntries(VARIANTS[plans.mode].map((v) => [v.id, v]));
      const body = win.body;
      win.setTitle(title());
      const modes = el('div', { class: 'routing-modes' }, Object.values(MODES).map((m) => el('button', { 'aria-pressed': String(m.id === plans.mode), text: `${m.icon} ${m.label}`, onclick: () => settings.set('routing.mode', m.id) })));
      const choices = routes.map((o, i) =>
        el(
          'button',
          { class: 'routing-choice', 'aria-pressed': String(i === chosen), title: names[o.variant].hint, onclick: () => i !== chosen && choose(i) },
          el('b', { text: formatTime(o.time) }),
          ` · ${formatDistance(o.distance)} · ${[o.variant, ...(o.also || [])].map((v, k) => (k ? names[v].label.toLowerCase() : names[v].label)).join(' and ')}`,
          el('span', { class: 'routing-sub', text: tradeOff(o, routes[0]) || (plans.mode === 'drive' ? '' : `${Math.round(o.busy * 100)}% on main roads`) }),
        ),
      );

      const known = r.covered > 0.02;
      const stats = charts.stats([
        { label: 'Distance', value: formatDistance(r.distance) },
        { label: 'Time', value: formatTime(r.time) },
        ...(known ? [{ label: 'Climb', value: `${Math.round(r.up)} m` }, { label: 'Descent', value: `${Math.round(r.down)} m` }] : []),
      ]);
      const under = r.spans.filter((s) => s.type === 'tunnel' && s.to - s.from > 150);
      const chart = known
        ? charts.line({
            title: 'Height above sea level',
            height: 130,
            series: [{ name: 'Street', values: r.profile.map(([d, h]) => [d / 1000, h]), area: true }],
            x: { format: (v) => formatDistance(v * 1000), tickFormat: (v) => `${+v.toFixed(2)} km` },
            y: { unit: 'm', format: (v) => `${Math.round(v)} m` },
            markers: under.map((s) => ({ x: s.from / 1000, label: 'tunnel' })),
            onHover: (km) => !flyer.flying && view.showMarker(km === null ? null : pointAt(km * 1000)),
            onPick: (km) => look(pointAt(km * 1000)),
          })
        : null;

      stepItems = r.steps.map((s) =>
        el(
          'li',
          {},
          el(
            'button',
            { title: 'Show this on the map', onclick: () => look(pointAt(s.at)) },
            el('span', { class: 'routing-turn', text: s.icon }),
            el('span', { class: 'routing-text' }, s.text, s.note ? el('em', { text: s.note }) : null),
            el('span', { class: 'routing-far', text: s.len >= 1 ? formatDistance(s.len) : '' }),
          ),
        ),
      );

      flyBtn = el('button', { class: 'btn small', title: 'Follow the route with the camera; click, scroll or press a key to stop', onclick: () => (flyer.flying ? flyer.stop() : fly()) });
      syncFly();
      const speedText = el('span', { text: `${settings.get('routing.flySpeed')} km/h` });
      const speed = el('input', {
        type: 'range', min: 20, max: 600, step: 10, 'aria-label': 'Fly-along speed',
        oninput: () => {
          settings.set('routing.flySpeed', +speed.value);
          speedText.textContent = `${speed.value} km/h`;
        },
      });
      speed.value = settings.get('routing.flySpeed');

      const notes = [
        { walk: 'Times assume 4.8 km/h on the flat plus a minute for every 10 m climbed.', cycle: 'Times assume about 16 km/h on the flat, slower uphill, on paths and while pushing.', drive: 'Times are estimates from speed limits and typical delays, without live traffic or parking. Turn bans are not included: follow the signs.' }[plans.mode],
      ];
      offsets.forEach((m, i) => m > 60 && notes.push(`${i === 0 ? 'The route starts' : i === offsets.length - 1 ? 'The route ends' : 'A stop is'} ${formatDistance(m)} from your point, at the nearest street.`));
      if (known && r.covered < 0.97) notes.push(`Heights are known for ${Math.round(r.covered * 100)}% of the route: the rest lies outside the 3D city.`);
      if (r.spans.some((s) => s.type === 'ferry')) notes.push(`The ferry counts as ${(FERRY.wait + FERRY.crossing) / 60} minutes: ${FERRY.crossing / 60} to cross and ${FERRY.wait / 60} allowed for waiting. It runs about hourly, so check the timetable.`);
      if (under.length) notes.push('The height line runs straight through tunnels: their real depth is not in the data.');
      notes.push('Estimates only. Streets: OpenStreetMap contributors.');

      const top = body.scrollTop;
      body.replaceChildren(
        ...[
          modes, ...choices, stats, chart,
          el('div', { class: 'routing-fly' }, flyBtn, speed, speedText),
          el('ol', { class: 'routing-steps' }, stepItems),
          el('div', { class: 'btn-group' }, el('button', { class: 'btn small', text: 'Copy steps', onclick: copySteps }), el('button', { class: 'btn small', text: 'Download GPX', onclick: saveGPX })),
          ...notes.map((text) => el('p', { class: 'routing-note', text })),
        ].filter(Boolean),
      );
      body.scrollTop = top;
    }

    /** The point `d` metres along the route. */
    function pointAt(d) {
      let i = path.findIndex((p) => p.d >= d);
      if (i < 0) i = path.length - 1;
      if (i === 0) return path[0];
      const a = path[i - 1], b = path[i], t = b.d > a.d ? (d - a.d) / (b.d - a.d) : 0;
      return { lon: a.lon + (b.lon - a.lon) * t, lat: a.lat + (b.lat - a.lat) * t, z: a.z + (b.z - a.z) * t };
    }
    function look(p) {
      flyer.stop();
      view.showMarker(p);
      view.frame([p]);
    }
    let lit = -1;
    function highlight(d) {
      const r = route();
      let k = -1;
      if (d !== null && r) while (k + 1 < r.steps.length && r.steps[k + 1].at <= d + 1) k++;
      if (k === lit && stepItems[k]?.classList.contains('on')) return;
      stepItems[lit]?.classList.remove('on');
      stepItems[k]?.classList.add('on');
      stepItems[k]?.scrollIntoView({ block: 'nearest' });
      lit = k;
    }

    async function copySteps() {
      const text = stepsAsText(route(), { title: title(), mode: plans.mode });
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        // No clipboard permission (or not a secure page): the old way still works.
        const box = el('textarea', { style: 'position:fixed;opacity:0' });
        box.value = text;
        document.body.append(box);
        box.select();
        const ok = document.execCommand('copy');
        box.remove();
        if (!ok) return ui.toast("The browser wouldn't let the page copy text.", { kind: 'warn' });
      }
      ui.toast('Steps copied.', { kind: 'success' });
    }
    function gpx() {
      const r = route();
      let k = 0;
      const heightAt = (d) => {
        while (k < r.profile.length - 2 && r.profile[k + 1][0] < d) k++;
        const [d0, h0] = r.profile[k], [d1, h1] = r.profile[k + 1];
        return h0 === null || h1 === null ? NaN : h0 + ((h1 - h0) * (d - d0)) / (d1 - d0 || 1);
      };
      return toGPX({ name: title(), points: r.line.map((p, i) => [p[0], p[1], heightAt(r.dist[i])]), stops: stops.map((s) => s.place) });
    }
    function saveGPX() {
      const url = URL.createObjectURL(new Blob([gpx()], { type: 'application/gpx+xml' }));
      const a = el('a', { href: url, download: `${title().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.gpx` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    // =====================================================================
    // Travel-time areas
    // =====================================================================
    let areaTurn = 0;
    sec.heading('Travel-time area');
    sec.note('How far you can get from one place in a given time, and roughly how many people live within it.');
    sec.select('Up to', 'routing.minutes', MINUTES.map((m) => ({ value: m, label: `${m} minutes` })));
    sec.buttons([
      { label: 'Pick a place', hint: 'Click the place to start from', onClick: pickArea },
      { label: 'Clear area', onClick: clearArea },
    ]);
    const areaOut = el('div', { class: 'row', style: 'display:block' });
    sec.body.append(areaOut);

    async function pickArea() {
      const pts = await ctx.sketch.draw('routing', { type: 'point', hint: 'Click where to start from' });
      if (!pts) return;
      area = { place: (await fromMap(pts[0])).place };
      await showArea();
    }
    async function showArea({ look: fly = true } = {}) {
      const me = ++areaTurn;
      areaOut.replaceChildren(el('div', { class: 'note', text: 'Working out how far you can get…' }));
      try {
        const { place } = area;
        drawStops();
        const res = await ask('area', { point: place, mode: mode(), max: settings.get('routing.minutes'), ferry: ferry() });
        if (me !== areaTurn || !area) return null;
        area.result = res;
        if (!view.showArea(res)) ui.toast("This graphics card can't lay pictures over the city, so only the figures are shown.", { kind: 'warn' });
        renderArea(res);
        if (fly) view.frame([{ lon: res.west, lat: res.south }, { lon: res.east, lat: res.north }, { lon: res.west, lat: res.north }, { lon: res.east, lat: res.south }], { pad: 0.85 });
        return res;
      } catch (err) {
        if (me !== areaTurn) return null;
        clearArea();
        if (!err.cancelled) {
          if (!err.friendly) console.error('[routing]', err);
          ui.toast(err.friendly ? err.message : "The area couldn't be worked out.", { kind: 'warn', timeout: 6000 });
        }
        return null;
      }
    }
    function renderArea(res) {
      const how = { walk: 'on foot', cycle: 'by bike', drive: 'by car' }[mode()];
      ui.legend('routing-area', {
        title: `Minutes ${how} from ${area.place.label}`,
        items: res.minutes.map((m, i) => ({ color: BAND_COLORS[i], label: `${i ? res.minutes[i - 1] : 0} to ${m} min` })),
      });
      const km2 = res.area[res.area.length - 1] / 1e6;
      areaOut.replaceChildren(
        ...[
          res.people
            ? charts.bars({ title: 'People living within', items: res.minutes.map((m, i) => ({ label: `${m} min ${how}`, value: res.people[i], color: BAND_COLORS[i] })), format: (v) => `about ${about(v)}` })
            : el('div', { class: 'note', text: 'No population figures could be loaded.' }),
          el('div', {
            class: 'note',
            text: `Reaches ${km2 < 10 ? km2.toFixed(1) : Math.round(km2)} km² within 60 m of a street.${res.people ? ' People are estimated from census areas (LSOAs), as if spread evenly over each.' : ''}${res.outside > 0.03 ? ` ${Math.round(res.outside * 100)}% of the area is outside Liverpool and Wirral or on open water, and has no figures.` : ''} Times are estimates without live traffic.`,
          }),
        ],
      );
    }
    function clearArea() {
      areaTurn++;
      area = null;
      drawStops();
      view.hideArea();
      ui.removeLegend('routing-area');
      areaOut.replaceChildren();
      if (!plans && !stops.some((s) => s.place)) stopWorker();
    }

    // =====================================================================
    // Wiring
    // =====================================================================
    function again() {
      if (ready()) plan({ look: false });
      if (area) showArea({ look: false });
    }
    settings.onChange('routing.mode', again);
    settings.onChange('routing.ferry', () => mode() !== 'drive' && again());
    settings.onChange('routing.minutes', () => area && showArea({ look: false }));
    settings.onChange('routing.through', () => path && view.showRoute(path, { through: settings.get('routing.through') }));

    commands.add({ id: 'routing.start', title: 'Plan a route', icon: '🧭', hint: 'Walking, cycling or driving directions', keywords: 'directions navigate walk cycle bike drive car', keys: 'Shift+R', run: pickBoth });
    commands.add({ id: 'routing.area', title: 'Show a travel-time area', icon: '⏱', hint: 'How far you can get from a place in 5 to 30 minutes', keywords: 'isochrone reach minutes', run: () => (sec.reveal(), pickArea()) });
    commands.add({ id: 'routing.clear', title: 'Clear the route and travel-time area', icon: '🧹', when: () => !!area || stops.some((s) => s.place), run: clearAll });

    function clearAll() {
      clearArea();
      clearRoute();
      view.clear();
    }
    renderStops();

    ctx.routing = {
      /** stops: [{ lon, lat, label }] */
      async plan(list, m = mode()) {
        stops = list.map((p) => ({ text: p.label || '', place: { label: 'a point on the map', ...p } }));
        renderStops();
        drawStops();
        if (m !== mode()) {
          turn++;
          const keep = stops;
          stops = []; // set the mode without planning twice
          settings.set('routing.mode', m);
          stops = keep;
        }
        return plan();
      },
      async area(point, m = mode(), minutes = settings.get('routing.minutes')) {
        area = null;
        settings.set('routing.mode', m);
        settings.set('routing.minutes', minutes);
        area = { place: { label: 'a point on the map', ...point } };
        return showArea();
      },
      clear: clearAll,
      choose,
      gpx,
      text: () => stepsAsText(route(), { title: title(), mode: plans.mode }),
      fly,
      stopFlying: () => flyer.stop(),
      get state() {
        return { plans, chosen, flying: flyer.flying, worker: !!worker, drawn: !view.empty };
      },
    };
  },
};
