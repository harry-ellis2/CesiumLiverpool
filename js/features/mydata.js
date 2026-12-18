// "My data & notes": drop a GeoJSON, TopoJSON, KML, KMZ, GPX, CSV, WKT or
// shapefile on the page to see it on the 3D city, style it, search its table
// and export it; and write notes and drawings on the city.
//
// Nothing is uploaded. Layers and notes are kept in this browser's IndexedDB.
// The only things that leave it are a postcode column the user agrees to look
// up (api.postcodes.io), a link the user pastes, and notes the user chooses to
// put in a link.
//
//   mydata/parse.js      file -> layer (base, csv, json, kml, xml, wkt, shapefile, zip, osgb: pure)
//   mydata/importui.js   import window, column check, drop overlay (worker.js for big files)
//   mydata/draw.js       the primitives      mydata/layerui.js   style and table windows
//   mydata/notes.js      note data           mydata/notesui.js   note editing and sharing
//   mydata/style.js, export.js, store.js     colours and filters, writing files, IndexedDB
//
// Cost: nothing until something is imported or a note is shown; then see draw.js.
// Layers come back after a reload only if they were left on.

import { eachCoord } from './mydata/base.js';
import { anchorOf, createLayerView } from './mydata/draw.js';
import { toCsv, toGeoJson, toKml } from './mydata/export.js';
import { openImporter } from './mydata/importui.js';
import { openStyle, openTable } from './mydata/layerui.js';
import { createNotes } from './mydata/notesui.js';
import { newId } from './mydata/notes.js';
import { store } from './mydata/store.js';
import { cleanStyle, display } from './mydata/style.js';

const FALLBACK_GROUND = 60; // ellipsoid metres: a typical street, if the surface model can't be loaded

const CSS = `
.mydata-layer { margin: 6px 0; padding: 6px 8px; background: var(--bg-2); border-radius: 6px; }
.mydata-layer .toggle { min-width: 0; }
.mydata-layer .label, .mydata-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mydata-meta { color: var(--muted); font-size: 11px; margin: 3px 0 5px 38px; }
.mydata-layer .btn-group .btn { padding: 3px 6px; font-size: 11.5px; }
.mydata-note { display: flex; align-items: center; gap: 6px; padding: 2px 0; }
.mydata-notes { max-height: 220px; overflow-y: auto; margin: 4px 0; }
.mydata-note .swatch { width: 10px; height: 10px; border-radius: 50%; flex: none; }
.mydata-name { flex: 1; min-width: 0; text-align: left; font: inherit; color: var(--text); background: none; border: 0; padding: 2px 0; cursor: pointer; }
.mydata-name:hover { color: var(--accent); }
.mydata-icon { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 13px; padding: 2px 6px; border-radius: 4px; }
.mydata-icon:hover { color: var(--text); background: var(--bg-3); }
.mydata-link { width: 100%; box-sizing: border-box; margin: 4px 0; }
.mydata-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.mydata-drop { display: flex; flex-direction: column; gap: 4px; width: 100%; padding: 22px 12px; font: inherit; color: var(--text); background: var(--bg-2); border: 2px dashed var(--primary); border-radius: 8px; cursor: pointer; }
.mydata-drop:hover { background: var(--bg-3); }
.mydata-drop span { color: var(--muted); font-size: 11.5px; }
.mydata-paste, .mydata-edit textarea, .mydata-edit input[type='text'], .mydata-field input[type='text'], .mydata-filter input, .mydata-link {
  font: inherit; color: var(--text); background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px; padding: 5px 8px;
}
.mydata-paste, .mydata-edit textarea { width: 100%; box-sizing: border-box; resize: vertical; margin-bottom: 8px; }
.mydata-edit { display: flex; flex-direction: column; gap: 8px; }
.mydata-edit textarea { margin: 0; }
.mydata-swatches { display: flex; align-items: center; gap: 6px; }
.mydata-swatch { width: 22px; height: 22px; padding: 0; border-radius: 50%; border: 2px solid transparent; background-clip: padding-box; cursor: pointer; }
.mydata-swatch.on { border-color: var(--text); }
.mydata-swatches input, .mydata-field input[type='color'] { width: 34px; height: 24px; padding: 0; border: 0; background: none; cursor: pointer; }
.mydata-busy { display: flex; align-items: center; gap: 10px; padding: 14px 4px; }
.mydata-report { margin: 0 0 8px; padding: 6px 10px; background: var(--bg-2); border-left: 3px solid var(--accent); border-radius: 4px; overflow-wrap: anywhere; }
.mydata-report.warn { border-color: var(--warn); }
.mydata-report.bad { border-color: var(--danger); }
.mydata-report p { margin: 3px 0; }
.mydata-report ul { margin: 4px 0; padding-left: 18px; font-size: 11.5px; }
.mydata-bad { color: var(--warn); }
.mydata-field { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
.mydata-field > span:first-child { flex: 0 0 40%; }
.mydata-field > select, .mydata-field > input[type='text'] { flex: 1; min-width: 0; max-width: none; }
.mydata-range { flex: 1; display: flex; align-items: center; gap: 6px; min-width: 0; }
.mydata-range input { flex: 1; min-width: 0; }
.mydata-range output { min-width: 44px; text-align: right; color: var(--accent); font-variant-numeric: tabular-nums; }
.mydata-filter { display: flex; flex-wrap: wrap; gap: 6px; }
.mydata-filter select, .mydata-filter input { flex: 1 1 110px; min-width: 0; max-width: none; }
.mydata-preview { overflow-x: auto; margin: 6px 0; border: 1px solid var(--bg-3); border-radius: 6px; scrollbar-width: thin; }
.mydata-preview table { border-collapse: collapse; font-size: 11.5px; }
.mydata-preview th, .mydata-preview td { max-width: 180px; padding: 3px 8px; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mydata-preview th { color: var(--muted); font-weight: 500; background: var(--bg-2); }
.mydata-preview .used { background: rgba(99, 91, 255, 0.28); color: var(--text); }
.mydata-actions { display: flex; gap: 6px; }
.mydata-actions .btn.small { width: auto; }
.mydata-actions .btn:disabled { opacity: 0.45; cursor: default; }
.mydata-bar { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.mydata-search { margin: 0; flex: 0 1 240px; }
.mydata-scroll { height: 218px; overflow: auto; border: 1px solid var(--bg-3); border-radius: 6px; scrollbar-width: thin; scrollbar-color: var(--bg-3) transparent; }
.mydata-head { position: sticky; top: 0; z-index: 1; display: flex; background: var(--bg-2); }
.mydata-th { display: flex; gap: 4px; flex: none; box-sizing: border-box; height: 24px; align-items: center; padding: 0 8px; font: inherit; font-size: 11.5px; color: var(--muted); background: none; border: 0; cursor: pointer; overflow: hidden; }
.mydata-th span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mydata-th i { font-style: normal; font-size: 9px; }
.mydata-th.on, .mydata-th:hover { color: var(--text); }
.mydata-rows { position: relative; }
.mydata-tr { position: absolute; left: 0; display: flex; height: 24px; cursor: pointer; font-size: 11.5px; border-top: 1px solid rgba(255, 255, 255, 0.05); box-sizing: border-box; }
.mydata-tr span { flex: none; box-sizing: border-box; padding: 0 8px; line-height: 23px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mydata-tr span.n { text-align: right; font-variant-numeric: tabular-nums; }
.mydata-tr:hover { background: rgba(99, 91, 255, 0.18); }
.mydata-tr.on { background: rgba(99, 91, 255, 0.45); }
.mydata-sum { margin-top: 8px; }
.mydata-sum summary { cursor: pointer; font-weight: 600; }
.mydata-sum .mydata-field { max-width: 340px; }
.mydata-overlay { position: fixed; inset: 0; z-index: 3000; display: grid; place-items: center; background: rgba(37, 35, 45, 0.78); pointer-events: none; }
.mydata-overlay > div { display: flex; flex-direction: column; gap: 8px; padding: 46px 60px; text-align: center; color: var(--text); border: 3px dashed var(--accent); border-radius: 16px; font-size: 13px; }
.mydata-overlay b { font: 600 22px var(--font-head); }
`;

const int = (n) => n.toLocaleString('en-GB');
const bytes = (n) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} kB` : `${(n / 1e6).toFixed(1)} MB`);

/** Roughly what a layer takes up in storage. */
function sizeOf({ rows, geoms }) {
  let n = 0;
  for (const g of geoms) eachCoord(g, (c) => (n += 6 + c.length * 9));
  for (const r of rows) for (const v of r) n += typeof v === 'string' ? v.length + 6 : 9;
  return n;
}

export default {
  id: 'mydata',
  title: 'My data & notes',

  async init(ctx) {
    const { Cesium, viewer, settings, ui, events, render, commands } = ctx;
    const { el } = ui;
    document.head.append(el('style', { 'data-feature': 'mydata', text: CSS }));

    settings.define('mydata.layersOn', ''); // ids of the layers left showing, comma separated
    settings.define('mydata.notes', false);

    const sec = ui.section('mydata', 'My data & notes', { group: 'tools', icon: '📥', order: 28 });
    const layers = []; // { id, name, format, on, style, count, size, bounds, data?, view? }
    let styleWin = null, tableWin = null; // { layer, ... } while open
    let picked = null; // { layer, i }

    // ---- heights, from the city surface model ----
    let heightsReady = null;
    function heights() {
      heightsReady ??= ctx.terrain.load().then(
        (t) => {
          // outside the model there are no 3D tiles either: lie on the globe
          const or0 = (v) => (Number.isFinite(v) ? v : 0);
          return { surface: (lon, lat) => or0(t.surface(lon, lat)), ground: (lon, lat) => or0(t.ground(lon, lat)) };
        },
        (err) => {
          console.warn('[mydata] no surface model, using one height for everything', err);
          heightsReady = null;
          return { surface: () => FALLBACK_GROUND, ground: () => FALLBACK_GROUND };
        },
      );
      return heightsReady;
    }

    // ---- storage ----
    let listed = null;
    function loadList() {
      listed ??= store
        .layers()
        .then((metas) => {
          for (const m of metas) if (!layers.some((l) => l.id === m.id)) layers.push({ ...m, on: false, stored: true });
        })
        .catch((err) => console.warn('[mydata] saved layers could not be listed', err))
        .then(drawList);
      return listed;
    }
    const meta = ({ id, name, format, style, count, size, bounds }) => ({ id, name, format, style, count, size, bounds });
    const timers = new Map();
    function saveMeta(layer) {
      if (!layer.stored) return;
      clearTimeout(timers.get(layer.id));
      timers.set(
        layer.id,
        setTimeout(() => {
          timers.delete(layer.id);
          if (layers.includes(layer)) store.save(meta(layer)).catch((err) => console.warn('[mydata] style not saved', err));
        }, 400),
      );
    }
    const remember = () => settings.set('mydata.layersOn', layers.filter((l) => l.on && l.stored).map((l) => l.id).join(','));

    // ---- showing layers ----
    async function setOn(layer, on) {
      layer.on = on;
      drawList();
      if (!on) {
        if (styleWin?.layer === layer) styleWin.close();
        if (tableWin?.layer === layer) tableWin.close();
        if (picked?.layer === layer) ui.hideInfo();
        layer.view?.destroy();
        layer.view = null;
        if (layer.stored) layer.data = null; // it can be read again
        ui.removeLegend(`mydata-${layer.id}`);
        remember();
        drawList();
        render.request();
        return;
      }
      try {
        if (!layer.data) {
          const d = await store.data(layer.id);
          if (!d) throw new Error('its data is no longer in this browser');
          if (!layer.on) return;
          layer.data ??= { columns: d.columns, rows: d.rows, geoms: d.geoms };
        }
        const h = await heights();
        if (!layer.on || layer.view || !layer.data) return;
        layer.style = cleanStyle(layer.style, layer.data.columns);
        layer.view = createLayerView(ctx, layer.data, h.surface, h.ground);
        redraw(layer);
        remember();
      } catch (err) {
        console.error('[mydata] could not show the layer', err);
        ui.toast(`"${layer.name}" could not be shown: ${err.message}`, { kind: 'error', timeout: 6000 });
        layer.on = false;
        layer.view?.destroy();
        layer.view = null;
      }
      drawList();
    }

    function redraw(layer) {
      if (!layer.view) return;
      layer.view.update(layer.style);
      const { style: s } = layer;
      const items = layer.view.legend;
      const tall = s.extrudeBy ? `Block height: ${s.extrudeBy.slice(0, 60)}` : '';
      if (items.length || tall) ui.legend(`mydata-${layer.id}`, { title: [layer.name, s.colorBy].filter(Boolean).join(': ').slice(0, 120), items: tall ? [...items, { color: 'transparent', label: tall }] : items });
      else ui.removeLegend(`mydata-${layer.id}`);
      if (styleWin?.layer === layer) styleWin.refresh();
    }

    const redrawTimers = new Map();
    /** Sliders fire many times a second: redraw at most every 80 ms. */
    function restyled(layer) {
      saveMeta(layer);
      if (redrawTimers.has(layer)) return;
      redrawTimers.set(
        layer,
        setTimeout(() => {
          redrawTimers.delete(layer);
          if (!layer.view) return;
          const before = layer.view.keep;
          redraw(layer);
          if (tableWin?.layer === layer && layer.view.keep.some((v, i) => v !== before[i])) tableWin.refresh();
          drawList();
        }, 80),
      );
    }

    // ---- importing ----
    const PALETTE = ctx.charts.COLORS;
    async function addLayer(result) {
      await loadList();
      const data = { columns: result.layer.columns, rows: result.layer.rows, geoms: result.layer.geoms };
      const layer = {
        id: newId(),
        name: result.name.slice(0, 120) || 'Layer',
        format: result.format,
        on: true,
        stored: false,
        style: cleanStyle({ color: PALETTE[layers.length % PALETTE.length], outline: data.geoms.length <= 5000, opacity: data.geoms.some((g) => /Polygon/.test(g.type)) ? 0.5 : undefined }, data.columns),
        count: data.geoms.length,
        size: sizeOf(data),
        bounds: result.layer.bounds,
        data,
      };
      layers.push(layer);
      try {
        await store.add(meta(layer), data);
        layer.stored = true;
      } catch (err) {
        console.warn('[mydata] layer not saved', err);
        ui.toast(`"${layer.name}" is too big to save in this browser, so it will be gone when you close the page.`, { kind: 'warn', timeout: 7000 });
      }
      sec.root.open = true;
      await setOn(layer, true);
      const [w, s, e, n] = layer.bounds;
      if (w < -2.4 && e > -3.6 && s < 53.8 && n > 53) zoomTo(layer);
      else ui.toast(`"${layer.name}" is not near Liverpool (${((s + n) / 2).toFixed(2)}, ${((w + e) / 2).toFixed(2)}). Use Zoom to go there.`, { kind: 'warn', timeout: 7000 });
      return layer;
    }

    function flySphere(coords, minRadius, heightsNow) {
      const pts = coords.map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, heightsNow.surface(lon, lat)));
      const sphere = Cesium.BoundingSphere.fromPoints(pts);
      sphere.radius = Math.max(sphere.radius, minRadius);
      viewer.camera.flyToBoundingSphere(sphere, {
        duration: 1.5,
        offset: new Cesium.HeadingPitchRange(viewer.camera.heading, Cesium.Math.toRadians(-45), sphere.radius * 2.1),
      });
    }
    async function zoomTo(layer) {
      const h = await heights();
      let [w, s, e, n] = layer.bounds;
      // A single bad row can stretch the box over the country: go by the middle 96 % of points
      const at = layer.view?.anchors;
      if (at?.length > 50) {
        const q = (k, f) => at.map((c) => c[k]).sort((a, b) => a - b)[Math.floor((at.length - 1) * f)];
        if (e - w > 3 * (q(0, 0.98) - q(0, 0.02)) || n - s > 3 * (q(1, 0.98) - q(1, 0.02))) [w, s, e, n] = [q(0, 0.02), q(1, 0.02), q(0, 0.98), q(1, 0.98)];
      }
      flySphere([[w, s], [e, s], [e, n], [w, n]], 120, h);
    }

    // ---- one feature ----
    function unpick() {
      if (!picked) return;
      picked.layer.view?.select(-1);
      if (tableWin?.layer === picked.layer) tableWin.reveal(-1);
      picked = null;
    }
    async function pickFeature(layer, i, fly) {
      if (!layer.data || !layer.view) return;
      if (picked?.layer !== layer) unpick();
      picked = { layer, i };
      layer.view.select(i);
      if (tableWin?.layer === layer) tableWin.reveal(i);
      const { columns, rows, geoms } = layer.data;
      const row = rows[i];
      const c = columns.findIndex((x) => x.name === layer.style.labelBy);
      const n = c >= 0 ? c : columns.findIndex((x) => /^(name|title|label)$|name$/i.test(x.name));
      const title = (n >= 0 && display(row[n]).slice(0, 120)) || `Feature ${int(i + 1)}`;
      ui.showInfo({
        title,
        html: `<p class="muted">${ui.escape(layer.name)}</p><div class="mydata-text">${ui.propertiesTable(Object.fromEntries(columns.map((x, k) => [x.name, typeof row[k] === 'number' ? display(row[k]) : row[k]])))}</div>`,
      });
      if (!fly) return;
      const h = await heights();
      const coords = [];
      eachCoord(geoms[i], (p) => coords.push(p));
      flySphere(coords.length > 1 ? coords : [anchorOf(geoms[i])], 110, h);
    }

    events.on('pick', (p) => {
      const id = p?.id;
      if (id?.mydataNote) {
        unpick();
        return notes.show(id.mydataNote);
      }
      const layer = id?.mydata && layers.find((l) => l.data === id.mydata);
      if (layer) pickFeature(layer, id.i);
      else unpick();
    });
    events.on('info:hidden', unpick);

    // ---- windows ----
    function showStyle(layer) {
      styleWin?.close();
      const w = openStyle(ctx, layer, {
        apply: () => restyled(layer),
        rename: (name) => {
          layer.name = name;
          restyled(layer);
          drawList();
        },
        onClose: () => (styleWin = null),
      });
      styleWin = { ...w, layer };
    }
    function showTable(layer) {
      tableWin?.close();
      const w = openTable(ctx, layer, { pick: (i, fly = true) => pickFeature(layer, i, fly), onClose: () => (tableWin = null) });
      tableWin = { ...w, layer };
      if (picked?.layer === layer) tableWin.reveal(picked.i);
    }

    // ---- export ----
    /** options: extra members for GeoJSON, and toKml's options. */
    function download(name, format, layer, rows, options = {}) {
      const [text, type] =
        format === 'kml'
          ? [toKml(layer, rows, { name, ...options.kml }), 'application/vnd.google-earth.kml+xml']
          : format === 'csv'
            ? [toCsv(layer, rows), 'text/csv;charset=utf-8']
            : [toGeoJson(layer, rows, options.geojson), 'application/geo+json'];
      const url = URL.createObjectURL(new Blob([text], { type }));
      const a = el('a', { href: url, download: `${name.replace(/[^\p{L}\p{N} _-]+/gu, '_').trim().slice(0, 80) || 'layer'}.${format}` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      return text;
    }
    function exportLayer(layer, format) {
      const { keep } = layer.view;
      const rows = [];
      keep.forEach((v, i) => v && rows.push(i));
      if (!rows.length) return void ui.toast('The filter hides every feature, so there is nothing to export.', { kind: 'warn' });
      const text = download(layer.name, format, layer.data, rows, { kml: { color: layer.view.colorOf, opacity: layer.style.opacity } });
      if (rows.length < keep.length) ui.toast(`Exported the ${int(rows.length)} features the filter shows, out of ${int(keep.length)}.`, { timeout: 5000 });
      return text;
    }

    // ---- side panel ----
    const listEl = el('div', {});
    let confirming = null, exporting = null;
    async function removeLayer(layer) {
      await setOn(layer, false);
      const i = layers.indexOf(layer);
      if (i >= 0) layers.splice(i, 1);
      drawList();
      if (layer.stored) await store.remove(layer.id).catch((err) => console.warn('[mydata] not removed from storage', err));
    }
    function drawList() {
      listEl.replaceChildren(
        ...layers.map((l) => {
          const input = el('input', { type: 'checkbox' });
          input.checked = l.on;
          input.addEventListener('change', () => setOn(l, input.checked));
          const btn = (text, hint, onclick) => el('button', { class: 'btn small', text, title: hint, onclick });
          const sure = confirming === l;
          return el(
            'div',
            { class: 'mydata-layer', 'data-layer': l.id },
            el('label', { class: 'toggle' }, input, el('span', { class: 'switch' }), el('span', { class: 'label', text: l.name, title: l.name })),
            el('div', { class: 'mydata-meta', text: `${int(l.count)} feature${l.count === 1 ? '' : 's'} · ${l.format} · about ${bytes(l.size)}${l.stored ? '' : ' · not saved'}` }),
            el(
              'div',
              { class: 'btn-group' },
              l.view && [
                btn('Zoom', 'Fly to the layer', () => zoomTo(l)),
                btn('Style', 'Colours, labels, height and filter', () => showStyle(l)),
                btn('Table', 'Every row, with search and statistics', () => showTable(l)),
                btn('Export', 'Save as GeoJSON, KML or CSV', () => {
                  exporting = exporting === l ? null : l;
                  drawList();
                }),
              ],
              btn(sure ? 'Remove for good?' : 'Remove', 'Delete the layer from this browser', () => {
                if (sure) {
                  confirming = null;
                  return removeLayer(l);
                }
                confirming = l;
                drawList();
                setTimeout(() => confirming === l && ((confirming = null), drawList()), 4000);
              }),
            ),
            l.view && exporting === l ? el('div', { class: 'btn-group', style: 'margin-top:4px' }, ['GeoJSON', 'KML', 'CSV'].map((f) => btn(f, `Save as ${f}`, () => exportLayer(l, f.toLowerCase())))) : null,
          );
        }),
      );
      const size = layers.reduce((a, l) => a + (l.stored ? l.size : 0), 0);
      total.textContent = size ? `Saved layers take about ${bytes(size)} in this browser. They stay until you remove them or clear the site's data.` : '';
    }

    const importer = openImporter(ctx, { onLayer: addLayer, onNotes: (r) => notes.import(r.collection) });
    const total = el('div', { class: 'note' });
    sec.note('See your own data on the city. Files are read in this browser and never uploaded.');
    sec.button('Import data…', () => importer.open(), { hint: 'GeoJSON, TopoJSON, KML, KMZ, GPX, CSV, WKT or a shapefile. You can also drop a file anywhere.' });
    sec.body.append(listEl, total);
    const notes = createNotes(ctx, { sec, heights, download });

    commands.add({ id: 'mydata.import', title: 'Import a data file', icon: '📥', hint: 'GeoJSON, KML, GPX, CSV, shapefile…', keywords: 'upload open add layer geojson topojson kml kmz gpx csv shapefile wkt my data', run: () => importer.open() });
    commands.add({ id: 'mydata.note', title: 'Add a note', icon: '📌', hint: 'Click a place and write something', keywords: 'annotation comment pin label', keys: 'Shift+N', run: () => notes.add('pin') });
    commands.add({ id: 'mydata.area', title: 'Draw an area note', icon: '⬠', hint: 'Outline an area and label it', keywords: 'annotation polygon region', run: () => notes.add('area') });

    // Saved layers are only looked up when the section is opened or something was left on
    const peek = () => {
      if (!sec.root.open) return;
      loadList();
      notes.load();
    };
    sec.root.addEventListener('toggle', peek);
    if (sec.root.open) peek();

    const left = settings.get('mydata.layersOn');
    async function restore() {
      notes.fromHash();
      if (settings.get('mydata.notes')) notes.load().then(() => settings.get('mydata.notes') && notes.refresh());
      if (!left) return;
      await loadList();
      const ids = new Set(String(left).split(','));
      for (const l of layers.filter((x) => ids.has(x.id))) await setOn(l, true);
      remember(); // forget ids whose data has gone
    }
    if (ctx.ready) restore();
    else events.on('app:ready', restore);

    ctx.mydata = { layers, notes, importFiles: importer.files, importText: importer.text, setOn, remove: removeLayer, restyle: restyled, showStyle, showTable, pickFeature, exportLayer, zoomTo };
  },
};
