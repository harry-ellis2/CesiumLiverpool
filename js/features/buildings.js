// Building explorer: click any building in the 3D city for its name, use,
// height and age; colour the city by height or by use; a list of the tallest
// buildings that flies to each one.
//
//   buildings/format.js  the layout of data/buildings.bin.gz (tools/build-buildings.mjs)
//   buildings/tags.js    OpenStreetMap tags -> use, date, recorded height (used at build time)
//   buildings/geom.js    which building is at a point
//   buildings/height.js  height estimates from the 5 m city surface model
//   buildings/paint.js   colours, bands and the texture window
//   buildings/worker.js  works out the heights and paints the colour picture
//
// Outlines, names, uses and dates come from OpenStreetMap. Heights are
// estimates from the 3D model (ctx.terrain), and the panel says so. OSM has a
// build date for few buildings: the rest say "not recorded".
//
// Colouring: the worker paints the outlines into a picture of the area around
// the view (1-4k pixels square, by preset) and a small piece of the tileset
// shader (ctx.tileShader part 'buildings') tints whatever lies inside them.
// The picture is repainted when the camera stops far enough from where it was
// painted, never per frame. The selected building is drawn into the same
// picture.
//
// Cost: nothing until switched on. Then a 2.5 MB download, the surface model
// (shared with other features), about a second of work in a worker, and one
// texture lookup per tile pixel while colouring or a building is selected.
// Off: the shader piece, the worker and every listener are removed.
//
// For scripts and tests: ctx.buildings.ready() resolves when the data and heights
// are loaded; at(lon, lat), describe(b), select(b, { fly }), tallest(n).

import { makeFrame } from '../core/terrain.js';
import { decodeBuildings } from './buildings/format.js';
import { createIndex } from './buildings/geom.js';
import { USES } from './buildings/tags.js';
import { HEIGHT_BANDS, HEIGHT_COLORS, USE_GROUPS, USE_COLORS, heightBand, heightLabel, useGroupTable, selectColor, windowFor, windowOk, aboutMetres } from './buildings/paint.js';

const ID = 'buildings';
const TALLEST = 15;
const PICK_SLACK = 3; // m: a click on a wall just outside the mapped outline still counts

const CSS = `
.buildings-list { display: flex; flex-direction: column; gap: 2px; width: 100%; max-height: 330px; overflow-y: auto; }
.buildings-list button { display: grid; grid-template-columns: 22px 1fr auto; gap: 6px; align-items: baseline; padding: 4px 6px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.buildings-list button:hover, .buildings-list button.buildings-on { background: var(--bg-2); }
.buildings-list button.buildings-on { color: var(--accent); }
.buildings-list .buildings-rank { color: var(--muted); text-align: right; }
.buildings-list .buildings-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.buildings-list .buildings-h { color: var(--muted); font-variant-numeric: tabular-nums; }
.buildings-card dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; margin: 0 0 8px; }
.buildings-card dt { color: var(--muted); }
.buildings-card dd { margin: 0; }
.buildings-card .note { margin-top: 6px; }
`;

export default {
  id: ID,
  title: 'Building explorer',
  async init(ctx) {
    const { Cesium, scene, settings, ui, render, events, commands, terrain } = ctx;
    const { el } = ui;
    document.head.append(el('style', { 'data-feature': ID, text: CSS }));

    settings.define('buildings.enabled', false);
    settings.define('buildings.colour', 'height'); // 'none' | 'height' | 'use'
    settings.define('buildings.detail', 2048, { presets: { low: 1024, medium: 2048, high: 2048, ultra: 4096 } }); // colour picture, pixels square

    // ---- state ----
    let on = false;
    let data = null; // decoded buildings + { meta, frame, index, top, roof }
    let loading = null;
    let worker = null;
    let job = 0;
    let selected = -1;
    let win = null; // the window of the picture on the GPU
    let drawing = false, drawAgain = false;
    let removeMoveEnd = null;
    let texture = null;
    let shaderOn = false;
    const pending = new Map(); // job -> { resolve, reject }

    // ---- section ----
    const sec = ui.section(ID, 'Building explorer', { icon: '🏢', order: 53, group: 'data' });
    sec.toggle('Building explorer', 'buildings.enabled', { cost: 'low', hint: 'Click a building for its name, use, height and age' });
    sec.select('Colour by', 'buildings.colour', [
      { value: 'none', label: 'Nothing (click only)' },
      { value: 'height', label: 'Height (estimated)' },
      { value: 'use', label: 'Use' },
    ]);
    const status = el('div', { class: 'note' });
    const listHead = el('div', { class: 'subheading', text: 'Tallest buildings (estimated)' });
    const list = el('div', { class: 'buildings-list' });
    const listNote = el('div', {
      class: 'note',
      text: 'Heights are estimates from the 3D city model, measured on a 5 m grid from the ground to the highest roof. Thin spires and masts are mostly missed, so official heights can differ.',
    });
    const credit = el('div', { class: 'note' });
    // Shown while the draped census map takes the clicks (see censusHasClicks below).
    const censusNote = el('div', {
      class: 'note',
      hidden: true,
      text: 'Clicks on buildings go to the census map while it is draped with "Click an area for its profile" on. Turn that off, raise its blocks or switch the census map off to click buildings.',
    });
    const wrap = el('div', { style: 'display:flex;flex-direction:column;gap:6px;width:100%' }, censusNote, status, listHead, list, listNote, credit);
    sec.body.append(el('div', { class: 'row' }, wrap));

    // ---- data ----
    // Each switch-on is one generation and switching off ends it, so a load that
    // is still downloading or waiting for the surface model stops at its next
    // step instead of starting a worker (or asking one that is gone). The
    // download itself is shared and kept for next time.
    let gen = 0;
    let decoding = null;
    const cancelled = () => Object.assign(new Error('stopped'), { cancelled: true });
    async function load(my) {
      if (!data) await (decoding ??= decode().finally(() => (decoding = null)));
      if (my !== gen) throw cancelled();
      startWorker();
      if (!data.top) {
        const t = await terrain.load();
        if (my !== gen) throw cancelled();
        const { top, roof } = await ask({ type: 'heights', terrain: t.buffers() });
        if (my !== gen) throw cancelled();
        data.top = top;
        data.roof = roof;
        sendClasses();
      }
      return data;
    }
    async function decode() {
      const [meta, res] = await Promise.all([
        fetch('data/buildings.json').then((r) => {
          if (!r.ok) throw new Error(`data/buildings.json: HTTP ${r.status}`);
          return r.json();
        }),
        fetch('data/buildings.bin.gz'),
      ]);
      if (!res.ok) throw new Error(`data/buildings.bin.gz: HTTP ${res.status}`);
      const bytes = new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
      const d = decodeBuildings(meta, bytes);
      d.meta = meta;
      d.frame = makeFrame(meta.origin, meta.curvature);
      d.index = createIndex(d);
      d.useGroup = useGroupTable(meta.uses);
      data = d;
    }

    function startWorker() {
      if (worker || !data) return;
      worker = new Worker(new URL('./buildings/worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data: m }) => {
        const p = pending.get(m.job);
        pending.delete(m.job);
        if (m.type === 'error') p?.reject(new Error(m.message));
        else p?.resolve(m);
      };
      worker.onerror = (e) => {
        console.error(`[feature:${ID}] worker`, e.message);
        for (const p of pending.values()) p.reject(new Error('worker failed'));
        pending.clear();
      };
      const { count, xy, vertStart, ringStart, box } = data;
      worker.postMessage({ type: 'geometry', count, xy, vertStart, ringStart, box });
      sendClasses();
    }
    function stopWorker() {
      worker?.terminate();
      worker = null;
      for (const p of pending.values()) p.reject(new Error('stopped'));
      pending.clear();
    }
    function ask(msg, transfer) {
      const id = ++job;
      return new Promise((resolve, reject) => {
        if (!worker) return reject(new Error('stopped')); // switched off meanwhile
        pending.set(id, { resolve, reject });
        worker.postMessage({ ...msg, job: id }, transfer || []);
      });
    }

    // ---- what each building is coloured ----
    function colourMode() {
      return settings.get('buildings.colour');
    }
    function sendClasses() {
      if (!worker || !data) return;
      const mode = colourMode();
      if (mode === 'height' && !data.top) return; // heights still coming
      const classes = new Uint8Array(data.count);
      let palette = [];
      if (mode === 'height') {
        palette = HEIGHT_COLORS;
        for (let b = 0; b < data.count; b++) classes[b] = heightBand(data.top[b]) + 1;
      } else if (mode === 'use') {
        palette = USE_COLORS;
        for (let b = 0; b < data.count; b++) classes[b] = data.useGroup[data.use[b]] + 1;
      }
      worker.postMessage({ type: 'classes', classes, palette, select: selectColor(mode) }, [classes.buffer]);
      win = null; // repaint
    }
    function showLegend() {
      const mode = colourMode();
      if (!on || !data || mode === 'none') return ui.removeLegend(ID);
      if (mode === 'height') {
        ui.legend(ID, { title: 'Building height (estimated)', items: HEIGHT_BANDS.map((_, k) => ({ color: HEIGHT_COLORS[k], label: heightLabel(k) })) });
      } else {
        ui.legend(ID, { title: 'Building use (OpenStreetMap)', items: USE_GROUPS.map((g, k) => ({ color: USE_COLORS[k], label: g.label })) });
      }
    }

    // ---- the colour picture and the shader piece ----
    function wantPicture() {
      return on && !!data && !!worker && (colourMode() !== 'none' || selected >= 0);
    }
    /** The window the camera wants: centred on the ground point at the middle of the screen. */
    function wantedWindow() {
      const cam = scene.camera;
      const carto = Cesium.Cartographic.fromCartesian(cam.positionWC);
      const mid = new Cesium.Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight / 2);
      const hit = cam.pickEllipsoid(mid, scene.globe.ellipsoid);
      let cx, cy;
      const altitude = Math.max(50, carto.height - 40);
      if (hit && Cesium.Cartesian3.distance(hit, cam.positionWC) < altitude * 8) {
        const c = Cesium.Cartographic.fromCartesian(hit);
        [cx, cy] = data.frame.toLocal(Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude));
      } else {
        [cx, cy] = data.frame.toLocal(Cesium.Math.toDegrees(carto.longitude), Cesium.Math.toDegrees(carto.latitude));
      }
      return windowFor(cx, cy, altitude);
    }
    async function repaint(force = false) {
      if (!wantPicture()) return setShader(false);
      const want = wantedWindow();
      if (!force && windowOk(win, want)) return;
      if (drawing) {
        drawAgain = true;
        return;
      }
      drawing = true;
      try {
        const px = settings.get('buildings.detail');
        const m = await ask({ type: 'draw', win: want, px, selected, alpha: 0.85 });
        if (!wantPicture()) return;
        texture = new Cesium.TextureUniform({
          typedArray: m.pixels,
          width: m.px,
          height: m.px,
          pixelFormat: Cesium.PixelFormat.RGBA,
          pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE,
          repeat: false,
          minificationFilter: Cesium.TextureMinificationFilter.LINEAR,
          magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
        });
        win = m.win;
        setShader(true);
      } catch (err) {
        if (err.message !== 'stopped') console.warn(`[feature:${ID}] paint failed`, err);
      } finally {
        drawing = false;
        if (drawAgain) {
          drawAgain = false;
          repaint(true);
        }
      }
    }

    // ECEF -> the local east/north frame of the data (as terrain.js frame.toLocal)
    let frameUniforms = null;
    function frameOf() {
      if (frameUniforms) return frameUniforms;
      const o = data.meta.origin;
      const enu = Cesium.Transforms.eastNorthUpToFixedFrame(Cesium.Cartesian3.fromDegrees(o.lon, o.lat, 0));
      frameUniforms = {
        origin: Cesium.Matrix4.getTranslation(enu, new Cesium.Cartesian3()),
        rot: Cesium.Matrix3.transpose(Cesium.Matrix4.getMatrix3(enu, new Cesium.Matrix3()), new Cesium.Matrix3()),
      };
      return frameUniforms;
    }
    const GLSL = `
    vec3 bdP = u_bdRot * (fsInput.attributes.positionWC - u_bdOrigin);
    vec2 bdUV = (bdP.xy - u_bdWin.xy) / u_bdWin.z;
    if (bdUV.x > 0.0 && bdUV.y > 0.0 && bdUV.x < 1.0 && bdUV.y < 1.0) {
        vec4 bdC = texture(u_bdTex, bdUV);
        if (bdC.a > 0.01) {
            // keep some of the light and shade of the scan under the colour,
            // around the colour's own brightness so pale stone doesn't wash it out
            float bdL = sqrt(dot(material.diffuse, vec3(0.2126, 0.7152, 0.0722)));
            vec3 bdT = pow(bdC.rgb, vec3(2.2)) * clamp(0.75 + 0.9 * (bdL - 0.55), 0.45, 1.15);
            material.diffuse = mix(material.diffuse, bdT, bdC.a * u_bdWin.w);
        }
    }`;
    function setShader(want) {
      if (!want) {
        if (shaderOn) ctx.tileShader.remove(ID);
        shaderOn = false;
        texture = null;
        win = null;
        render.request();
        return;
      }
      const winVec = new Cesium.Cartesian4(win.x, win.y, win.size, 0.9);
      if (shaderOn) {
        // same GLSL: only the values change, no shader rebuild
        ctx.tileShader.setUniform('u_bdTex', texture);
        ctx.tileShader.setUniform('u_bdWin', winVec);
        return;
      }
      const U = Cesium.UniformType;
      const f = frameOf();
      ctx.tileShader.set(ID, {
        uniforms: {
          u_bdTex: { type: U.SAMPLER_2D, value: texture },
          u_bdWin: { type: U.VEC4, value: winVec },
          u_bdOrigin: { type: U.VEC3, value: f.origin },
          u_bdRot: { type: U.MAT3, value: f.rot },
        },
        glsl: GLSL,
      });
      shaderOn = true;
      render.request();
    }

    // ---- describing a building ----
    const str = (table, i) => data.strings[table][i] || '';
    const fmtCount = (n) => n.toLocaleString('en-GB');
    function describe(b) {
      const use = USES[data.use[b]];
      const label = str('labels', data.label[b]);
      const name = str('names', data.name[b]);
      const [lon, lat] = centreOf(b);
      return {
        index: b,
        name,
        title: name || label || 'Building',
        use: use.id === 'unknown' ? '' : use.id === 'other' ? label : label && label !== use.label ? `${label} (${use.label.toLowerCase()})` : use.label,
        top: data.top ? data.top[b] : NaN,
        roof: data.roof ? data.roof[b] : NaN,
        recordedHeight: data.height[b],
        levels: data.levels[b],
        date: str('dates', data.date[b]),
        osm: `https://www.openstreetmap.org/${data.relation[b] ? 'relation' : 'way'}/${data.id[b]}`,
        lon,
        lat,
      };
    }
    function centreOf(b) {
      const bx = data.box;
      return data.frame.toLonLat((bx[b * 4] + bx[b * 4 + 2]) / 2, (bx[b * 4 + 1] + bx[b * 4 + 3]) / 2);
    }
    function heightText(i) {
      if (!data.top) return 'Working it out…';
      if (!Number.isFinite(i.top)) return 'Not available here (outside the 3D model)';
      const roof = Number.isFinite(i.roof) && i.top - i.roof >= 3 ? `, main roof ${aboutMetres(i.roof)}` : '';
      return `${aboutMetres(i.top)} at the highest point${roof} (estimate)`;
    }
    function showCard(b) {
      const i = describe(b);
      const e = ui.escape;
      const recorded = [];
      if (i.recordedHeight > 0) recorded.push(`${+i.recordedHeight.toFixed(1)} m`);
      if (i.levels) recorded.push(`${i.levels} ${i.levels === 1 ? 'floor' : 'floors'}`);
      const html = `<div class="buildings-card"><dl>
<dt>Use</dt><dd>${i.use ? e(i.use) : 'Not recorded'}</dd>
<dt>Height</dt><dd>${e(heightText(i))}</dd>
${recorded.length ? `<dt>Recorded</dt><dd>${e(recorded.join(', '))} (in OpenStreetMap)</dd>` : ''}
<dt>Built</dt><dd>${i.date ? `${e(i.date)} (as recorded in OpenStreetMap)` : 'Not recorded'}</dd>
</dl>
<div class="note">Height estimated from the 3D city model on a 5 m grid, from the ground to the roof. Outline, name, use and date: © OpenStreetMap contributors (ODbL). <a href="${e(i.osm)}" target="_blank" rel="noopener">See it on OpenStreetMap</a></div></div>`;
      ui.showInfo({ title: i.title, html });
      shownCard = b;
    }
    let shownCard = -1;

    function select(b, { fly = false, card = true } = {}) {
      if (!data) return;
      selected = b;
      if (card && b >= 0) showCard(b);
      if (b >= 0 && fly) flyTo(b);
      renderList();
      listenCamera();
      repaint(true);
    }
    function flyTo(b) {
      const bx = data.box;
      const r = Math.max(20, Math.hypot(bx[b * 4 + 2] - bx[b * 4], bx[b * 4 + 3] - bx[b * 4 + 1]) / 2);
      const [lon, lat] = centreOf(b);
      const t = terrain.ready;
      const ground = t ? t.ground(lon, lat) : 50;
      const top = data.top && Number.isFinite(data.top[b]) ? data.top[b] : 20;
      const centre = Cesium.Cartesian3.fromDegrees(lon, lat, (Number.isFinite(ground) ? ground : 50) + top / 2);
      const range = Math.max(180, r * 3, top * 2.6);
      scene.camera.flyToBoundingSphere(new Cesium.BoundingSphere(centre, r), {
        offset: new Cesium.HeadingPitchRange(scene.camera.heading, Cesium.Math.toRadians(-28), range),
        duration: 2,
      });
    }

    // ---- tallest list ----
    let tallestCache = null;
    function tallest(n = TALLEST) {
      if (!data?.top) return [];
      if (!tallestCache) {
        const order = [];
        for (let b = 0; b < data.count; b++) if (Number.isFinite(data.top[b])) order.push(b);
        const size = (b) => (data.box[b * 4 + 2] - data.box[b * 4]) * (data.box[b * 4 + 3] - data.box[b * 4 + 1]);
        order.sort((a, b) => data.top[b] - data.top[a] || size(a) - size(b));
        // A tower is often mapped inside (or cut out of) the outline of its
        // podium, and then both reach the tower's height: list only the tower.
        tallestCache = [];
        for (const b of order) {
          if (tallestCache.length >= 100) break;
          const dup = tallestCache.some((k) => {
            if (Math.abs(data.top[k] - data.top[b]) > 3) return false;
            const x = (data.box[k * 4] + data.box[k * 4 + 2]) / 2, y = (data.box[k * 4 + 1] + data.box[k * 4 + 3]) / 2;
            return x >= data.box[b * 4] && x <= data.box[b * 4 + 2] && y >= data.box[b * 4 + 1] && y <= data.box[b * 4 + 3];
          });
          if (!dup) tallestCache.push(b);
        }
      }
      return tallestCache.slice(0, n);
    }
    function renderList() {
      if (!data?.top) {
        list.replaceChildren();
        return;
      }
      list.replaceChildren(
        ...tallest().map((b, k) => {
          const i = describe(b);
          const btn = el(
            'button',
            { class: b === selected ? 'buildings-on' : '', title: `${i.title}: fly there`, onclick: () => select(b, { fly: true }) },
            el('span', { class: 'buildings-rank', text: `${k + 1}` }),
            el('span', { class: 'buildings-name', text: i.name || (i.use ? `Unnamed (${(str('labels', data.label[b]) || USES[data.use[b]].label).toLowerCase()})` : 'Unnamed building') }),
            el('span', { class: 'buildings-h', text: aboutMetres(i.top) }),
          );
          return btn;
        }),
      );
    }
    function renderStatus(text) {
      if (text) {
        status.textContent = text;
        return;
      }
      if (!data) {
        status.textContent = 'Switch on, then click any building in the 3D city.';
        return;
      }
      const s = data.meta.stats;
      const pc = (n) => (n / data.count < 0.01 ? 'under 1%' : `${Math.round((n / data.count) * 100)}%`);
      status.textContent =
        `Click any building. ${fmtCount(data.count)} buildings from OpenStreetMap: ${pc(s.named)} have a name, ` +
        `${pc(s.use)} a recorded use and ${pc(s.date)} a recorded build date, so most say "not recorded".`;
      credit.textContent = `Outlines and details © OpenStreetMap contributors (ODbL), data of ${data.meta.osmDate || 'unknown date'}.`;
    }
    const showListParts = (show) => {
      for (const n of [listHead, list, listNote]) n.style.display = show ? '' : 'none';
    };

    // ---- camera: repaint when it stops somewhere new (not per frame) ----
    function listenCamera() {
      const want = wantPicture();
      if (want && !removeMoveEnd) removeMoveEnd = scene.camera.moveEnd.addEventListener(() => repaint());
      else if (!want && removeMoveEnd) {
        removeMoveEnd();
        removeMoveEnd = null;
      }
    }

    // ---- clicks ----
    const isTileset = (p) => !!p && (ctx.tilesets.includes(p.primitive) || ctx.tilesets.includes(p.tileset) || ctx.tilesets.includes(p.content?.tileset));
    function at(lon, lat) {
      if (!data) return -1;
      const [x, y] = data.frame.toLocal(lon, lat);
      return data.index.at(x, y, PICK_SLACK);
    }
    // The draped census map is not what a click picks (it shades the tiles), so
    // a click on it reaches us as a tile click too. While that map answers
    // clicks, it has them; turn its "Click an area" off, raise its blocks, or
    // switch it off to click buildings. (Raised blocks are picked themselves.)
    const censusHasClicks = () =>
      !!ctx.census && settings.get('census.enabled') && settings.get('census.click') && settings.get('census.mode') !== 'raised';
    const showCensusNote = () => (censusNote.hidden = !(settings.get('buildings.enabled') && censusHasClicks()));
    // Census starts after this feature, so its keys may not be defined yet: listening is fine, reading waits for app:ready.
    for (const k of ['buildings.enabled', 'census.enabled', 'census.click', 'census.mode']) settings.onChange(k, showCensusNote);
    events.on('app:ready', showCensusNote);
    events.on('pick', (picked, pos) => {
      if (!on || !data || !pos) return;
      if (isTileset(picked) && censusHasClicks()) {
        if (selected >= 0) select(-1, { card: false });
        if (shownCard >= 0) ui.hideInfo();
        return;
      }
      if (!isTileset(picked)) {
        // another feature's marker: its card replaces ours, so drop the highlight
        if (picked && selected >= 0) {
          shownCard = -1;
          select(-1, { card: false });
        }
        return;
      }
      const p = scene.pickPositionSupported ? scene.pickPosition(pos) : null;
      if (!p) return;
      const c = Cesium.Cartographic.fromCartesian(p);
      const b = at(Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude));
      if (b >= 0) select(b);
      else if (selected >= 0) {
        select(-1, { card: false });
        if (shownCard >= 0) ui.hideInfo();
      }
    });
    events.on('info:hidden', () => {
      shownCard = -1;
      if (on && selected >= 0) select(-1, { card: false });
    });

    // ---- on / off ----
    async function enable() {
      if (on) return;
      on = true;
      const my = ++gen;
      renderStatus(data ? '' : 'Loading the buildings…');
      showListParts(true);
      try {
        if (!data?.top) {
          const p = (loading = load(my));
          p.catch(() => {}).finally(() => loading === p && (loading = null));
          await p;
        } else startWorker();
        if (my !== gen) return;
        renderStatus();
        renderList();
        showLegend();
        listenCamera();
        repaint(true);
      } catch (err) {
        // switched off meanwhile (switching on again started its own load)
        if (my !== gen || err.cancelled) return;
        console.error(`[feature:${ID}] load failed`, err);
        renderStatus('The building data could not be loaded. Check the connection and switch on again.');
        ui.toast('Building explorer: data could not be loaded', { kind: 'warn' });
        stopWorker();
      }
    }
    function disable() {
      on = false;
      gen++; // a load still running stops at its next step
      stopWorker();
      selected = -1;
      if (removeMoveEnd) {
        removeMoveEnd();
        removeMoveEnd = null;
      }
      setShader(false);
      ui.removeLegend(ID);
      if (shownCard >= 0) ui.hideInfo();
      showListParts(false);
      renderStatus();
      render.setAnimating(ID, false); // never set; here for certainty
    }
    settings.onChange('buildings.enabled', (v) => (v ? enable() : disable()));
    settings.onChange('buildings.colour', () => {
      if (!on || !data) return;
      sendClasses();
      showLegend();
      listenCamera();
      repaint(true);
    });
    settings.onChange('buildings.detail', () => on && repaint(true));

    // ---- commands ----
    const turnOn = () => {
      if (!settings.get('buildings.enabled')) settings.set('buildings.enabled', true);
      sec.reveal();
    };
    commands.add({ id: 'buildings.explore', title: 'Building explorer', icon: '🏢', hint: 'Click a building for its name, use, height and age', keywords: 'buildings tallest height age use skyscraper tower', run: turnOn });
    const colourBy = (mode) => () => {
      settings.set('buildings.colour', mode);
      turnOn();
    };
    commands.add({ id: 'buildings.byHeight', title: 'Colour buildings by height', icon: '🏢', keywords: 'tall storeys', run: colourBy('height') });
    commands.add({ id: 'buildings.byUse', title: 'Colour buildings by use', icon: '🏢', keywords: 'homes shops offices land use', run: colourBy('use') });

    // ---- for scripts and tests ----
    ctx.buildings = {
      get on() {
        return on;
      },
      get selected() {
        return selected;
      },
      get window() {
        return win && { ...win };
      },
      get shader() {
        return shaderOn;
      },
      /** Resolves (true) once the data and heights are in, if switched on. */
      async ready() {
        // a load cancelled by off/on is replaced by a new one: wait for the last
        while (loading) {
          const p = loading;
          await p.catch(() => {});
          if (loading === p) break;
        }
        return !!data?.top;
      },
      at,
      describe: (b) => (data && b >= 0 ? describe(b) : null),
      select: (b, opts) => select(b, opts),
      tallest: (n) => tallest(n).map(describe),
    };

    showListParts(false);
    renderStatus();
    if (settings.get('buildings.enabled')) enable();
  },
};
