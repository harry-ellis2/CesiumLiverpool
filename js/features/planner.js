// Scene planner: propose changes to the city and see them in place. Massing
// buildings, trees, vehicles, furniture, people and boats, and cleared sites,
// kept in named schemes in this browser.
//
//   planner/shapes.js  footprints, roofs, meshes, ray maths   (pure, tested)
//   planner/state.js   edits, undo, figures, file formats     (pure, tested)
//   planner/glb.js     glTF reading, instancing and writing   (pure, tested)
//   planner/assets.js  what can be placed
//   planner/render.js  drawing, and the hole in the photogrammetry
//   planner/handles.js drag handles
//   planner/panel.js   the window
//
// Cost: nothing while off, while "Existing" is chosen or while the scheme is
// empty (no primitives, listeners or data). Otherwise one batch for all buildings
// and ground plus one instanced model per kind of object, all static. A cleared
// site adds a short test to the photogrammetry shader.

import { isTyping } from '../core/commands.js';
import { ASSETS } from './planner/assets.js';
import { exportGlb } from './planner/glb.js';
import { createHandles } from './planner/handles.js';
import { createPanel, CSS, labelOf } from './planner/panel.js';
import { createRenderer } from './planner/render.js';
import { asRectangle, deltaEN, footprintFromLonLat, layoutRow, offsetLonLat, rectangle, toEN, wrapDeg } from './planner/shapes.js';
import * as S from './planner/state.js';

const STORE = 'cesiumLiverpool.planner.v1';
const TOOL = 'planner';

export default {
  id: 'planner',
  title: 'Planner',

  async init(ctx) {
    const { Cesium, scene, viewer, settings, ui, events, commands } = ctx;

    settings.define('planner.enabled', false);
    settings.define('planner.proposed', true); // false = the city as it is
    settings.define('planner.windows', true);
    settings.define('planner.treeDetail', 1, { presets: { low: 2, medium: 1, high: 0, ultra: 0 } }); // tree model level: 0 full, 2 lightest
    for (const [k, v] of Object.entries(S.ASSUMPTIONS)) settings.define(`planner.${k}`, v);

    document.head.append(ui.el('style', { 'data-feature': 'planner', text: CSS }));

    // ---- schemes ----

    let store = { schemes: [], active: null };
    try {
      const raw = localStorage.getItem(STORE);
      if (raw) store = S.deserialise(raw);
    } catch (err) {
      console.warn('[planner] saved schemes could not be read:', err.message);
      try {
        // set the unreadable text aside rather than writing over it
        localStorage.setItem(`${STORE}.unreadable`, localStorage.getItem(STORE));
      } catch {
        /* storage full or disabled: nothing more to do */
      }
    }
    if (!store.schemes.length) {
      const s = S.newScheme('Scheme 1');
      store = { schemes: [s], active: s.id };
    }
    const histories = new Map(); // scheme id -> History of its object lists
    const scheme = () => store.schemes.find((s) => s.id === store.active);
    const objects = () => scheme().objects;
    const history = () => {
      if (!histories.has(store.active)) histories.set(store.active, new S.History(objects()));
      return histories.get(store.active);
    };

    let saveTimer = 0;
    function writeStore() {
      clearTimeout(saveTimer);
      saveTimer = 0;
      try {
        localStorage.setItem(STORE, S.serialise(store.schemes, { active: store.active }));
      } catch {
        ui.toast('This browser has no room to save the planner. Save your schemes to a file.', { kind: 'warn' });
      }
    }
    const save = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(writeStore, 400);
    };
    window.addEventListener('pagehide', () => saveTimer && writeStore());

    let selection = []; // ids
    const selected = () => {
      const want = new Set(selection);
      return want.size ? objects().filter((o) => want.has(o.id)) : [];
    };

    // ---- drawing ----

    const renderer = createRenderer(ctx);
    let terrain = null;
    let warned = false;
    async function ground() {
      if (terrain) return terrain;
      try {
        terrain = await ctx.terrain.load();
      } catch (err) {
        if (!warned) {
          warned = true;
          console.warn('[planner] ground heights unavailable:', err.message);
          ui.toast('Ground heights could not be loaded, so objects sit where you click.', { kind: 'warn' });
        }
      }
      return terrain;
    }

    const visible = () => settings.get('planner.enabled') && settings.get('planner.proposed');
    let showRun = 0;
    /** Make the view and the window match the state. */
    async function refresh() {
      const run = ++showRun;
      const ids = new Set(objects().map((o) => o.id));
      selection = selection.filter((id) => ids.has(id));
      panel.update();
      syncKeys();
      if (!visible() || !ids.size) {
        handles.hide();
        renderer.stop();
        return;
      }
      if (!terrain) {
        await ground();
        if (run !== showRun) return;
        panel.update(); // the figures that need the ground model
      }
      renderer.start(terrain);
      renderer.show(objects());
      const sel = selected();
      if (sel.length) handles.show(sel);
      else handles.hide();
    }

    const handles = createHandles(ctx, {
      terrain: () => terrain,
      onLift: (list) => renderer.lift(list),
      onDrag: (list, rigid) => renderer.drag(list, rigid),
      onDrop(list) {
        const by = new Map(list.map((o) => [o.id, o]));
        const next = objects().map((o) => by.get(o.id) || o);
        renderer.drop(next);
        commit(next);
      },
      onCancel: () => renderer.drop(objects()),
    });

    // ---- edits ----

    function setObjects(list) {
      const s = scheme();
      s.objects = list;
      s.modified = new Date().toISOString();
      save();
      refresh();
    }
    function commit(list, key = null) {
      if (list.length > S.LIMITS.objects) {
        ui.toast(`A scheme can hold ${S.LIMITS.objects.toLocaleString('en-GB')} objects at most.`, { kind: 'warn' });
        return false;
      }
      history().push(list, key);
      setObjects(list);
      return true;
    }
    /** Replace the selected objects with fn(list), as one undo step (merged with quick repeats of `key`). */
    function edit(fn, key = null) {
      const sel = selected();
      if (!sel.length) return;
      const by = new Map(fn(sel).map((o) => [o.id, o]));
      commit(objects().map((o) => by.get(o.id) || o), key && `${key}:${selection.join()}`);
    }
    function add(list) {
      const clean = list.map(S.sanitiseObject).filter(Boolean);
      const was = selection;
      selection = clean.map((o) => o.id);
      if (commit([...objects(), ...clean])) return true;
      selection = was;
      return false;
    }
    function step(dir) {
      const h = history();
      if (!handles.dragging && (dir < 0 ? h.undo() : h.redo())) setObjects(h.state);
    }

    // ---- adding things ----

    /**
     * Show the planner and its window before adding anything. The ground model
     * starts loading, but clicking needn't wait for it: await ground() afterwards.
     */
    function ensureOn() {
      ctx.sketch.cancel(TOOL);
      settings.set('planner.enabled', true);
      settings.set('planner.proposed', true);
      panel.open();
      syncKeys();
      ground();
    }

    const at = (p) => [p.lon, p.lat];
    const heading = () => Cesium.Math.toDegrees(viewer.camera.heading);
    let lastBearing = null; // bearing the user last typed, reused for the next object of the same kind

    const NEW_BUILDING = { type: 'building', storeys: 6, floorH: 3.1, use: 'residential' };

    async function drawRing(base, opts) {
      ensureOn();
      const pts = await ctx.sketch.draw(TOOL, { type: 'polygon', ...opts });
      if (!pts) return null;
      await ground();
      const f = footprintFromLonLat(pts.map(at));
      if (!f) {
        ui.toast('That outline crosses itself or is too small. Try again.', { kind: 'warn' });
        return null;
      }
      const o = { ...base, ...f, id: S.newId('b') };
      o.h = S.baseHeight(o, terrain, pts);
      add([o]);
      return o.id;
    }
    const drawBuilding = () => drawRing(NEW_BUILDING, { hint: 'Click the corners of the building; double-click to finish' });
    const clearGround = () => drawRing({ type: 'site', surface: 'grass' }, { hint: 'Click round the area to clear; double-click to finish', color: '#ffb020' });

    async function placeShape(kind) {
      ensureOn();
      const pts = await ctx.sketch.draw(TOOL, { type: 'point', hint: kind === 'tower' ? 'Click where the tower goes' : 'Click where the block goes' });
      if (!pts) return null;
      await ground();
      const o = { ...NEW_BUILDING, id: S.newId('b'), lon: pts[0].lon, lat: pts[0].lat, rot: wrapDeg(heading() + 90), ring: rectangle(30, 18) };
      if (kind === 'tower') Object.assign(o, { ring: rectangle(45, 35), storeys: 20, use: 'mixed', shops: 2, podium: { storeys: 2, setback: 8 } });
      o.h = S.baseHeight(o, terrain, pts);
      add([o]);
      return o.id;
    }

    let asset = 'tree-lime';
    const gaps = new Map(); // asset -> spacing the user chose
    const gapOf = (id) => gaps.get(id) ?? ASSETS[id].gap;
    function setAsset(id) {
      if (id !== asset) lastBearing = null;
      asset = id;
      panel.update();
    }
    function propAt(id, lon, lat, h, rot) {
      const a = ASSETS[id];
      const scale = 1 + (Math.random() * 2 - 1) * (a.vary || 0); // no two trees are quite the same size
      return { id: S.newId('p'), type: 'prop', asset: id, lon, lat, h, raise: 0, rot: wrapDeg(rot), scale: +scale.toFixed(3) };
    }

    /** Place one object per click until the user stops. */
    async function place(id = asset) {
      setAsset(id);
      ensureOn();
      const a = ASSETS[id];
      for (;;) {
        const pts = await ctx.sketch.draw(TOOL, { type: 'point', hint: `Click to place: ${a.label.toLowerCase()}. Esc to stop` });
        if (!pts) return;
        // street furniture turns to face you; vehicles and boats point the way you're looking
        const rot = a.face === 'random' ? Math.random() * 360 : (lastBearing ?? heading() + (a.face === 'left' ? 180 : 0));
        if (!add([propAt(id, ...at(pts[0]), pts[0].height, rot)])) return;
      }
    }

    async function paintRow(id = asset, gap = gapOf(id)) {
      setAsset(id);
      ensureOn();
      const a = ASSETS[id];
      const pts = await ctx.sketch.draw(TOOL, { type: 'line', hint: `Draw a line to fill, one ${a.label.toLowerCase()} every ${gap} m; double-click to finish` });
      if (!pts) return null;
      await ground();
      const o = at(pts[0]);
      // how far each click is from the ground model: more than 3 m off means a roof, a bridge or a tree
      const off = pts.map((q) => q.height - (terrain?.ground(...at(q)) ?? NaN));
      const group = S.newId('g');
      add(
        layoutRow(pts.map((q) => deltaEN(o, at(q))), gap).map((s) => {
          const [lon, lat] = offsetLonLat(...o, s.x, s.y);
          const [p, q] = [pts[s.seg], pts[s.seg + 1]], [op, oq] = [off[s.seg], off[s.seg + 1]];
          const g = terrain?.ground(lon, lat) ?? NaN;
          const pOk = Math.abs(op) < 3, qOk = Math.abs(oq) < 3;
          const mix = (x, y) => x + (y - x) * s.t;
          const h = Number.isFinite(g) && (pOk || qOk) ? g + mix(pOk ? op : oq, qOk ? oq : op) : mix(p.height, q.height);
          const along = 90 - (s.yaw * 180) / Math.PI;
          return { ...propAt(id, lon, lat, h, a.face === 'random' ? Math.random() * 360 : a.face === 'left' ? along - 90 : along), group };
        }),
      );
      return group;
    }

    // ---- selecting ----

    function select(ids, extend = false) {
      if (extend) {
        const cur = new Set(selection);
        const all = ids.every((id) => cur.has(id));
        for (const id of ids) all ? cur.delete(id) : cur.add(id);
        selection = [...cur];
      } else selection = ids;
      if (selection.length) panel.open();
      refresh();
    }
    function onPick(picked, win, extend) {
      if (!visible() || !win) return;
      const id = renderer.idAt(picked, win);
      if (id) select([id], extend);
      else if (selection.length && !extend) select([]);
    }
    // Shift+click or Ctrl+click adds to (or takes from) the selection; main.js
    // passes the modifier with the 'pick' event.
    events.on('pick', (picked, win, mods) => onPick(picked, win, !!(mods?.shift || mods?.ctrl)));

    function remove() {
      const gone = new Set(selection);
      if (!gone.size) return;
      selection = [];
      commit(objects().filter((o) => !gone.has(o.id)));
    }
    function duplicate() {
      const sel = selected();
      if (sel.length) add(S.duplicateObjects(sel, terrain));
    }
    function onKey(e) {
      if (isTyping(e) || ctx.tool.active || handles.dragging) return;
      const k = e.key.toLowerCase();
      const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
      if (mod && k === 'z') step(e.shiftKey ? 1 : -1);
      else if (mod && k === 'y') step(1);
      else if (mod && k === 'd' && selection.length) duplicate();
      else if (e.key === 'Delete' && !mod && selection.length) remove();
      else return;
      e.preventDefault();
      e.stopPropagation();
    }
    let keysOn = false;
    /** Listen for keys only while the planner is on with its window open or something selected. */
    function syncKeys() {
      const want = !!settings.get('planner.enabled') && (panel.isOpen || selection.length > 0);
      if (want === keysOn) return;
      keysOn = want;
      const f = want ? 'addEventListener' : 'removeEventListener';
      window[f]('keydown', onKey, true);
    }

    function flyTo(ids = selection) {
      const want = new Set(ids);
      const pts = [];
      for (const o of objects()) {
        if (want.size && !want.has(o.id)) continue;
        const top = o.type === 'building' ? S.buildingFigures(o).height : o.type === 'prop' ? ASSETS[o.asset].box[5] * o.scale : 0;
        for (const q of o.ring || [[0, 0]]) {
          const c = offsetLonLat(o.lon, o.lat, ...toEN(q, o.rot));
          pts.push(Cesium.Cartesian3.fromDegrees(...c, o.h + o.raise), Cesium.Cartesian3.fromDegrees(...c, o.h + o.raise + top));
        }
      }
      if (!pts.length) return;
      const s = Cesium.BoundingSphere.fromPoints(pts);
      viewer.camera.flyToBoundingSphere(s, { duration: 1.2, offset: new Cesium.HeadingPitchRange(viewer.camera.heading, Cesium.Math.toRadians(-28), Math.max(25, s.radius * 3.2)) });
    }

    // ---- shadow check ----

    // The settings store saves every change, so the borrowed light and weather are
    // also kept under SHADOW_STORE until "Put back": a reload in between puts them
    // back at the next start-up instead of leaving the check's values as the user's.
    const SHADOW_STORE = `${STORE}.shadowCheck`;
    const SHADOW_KEYS = ['weather.mode', 'lighting.shadows', 'lighting.day', 'lighting.hour', 'lighting.mode', 'lighting.timelapse'];
    let before = null; // settings to put back
    function putBack(b) {
      const known = new Set(settings.keys());
      // the mode goes after the day and hour, which switch it to custom
      for (const k of SHADOW_KEYS) if (known.has(k) && b[k] !== undefined) settings.set(k, b[k]);
    }
    function shadowCheck(hour) {
      const year = new Date().getFullYear();
      const day = Math.round((Date.UTC(year, 2, 21) - Date.UTC(year, 0, 0)) / 864e5); // 21 March as a day of the year
      const want = { 'weather.mode': 'sunny', 'lighting.shadows': true, 'lighting.timelapse': false, 'lighting.mode': 'custom', 'lighting.day': day, 'lighting.hour': hour };
      if (!before) {
        before = Object.fromEntries(Object.keys(want).map((k) => [k, settings.get(k)]));
        try {
          localStorage.setItem(SHADOW_STORE, JSON.stringify(before));
        } catch {
          /* private browsing: only the reload safety net is lost */
        }
      }
      for (const [k, v] of Object.entries(want)) settings.set(k, v);
      panel.update();
    }
    function shadowReset() {
      if (!before) return;
      const b = before;
      before = null;
      putBack(b);
      localStorage.removeItem(SHADOW_STORE);
      panel.update();
    }
    // A shadow check left running when the page was closed: put the light back.
    events.on('app:ready', () => {
      let b = null;
      try {
        b = JSON.parse(localStorage.getItem(SHADOW_STORE) || 'null');
        localStorage.removeItem(SHADOW_STORE);
      } catch {
        /* nothing usable stored */
      }
      if (b && typeof b === 'object') putBack(b);
    });

    // ---- files ----

    function download(name, data, type) {
      const url = URL.createObjectURL(new Blob([data], { type }));
      ui.el('a', { href: url, download: name }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
    const fileName = (ext) => `${scheme().name.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().replace(/\s+/g, '-').toLowerCase() || 'scheme'}.${ext}`;

    /** Buildings and cleared ground of the current scheme as one .glb, or null. */
    async function glbOf() {
      const list = objects().filter((o) => o.type !== 'prop');
      if (!list.length) return null;
      await ground();
      const c = S.centreOf(list);
      const h = Math.min(...list.map((o) => o.h));
      const meshes = list.map((o) => {
        const m = renderer.meshOf(o, terrain);
        const [e, n] = deltaEN(c, at(o));
        const positions = [], normals = [];
        for (let i = 0; i < m.positions.length; i += 3) {
          const [x, y] = toEN([m.positions[i], m.positions[i + 1]], o.rot);
          positions.push(e + x, n + y, o.h + o.raise - h + m.positions[i + 2]);
          normals.push(...toEN([m.normals[i], m.normals[i + 1]], o.rot), m.normals[i + 2]);
        }
        return { name: labelOf(o), positions, normals, colors: m.colors, indices: m.indices };
      });
      return exportGlb(meshes, { scheme: scheme().name, longitude: +c[0].toFixed(7), latitude: +c[1].toFixed(7), ellipsoidHeight: +h.toFixed(2), axes: 'x east, y up, -z north, metres' });
    }

    function importText(text) {
      const got = S.deserialise(text);
      const room = S.LIMITS.schemes - store.schemes.length;
      if (!got.schemes.length) throw new Error('There are no schemes in that file.');
      if (room <= 0) throw new Error(`You already have ${S.LIMITS.schemes} schemes. Delete some first.`);
      const list = got.schemes.slice(0, room);
      for (const s of list) {
        s.id = S.newId('s');
        s.name = S.freeName(s.name, store.schemes);
        store.schemes.push(s);
      }
      settings.set('planner.enabled', true);
      settings.set('planner.proposed', true);
      switchTo(list[0].id);
      ui.toast(`Added ${list.length} scheme${list.length === 1 ? '' : 's'}${got.dropped ? `; ${got.dropped} object${got.dropped === 1 ? '' : 's'} could not be read` : ''}.`, { kind: got.dropped ? 'warn' : 'success' });
      flyTo([]);
    }
    async function importFile(file) {
      if (!file) return;
      try {
        if (file.size > 20e6) throw new Error('That file is too big to be a planner file.');
        importText(await file.text());
      } catch (err) {
        ui.toast(err.message, { kind: 'error', timeout: 6000 });
      }
    }

    function switchTo(id) {
      if (!store.schemes.some((s) => s.id === id)) return;
      store.active = id;
      selection = [];
      save();
      refresh();
    }
    function addScheme(name, list) {
      if (store.schemes.length >= S.LIMITS.schemes) {
        ui.toast(`You already have ${S.LIMITS.schemes} schemes. Delete some first.`, { kind: 'warn' });
        return;
      }
      const s = S.newScheme(S.freeName(name, store.schemes), list);
      store.schemes.push(s);
      switchTo(s.id);
    }

    // ---- what the window (and tests) use ----

    const p = {
      objects,
      scheme,
      schemes: () => store.schemes,
      selected,
      select,
      selectGroup: (g) => select(objects().filter((o) => o.group === g).map((o) => o.id)),
      assumptions: () => Object.fromEntries(Object.keys(S.ASSUMPTIONS).map((k) => [k, settings.get(`planner.${k}`)])),
      asset: () => asset,
      setAsset,
      gap: () => gapOf(asset),
      setGap(v) {
        if (v >= 0.5 && v <= 500) gaps.set(asset, v);
        panel.update();
      },
      add,
      update: (fn, key) => edit((list) => list.map((o) => S.sanitiseObject(fn(o)) || o), key),
      setHeight: (v) => edit((list) => list.map((o) => S.withHeight(o, v)), 'height'),
      setSize: (axis, v) =>
        edit(([o]) => {
          const r = asRectangle(o.ring);
          const k = v / (axis ? r.depth : r.width);
          return [S.withRing(o, o.ring.map(([x, y]) => (axis ? [x, y * k] : [x * k, y])), terrain) || o];
        }, `size${axis}`),
      turnTo(v) {
        lastBearing = wrapDeg(v);
        edit(([o]) => S.rotateObjects([o], v - o.rot, at(o), terrain), 'rot');
      },
      moveTo: (lon, lat) => edit(([o]) => S.moveObjects([o], ...deltaEN(at(o), [lon ?? o.lon, lat ?? o.lat]), terrain), 'position'),
      swapAsset: (id) => edit((list) => list.map((o) => S.sanitiseObject({ ...o, asset: id, colour: ASSETS[id].paint })), 'asset'),
      remove,
      duplicate,
      flyTo,
      undo: () => step(-1),
      redo: () => step(1),
      canUndo: () => history().past.length > 0,
      canRedo: () => history().future.length > 0,
      drawBuilding,
      placeShape,
      clearGround,
      place,
      paintRow,
      shadowCheck,
      shadowReset,
      shadowOn: () => !!before,
      switchTo,
      newScheme: () => addScheme(`Scheme ${store.schemes.length + 1}`, []),
      duplicateScheme: () => addScheme(scheme().name, objects()),
      rename(name) {
        const n = name.trim().slice(0, 60);
        const s = scheme();
        if (n && n !== s.name) s.name = S.freeName(n, store.schemes.filter((x) => x !== s));
        save();
        panel.update();
      },
      deleteScheme() {
        const gone = scheme();
        histories.delete(gone.id);
        store.schemes = store.schemes.filter((s) => s !== gone);
        if (!store.schemes.length) store.schemes.push(S.newScheme('Scheme 1'));
        switchTo(store.schemes[0].id);
      },
      exportJson: () => download('planner-schemes.json', S.serialise(store.schemes, { active: store.active }), 'application/json'),
      exportGeoJson: () => download(fileName('geojson'), JSON.stringify(S.toGeoJson(scheme(), p.assumptions()), null, 1), 'application/geo+json'),
      async exportGlb() {
        const g = await glbOf();
        if (g) download(fileName('glb'), g, 'model/gltf-binary');
        else ui.toast('Draw a building or clear some ground first. Placed models aren’t part of the 3D file.', { kind: 'warn' });
      },
      glbOf,
      importFile,
      importText,
      windowClosed() {
        ctx.sketch.cancel(TOOL);
        selection = [];
        refresh();
      },
      renderer,
      handles,
    };
    const panel = createPanel(ctx, p);
    ctx.planner = p; // for tests and the console

    // ---- side panel, commands, start ----

    function openWindow() {
      settings.set('planner.enabled', true);
      panel.open();
      syncKeys();
    }
    const sec = ui.section('planner', 'Planner', { group: 'tools', icon: '🏗️', order: 27 });
    sec.note('Try out new buildings, trees and street furniture in the 3D city, clear a site, and compare schemes.');
    sec.toggle('Planner', 'planner.enabled', { cost: 'low', hint: 'Draws the current scheme in the city' });
    sec.buttons([
      { label: 'Open the planner', onClick: openWindow },
      { label: 'Draw a building', onClick: drawBuilding, hint: 'Shift+B' },
    ]);
    sec.toggle('Show what’s proposed', 'planner.proposed', { hint: 'Off shows the city as it is now' });
    sec.toggle('Windows on building fronts', 'planner.windows', { hint: 'Off leaves plain walls with a line at every floor' });
    sec.select('Tree detail', 'planner.treeDetail', [{ value: 0, label: 'Full' }, { value: 1, label: 'Medium' }, { value: 2, label: 'Light' }], { cost: 'medium' });
    sec.note('Schemes are kept in this browser. Homes and jobs are rough estimates; you can change their assumptions in the planner window. Models: Quaternius and Kenney (CC0), tree textures from ambientCG (CC0), and shapes made for this project.');

    commands.add({ id: 'planner.draw', title: 'Draw a building', icon: '🏗️', hint: 'Planner: click out a footprint, then set its height', keywords: 'planner massing proposal tower block', keys: 'Shift+B', run: drawBuilding });
    commands.add({ id: 'planner.place', title: 'Place an object', icon: '🌳', hint: 'Planner: trees, vehicles, street furniture, people, boats', keywords: 'planner tree bench car bus spawn asset cone crane', run: () => place() });
    commands.add({ id: 'planner.open', title: 'Open the planner', icon: '🏗️', hint: 'Schemes, objects and figures', keywords: 'proposal development scheme design build', run: openWindow });

    settings.onChange('planner.enabled', (on) => {
      if (!on) {
        ctx.sketch.cancel(TOOL);
        shadowReset();
        panel.close();
      }
      refresh();
    });
    settings.onChange('planner.proposed', (on) => {
      if (!on) selection = [];
      refresh();
    });
    for (const k of Object.keys(S.ASSUMPTIONS)) settings.onChange(`planner.${k}`, () => panel.update());

    if (settings.get('planner.enabled')) refresh();
  },
};
