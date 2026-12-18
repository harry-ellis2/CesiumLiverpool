// Saved views: the camera plus, if wanted, which features are on and the time
// and weather, with a small picture. Open, rename, update, reorder, share,
// export, compare two, or present them full screen.
//
//   snapshots/state.js     what is remembered about the settings; links
//   snapshots/store.js     the list in localStorage, import and export
//   snapshots/pictures.js  grabbing pictures; large ones in IndexedDB
//   snapshots/stage.js     the full-screen present and compare modes
//
// Costs nothing until used: one panel section and, with no views, no pictures.
//
// Also here, because it needs the same knowledge of which settings switch a
// feature on: the "Turn off every feature" command (with undo).
//
// For tests and the console: app.snapshots.save(), .open(id), .list, .link(id).

import { fetchJson } from '../core/geo.js';
import { captureFeatures, captureEnv, applyFeatures, applyEnv, featureSwitches, turnAllOff, shareLink } from './snapshots/state.js';
import { STORE_KEY, newId, load, save as store, toFile, fromFile, move, freeName, nearestPlace } from './snapshots/store.js';
import { capture, pictures } from './snapshots/pictures.js';
import { present, compare } from './snapshots/stage.js';

const CSS = `
.snapshots-form { display: flex; gap: 6px; margin: 4px 0 2px; }
.snapshots-form input, .snapshots-rename {
  flex: 1; min-width: 0; box-sizing: border-box; padding: 5px 8px; font: inherit; color: var(--text);
  background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px; outline: none;
}
.snapshots-form input:focus, .snapshots-rename:focus { border-color: var(--primary); }
.snapshots-form .btn { width: auto; flex: none; }
.snapshots-grid { display: grid; grid-template-columns: 1fr 1fr; grid-auto-flow: dense; gap: 8px; margin: 8px 0; }
.snapshots-card { position: relative; min-width: 0; overflow: hidden; background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 7px; }
.snapshots-card.snapshots-wide { grid-column: 1 / -1; border-color: var(--primary); }
.snapshots-open { display: block; width: 100%; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.snapshots-open:hover .snapshots-pic, .snapshots-open:focus-visible .snapshots-pic { filter: brightness(1.18); }
.snapshots-open:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.snapshots-pic { display: flex; align-items: center; justify-content: center; aspect-ratio: 16 / 10; background: linear-gradient(160deg, #3a4b6b, var(--bg-3)); font-size: 22px; }
.snapshots-pic img { width: 100%; height: 100%; object-fit: cover; }
.snapshots-name { padding: 5px 26px 6px 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.snapshots-more { position: absolute; right: 2px; bottom: 2px; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 5px; background: none; color: var(--muted); font: 700 14px/1 var(--font); cursor: pointer; }
.snapshots-more:hover, .snapshots-more[aria-expanded='true'] { background: var(--bg-3); color: var(--text); }
.snapshots-details { padding: 0 8px 8px; }
.snapshots-details .btn-group { margin-top: 6px; }
.snapshots-details .snapshots-arrow { flex: 0 0 34px; }
.snapshots-details .btn:disabled { opacity: 0.4; cursor: default; }
.snapshots-wide .snapshots-more { bottom: auto; top: 4px; right: 4px; background: rgba(37, 35, 45, 0.85); }
.snapshots-rename { width: 100%; margin-bottom: 4px; }
.snapshots-empty { grid-column: 1 / -1; color: var(--muted); font-size: 11.5px; line-height: 1.45; }
.toast.snapshots-undo { display: flex; align-items: center; gap: 10px; max-width: 460px; pointer-events: auto; }
.toast.snapshots-undo .btn { width: auto; flex: none; }

body.snapshots-presenting #app-ui, body.snapshots-presenting .cesium-viewer-toolbar, body.snapshots-presenting .cesium-viewer-fullscreenContainer { display: none !important; }
body.snapshots-presenting .cesium-viewer-bottom { left: 8px !important; }
body.snapshots-idle, body.snapshots-idle canvas { cursor: none; }
.snapshots-present { position: fixed; inset: 0; z-index: 2500; pointer-events: none; color: #fff; font-family: var(--font); }
.snapshots-caption { position: absolute; left: 50%; bottom: 52px; max-width: 80vw; padding: 12px 26px; transform: translateX(-50%); text-align: center; background: rgba(20, 18, 28, 0.72); border-radius: 12px; }
.snapshots-caption.snapshots-in { animation: snapshots-in 0.7s ease-out; }
@keyframes snapshots-in { from { opacity: 0; transform: translate(-50%, 14px); } }
.snapshots-caption-name { font-family: var(--font-head); font-size: 24px; font-weight: 600; overflow-wrap: anywhere; }
.snapshots-caption-count { margin-top: 2px; font-size: 12px; color: #cfcbe2; font-variant-numeric: tabular-nums; }
.snapshots-bar { position: absolute; top: 16px; right: 16px; display: flex; gap: 6px; opacity: 0; transition: opacity 0.3s; }
.snapshots-awake .snapshots-bar, .snapshots-bar:focus-within { opacity: 1; pointer-events: auto; }
.snapshots-bar button { width: 36px; height: 36px; border: 0; border-radius: 8px; background: rgba(20, 18, 28, 0.8); color: #fff; font-size: 14px; cursor: pointer; }
.snapshots-bar button:hover { background: var(--primary); }

.snapshots-compare { position: fixed; inset: 0; z-index: 2500; display: flex; flex-direction: column; background: #0d0b13; color: var(--text); font: 13px var(--font); }
.snapshots-stack { position: relative; flex: 1; min-height: 0; }
.snapshots-stack img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; user-select: none; }
.snapshots-controls { display: flex; align-items: flex-start; gap: 12px; padding: 12px 16px; background: var(--bg); }
.snapshots-controls input[type='range'] { flex: 2; min-width: 100px; margin-top: 6px; }
.snapshots-controls .btn { width: auto; padding: 5px 12px; }
.snapshots-side { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.snapshots-side select { width: 100%; max-width: none; padding: 4px 6px; }
.snapshots-side select.snapshots-lit { border-color: var(--accent); }
.snapshots-low { color: var(--muted); font-size: 11px; }
`;

export default {
  id: 'snapshots',
  title: 'Saved views',

  async init(ctx) {
    const { Cesium, viewer, settings, ui, events, commands } = ctx;
    const { el } = ui;
    const camera = viewer.camera;
    const DEG = Cesium.Math.DEGREES_PER_RADIAN;

    document.head.append(el('style', { 'data-feature': 'snapshots', text: CSS }));
    settings.define('snapshots.withFeatures', true);
    settings.define('snapshots.withTime', true);

    let list = load(localStorage);
    let expanded = null; // id of the card showing its buttons
    let stage = null; // the running present or compare mode
    let places = null;

    // ---- panel ----
    const sec = ui.section('snapshots', 'Saved views', { group: 'explore', icon: '🔖', order: 21 });
    const nameBox = el('input', {
      type: 'text',
      maxlength: 80,
      placeholder: 'Name (optional)',
      'aria-label': 'Name for the saved view',
      onkeydown: (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') saveFromForm();
      },
    });
    sec.body.append(el('div', { class: 'snapshots-form' }, nameBox, el('button', { type: 'button', class: 'btn', title: 'Save this view (Shift+S)', text: 'Save view', onclick: saveFromForm })));
    sec.toggle('Remember which features are on', 'snapshots.withFeatures', { hint: 'Opening the view turns the same features on, and others off' });
    sec.toggle('Remember the time and weather', 'snapshots.withTime', { hint: 'Opening the view sets the time of day and the weather as they were' });
    const grid = el('div', { class: 'snapshots-grid' });
    sec.body.append(grid);
    const [presentBtn, compareBtn] = sec.buttons([
      { label: '▶ Present', hint: 'Step through the views full screen with the arrow keys', onClick: () => startPresent() },
      { label: '◫ Compare', hint: 'Fade between two views', onClick: () => startCompare() },
    ]);
    const file = el('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: () => importFile() });
    sec.body.append(file);
    const [exportBtn] = sec.buttons([
      { label: 'Export', hint: 'Download all the views as a file', onClick: exportFile },
      { label: 'Import', hint: 'Add views from an exported file', onClick: () => file.click() },
    ]);
    sec.note('Views are kept in this browser only. Graphics quality is not saved with a view. Export leaves out the large pictures that Compare uses.');

    const when = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    function describe(v) {
      const bits = [when(v.created)];
      if (v.features) {
        const n = featureSwitches(settings, ui.sections()).filter((s) => Object.hasOwn(v.features, s.key)).length;
        bits.push(n === 1 ? '1 feature on' : n ? `${n} features on` : 'no features on');
      }
      if (v.env) {
        const h = v.env['lighting.hour'];
        const live = v.env['lighting.mode'] === 'live' || h === undefined;
        const mins = Math.round((h ?? 0) * 60) % 1440;
        bits.push(live ? 'live time' : `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`, v.env['weather.mode'] === 'live' ? 'live weather' : v.env['weather.mode']);
      }
      return bits.filter(Boolean).join(' · ');
    }

    function card(v, i) {
      const wide = v.id === expanded;
      const pic = el('div', { class: 'snapshots-pic' }, v.thumb ? el('img', { src: v.thumb, alt: '', loading: 'lazy' }) : '🔖');
      const open = el('button', { type: 'button', class: 'snapshots-open', title: `Open “${v.name}”`, onclick: () => openView(v.id) }, pic, wide ? null : el('div', { class: 'snapshots-name', text: v.name }));
      const more = el('button', {
        type: 'button',
        class: 'snapshots-more',
        title: wide ? 'Fewer options' : 'Rename, share, delete…',
        'aria-label': `Options for “${v.name}”`,
        'aria-expanded': String(wide),
        text: wide ? '✕' : '⋯',
        onclick: () => {
          expanded = wide ? null : v.id;
          draw();
          grid.querySelector(`[data-view="${v.id}"] .snapshots-more`)?.focus({ preventScroll: true });
        },
      });
      const root = el('div', { class: `snapshots-card${wide ? ' snapshots-wide' : ''}`, 'data-view': v.id }, open, more);
      if (wide) {
        const button = (text, hint, onclick, disabled, cls = '') => el('button', { type: 'button', class: `btn small ${cls}`.trim(), text, title: hint, 'aria-label': cls ? hint : null, onclick, disabled });
        const name = el('input', {
          type: 'text',
          class: 'snapshots-rename',
          maxlength: 80,
          value: v.name,
          'aria-label': 'Name',
          onchange: () => rename(v.id, name.value),
          onkeydown: (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') name.blur();
            else if (e.key === 'Escape') {
              name.value = v.name;
              name.blur();
            }
          },
        });
        root.append(
          el(
            'div',
            { class: 'snapshots-details' },
            name,
            el('div', { class: 'note', text: describe(v) }),
            el(
              'div',
              { class: 'btn-group' },
              button('Update', 'Replace it with what is on screen now', () => update(v.id)),
              button('Copy link', 'Copy a link that opens this view on another computer', () => share(v.id)),
              button('Compare', 'Compare it with another view', () => startCompare(v.id), list.length < 2),
              button('Delete', 'Delete this view', () => remove(v.id)),
              button('◀', 'Move earlier', () => reorder(v.id, -1), i === 0, 'snapshots-arrow'),
              button('▶', 'Move later', () => reorder(v.id, 1), i === list.length - 1, 'snapshots-arrow'),
            ),
          ),
        );
      }
      return root;
    }
    function draw() {
      grid.replaceChildren(
        ...(list.length
          ? list.map(card)
          : [el('div', { class: 'snapshots-empty', text: 'No saved views yet. Find a view you like and press Save view, or Shift+S anywhere.' })]),
      );
      presentBtn.disabled = exportBtn.disabled = !list.length;
      compareBtn.disabled = list.length < 2;
      syncCommands();
    }

    /** Each view is a command too, so the command palette can open it by name. */
    let viewCommands = new Map(); // id -> name
    function syncCommands() {
      const want = new Map(list.map((v) => [v.id, v.name]));
      for (const id of viewCommands.keys()) if (!want.has(id)) commands.remove(`snapshots.view.${id}`);
      for (const [id, name] of want) {
        if (viewCommands.get(id) === name) continue;
        commands.add({ id: `snapshots.view.${id}`, title: `Open “${name}”`, icon: '🔖', hint: 'Saved view', run: () => openView(id) });
      }
      viewCommands = want;
    }

    function persist(latest) {
      const { ok, dropped } = store(localStorage, list, latest);
      if (!ok) ui.toast('This browser has no room left to keep the saved views. Export them, then delete a few.', { kind: 'error', timeout: 8000 });
      else if (dropped) ui.toast('Storage is nearly full, so the view was saved without its picture.', { kind: 'warn', timeout: 6000 });
      draw();
      return ok;
    }

    /** A toast with an Undo button (core toasts have none). */
    function undoToast(text, undo, ms = 9000) {
      const t = el('div', { class: 'toast snapshots-undo', role: 'status' }, el('span', { text }), el('button', { type: 'button', class: 'btn small', text: 'Undo', onclick: () => {
        t.remove();
        undo();
      } }));
      document.querySelector('.toasts')?.append(t);
      setTimeout(() => t.remove(), ms);
    }

    // ---- reading and setting the view ----
    function readCamera() {
      const c = camera.positionCartographic;
      const r = (v, dp) => +v.toFixed(dp);
      return {
        lon: r(c.longitude * DEG, 7),
        lat: r(c.latitude * DEG, 7),
        height: r(c.height, 2),
        heading: r((camera.heading * DEG) % 360, 3),
        pitch: r(camera.pitch * DEG, 3),
        roll: r(Cesium.Math.negativePiToPi(camera.roll) * DEG, 3),
      };
    }
    const readState = (withFeatures, withTime) => ({
      camera: readCamera(),
      features: withFeatures ? captureFeatures(settings, ui.sections()) : null,
      env: withTime ? captureEnv(settings) : null,
    });

    function applySettings({ features, env }) {
      if (env) applyEnv(settings, env);
      if (features) applyFeatures(settings, ui.sections(), features);
    }

    function flyTo(c, duration) {
      // Orbiting would fight the flight, and top-down mode would level the camera again on arrival.
      const mode = settings.get('nav.cameraMode');
      if (mode === 'orbit' || (mode === 'topdown' && c.pitch > -89)) settings.set('nav.cameraMode', 'free');
      camera.cancelFlight();
      const view = {
        destination: Cesium.Cartesian3.fromDegrees(c.lon, c.lat, c.height),
        orientation: { heading: c.heading / DEG, pitch: c.pitch / DEG, roll: c.roll / DEG },
      };
      if (duration) camera.flyTo({ ...view, duration });
      else camera.setView(view);
      ctx.render.request();
    }

    // ---- doing things with views ----
    const find = (id) => list.find((v) => v.id === id);

    async function suggestName() {
      const canvas = viewer.scene.canvas;
      const p = ctx.sketch.pickAt(new Cesium.Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2)); // before anything can move
      const at = p && ctx.sketch.toPoint(p);
      places ??= (await fetchJson('data/places.json').catch(() => null))?.places ?? null;
      return freeName((at && places && nearestPlace(places, at.lon, at.lat)) || 'View', list);
    }

    async function save(name) {
      // Read everything first: the camera may still be moving while the picture is taken.
      const state = readState(settings.get('snapshots.withFeatures'), settings.get('snapshots.withTime'));
      const [pic, auto] = await Promise.all([capture(ctx), name || suggestName()]);
      const v = { id: newId(), name: auto.trim().slice(0, 80), created: Date.now(), ...state, thumb: pic?.thumb ?? null };
      list.push(v);
      if (!persist(v.id)) {
        list = list.filter((x) => x !== v);
        draw();
        return null;
      }
      if (pic?.large) pictures.put(v.id, pic.large);
      ui.toast(`Saved “${v.name}”.`, { kind: 'success' });
      return v;
    }
    let saving = false;
    async function saveFromForm() {
      if (saving) return;
      saving = true;
      try {
        if (await save(nameBox.value.trim())) nameBox.value = '';
      } finally {
        saving = false;
      }
    }

    function openView(id) {
      const v = find(id);
      if (!v) return;
      applySettings(v);
      flyTo(v.camera, 2);
      ui.status(`Opened “${v.name}”`);
    }

    function rename(id, name) {
      const v = find(id);
      const next = name.replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!v || !next || next === v.name) {
        draw();
        return;
      }
      v.name = next;
      persist();
    }

    async function update(id) {
      const v = find(id);
      if (!v) return;
      const before = { ...v };
      const large = await pictures.get(id);
      // keep the same kinds of thing the view already remembers
      const state = readState(!!v.features, !!v.env);
      const pic = await capture(ctx);
      if (!find(id)) return; // deleted meanwhile
      Object.assign(v, state, { thumb: pic?.thumb ?? null, created: Date.now() });
      persist(id);
      if (pic?.large) pictures.put(id, pic.large);
      undoToast(`Updated “${v.name}”.`, () => {
        Object.assign(v, before);
        persist();
        if (large) pictures.put(id, large);
        else pictures.remove(id);
      });
    }

    function reorder(id, by) {
      move(list, id, by);
      persist();
      // the same button again, unless the view has reached that end
      grid.querySelector(`[data-view="${id}"] .btn:not(:disabled)[title="${by < 0 ? 'Move earlier' : 'Move later'}"]`)?.focus();
    }

    function remove(id) {
      const i = list.findIndex((v) => v.id === id);
      if (i < 0) return;
      const [v] = list.splice(i, 1);
      if (expanded === id) expanded = null;
      persist();
      // The large picture stays until undo is no longer offered.
      const timer = setTimeout(() => pictures.remove(id), 9500);
      undoToast(`Deleted “${v.name}”.`, () => {
        clearTimeout(timer);
        list.splice(Math.min(i, list.length), 0, v);
        persist();
      });
    }

    const link = (id) => shareLink(`${location.origin}${location.pathname}`, find(id));
    async function share(id) {
      const url = link(id);
      try {
        await navigator.clipboard.writeText(url);
        ui.toast('Link copied. It opens this view with the same features.', { kind: 'success' });
      } catch {
        // no clipboard access (plain http on another machine, or permission refused)
        ui.showInfo({ title: 'Link to this view', html: `<p>Copy this link:</p><input readonly style="width:100%" value="${ui.escape(url)}" onfocus="this.select()">` });
      }
    }

    function exportFile() {
      const url = URL.createObjectURL(new Blob([toFile(list)], { type: 'application/json' }));
      const a = el('a', { href: url, download: `metaliverpool-views-${new Date().toISOString().slice(0, 10)}.json` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
    function importText(text) {
      const { views, skipped } = fromFile(text, new Set(list.map((v) => v.id)));
      const before = [...list];
      list.push(...views);
      if (!persist()) {
        list = before;
        draw();
        return 0;
      }
      ui.toast(`Added ${views.length} saved ${views.length === 1 ? 'view' : 'views'}${skipped ? `; ${skipped} could not be read` : ''}.`, { kind: 'success' });
      return views.length;
    }
    async function importFile() {
      const f = file.files[0];
      file.value = ''; // so the same file can be chosen again
      if (!f) return;
      try {
        if (f.size > 50e6) throw new Error('That file is too big to be a list of saved views.');
        importText(await f.text());
      } catch (err) {
        ui.toast(err.message, { kind: 'error', timeout: 6000 });
      }
    }

    // ---- full-screen modes ----
    // Each slide's settings go through the settings store, which saves them, so a
    // reload in the middle of a show would keep the last slide's features, time
    // and weather. What was there before is kept under PRESENT_KEY until the show
    // ends; if the page is reloaded first, the next start-up puts it back.
    const PRESENT_KEY = 'cesiumLiverpool.snapshots.presenting';
    function forgetHome() {
      try {
        localStorage.removeItem(PRESENT_KEY);
      } catch {
        /* storage disabled */
      }
    }
    function recoverHome() {
      let home = null;
      try {
        home = JSON.parse(localStorage.getItem(PRESENT_KEY) || 'null');
      } catch {
        /* nothing usable stored */
      }
      forgetHome();
      if (!home || typeof home !== 'object') return;
      applySettings({ features: home.features, env: home.env });
      if (typeof home.mode === 'string') settings.set('nav.cameraMode', home.mode);
    }
    if (ctx.ready) recoverHome();
    else events.on('app:ready', recoverHome); // after every feature has defined its settings

    function startPresent(id) {
      if (stage || !list.length) return null;
      const home = readState(true, true);
      const mode = settings.get('nav.cameraMode');
      try {
        localStorage.setItem(PRESENT_KEY, JSON.stringify({ features: home.features, env: home.env, mode }));
      } catch {
        /* private browsing or storage full: only the reload safety net is lost */
      }
      ctx.palette?.close();
      ui.hideInfo();
      stage = present({
        el,
        views: [...list],
        start: Math.max(0, list.findIndex((v) => v.id === id)),
        show(v) {
          // What a view doesn't say stays as it was before presenting, whatever the last view did.
          applySettings({ features: v.features ?? home.features, env: v.env ?? home.env });
          flyTo(v.camera, 2);
        },
        onEnd() {
          stage = null;
          applySettings(home);
          flyTo(home.camera, 0);
          settings.set('nav.cameraMode', mode);
          forgetHome();
        },
      });
      return stage;
    }

    function startCompare(a, b) {
      if (stage) return null;
      if (list.length < 2) {
        ui.toast('Save at least two views to compare them.', { kind: 'warn' });
        return null;
      }
      const first = find(a) ?? list[0];
      const second = find(b) ?? list[(list.indexOf(first) + 1) % list.length];
      ctx.palette?.close();
      stage = compare({
        el,
        views: [...list],
        a: first.id,
        b: second.id,
        onOpen: openView,
        onEnd: () => (stage = null),
      });
      return stage;
    }

    // ---- clean slate ----
    let cleared = null; // what the last "turn off everything" switched off
    function clearAll() {
      const was = turnAllOff(settings, ui.sections());
      if (!was.length) {
        ui.toast('No features are on.');
        return was;
      }
      cleared = was;
      events.emit('commands:changed');
      const names = was.map((w) => w.label);
      const some = names.slice(0, 6).join(', ') + (names.length > 6 ? ` and ${names.length - 6} more` : '');
      undoToast(`Turned off ${was.length}: ${some}.`, undoClear, 12000);
      return was;
    }
    function undoClear() {
      if (!cleared) return;
      for (const w of cleared) settings.set(w.key, w.value);
      ui.toast(`Turned ${cleared.length === 1 ? 'it' : `${cleared.length} features`} back on.`, { kind: 'success' });
      cleared = null;
      events.emit('commands:changed');
    }

    // ---- commands ----
    commands.add({ id: 'snapshots.save', title: 'Save this view', icon: '🔖', hint: 'Camera, features, time and weather', keywords: 'bookmark snapshot store', keys: 'Shift+S', run: saveFromForm });
    commands.add({ id: 'snapshots.present', title: 'Present saved views', icon: '📽️', hint: 'Full screen, with the arrow keys', keywords: 'slideshow presentation slides', when: () => list.length > 0, run: () => startPresent() });
    commands.add({ id: 'snapshots.compare', title: 'Compare two saved views', icon: '◫', keywords: 'before after swap fade', when: () => list.length > 1, run: () => startCompare() });
    commands.add({ id: 'snapshots.clear', title: 'Turn off every feature', icon: '🧹', hint: 'A clean slate: just the city, time and weather. Can be undone.', keywords: 'reset clear all off clean slate disable', run: clearAll });
    commands.add({ id: 'snapshots.unclear', title: 'Turn those features back on', icon: '↩️', hint: 'Undo “Turn off every feature”', keywords: 'undo restore', when: () => !!cleared, run: undoClear });

    draw();
    // Another tab saved or deleted something: show the same list here, so the two don't overwrite each other.
    window.addEventListener('storage', (e) => {
      if (e.key !== STORE_KEY) return;
      list = load(localStorage);
      draw();
    });

    ctx.snapshots = {
      get list() {
        return list;
      },
      /** True while presenting or comparing: they own the keyboard. */
      get busy() {
        return !!stage;
      },
      get stage() {
        return stage;
      },
      save,
      open: openView,
      rename,
      update,
      reorder,
      remove,
      link,
      importText,
      present: startPresent,
      compare: startCompare,
      clearAll,
      undoClear,
    };
  },
};
