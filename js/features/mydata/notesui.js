// Notes in the side panel: placing, drawing, freehand sketching, editing,
// moving, sharing by link. The data and its checks are in notes.js; drawing on
// the city is in draw.js.

import { createNotesView } from './draw.js';
import { store } from './store.js';
import { MAX_LINK, NOTE_COLORS, NOTE_TYPES, centreOf, cleanNote, decodeNotes, encodeNotes, getHashNotes, measureNote, moveNote, notesFromGeoJson, notesToLayer, setHashNotes, simplify } from './notes.js';

const ICONS = { pin: '📌', line: '〰️', area: '⬠', circle: '◯', sketch: '✏️' };
const nf = (v, d) => v.toLocaleString('en-GB', { maximumFractionDigits: d });
const metres = (m) => (m < 1000 ? `${nf(m, m < 10 ? 1 : 0)} m` : `${nf(m / 1000, 2)} km`);
const squares = (a) => (a < 1e4 ? `${nf(a, 0)} m²` : a < 1e6 ? `${nf(a / 1e4, 2)} ha` : `${nf(a / 1e6, 2)} km²`);

export function createNotes(ctx, { sec, heights, download }) {
  const { Cesium, scene, viewer, settings, ui, render } = ctx;
  const { el } = ui;
  let own = [], shared = [], loaded = null, view = null, selected = null, editor = null, deleted = null, saveTimer = 0, shareText = '';

  const on = () => settings.get('mydata.notes');
  const all = () => [...own, ...shared];
  const find = (id) => all().find((n) => n.id === id);
  const titleOf = (n) => n.title.trim() || n.text.trim().split('\n')[0].slice(0, 60) || NOTE_TYPES[n.type];

  // ---- storage ----
  function load() {
    loaded ??= store
      .notes()
      .then((list) => {
        // keep their ids out of it: cleanNote gives fresh ones, and nothing refers to the old
        own = [...list.map(cleanNote).filter(Boolean), ...own];
      })
      .catch((err) => {
        console.warn('[mydata] notes could not be read', err);
        ui.toast('Saved notes could not be read. New notes will last until you close the page.', { kind: 'warn', timeout: 6000 });
      })
      .then(list);
    return loaded;
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      load()
        .then(() => store.saveNotes(own))
        .catch((err) => {
          console.warn('[mydata] notes could not be saved', err);
          ui.toast("The notes could not be saved in this browser. Export them if you want to keep them.", { kind: 'warn', timeout: 6000 });
        });
    }, 250);
  }

  // ---- drawing on the city ----
  async function redraw() {
    if (!on() || !all().length) {
      view?.destroy();
      view = null;
      return;
    }
    const h = await heights();
    if (!on() || !all().length) return redraw();
    view ??= createNotesView(ctx, h.surface);
    view.set(all(), selected);
  }
  const changed = () => {
    list();
    redraw();
    save();
  };

  // ---- side panel ----
  const rows = el('div', { class: 'mydata-notes' });
  const extra = el('div', {});
  function list() {
    rows.replaceChildren(
      ...own.map((n) =>
        el(
          'div',
          { class: 'mydata-note' },
          el('span', { class: 'swatch', style: `background:${n.color}` }),
          el('button', { class: 'mydata-name', title: 'Go to this note', text: `${ICONS[n.type]} ${titleOf(n)}`, onclick: () => show(n.id, true) }),
          el('button', { class: 'mydata-icon', title: 'Edit', 'aria-label': `Edit ${titleOf(n)}`, text: '✎', onclick: () => edit(n.id) }),
        ),
      ),
    );
    if (!own.length) rows.append(el('div', { class: 'note', text: 'No notes yet. They stay in this browser unless you share them.' }));
    extra.replaceChildren();
    if (shared.length) {
      extra.append(
        el(
          'div',
          { class: 'mydata-report' },
          el('p', { text: `${shared.length} note${shared.length > 1 ? 's' : ''} came with the link you opened.` }),
          el('div', { class: 'btn-group' }, el('button', { class: 'btn small', text: 'Keep a copy', onclick: keepShared }), el('button', { class: 'btn small', text: 'Dismiss', onclick: dismissShared })),
        ),
      );
    }
    if (shareText) extra.append(el('input', { class: 'mydata-link', readonly: true, 'aria-label': 'Link to these notes', value: shareText, onfocus: (e) => e.target.select() }));
    if (deleted) extra.append(el('div', { class: 'btn-group' }, el('button', { class: 'btn small', text: `Undo delete (${titleOf(deleted)})`, onclick: undo })));
  }
  function undo() {
    if (!deleted) return;
    own.push(deleted);
    deleted = null;
    changed();
  }

  // ---- adding ----
  const HINT = {
    pin: 'Click where the note goes',
    line: 'Click along the line; double-click to finish',
    area: 'Click the corners of the area; double-click to finish',
    circle: 'Click the centre, then the edge',
  };
  const SKETCH = { pin: 'point', line: 'line', area: 'polygon', circle: 'circle' };
  const lonlat = (p) => [p.lon, p.lat];

  // ctx.tool.claim() does nothing when the same id claims again, so a second
  // 'mydata' tool would not end a running freehand session (which has the
  // camera locked): end it here first, every time.
  let endFreehand = null;
  const stopFreehand = () => endFreehand?.(false);

  async function shapeFor(type, color) {
    if (type === 'sketch') return freehand(color);
    stopFreehand();
    const pts = await ctx.sketch.draw('mydata', { type: SKETCH[type], hint: HINT[type], color });
    if (!pts) return null;
    if (type === 'pin') return { coords: lonlat(pts[0]), height: pts[0].height };
    if (type === 'circle') return { coords: lonlat(pts[0]), radius: pts.radius };
    return { coords: pts.map(lonlat) };
  }

  let lastColor = NOTE_COLORS[0];
  async function add(type = 'pin') {
    if (!Object.hasOwn(NOTE_TYPES, type)) return null;
    const shape = await shapeFor(type, lastColor);
    const n = shape && cleanNote({ type, color: lastColor, at: Date.now(), ...shape });
    if (shape && !n) ui.toast('That shape is too small to keep.', { kind: 'warn' });
    if (!n) return null;
    await load();
    own.push(n);
    shareText = '';
    settings.set('mydata.notes', true);
    changed();
    edit(n.id, true);
    return n;
  }

  /** Draw with the pointer held down; several strokes make one sketch. */
  function freehand(color) {
    stopFreehand();
    ctx.sketch.cancel();
    return new Promise((resolve) => {
      const strokes = [];
      let stroke = null, at = null, raf = 0, open = true;
      const { screenSpaceCameraController: cam, canvas } = scene;
      const inputs = cam.enableInputs;
      const lines = scene.primitives.add(new Cesium.PolylineCollection());
      const css = Cesium.Color.fromCssColorString(color).withAlpha(0.95);
      const cursor = canvas.style.cursor;

      const finish = (keep) => {
        if (!open) return;
        open = false;
        if (endFreehand === finish) endFreehand = null;
        cancelAnimationFrame(raf);
        handler.destroy();
        window.removeEventListener('keydown', key, true);
        bar.remove();
        scene.primitives.remove(lines);
        cam.enableInputs = inputs;
        canvas.style.cursor = cursor;
        ctx.tool.release('mydata');
        render.request();
        const coords = strokes.map((s) => simplify(s.pts.map((p) => lonlat(ctx.sketch.toPoint(p))), 0.4)).filter((s) => s.length > 1);
        resolve(keep && coords.length ? { coords } : null);
      };
      const undoStroke = () => {
        const s = strokes.pop();
        if (s) lines.remove(s.line);
        render.request();
      };
      const key = (e) => {
        if (e.key === 'Escape') finish(false);
        else if (e.key === 'Enter') finish(true);
        else if (e.key === 'Backspace') undoStroke();
        else return;
        e.preventDefault();
        e.stopPropagation();
      };
      const bar = el(
        'div',
        { class: 'sketch-hint' },
        el('span', { text: 'Hold the mouse button and draw. The view stays still until you finish.' }),
        el('button', { class: 'btn small', text: 'Undo', onclick: undoStroke }),
        el('button', { class: 'btn small', text: 'Done', onclick: () => finish(true) }),
        el('button', { class: 'btn small', text: 'Cancel', onclick: () => finish(false) }),
      );
      const extend = () => {
        raf = 0;
        const p = stroke && ctx.sketch.pickAt(at);
        if (!p) return;
        const last = stroke.pts[stroke.pts.length - 1];
        // a jump to something far behind the last point is the pen slipping past a roof edge: still one stroke
        if (last && Cesium.Cartesian3.distance(last, p) < 0.3) return;
        stroke.pts.push(p);
        if (stroke.pts.length > 1) {
          stroke.line.show = true;
          stroke.line.positions = stroke.pts.slice();
        }
        render.request();
      };

      cam.enableInputs = false;
      canvas.style.cursor = 'crosshair';
      document.getElementById('app-ui').append(bar);
      window.addEventListener('keydown', key, true);
      const handler = new Cesium.ScreenSpaceEventHandler(canvas);
      const T = Cesium.ScreenSpaceEventType;
      handler.setInputAction(({ position }) => {
        stroke = { pts: [], line: lines.add({ show: false, width: 5, material: Cesium.Material.fromType('Color', { color: css }) }) };
        strokes.push(stroke);
        at = Cesium.Cartesian2.clone(position);
        extend();
      }, T.LEFT_DOWN);
      handler.setInputAction(({ endPosition }) => {
        if (!stroke) return;
        at = Cesium.Cartesian2.clone(endPosition);
        raf ||= requestAnimationFrame(extend);
      }, T.MOUSE_MOVE);
      handler.setInputAction(() => {
        if (stroke && stroke.pts.length < 2) undoStroke(); // a click, not a stroke
        stroke = null;
      }, T.LEFT_UP);
      ctx.tool.claim('mydata', () => finish(false));
      endFreehand = finish;
    });
  }

  // ---- showing and editing ----
  function select(id) {
    if (selected === id) return;
    selected = id;
    if (view) view.set(all(), selected);
  }

  async function fly(n) {
    const h = await heights();
    const [lon, lat] = centreOf(n);
    const m = measureNote(n);
    const r = Math.max(60, n.radius || (m.perimeter ?? m.length ?? 0) / 4);
    viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(lon, lat, n.height ?? h.surface(lon, lat)), r), {
      duration: 1.5,
      offset: new Cesium.HeadingPitchRange(viewer.camera.heading, Cesium.Math.toRadians(-40), r * 4 + 150),
    });
  }

  function show(id, go) {
    const n = find(id);
    if (!n) return;
    settings.set('mydata.notes', true);
    const m = measureNote(n);
    const facts = { Length: m.length && metres(m.length), Area: m.area && squares(m.area), Perimeter: m.perimeter && metres(m.perimeter), Radius: n.radius && metres(n.radius), Added: n.at ? new Date(n.at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '' };
    const mine = own.includes(n);
    const body = ui.showInfo({
      title: titleOf(n),
      html: `<p class="muted">${mine ? 'Your note' : 'From the link you opened'}</p>${n.text ? `<p class="mydata-text">${ui.escape(n.text)}</p>` : ''}${Object.values(facts).some(Boolean) ? ui.propertiesTable(Object.fromEntries(Object.entries(facts).filter(([, v]) => v))) : ''}`,
    });
    if (mine) body.append(el('div', { class: 'btn-group' }, el('button', { class: 'btn small', text: 'Edit', onclick: () => edit(id) })));
    select(id);
    if (go) fly(n);
  }

  function edit(id, fresh) {
    const n = own.find((x) => x.id === id);
    if (!n) return;
    editor?.win.close();
    select(id);
    const win = ui.window('mydata-note', {
      title: `${fresh ? 'New' : 'Edit'} ${NOTE_TYPES[n.type].toLowerCase()}${n.type === 'pin' ? '' : ' note'}`,
      width: 300,
      onClose: () => {
        editor = null;
        select(null);
      },
    });
    editor = { id, win };
    const put = (patch) => {
      const i = own.findIndex((x) => x.id === id);
      if (i < 0) return;
      own[i] = { ...own[i], ...patch };
      shareText = '';
      changed();
    };
    const title = el('input', { type: 'text', value: n.title, maxlength: 120, placeholder: 'Title (shown on the map)', 'aria-label': 'Title' });
    title.addEventListener('input', () => put({ title: title.value }));
    title.addEventListener('keydown', (e) => e.key === 'Enter' && win.close());
    const text = el('textarea', { rows: 4, maxlength: 5000, placeholder: 'Anything you want to remember', 'aria-label': 'Text' });
    text.value = n.text;
    text.addEventListener('input', () => put({ text: text.value }));
    const custom = el('input', { type: 'color', value: n.color, title: 'Another colour' });
    const swatches = NOTE_COLORS.map((c) => el('button', { class: 'mydata-swatch', style: `background:${c}`, title: c, 'aria-label': `Colour ${c}`, 'data-c': c, onclick: () => paint(c) }));
    const paint = (c) => {
      lastColor = c;
      custom.value = c;
      for (const s of swatches) s.classList.toggle('on', s.dataset.c === c);
      put({ color: c });
    };
    custom.addEventListener('input', () => paint(custom.value));
    for (const s of swatches) s.classList.toggle('on', s.dataset.c === n.color);
    win.body.append(
      el(
        'div',
        { class: 'mydata-edit' },
        title,
        text,
        el('div', { class: 'mydata-swatches' }, swatches, custom),
        el(
          'div',
          { class: 'btn-group' },
          el('button', { class: 'btn small', text: 'Move', title: 'Click its new place on the map', onclick: () => move(id) }),
          n.type === 'pin' ? null : el('button', { class: 'btn small', text: 'Draw again', title: 'Keep the text, replace the shape', onclick: async () => {
            const shape = await shapeFor(n.type, own.find((x) => x.id === id)?.color || n.color);
            if (shape) put(shape);
          } }),
          el('button', { class: 'btn small', text: 'Delete', onclick: () => remove(id) }),
          el('button', { class: 'btn small', text: 'Done', onclick: () => win.close() }),
        ),
      ),
    );
    if (fresh) title.focus();
  }

  async function move(id) {
    const n = own.find((x) => x.id === id);
    if (!n) return;
    stopFreehand();
    const pts = await ctx.sketch.draw('mydata', { type: 'point', hint: n.type === 'pin' ? 'Click the new place' : 'Click where its middle should go', color: n.color });
    const i = own.findIndex((x) => x.id === id);
    if (!pts || i < 0) return;
    own[i] = moveNote(own[i], lonlat(pts[0]));
    if (n.type === 'pin') own[i].height = pts[0].height;
    changed();
  }

  function remove(id) {
    const i = own.findIndex((x) => x.id === id);
    if (i < 0) return;
    [deleted] = own.splice(i, 1);
    shareText = '';
    if (editor?.id === id) editor.win.close();
    ui.hideInfo();
    changed();
  }

  // ---- sharing ----
  function exportAs(format) {
    if (!all().length) return ui.toast('There are no notes to export yet.');
    const l = notesToLayer(all());
    const n = all();
    download('notes', format, l, undefined, { geojson: { metaliverpool: 'notes' }, kml: { name: 'Notes', title: (i) => titleOf(n[i]), text: (i) => n[i].text, color: (i) => n[i].color, opacity: 0.35 } });
  }
  async function share() {
    await load();
    if (!all().length) return ui.toast('There are no notes to share yet.');
    const packed = await encodeNotes(all());
    if (packed.length > MAX_LINK) {
      ui.toast('These notes are too long for a link, so they were saved as a file. Whoever you send it to can drop it on the map.', { timeout: 8000 });
      exportAs('geojson');
      return null;
    }
    const url = new URL(location.href);
    url.hash = setHashNotes(location.hash, packed);
    shareText = url.href;
    list();
    try {
      await navigator.clipboard.writeText(url.href);
      ui.toast('Link copied. Anyone who has it can read these notes.', { kind: 'success', timeout: 5000 });
    } catch {
      ui.toast('Copy the link from the side panel. Anyone who has it can read these notes.', { timeout: 6000 });
      sec.reveal();
    }
    return url.href;
  }
  const clearHash = () => history.replaceState(history.state, '', setHashNotes(location.hash, '') || location.pathname + location.search);

  let seen = '';
  async function fromHash() {
    const text = getHashNotes(location.hash);
    if (!text || text === seen) return;
    seen = text;
    try {
      const got = await decodeNotes(text);
      if (!got.length) throw new Error('The link has no notes in it.');
      await load();
      // Opening a link you made yourself shouldn't show every note twice
      const key = (n) => JSON.stringify([n.type, n.title, n.text, n.color, centreOf(n).map((v) => v.toFixed(5))]);
      const mine = new Set(own.map(key));
      shared = got.filter((n) => !mine.has(key(n)));
      settings.set('mydata.notes', true);
      if (shared.length) ui.toast(`${shared.length} note${shared.length > 1 ? 's' : ''} came with this link.`, { timeout: 5000 });
      list();
      redraw();
    } catch (err) {
      ui.toast(err.message, { kind: 'error', timeout: 7000 });
    }
  }
  function keepShared() {
    own.push(...shared);
    shared = [];
    clearHash();
    changed();
  }
  function dismissShared() {
    shared = [];
    clearHash();
    ui.hideInfo();
    list();
    redraw();
  }

  // ---- wiring ----
  sec.heading('Notes');
  sec.toggle('Show notes', 'mydata.notes', { cost: 'low', hint: 'Your notes and drawings on the city' });
  sec.buttons(Object.keys(NOTE_TYPES).map((t) => ({ label: `${ICONS[t]} ${NOTE_TYPES[t]}`, hint: t === 'pin' ? 'Place a note (Shift+N)' : t === 'sketch' ? 'Draw freehand on the city' : `Draw ${t === 'area' ? 'an' : 'a'} ${t} with a label`, onClick: () => add(t) })));
  sec.body.append(rows, extra);
  sec.buttons([
    { label: 'Share link', hint: 'Puts the notes inside a link. Nothing is uploaded.', onClick: share },
    { label: 'GeoJSON', hint: 'Export the notes. This file can be dropped back on the map.', onClick: () => exportAs('geojson') },
    { label: 'KML', hint: 'Export the notes for Google Earth', onClick: () => exportAs('kml') },
    { label: 'CSV', hint: 'Export the notes for a spreadsheet', onClick: () => exportAs('csv') },
  ]);
  settings.onChange('mydata.notes', async (v) => {
    if (v) await load();
    redraw();
  });
  window.addEventListener('hashchange', fromHash);
  ctx.events.on('info:hidden', () => !editor && select(null));
  list();

  return {
    load,
    refresh: redraw,
    add,
    edit,
    show,
    move,
    remove,
    undo,
    share,
    exportAs,
    fromHash,
    /** Add notes from a file exported here. Returns how many were added. */
    import(collection) {
      const got = notesFromGeoJson(collection);
      load().then(() => {
        own.push(...got);
        settings.set('mydata.notes', true);
        changed();
        if (got[0]) fly(got[0]);
      });
      return got.length;
    },
    /** Put plain note objects on the map (used by tests). */
    put(listOfNotes) {
      const got = listOfNotes.map(cleanNote).filter(Boolean);
      own.push(...got);
      settings.set('mydata.notes', true);
      changed();
      return got.map((n) => n.id);
    },
    get all() {
      return all();
    },
    get busy() {
      return !!view?.busy || !!saveTimer;
    },
  };
}
