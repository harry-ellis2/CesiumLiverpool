// Command palette (Ctrl+K or /) and keyboard shortcuts.
//
// The palette finds everything the viewer can do: commands registered on
// ctx.commands, every switch in the side panel, the panel's sections, the
// landmarks, and the quality, time, weather and camera presets. It is built
// from those registries each time it opens, so new features appear by
// themselves. Matching and ranking are in palette/fuzzy.js.
//
// Shortcuts: two small key listeners on the window (one for Ctrl+K, which has
// to work from inside text boxes too, one for the rest). They run whatever
// command has that key, and keep quiet while typing, drawing, flying (WASD),
// web-slinging or presenting: see palette/keys.js.
//
// Costs nothing while closed: no DOM, no data (places.json is fetched the first
// time the palette opens).
//
// For tests and the console: app.palette.open('query'), .results(), .close().

import { fetchJson } from '../core/geo.js';
import { PRESETS } from '../core/settings.js';
import { rank, segments } from './palette/fuzzy.js';
import { shortcutFor, isPaletteKey } from './palette/keys.js';
import { presetHours } from './palette/sun.js';

const RECENT_KEY = 'cesiumLiverpool.palette.recent';
const RECENT_MAX = 30; // remembered, for ranking
const RECENT_SHOWN = 6;
const MAC = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? '');
const OPEN_KEYS = MAC ? '⌘+K' : 'Ctrl+K';

const CSS = `
.palette-back { position: fixed; inset: 0; z-index: 3000; display: flex; justify-content: center; align-items: flex-start; padding: 11vh 12px 12px; background: rgba(12, 10, 18, 0.45); }
.palette {
  width: min(600px, 100%); max-height: min(560px, 78vh); display: flex; flex-direction: column; overflow: hidden;
  background: var(--bg); color: var(--text); border: 1px solid var(--bg-3); border-radius: 12px; box-shadow: 0 18px 60px rgba(0, 0, 0, 0.6); font-size: 13.5px;
}
.palette input { flex: none; box-sizing: border-box; width: 100%; padding: 15px 18px; font: inherit; font-size: 16px; color: var(--text); background: none; border: 0; border-bottom: 1px solid var(--bg-3); outline: none; }
.palette input::placeholder { color: var(--muted); }
.palette-list { flex: 1; min-height: 0; overflow-y: auto; margin: 0; padding: 6px; list-style: none; scrollbar-width: thin; scrollbar-color: var(--bg-3) transparent; }
.palette-head { padding: 8px 10px 4px; color: var(--muted); font-size: 10.5px; font-weight: 600; letter-spacing: 0.8px; text-transform: uppercase; }
.palette-item { display: flex; align-items: center; gap: 11px; padding: 7px 10px; border-radius: 7px; cursor: pointer; scroll-margin: 6px; }
.palette-item[aria-selected='true'] { background: rgba(99, 91, 255, 0.38); }
.palette-icon { flex: none; width: 20px; text-align: center; font-size: 15px; }
.palette-text { flex: 1; min-width: 0; }
.palette-text > * { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.palette-sub { color: var(--muted); font-size: 11.5px; }
.palette-item[aria-selected='true'] .palette-sub, .palette-item[aria-selected='true'] .palette-kind { color: #d3d0e6; }
.palette mark { background: none; color: var(--accent); font-weight: 600; }
.palette-kind { flex: none; color: var(--muted); font-size: 11px; }
.palette-state { flex: none; min-width: 26px; padding: 1px 7px; border-radius: 9px; background: var(--bg-3); color: var(--muted); font-size: 11px; font-weight: 600; text-align: center; }
.palette-state.palette-on { background: var(--accent); color: #0b2417; }
.palette-none { padding: 22px 14px; color: var(--muted); text-align: center; line-height: 1.5; }
.palette-foot { flex: none; display: flex; justify-content: space-between; gap: 10px; padding: 7px 14px; border-top: 1px solid var(--bg-3); color: var(--muted); font-size: 11.5px; }
.palette kbd, .palette-keys kbd { display: inline-block; min-width: 10px; padding: 1px 5px; border-radius: 4px; border-bottom: 1px solid #0006; background: var(--bg-3); color: var(--text); font: 11px ui-monospace, Consolas, monospace; text-align: center; }
.palette-item > kbd, .palette-combo { flex: none; white-space: nowrap; }
.palette-keys h4 { margin: 12px 0 4px; font-family: var(--font-head); font-size: 12.5px; }
.palette-keys h4:first-child { margin-top: 0; }
.palette-keys dl { display: grid; grid-template-columns: auto 1fr; gap: 5px 14px; margin: 0; align-items: baseline; }
.palette-keys dt { text-align: right; white-space: nowrap; }
.palette-keys dd { margin: 0; }
.palette-button svg { width: 32px; height: 32px; }
`;

const GLYPH = `<svg class="cesium-svgPath-svg" viewBox="0 0 32 32" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M6 7.5h20a1.5 1.5 0 0 1 1.5 1.5v14a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.500 23V9A1.500 1.500 0 0 1 6 7.500zM9.500 13l3.500 3-3.500 3M16 19.500h6.500"/></svg>`;

const FIXED_KEYS = [
  {
    title: 'Fly camera (Places & Navigation, camera mode “Fly”)',
    rows: [
      ['W|A|S|D', 'Move'],
      ['Q|E', 'Down, up'],
      ['Shift', 'Hold to go faster'],
    ],
  },
  {
    title: 'While drawing on the map',
    rows: [
      ['Enter', 'Finish'],
      ['Backspace', 'Remove the last point'],
      ['Esc', 'Cancel'],
    ],
  },
];

export default {
  id: 'palette',
  title: 'Command palette',

  async init(ctx) {
    const { Cesium, viewer, settings, ui, events, commands } = ctx;
    const { el } = ui;
    const camera = viewer.camera;
    const app = document.getElementById('app-ui');

    document.head.append(el('style', { 'data-feature': 'palette', text: CSS }));

    // ---- recently used ----
    let recent = new Map(); // item id -> time last used
    try {
      recent = new Map(JSON.parse(localStorage.getItem(RECENT_KEY) || '[]').filter((r) => typeof r?.[0] === 'string' && Number.isFinite(r[1])));
    } catch {
      /* start afresh */
    }
    function remember(id) {
      recent.set(id, Date.now());
      recent = new Map([...recent].sort((a, b) => b[1] - a[1]).slice(0, RECENT_MAX));
      try {
        localStorage.setItem(RECENT_KEY, JSON.stringify([...recent]));
      } catch {
        /* not remembered, that's all */
      }
    }

    // ---- what can be found ----
    let places = null;
    let placesLoading = null;
    function loadPlaces() {
      placesLoading ??= fetchJson('data/places.json', { priority: 'high' })
        .then((d) => {
          places = d.places || [];
        })
        .catch((err) => {
          placesLoading = null;
          console.warn('[palette] landmarks not available', err.message);
        });
      return placesLoading;
    }

    /** Ask navigation.js to go there through the address bar's #place= link, so its card and camera modes work as usual. */
    function goToPlace(p) {
      const others = location.hash
        .slice(1)
        .split('&')
        .filter((kv) => kv && !/^(cam|place)=/.test(kv));
      const hash = `#${[`place=${p.id}`, ...others].join('&')}`;
      if (location.hash !== hash) history.replaceState(history.state, '', hash);
      window.dispatchEvent(new HashChangeEvent('hashchange')); // replaceState doesn't fire one itself
    }

    /** The date the scene is showing (the Date slider holds a day of the year, 0 = today). */
    function sceneDate() {
      const now = new Date();
      const day = settings.get('lighting.day');
      return day ? new Date(Date.UTC(now.getFullYear(), 0, day, 12)) : now;
    }
    function setTime(name) {
      settings.set('lighting.timelapse', false);
      if (name === 'live') {
        settings.set('lighting.mode', 'live');
        return;
      }
      settings.set('lighting.mode', 'custom');
      settings.set('lighting.hour', presetHours(sceneDate())[name]);
    }

    const has = (key) => settings.keys().includes(key);

    function buildItems() {
      const items = [];
      for (const c of commands.all()) {
        if (c.id === 'palette.open') continue; // it's already open
        items.push({ id: `cmd:${c.id}`, kind: 'Action', weight: 4, title: c.title ?? c.id, icon: c.icon || '▸', hint: c.hint, keywords: c.keywords, keys: c.keys, run: () => commands.run(c.id) });
      }
      for (const sec of ui.sections()) {
        items.push({ id: `sec:${sec.id}`, kind: 'Section', weight: 3, title: sec.title, icon: sec.icon, hint: 'Open in the side panel', run: () => sec.reveal() });
        for (const t of sec.toggles) {
          if (t.disabled) continue;
          items.push({
            id: `set:${t.key}`,
            kind: 'Switch',
            weight: 2,
            title: t.label,
            icon: sec.icon,
            sub: sec.title,
            hint: t.hint,
            toggle: t.key,
            run: () => settings.set(t.key, !settings.get(t.key)),
          });
        }
      }
      for (const p of places ?? []) {
        items.push({ id: `place:${p.id}`, kind: 'Landmark', weight: 1, title: p.name, icon: '📍', sub: p.address, keywords: `${p.short ?? ''} ${p.tags ?? ''}`, run: () => goToPlace(p) });
      }
      const preset = (id, kind, icon, title, keywords, run, current) => items.push({ id, kind, icon, title, keywords, run, current });
      for (const p of PRESETS) {
        const name = p[0].toUpperCase() + p.slice(1);
        preset(`quality:${p}`, 'Quality', '🎚️', `Quality: ${name}`, 'graphics preset performance fps speed', () => {
          settings.applyPreset(p);
          ui.toast(`Applied the ${p} quality preset`, { kind: 'success' });
        }, () => settings.get('quality.preset') === p);
      }
      if (has('lighting.mode')) {
        for (const [id, title, words] of [
          ['live', 'Time: live (real clock)', 'now today'],
          ['dawn', 'Time: dawn', 'sunrise morning light'],
          ['midday', 'Time: midday', 'noon day light'],
          ['dusk', 'Time: dusk', 'sunset evening light golden hour'],
          ['night', 'Time: night', 'dark evening light'],
        ]) preset(`time:${id}`, 'Time of day', '☀️', title, words, () => setTime(id), id === 'live' ? () => settings.get('lighting.mode') === 'live' : undefined);
      }
      if (has('weather.mode')) {
        for (const [id, title] of [['live', 'live (Liverpool now)'], ['sunny', 'sunny'], ['cloudy', 'cloudy'], ['rain', 'rain'], ['snow', 'snow'], ['fog', 'fog'], ['storm', 'storm']]) {
          preset(`weather:${id}`, 'Weather', '🌦️', `Weather: ${title}`, '', () => settings.set('weather.mode', id), () => settings.get('weather.mode') === id);
        }
      }
      if (has('nav.cameraMode')) {
        for (const [id, title, words] of [['free', 'free', 'normal'], ['orbit', 'orbit', 'spin circle rotate'], ['fly', 'fly (WASD)', 'game keyboard']]) {
          preset(`camera:${id}`, 'Camera', '🎥', `Camera: ${title}`, words, () => settings.set('nav.cameraMode', id), () => settings.get('nav.cameraMode') === id);
        }
      }
      return items;
    }

    // ---- the palette ----
    let palette = null; // { back, input, ... } while open

    const kbd = (combo, sep = '+') => el('span', { class: 'palette-combo' }, combo.split(sep).flatMap((k, i) => [i ? ' ' : null, el('kbd', { text: k })]));

    function open(query = '') {
      if (palette) {
        palette.input.value = query;
        palette.search();
        return;
      }
      let items = buildItems();
      let shown = []; // [{ item, hit }]
      let active = 0;
      const before = document.activeElement;

      const list = el('ul', { class: 'palette-list', id: 'palette-list', role: 'listbox', 'aria-label': 'Results' });
      const input = el('input', {
        type: 'text',
        role: 'combobox',
        placeholder: 'Find a feature, place or action…',
        'aria-label': 'Find a feature, place or action',
        'aria-expanded': 'true',
        'aria-controls': 'palette-list',
        'aria-autocomplete': 'list',
        'aria-haspopup': 'listbox',
        autocomplete: 'off',
        autocapitalize: 'off',
        spellcheck: 'false',
      });
      const count = el('span', { role: 'status' });
      const box = el(
        'div',
        { class: 'palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command palette' },
        input,
        list,
        el('div', { class: 'palette-foot' }, el('span', {}, el('kbd', { text: '↑' }), ' ', el('kbd', { text: '↓' }), ' choose  ', el('kbd', { text: 'Enter' }), ' run  ', el('kbd', { text: 'Esc' }), ' close'), count),
      );
      const back = el('div', { class: 'palette-back' }, box);

      function option({ item, hit }, i) {
        const sub = [item.sub, item.hint].filter(Boolean).join(' · ');
        const state = item.toggle ? !!settings.get(item.toggle) : null;
        return el(
          'li',
          { class: 'palette-item', role: 'option', id: `palette-${i}`, 'aria-selected': String(i === active), 'data-i': i },
          el('span', { class: 'palette-icon', text: item.icon, 'aria-hidden': 'true' }),
          el(
            'span',
            { class: 'palette-text' },
            el('div', {}, segments(item.title, hit).map((s) => (s.hit ? el('mark', { text: s.text }) : s.text))),
            sub ? el('div', { class: 'palette-sub', text: sub }) : null,
          ),
          item.keys ? kbd(item.keys) : null,
          item.current?.() ? el('span', { class: 'palette-kind', text: '✓ current' }) : null,
          state === null ? el('span', { class: 'palette-kind', text: item.kind }) : el('span', { class: `palette-state${state ? ' palette-on' : ''}`, text: state ? 'On' : 'Off' }),
        );
      }

      function draw() {
        const q = input.value.trim();
        const rows = [];
        let head = null;
        shown.forEach((r, i) => {
          if (r.head && r.head !== head) rows.push(el('li', { class: 'palette-head', role: 'presentation', text: (head = r.head) }));
          rows.push(option(r, i));
        });
        if (!shown.length) {
          rows.push(el('li', { class: 'palette-none', role: 'presentation', text: `Nothing matches “${q}”. For postcodes, streets and places elsewhere, use the magnifier at the top right.` }));
        }
        list.replaceChildren(...rows);
        count.textContent = q ? `${shown.length} ${shown.length === 1 ? 'result' : 'results'}` : '';
        mark();
      }
      function mark() {
        for (const li of list.querySelectorAll('[role=option]')) li.setAttribute('aria-selected', String(+li.dataset.i === active));
        const li = list.querySelector(`#palette-${active}`);
        if (li) {
          input.setAttribute('aria-activedescendant', li.id);
          li.scrollIntoView({ block: 'nearest' });
        } else input.removeAttribute('aria-activedescendant');
        if (active === 0) list.scrollTop = 0; // show the heading above the first row too
      }

      function search() {
        const q = input.value.trim();
        if (q) shown = rank(items, q, { recent });
        else {
          const byId = new Map(items.map((i) => [i.id, i]));
          const last = [...recent.keys()].map((id) => byId.get(id)).filter(Boolean).slice(0, RECENT_SHOWN);
          const rest = items.filter((i) => i.kind === 'Action' && !last.includes(i));
          shown = [...last.map((item) => ({ item, hit: [], head: 'Recent' })), ...rest.map((item) => ({ item, hit: [], head: 'Actions' }))];
        }
        active = 0;
        draw();
      }

      function choose(i) {
        const item = shown[i]?.item;
        if (!item) return;
        remember(item.id);
        if (item.toggle) {
          // stay open, so the new state can be seen (and flipped back)
          active = i;
          item.run();
          draw();
          return;
        }
        close();
        try {
          item.run();
        } catch (err) {
          console.error(`[palette] "${item.title}" failed`, err);
          ui.toast(`“${item.title}” didn't work. See the browser console.`, { kind: 'error' });
        }
      }

      input.addEventListener('input', search);
      input.addEventListener('keydown', (e) => {
        if (isPaletteKey(e)) return; // closes it again: see onPaletteKey
        e.stopPropagation(); // nothing typed here is for the map
        if (e.isComposing) return;
        const n = shown.length;
        const go = (i) => {
          active = n ? (i + n) % n : 0;
          mark();
        };
        if (e.key === 'ArrowDown') go(active + 1);
        else if (e.key === 'ArrowUp') go(active - 1);
        else if (e.key === 'PageDown') go(Math.min(n - 1, active + 8));
        else if (e.key === 'PageUp') go(Math.max(0, active - 8));
        else if (e.key === 'Enter') choose(active);
        else if (e.key === 'Escape') close();
        else if (e.key !== 'Tab') return; // Tab: the text box is the only thing to focus
        e.preventDefault();
      });
      // pointermove, not pointerover: rows sliding under a still mouse mustn't take the selection
      list.addEventListener('pointermove', (e) => {
        const i = e.target.closest('[data-i]')?.dataset.i;
        if (i === undefined || +i === active) return;
        active = +i;
        mark();
      });
      back.addEventListener('pointerdown', (e) => {
        if (e.target !== input) e.preventDefault(); // keep the focus in the box
        if (e.target === back) close();
      });
      list.addEventListener('click', (e) => {
        const i = e.target.closest('[data-i]')?.dataset.i;
        if (i !== undefined) choose(+i);
      });

      const offSettings = settings.onAnyChange((v, key) => {
        if (shown.some((r) => r.item.toggle === key)) draw();
      });

      palette = {
        input,
        search,
        choose,
        back,
        before,
        offSettings,
        results: () => shown.map((r) => ({ id: r.item.id, title: r.item.title, kind: r.item.kind, score: r.score })),
      };
      app.append(back);
      input.value = query;
      search();
      input.focus();
      if (!places) {
        loadPlaces().then(() => {
          if (palette?.input !== input) return;
          const chosen = active ? shown[active]?.item.id : null; // moved with the arrows: stay on that row
          items = buildItems();
          search();
          const i = chosen ? shown.findIndex((r) => r.item.id === chosen) : -1;
          if (i > 0) {
            active = i;
            mark();
          }
        });
      }
    }

    function close() {
      if (!palette) return;
      const { back, before, offSettings } = palette;
      palette = null;
      offSettings();
      back.remove();
      if (before?.isConnected && before !== document.body) before.focus({ preventScroll: true });
    }

    // ---- shortcuts ----
    // Other modes that own the whole keyboard. Both web-slinging and driving
    // publish ctx.<id>.active; presenting and comparing saved views set .busy.
    const blocked = () => !!(ctx.webswing?.active || ctx.drive?.active || ctx.snapshots?.busy || ctx.keyboardOwner);

    function onPaletteKey(e) {
      if (!isPaletteKey(e) || blocked()) return;
      e.preventDefault(); // Chrome and Firefox would jump to the address bar
      e.stopPropagation();
      if (e.repeat) return;
      if (palette) close();
      else open();
    }
    function onShortcut(e) {
      if (palette) return;
      const key = shortcutFor(e, {
        blocked: blocked(),
        sketching: !!ctx.sketch.active,
        tool: !!ctx.tool.active,
        flying: settings.get('nav.cameraMode') === 'fly',
      });
      const cmd = key && commands.all().find((c) => c.keys === key);
      if (!cmd) return;
      e.preventDefault(); // "/" must not end up in the box it opens
      commands.run(cmd.id);
    }
    window.addEventListener('keydown', onPaletteKey, true); // capture: the search boxes keep their keys to themselves
    window.addEventListener('keydown', onShortcut);

    let help = null; // { win, off }
    function toggleShortcuts() {
      if (help) {
        help.win.close();
        return;
      }
      const win = ui.window('palette-shortcuts', {
        title: 'Keyboard shortcuts',
        width: 400,
        position: 'centre',
        onClose: () => {
          help?.off();
          help = null;
        },
      });
      const draw = () => {
        const rows = commands.all().filter((c) => c.keys).map((c) => [c.keys, c.title, '+']);
        const table = (list) => el('dl', {}, list.flatMap(([keys, what, sep = '|']) => [el('dt', {}, kbd(keys, sep)), el('dd', { text: what })]));
        win.body.replaceChildren(
          el(
            'div',
            { class: 'palette-keys' },
            el('h4', { text: 'Anywhere' }),
            table([[OPEN_KEYS, 'Find anything, even from a text box', '+'], ...rows]),
            FIXED_KEYS.flatMap((g) => [el('h4', { text: g.title }), table(g.rows)]),
            el('p', { class: 'muted', text: 'Shortcuts rest while you type, draw on the map or use a tool. In fly mode its own keys come first.' }),
          ),
        );
      };
      draw();
      help = { win, off: events.on('commands:changed', draw) };
    }

    // ---- general commands ----
    async function copyLink() {
      // The address bar only catches up when the camera stops, so put the camera in ourselves.
      const c = camera.positionCartographic;
      const D = Cesium.Math.toDegrees;
      const cam = [D(c.longitude).toFixed(5), D(c.latitude).toFixed(5), Math.round(c.height), Math.round(D(camera.heading)) % 360, Math.round(D(camera.pitch))].join(',');
      const others = location.hash
        .slice(1)
        .split('&')
        .filter((kv) => kv && !/^(cam|place)=/.test(kv));
      const url = `${location.origin}${location.pathname}${location.search}#${[`cam=${cam}`, ...others].join('&')}`;
      try {
        await navigator.clipboard.writeText(url);
        ui.toast('Link to this view copied.', { kind: 'success' });
      } catch {
        // no clipboard access (plain http on another machine, or permission refused)
        ui.showInfo({ title: 'Link to this view', html: `<p>Copy this link:</p><input readonly style="width:100%" value="${ui.escape(url)}" onfocus="this.select()">` });
      }
    }

    async function fullScreen() {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
      } catch (err) {
        ui.toast('The browser refused full screen. Try F11.', { kind: 'warn' });
        console.warn('[palette] full screen', err.message);
      }
    }

    let lastSurprise = null;
    async function surprise() {
      await loadPlaces();
      const choices = (places ?? []).filter((p) => p !== lastSurprise);
      if (!choices.length) {
        ui.toast('The landmarks could not be loaded.', { kind: 'warn' });
        return;
      }
      lastSurprise = choices[Math.floor(Math.random() * choices.length)];
      goToPlace(lastSurprise);
    }

    const add = (c) => commands.add(c);
    add({ id: 'palette.open', title: 'Find anything', icon: '🔎', keys: '/', run: () => open() });
    add({ id: 'palette.shortcuts', title: 'Keyboard shortcuts', icon: '⌨️', hint: 'List every shortcut', keywords: 'keys help hotkeys', keys: '?', run: toggleShortcuts });
    add({ id: 'palette.panel', title: 'Show or hide the side panel', icon: '📑', keywords: 'toggle sidebar menu collapse', keys: 'Shift+H', run: () => ui.collapse(!app.classList.contains('collapsed')) });
    add({ id: 'palette.filter', title: 'Filter the side panel', icon: '🔍', hint: 'Show only the features that mention a word', keywords: 'search features', run: () => ui.focusFilter() });
    add({ id: 'palette.home', title: 'Home view', icon: '🏠', hint: 'Fly back to the Liverpool overview', keywords: 'reset overview start city', run: () => viewer.homeButton?.viewModel.command() });
    add({ id: 'palette.link', title: 'Copy a link to this view', icon: '🔗', keywords: 'share url address', run: copyLink });
    add({ id: 'palette.fullscreen', title: 'Full screen', icon: '⛶', hint: 'Turn full screen on or off', keywords: 'fullscreen maximise', run: fullScreen });
    add({ id: 'palette.surprise', title: 'Surprise me', icon: '🎲', hint: 'Fly to a random landmark', keywords: 'random explore lucky', run: surprise });

    // ---- toolbar button ----
    viewer.container.querySelector('.cesium-viewer-toolbar')?.prepend(
      el('button', {
        type: 'button',
        class: 'cesium-button cesium-toolbar-button palette-button',
        title: `Find anything (${OPEN_KEYS.replace('+', MAC ? '' : '+')})`,
        'aria-label': 'Find a feature, place or action',
        html: GLYPH,
        onclick: () => open(),
      }),
    );

    ctx.palette = {
      open,
      close,
      results: () => palette?.results() ?? [],
      get isOpen() {
        return !!palette;
      },
    };
  },
};
