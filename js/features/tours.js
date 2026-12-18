// Guided tours of the city, and a camera path editor that can record video.
//
// This file holds the settings, the panel section and the commands. The tour
// list (data/tours.json) is fetched when the section or the chooser is opened;
// the player (./tours/player.js) and the editor (./tours/editor.js) are loaded
// when they are first used. While neither is open nothing runs.
//
// For tests and the console:
//   await app.tours.start('docks', { at: 2, load: true }); app.tours.player.pause(); app.tours.player.end();
//   const ed = await app.tours.openEditor(); ed.add(); ed.play(); ed.close();

import { createLight } from './tours/light.js';
import { TILE_IDS, tourMetres, stopText } from './tours/stops.js';
import { readingSeconds } from './tours/path.js';

const CSS = `
.tours-list { display: grid; grid-template-columns: minmax(0, 1fr); grid-auto-rows: 1fr; gap: 6px; margin: 6px 0; }
.tours-card { display: flex; gap: 10px; align-items: flex-start; width: 100%; height: 100%; min-width: 0; box-sizing: border-box; padding: 8px 10px; margin: 0; text-align: left; border: 1px solid var(--bg-3); border-radius: var(--radius); background: var(--bg-2); color: var(--text); font: inherit; cursor: pointer; }
.tours-card:hover, .tours-card:focus-visible { border-color: var(--accent); }
.tours-card .tours-icon { flex: none; width: 24px; text-align: center; font-size: 20px; line-height: 1.2; }
.tours-card .tours-about { flex: 1; min-width: 0; }
.tours-card b { display: block; }
.tours-card small { display: block; color: var(--muted); line-height: 1.4; }
`;

export default {
  id: 'tours',
  title: 'Guided tours and camera paths',

  async init(ctx) {
    const { settings, ui, commands } = ctx;
    const { el } = ui;
    settings.define('tours.light', true);
    settings.define('tours.drift', true);
    settings.define('tours.videoSize', '1080p');
    settings.define('tours.videoFps', 30);
    settings.define('tours.videoMode', 'live');

    const light = createLight(ctx);
    ctx.events.on('app:ready', () => light.recover());

    document.head.append(el('style', { 'data-feature': 'tours', text: CSS }));

    let file = null;
    const load = () => {
      file ??= fetch('data/tours.json')
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((j) => j.tours)
        .catch((err) => {
          file = null; // try again next time
          throw err;
        });
      return file;
    };

    const api = {
      player: null,
      editor: null,
      list: load,
      /**
       * Start a tour by id. If it needs parts of the city that aren't loaded the
       * user is asked first, unless `load` says yes (true) or no (false).
       */
      async start(id, { at = 0, load: answer } = {}) {
        let tours, createPlayer;
        try {
          [tours, { createPlayer }] = await Promise.all([load(), import('./tours/player.js')]);
        } catch (err) {
          console.warn('[tours] could not load', err);
          ui.toast('The tours could not be loaded. Check the connection and try again.', { kind: 'error' });
          return null;
        }
        const tour = tours.find((t) => t.id === id);
        if (!tour) throw new Error(`no tour called "${id}"`);
        const missing = tour.tiles.filter((t) => settings.get(`tiles.${t}`) === false);
        const yes = missing.length ? answer ?? (await askAreas(tour, missing)) : true;
        if (yes === null) return null;
        chooser?.close();
        ctx.photo?.close();
        api.editor?.close();
        if (yes) for (const t of missing) settings.set(`tiles.${t}`, true);
        api.player ??= createPlayer(ctx, { light });
        api.player.end();
        api.player.start(tour, { at, areas: yes ? missing : [] });
        return api.player;
      },
      async openEditor() {
        if (api.editor) return api.editor;
        api.player?.end();
        try {
          const { openEditor } = await import('./tours/editor.js');
          api.editor ??= openEditor(ctx, { light, onClose: () => (api.editor = null) });
        } catch (err) {
          console.error('[tours] could not open the path editor', err);
          ui.toast('The camera path editor could not be opened.', { kind: 'error' });
        }
        return api.editor;
      },
    };
    ctx.tours = api;

    /** true: load them, false: go without, null: changed their mind. */
    function askAreas(tour, missing) {
      return new Promise((resolve) => {
        const names = missing.map((t) => TILE_IDS[t]);
        const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
        ui.window('tours-areas')?.close(); // an earlier question nobody answered
        const win = ui.window('tours-areas', { title: tour.title, width: 340, position: 'centre', onClose: () => resolve(null) });
        const answer = (v) => () => {
          resolve(v);
          win.close();
        };
        const go = el('button', { type: 'button', class: 'btn', text: `Load ${list}`, onclick: answer(true) });
        win.body.append(
          el('div', { class: 'note', text: `Part of this tour is in ${list}, which ${names.length > 1 ? 'aren’t' : 'isn’t'} loaded. Loading ${names.length > 1 ? 'them' : 'it'} uses more graphics memory and data. You can unload ${names.length > 1 ? 'them' : 'it'} when the tour ends.` }),
          go,
          el('div', { class: 'btn-group' }, el('button', { type: 'button', class: 'btn small', text: 'Start without', title: 'Stops there will show the flat map', onclick: answer(false) }), el('button', { type: 'button', class: 'btn small', text: 'Cancel', onclick: () => win.close() })),
        );
        go.focus();
      });
    }

    // ---- the list of tours, in the panel and in a window for the command ----
    async function fill(box) {
      box.replaceChildren(el('div', { class: 'note', text: 'Loading the tours…' }));
      try {
        const tours = await load();
        box.replaceChildren(
          ...tours.map((t) => {
            const minutes = Math.round(t.stops.reduce((sum, s) => sum + readingSeconds(stopText(s)) + 7, 0) / 60);
            const km = tourMetres(t) / 1000;
            return el(
              'button',
              { type: 'button', class: 'tours-card', onclick: () => api.start(t.id) },
              el('span', { class: 'tours-icon', text: t.icon, 'aria-hidden': 'true' }),
              el('span', { class: 'tours-about' }, el('b', { text: t.title }), el('small', { text: t.blurb }), el('small', { text: `${t.stops.length} stops, about ${minutes} minutes, ${km.toFixed(km < 10 ? 1 : 0)} km` })),
            );
          }),
        );
      } catch {
        box.replaceChildren(el('div', { class: 'note', text: 'The tours could not be loaded.' }), el('button', { type: 'button', class: 'btn small', text: 'Try again', onclick: () => fill(box) }));
      }
    }

    let chooser = null;
    function choose() {
      if (chooser) return;
      chooser = ui.window('tours-choose', { title: 'Guided tours', width: 340, position: 'centre', onClose: () => (chooser = null) });
      const box = el('div', { class: 'tours-list' });
      chooser.body.append(box);
      fill(box);
    }

    const sec = ui.section('tours', 'Tours', { group: 'explore', icon: '🎬', order: 22 });
    const list = el('div', { class: 'tours-list' });
    sec.body.append(list);
    sec.heading('While a tour plays');
    sec.toggle('Use each stop’s time and weather', 'tours.light', { hint: 'Your own settings come back when the tour ends' });
    sec.toggle('Drift slowly around each stop', 'tours.drift');
    sec.heading('Camera paths');
    sec.button('Open the camera path editor', () => api.openEditor(), { hint: 'Set keyframes, preview a smooth camera move and record it as a video' });
    sec.note('Facts are from Wikipedia, Historic England and the organisations themselves; each stop lists its sources.');

    let filled = false;
    const onOpen = () => {
      if (!sec.root.open || filled) return;
      filled = true;
      fill(list);
    };
    sec.root.addEventListener('toggle', onOpen);
    onOpen();

    const free = () => !ctx.webswing?.game;
    commands.add({ id: 'tours.start', title: 'Start a guided tour', icon: '🎬', hint: 'The waterfront, the Beatles, the docks, parks and more', keywords: 'tour guide visit sightseeing beatles docks university wirral', when: free, run: choose });
    commands.add({ id: 'tours.end', title: 'End the tour', icon: '⏹️', keywords: 'stop tour guide', when: () => !!api.player?.state, run: () => api.player.end() });
    commands.add({ id: 'tours.editor', title: 'Camera path editor', icon: '🎥', hint: 'Keyframes, smooth camera moves and video recording', keywords: 'camera path video record film movie animation keyframe flythrough', when: free, run: () => api.openEditor() });
    commands.add({ id: 'tours.keyframe', title: 'Add a camera keyframe', icon: '➕', hint: 'Adds the current view to the camera path', keywords: 'camera path keyframe view', when: free, run: async () => (await api.openEditor())?.add() });
  },
};
