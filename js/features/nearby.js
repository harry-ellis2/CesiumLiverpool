// Nearby: Wikipedia articles about places near the view, as a list and map
// pins, with a short summary and the article's picture when one is opened.
// Separately (its own switch, off by default), photos from Wikimedia Commons
// that have no article, each shown with its author and licence.
//
//   nearby/model.js   the requests, reading the answers, credits as plain text,
//                     link checks, radius and result limits (tested)
//   nearby/geo.js     the visible part of the canvas, where screen points land
//                     on the ground, the screen grid for "Fit the view" (tested)
//   citydata/         fetching with timeouts, map points, panel pieces
//
// Settings: nearby.enabled (articles), nearby.commons (photos), nearby.radius
// (metres; 0 fits the search to the view), nearby.max (5-500, for articles and
// photos separately).
//
// The middle of the view is what is under the middle of the part of the canvas
// not covered by the side panel: the 3D city there (depth pick), else the
// globe, else the ellipsoid. A set range searches the nearest results around
// it. "Fit the view" splits the visible canvas into 3 x 2 cells and searches
// each cell's ground footprint (geosearch's bbox), then takes results from the
// cells in turn, so pins spread over the whole view instead of bunching where
// one search happens to centre.
//
// Fetching: only once the camera has settled (half a second after it stops),
// only if the view has moved to a new search area (searches snap to a grid
// about 1/25 of the viewing distance wide), and never twice for the same area
// (cached; a cached search for more results answers one for fewer). Commons
// picture details come 50 at a time, only for the photos shown. Slider changes
// wait until the slider rests. A new search cancels one still running. The
// article picture and summary are fetched only when an article is opened.
// Requests are anonymous: no cookies, no referrer, nothing about the user or
// this app.
//
// Cost: nothing while both switches are off (no camera listener, no requests,
// no primitives). On: two point collections of at most 500 points each, names
// on a dozen of them; the panel lists 50 at a time. No work per frame.
//
// For scripts and tests: ctx.nearby.refresh(), .articles(), .photos(), .open(id), .view(), .state, .busy.

import {
  articlesUrl, photosUrl, photoInfoUrl, summaryUrl, parseArticles, parseSpots, parsePhotos, parseSummary, articleUrl, searchFor, fmtDistance, distance, clampResults, photoAsk, covers,
  MAX_RADIUS, MAX_RESULTS, DEFAULT_RESULTS, RESULT_STEPS, INFO_BATCH, stepIndex,
} from './nearby/model.js';
import { visibleRect, groundHit, screenCells, boxOf, snapBox, snapStep, toLocal, inPolygon, roundRobin, declutter } from './nearby/geo.js';
import { getJson, lru, pool } from './citydata/net.js';
import { heightFn, createPoints, pickedData, onCameraIdle, flyTo } from './citydata/map.js';
import { ensureCss, propsTable, link, note } from './citydata/panel.js';

const ID = 'nearby';
const LABELS = 12; // the nearest articles get a name on the map (spaced out, see declutter)
const SHOW_PHOTOS = 12; // in the panel; all of them are on the map
const PAGE = 50; // articles listed in the panel at a time ("Show more" for the next)
const SLIDER_WAIT = 400; // ms after a slider stops before searching again
const FIT_COLS = 3, FIT_ROWS = 2; // "Fit the view" searches this grid of screen cells
const FIT_REACH = 8000; // m from the middle of the view that "Fit the view" reaches (keeps each box within geosearch's size limit)
const PARALLEL = 3; // requests at once

const CSS = `
.nearby-status { display: flex; align-items: center; gap: 7px; width: 100%; min-height: 18px; font-size: 12px; color: var(--muted); }
.nearby-status .spinner { display: none; }
.nearby-status.busy { color: var(--text); }
.nearby-status.busy .spinner { display: inline-block; }
.nearby-status.error { color: var(--warn); }
.nearby-status .btn { width: auto; margin-left: auto; flex: none; white-space: nowrap; }
.nearby-status span:not(.spinner) { flex: 1; min-width: 0; }
.nearby-list { transition: opacity 0.15s; }
.nearby-list.stale { opacity: 0.45; pointer-events: none; }
.nearby-empty { display: block; padding: 4px 6px; color: var(--muted); font-size: 11.5px; line-height: 1.4; }
.nearby-photos { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; width: 100%; }
.nearby-photo { display: flex; flex-direction: column; gap: 2px; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; min-width: 0; }
.nearby-photo img { width: 100%; aspect-ratio: 4 / 3; object-fit: cover; border-radius: 5px; background: var(--bg-2); }
.nearby-photo small { color: var(--muted); font-size: 10.5px; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nearby-photo:hover img, .nearby-photo:focus-visible img { outline: 2px solid var(--accent); }
.nearby-card img { display: block; width: 100%; max-height: 300px; object-fit: contain; border-radius: 6px; background: var(--bg-2); margin: 4px 0 6px; }
.nearby-card .nearby-extract { font-size: 12.5px; line-height: 1.45; }
.nearby-figure { margin: 4px 0 6px; }
.nearby-figure img { margin: 0 0 3px; height: auto; }
.nearby-figure.loading { display: flex; align-items: center; justify-content: center; height: 140px; border-radius: 6px; background: var(--bg-2); }
.nearby-credit { font-size: 11.5px; color: var(--muted); }
.nearby-list .nearby-more { display: block; margin: 4px 6px; padding: 4px 6px; border: 1px solid var(--bg-3); border-radius: 5px; color: var(--accent); text-align: center; }
.legend .nearby-busy { display: flex; align-items: center; gap: 6px; margin-top: 4px; font-size: 11.5px; }
`;

export default {
  id: ID,
  title: 'Nearby on Wikipedia',
  async init(ctx) {
    const { settings, ui, charts, events, commands, render } = ctx;
    const { el } = ui;
    ensureCss(ui);
    document.head.append(el('style', { 'data-feature': ID, text: CSS }));

    settings.define('nearby.enabled', false); // articles
    settings.define('nearby.commons', false); // photos with no article (replaces nearby.photos, which was on with the articles)
    settings.define('nearby.radius', 0); // m; 0 = fit the view
    settings.define('nearby.max', DEFAULT_RESULTS); // of each kind

    const ARTICLE = charts.COLORS[0];
    const PHOTO = charts.COLORS[1];
    const articlesOn = () => !!settings.get('nearby.enabled');
    const photosOn = () => !!settings.get('nearby.commons');
    const active = () => articlesOn() || photosOn();
    const maxResults = () => clampResults(settings.get('nearby.max'));

    // ---- section ----
    const sec = ui.section(ID, 'Nearby on Wikipedia', { icon: '📖', order: 24, group: 'explore' });
    sec.toggle('Wikipedia articles near the view', 'nearby.enabled', { cost: 'low', hint: 'Wikipedia articles about places in view, as a list and pins; click one for its summary and picture' });
    sec.toggle('Commons photos (no article)', 'nearby.commons', { cost: 'low', hint: 'Geotagged photos from Wikimedia Commons, with their author and licence. Shown on their own, apart from the articles' });
    sec.slider('Search range', 'nearby.radius', {
      min: 0,
      max: MAX_RADIUS,
      step: 250,
      format: (v) => (v > 0 ? `${fmtDistance(v)} around the middle` : 'Fit the view'),
      hint: 'How far from the middle of the view to look (Wikipedia allows up to 10 km). All the way left: spread over everything in view, up to 8 km away',
    });
    // Most results: a slider over RESULT_STEPS (5 to 500), so the low end stays fine-grained.
    const maxOut = el('span', { class: 'value' });
    const maxInput = el('input', { type: 'range', min: 0, max: RESULT_STEPS.length - 1, step: 1, 'aria-label': 'Most results', title: `The most pins of each kind, ${RESULT_STEPS[0]} to ${MAX_RESULTS} (articles and photos are counted separately)` });
    const maxText = (n) => `${n} ${settings.get('nearby.radius') > 0 ? 'nearest' : 'in view'}`;
    const syncMax = () => {
      maxInput.value = stepIndex(settings.get('nearby.max'));
      maxOut.textContent = maxText(clampResults(settings.get('nearby.max')));
    };
    maxInput.addEventListener('input', () => settings.set('nearby.max', RESULT_STEPS[+maxInput.value]));
    sec.body.append(el('div', { class: 'row' }, el('div', { class: 'slider' }, el('div', { class: 'slider-head' }, el('span', { class: 'label', text: 'Most results' }), maxOut), maxInput)));
    syncMax();

    const spinner = el('span', { class: 'spinner', 'aria-hidden': 'true' });
    const statusText = el('span');
    const retry = el('button', { class: 'btn small', type: 'button', text: 'Try again', style: 'display:none', onclick: () => refresh(true).catch(logError) });
    const statusNode = el('div', { class: 'nearby-status', role: 'status', 'aria-live': 'polite' }, spinner, statusText, retry);
    sec.body.append(el('div', { class: 'row' }, statusNode));

    const listHead = el('div', { class: 'subheading', text: 'Articles' });
    const list = el('div', { class: 'citydata-results nearby-list' });
    const photoHead = el('div', { class: 'subheading', text: 'Photos' });
    const grid = el('div', { class: 'nearby-photos nearby-list' });
    const rows = [el('div', { class: 'row', style: 'display:none' }, el('div', { style: 'width:100%' }, listHead, list)), el('div', { class: 'row', style: 'display:none' }, el('div', { style: 'width:100%' }, photoHead, grid))];
    sec.body.append(...rows);
    sec.note('Searches once the camera stops. Pins are where Wikipedia and Commons place each article and photo; for photos that is usually where it was taken from.');
    sec.note('Articles: Wikipedia (text CC BY-SA 4.0; each picture is credited on its file page). Photos: Wikimedia Commons; each shows its author and licence.');

    // ---- state ----
    const state = { search: null, view: null, articles: [], photos: [], error: '', requests: 0, busy: false };
    const cache = lru(120); // kind:area key -> { asked, got, items }
    const summaries = lru(100); // pageid -> { text, image }
    const infos = lru(2000); // Commons pageid -> photo with credits, or null (can't be credited)
    let heightOf = null, articleLayer = null, photoLayer = null, stopIdle = null, ctrl = null, selected = null, cardCtrl = null, sliderTimer = 0, listed = PAGE;

    const opts = (service, signal) => ({ signal, service, timeout: 20000, retries: 1 });
    const logError = (err) => console.error('[nearby]', err);

    function setStatus(text, { busy = false, error = false } = {}) {
      statusText.textContent = text || '';
      statusNode.classList.toggle('busy', busy);
      statusNode.classList.toggle('error', error);
      retry.style.display = error ? '' : 'none';
    }

    // ---- the view ----
    /** The side panel's box in canvas pixels, or null when it is hidden. */
    function panelBox(canvas) {
      const p = document.querySelector('.panel');
      if (!p) return null;
      const r = p.getBoundingClientRect(), c = canvas.getBoundingClientRect();
      return r.width && r.right > c.left ? { left: r.left - c.left, right: r.right - c.left, top: r.top - c.top, bottom: r.bottom - c.top } : null;
    }

    /**
     * What is in view: the ground under the middle of the visible canvas
     * ({ lon, lat, range (m from the camera), rect }), and with cells: true the
     * ground footprints of the "Fit the view" grid. null if no ground is seen.
     */
    function viewNow({ cells = false } = {}) {
      const { Cesium, scene } = ctx;
      const { camera, canvas } = scene;
      const rect = visibleRect({ width: canvas.clientWidth, height: canvas.clientHeight }, panelBox(canvas));
      const pick = (sx, sy) => {
        const win = new Cesium.Cartesian2(sx, sy);
        if (ctx.sketch?.pickAt) return ctx.sketch.pickAt(win); // 3D city, else globe, else ellipsoid
        const ray = camera.getPickRay(win);
        return (ray && scene.globe?.pick(ray, scene)) || camera.pickEllipsoid(win) || undefined;
      };
      // the middle of the visible canvas; if that is sky, a little lower
      let p, at = null;
      for (const f of [0.5, 0.65, 0.8]) {
        p = pick(rect.cx, rect.y0 + (rect.y1 - rect.y0) * f);
        if (p) {
          at = f;
          break;
        }
      }
      let lon, lat;
      if (p) {
        const g = Cesium.Cartographic.fromCartesian(p);
        lon = Cesium.Math.toDegrees(g.longitude);
        lat = Cesium.Math.toDegrees(g.latitude);
      } else {
        // no ground anywhere down the middle: where the camera is
        const g = camera.positionCartographic;
        lon = Cesium.Math.toDegrees(g.longitude);
        lat = Cesium.Math.toDegrees(g.latitude);
        if (g.height > 200000) return null;
      }
      const range = p ? Cesium.Cartesian3.distance(camera.positionWC, p) : camera.positionCartographic.height;
      const view = { lon, lat, range, rect, at };
      if (!cells) return view;

      // the ground plane at street level under the middle, in local metres
      const groundH = heightOf ? heightOf(lon, lat, 'ground') - 3 : 60;
      const origin = Cesium.Cartesian3.fromDegrees(lon, lat, groundH);
      const toEnu = Cesium.Matrix4.inverseTransformation(Cesium.Transforms.eastNorthUpToFixedFrame(origin), new Cesium.Matrix4());
      const cam = Cesium.Matrix4.multiplyByPoint(toEnu, camera.positionWC, new Cesium.Cartesian3());
      const hitAt = (sx, sy) => {
        const ray = camera.getPickRay(new Cesium.Cartesian2(sx, sy));
        if (!ray) return null;
        const d = Cesium.Matrix4.multiplyByPointAsVector(toEnu, ray.direction, new Cesium.Cartesian3());
        return groundHit(cam, d, FIT_REACH);
      };
      view.cells = screenCells(rect, FIT_COLS, FIT_ROWS, hitAt).map((c) => {
        const box = boxOf(lon, lat, c.quad);
        const size = Math.max(...c.quad.map(([x, y]) => Math.hypot(x, y)));
        const snapped = snapBox(box, snapStep(Math.max(range, size / 4)));
        return { ...c, box: snapped, centre: [(snapped.west + snapped.east) / 2, (snapped.south + snapped.north) / 2] };
      });
      return view;
    }

    // ---- searching ----
    /** One area ('a' articles, 'p' photo spots), from the cache if it covers it. area: { key, lat, lon, radius } or { key, box }. */
    function cached(kind, area, limit) {
      const hit = cache.get(`${kind}:${area.key}`);
      return covers(hit, limit) ? hit.items.slice(0, limit) : null;
    }
    async function search(kind, area, limit, signal) {
      const have = cached(kind, area, limit);
      if (have) return have;
      const ask = Math.min(MAX_RESULTS, limit);
      const url = (kind === 'a' ? articlesUrl : photosUrl)({ ...area, limit: ask });
      state.requests++;
      const json = await getJson(url, opts(kind === 'a' ? 'Wikipedia' : 'Wikimedia Commons', signal));
      const items = kind === 'a' ? parseArticles(json) : parseSpots(json);
      const got = kind === 'a' ? json?.query?.pages?.length || 0 : json?.query?.geosearch?.length || 0;
      cache.set(`${kind}:${area.key}`, { asked: ask, got, items });
      return items.slice(0, limit);
    }

    /** Picture and credits for photo spots, 50 a request, cached; in the spots' order, uncreditable ones left out. */
    async function photoDetails(spots, signal) {
      const need = spots.filter((s) => infos.get(s.id) === undefined).map((s) => s.id);
      const batches = [];
      for (let i = 0; i < need.length; i += INFO_BATCH) batches.push(need.slice(i, i + INFO_BATCH));
      const where = new Map(spots.map((s) => [s.id, s]));
      await pool(
        batches,
        PARALLEL,
        async (ids) => {
          state.requests++;
          const json = await getJson(photoInfoUrl(ids), opts('Wikimedia Commons', signal));
          const got = new Map(parsePhotos(json, where).map((p) => [p.id, p]));
          for (const id of ids) infos.set(id, got.get(id) || null);
        },
        signal,
      );
      return spots.map((s) => infos.get(s.id)).filter(Boolean);
    }

    /** The areas to search for a view: one circle, or the boxes of the screen cells. */
    function areasFor(view) {
      const r = +settings.get('nearby.radius');
      if (r > 0) {
        const q = searchFor(view.lat, view.lon, r, snapStep(view.range));
        return { fit: false, radius: q.radius, list: [q] };
      }
      return { fit: true, list: view.cells.map((c) => ({ key: c.box.key, box: c.box, cell: c })) };
    }

    /**
     * Merge what the areas found into at most `limit` items: around a point,
     * the nearest; for the view, the cells in turn (each nearest its own
     * middle, kept only if in view), so they spread over the screen. Each item
     * gets x, y (m from the middle of the view) and dist; nearest first.
     */
    function merge(view, areas, found, limit) {
      const local = (it) => {
        const { x, y } = toLocal(view.lon, view.lat, it.lon, it.lat);
        return { ...it, x, y, dist: distance(view.lat, view.lon, it.lat, it.lon) };
      };
      let out;
      if (!areas.fit) {
        out = found.flat().map(local).sort((a, b) => a.dist - b.dist).slice(0, limit);
      } else {
        const cells = areas.list.map((a) => a.cell);
        const pools = cells.map(() => []);
        const seen = new Set();
        for (const it of found.flat()) {
          if (seen.has(it.id)) continue;
          seen.add(it.id);
          const l = local(it);
          const i = cells.findIndex((c) => inPolygon(l.x, l.y, c.quad));
          if (i >= 0) pools[i].push({ ...l, d: distance(cells[i].centre[1], cells[i].centre[0], it.lat, it.lon) });
        }
        pools.forEach((p) => p.sort((a, b) => a.d - b.d));
        out = roundRobin(pools, limit).sort((a, b) => a.dist - b.dist);
      }
      return out;
    }

    const sourceText = (a, p) => (a && p ? 'Wikipedia and Wikimedia Commons' : a ? 'Wikipedia' : 'Wikimedia Commons');

    /** Search the area in view, if it is a new one (force: even if not). */
    async function refresh(force = false) {
      if (!active()) return;
      try {
        heightOf ??= await heightFn(ctx);
      } catch {
        /* heightFn falls back itself */
      }
      if (!active()) return;
      const fit = !(settings.get('nearby.radius') > 0);
      const view = viewNow({ cells: fit });
      if (!view || (fit && !view.cells.length)) {
        setStatus('Point the camera at the ground to see what is nearby.');
        return;
      }
      const areas = areasFor(view);
      const want = { a: articlesOn(), p: photosOn(), max: maxResults() };
      // Each cell asks for several times its share: its box is bigger than the cell
      // (a cell's ground patch is a trapezoid), and busy cells make up for empty ones.
      const per = areas.fit ? Math.min(MAX_RESULTS, Math.max(10, Math.ceil((4 * want.max) / areas.list.length))) : want.max;
      const ask = { a: per, p: photoAsk(per) };
      const sig = `${areas.list.map((a) => a.key).join(',')}|${+want.a}|${+want.p}|${want.max}`;
      if (state.search?.sig === sig && !force) return;
      ctrl?.abort(); // a search still running is for a view we have left
      const c = (ctrl = new AbortController());
      const q = { lat: view.lat, lon: view.lon, radius: areas.radius, fit: areas.fit };
      state.search = { ...q, sig, ...want };
      state.view = view;

      const kinds = [want.a && 'a', want.p && 'p'].filter(Boolean);
      const jobs = kinds.flatMap((k) => areas.list.map((area) => ({ k, area })));
      const waiting = jobs.filter((j) => !cached(j.k, j.area, ask[j.k])).length;
      let done = 0;
      if (waiting) busy(true, q, want, 0, waiting);
      const errors = [];
      const run = async ({ k, area }) => {
        const hit = cached(k, area, ask[k]);
        if (hit) return hit;
        try {
          const v = await search(k, area, ask[k], c.signal);
          if (!c.signal.aborted && waiting > 1) busy(true, q, want, ++done, waiting);
          return v;
        } catch (err) {
          if (c.signal.aborted) throw err;
          errors.push(err.message);
          return null;
        }
      };
      let articles = null, found = null;
      try {
        const res = await pool(jobs, PARALLEL, run, c.signal);
        if (c.signal.aborted) return;
        const of = (k) => res.filter((r, i) => jobs[i].k === k);
        const ok = (k) => of(k).some((r) => r);
        if (want.a && ok('a')) articles = merge(view, areas, of('a').filter(Boolean), want.max);
        if (want.p && ok('p')) {
          // a few spare spots, as photos that can't be credited are dropped
          const spots = merge(view, areas, of('p').filter(Boolean), Math.min(MAX_RESULTS, Math.ceil(want.max * 1.25)));
          const dist = new Map(spots.map((s) => [s.id, s]));
          try {
            found = (await photoDetails(spots, c.signal)).slice(0, want.max).map((p) => ({ ...p, ...dist.get(p.id), ...pick(p) }));
          } catch (err) {
            if (c.signal.aborted) throw err;
            errors.push(err.message);
          }
        }
      } catch (err) {
        if (c.signal.aborted) return;
        busy(false);
        throw err;
      }
      if (c.signal.aborted || !active()) return;
      busy(false);
      // keep what was shown if a search failed, so a hiccup doesn't empty the map
      state.articles = want.a ? articles || (state.articles.length ? state.articles : []) : [];
      state.photos = want.p ? found || (state.photos.length ? state.photos : []) : [];
      state.error = errors[0] || '';
      if (errors.length) state.search = null; // try again next time the camera stops
      listed = PAGE;
      draw(q, want, errors.length ? { articles: want.a && !articles, photos: want.p && !found } : null);
    }
    // the photo's own fields win over the spot's (title, place)
    const pick = (p) => ({ id: p.id, title: p.title, lat: p.lat, lon: p.lon });

    // ---- loading state: the status line, the lists (dimmed), the legend by the map, the panel's status bar ----
    function busy(on, q, want, done = 0, of = 1) {
      state.busy = on;
      list.classList.toggle('stale', on);
      grid.classList.toggle('stale', on);
      if (!on) return;
      const src = sourceText(want.a, want.p);
      const what = [want.a && 'articles', want.p && 'photos'].filter(Boolean).join(' and ');
      const progress = of > 1 ? ` (${done} of ${of} answered)` : '';
      setStatus(`Searching ${src} for up to ${want.max} ${what} ${q.fit ? 'in view' : `within ${fmtDistance(q.radius)}`}…${progress}`, { busy: true });
      if (want.a) rows[0].style.display = '';
      if (want.p) rows[1].style.display = '';
      if (want.a && !state.articles.length) list.replaceChildren(el('small', { class: 'nearby-empty', text: 'Searching…' }));
      if (want.p && !state.photos.length) grid.replaceChildren(el('small', { class: 'nearby-empty', text: 'Searching…' }));
      legend(want, `Searching ${src}…`);
      ui.status(`Nearby: searching ${src}…`);
    }

    function legend(want, busyText = '') {
      const items = [want.a && [ARTICLE, 'Wikipedia article'], want.p && [PHOTO, 'Photo (Commons)']].filter(Boolean);
      const li = items.map(([c, t]) => `<li><span class="swatch" style="background:${ui.escape(c)}"></span><span>${ui.escape(t)}</span></li>`).join('');
      const extra = busyText ? `<div class="nearby-busy"><span class="spinner" aria-hidden="true"></span><span>${ui.escape(busyText)}</span></div>` : '';
      ui.legend(ID, { title: 'Nearby', html: `<ul>${li}</ul>${extra}` });
    }

    // ---- drawing ----
    function draw(q, want, failed) {
      for (const a of state.articles) a.h ??= heightOf(a.lon, a.lat, 'surface');
      for (const p of state.photos) p.h ??= heightOf(p.lon, p.lat, 'ground');
      if (want.a) {
        articleLayer ??= createPoints(ctx, ID);
        // names on the nearest few, spaced out so they don't pile up on each other
        const named = declutter(state.articles, LABELS, Math.max(25, (state.view?.range || 1000) / 12));
        const size = state.articles.length > 150 ? 8 : 10;
        articleLayer.set(state.articles.map((a) => ({ lon: a.lon, lat: a.lat, h: a.h, size, color: ARTICLE, data: a, label: named.has(a) ? a.title : undefined })));
      } else {
        articleLayer?.destroy();
        articleLayer = null;
      }
      if (want.p) {
        photoLayer ??= createPoints(ctx, ID);
        photoLayer.set(state.photos.map((p) => ({ lon: p.lon, lat: p.lat, h: p.h, size: state.photos.length > 150 ? 6 : 7, color: PHOTO, data: p })));
      } else {
        photoLayer?.destroy();
        photoLayer = null;
      }
      reselect();
      legend(want);

      const within = q.fit ? 'in view' : `within ${fmtDistance(q.radius)} of the middle of the view`;
      const hint = !q.fit && q.radius < MAX_RADIUS ? ' Try a longer search range, or move the map.' : ' Try moving the map.';

      listArticles(failed, within, hint);

      grid.replaceChildren(
        ...state.photos.slice(0, SHOW_PHOTOS).map((p) =>
          el(
            'button',
            { type: 'button', class: 'nearby-photo', title: `${p.name}\n${p.author}, ${p.licence}`, onclick: () => photoCard(p, true) },
            el('img', { src: p.thumb, alt: p.name, loading: 'lazy', referrerpolicy: 'no-referrer', decoding: 'async' }),
            el('small', { text: p.author }),
            el('small', { text: p.licence }),
          ),
        ),
      );
      if (!state.photos.length) grid.append(el('small', { class: 'nearby-empty', text: failed?.photos ? 'Wikimedia Commons did not answer.' : `No Commons photos ${within}.${hint}` }));
      photoHead.textContent = state.photos.length > SHOW_PHOTOS ? `Photos (${SHOW_PHOTOS} of ${state.photos.length}; the rest are on the map)` : `Photos (${state.photos.length})`;
      rows[0].style.display = want.a ? '' : 'none';
      rows[1].style.display = want.p ? '' : 'none';

      const counts = [want.a && plural(state.articles.length, 'article'), want.p && plural(state.photos.length, 'photo')].filter(Boolean).join(' and ');
      const full = (want.a && state.articles.length >= want.max) || (want.p && state.photos.length >= want.max);
      if (failed) {
        const which = [failed.articles && 'Wikipedia', failed.photos && 'Wikimedia Commons'].filter(Boolean).join(' and ');
        setStatus(`${state.error || `${which} could not be reached.`}${state.articles.length || state.photos.length ? ' Showing what was found before.' : ''}`, { error: true });
        ui.status(`Nearby: ${which} could not be reached`);
      } else if (!state.articles.length && !state.photos.length) {
        setStatus(`Nothing found ${within}.${hint}`);
        ui.status('Nearby: nothing found here');
      } else {
        const more = want.max < MAX_RESULTS ? '; raise “Most results” for more' : '';
        setStatus(`${counts} ${within}${full ? ` (${q.fit ? `${want.max}, spread over the view` : `the nearest ${want.max}`}${more})` : ''}.`);
        ui.status(`Nearby: ${counts}`);
      }
      render.request();
    }

    /** The article list, PAGE rows at a time: a long list stays quick, and all of them are on the map anyway. */
    function listArticles(failed, within, hint) {
      const all = state.articles;
      const rowFor = (a) =>
        el(
          'button',
          { type: 'button', onclick: () => open(a.id, true) },
          el('i', { style: `background:${ARTICLE}` }),
          el('span', { text: a.title }),
          el('small', { text: [a.description, distanceText(a, state.search)].filter(Boolean).join(' · ') }),
        );
      list.replaceChildren(...all.slice(0, listed).map(rowFor));
      if (all.length > listed) {
        const n = Math.min(PAGE, all.length - listed);
        list.append(
          el('button', {
            type: 'button',
            class: 'nearby-more',
            text: `Show ${n} more`,
            onclick: (e) => {
              const keep = list.scrollTop;
              listed += PAGE;
              listArticles(failed, within, hint);
              list.scrollTop = keep;
              e.currentTarget?.blur?.();
            },
          }),
        );
      }
      if (!all.length) list.append(el('small', { class: 'nearby-empty', text: failed?.articles ? 'Wikipedia did not answer.' : `No Wikipedia articles ${within}.${hint}` }));
      const shown = Math.min(listed, all.length);
      listHead.textContent = all.length > shown ? `Articles (${shown} of ${all.length}; all on the map)` : `Articles (${all.length})`;
    }

    const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    const distanceText = (a, q) => (q ? fmtDistance(distance(q.lat, q.lon, a.lat, a.lon)) : '');

    function reselect() {
      articleLayer?.select(null);
      photoLayer?.select(null);
      if (!selected) return;
      const pool = selected.kind === 'photo' ? state.photos : state.articles;
      const layer = selected.kind === 'photo' ? photoLayer : articleLayer;
      const hit = pool.find((x) => x.id === selected.id);
      if (hit) layer?.select(hit);
    }
    function select(item, kind) {
      selected = { id: item.id, kind };
      reselect();
    }

    // ---- cards ----
    async function articleCard(a, fly = false) {
      select(a, 'article');
      if (fly) flyTo(ctx, a.lon, a.lat, a.h ?? heightOf?.(a.lon, a.lat, 'surface') ?? 60, 500);
      const body = ui.showInfo({ title: a.title });
      body.classList.add('citydata-card', 'nearby-card');
      if (a.description) body.append(el('p', { class: 'muted', text: a.description }));
      const figure = el('figure', { class: 'nearby-figure loading', 'aria-label': 'Loading the picture' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }));
      const text = el('p', { class: 'nearby-extract', text: 'Loading the summary…' });
      body.append(figure, text);
      body.append(el('p', {}, link(ui, articleUrl(a.title), 'Read on Wikipedia')));
      body.append(el('div', { class: 'nearby-credit', text: 'Summary from Wikipedia, CC BY-SA 4.0.' }));
      cardCtrl?.abort();
      const cc = (cardCtrl = new AbortController());
      let s = summaries.get(a.id);
      try {
        if (s === undefined) {
          state.requests++;
          s = parseSummary(await getJson(summaryUrl(a.id), opts('Wikipedia', cc.signal)));
          summaries.set(a.id, s);
        }
      } catch (err) {
        if (cc.signal.aborted) return;
        figure.remove();
        text.textContent = `Could not fetch the summary: ${err.message}`;
        return;
      }
      if (cc.signal.aborted) return;
      text.textContent = s.text || 'Wikipedia has no summary for this article.';
      if (!s.image) return figure.remove();
      const img = el('img', { src: s.image.src, alt: `Picture from the Wikipedia article ${a.title}`, referrerpolicy: 'no-referrer', decoding: 'async' });
      if (s.image.width && s.image.height) Object.assign(img, { width: s.image.width, height: s.image.height });
      img.addEventListener('error', () => figure.remove());
      const credit = s.image.page
        ? el('figcaption', { class: 'nearby-credit' }, 'Picture from the article. ', link(ui, s.image.page, 'Author and licence'), '.')
        : el('figcaption', { class: 'nearby-credit', text: 'Picture from the article.' });
      figure.classList.remove('loading');
      figure.removeAttribute('aria-label');
      figure.replaceChildren(img, credit);
    }

    function photoCard(p, fly = false) {
      select(p, 'photo');
      if (fly) flyTo(ctx, p.lon, p.lat, p.h ?? 60, 400);
      cardCtrl?.abort();
      const body = ui.showInfo({ title: p.name });
      body.classList.add('citydata-card', 'nearby-card');
      body.append(el('img', { src: p.thumb, alt: p.name, referrerpolicy: 'no-referrer', decoding: 'async' }));
      const licence = p.licenceUrl ? link(ui, p.licenceUrl, p.licence) : p.licence;
      body.append(el('p', { class: 'nearby-credit' }, `By ${p.author}. Licence: `, licence, '.'));
      if (p.description && p.description !== p.name) body.append(el('p', { text: p.description }));
      body.append(propsTable(ui, [['Taken', p.date], ['Distance', distanceText(p, state.search)]]));
      body.append(el('p', {}, link(ui, p.page, 'File page on Wikimedia Commons')));
      body.append(note(ui, 'Shown as published on Wikimedia Commons. The pin is where the photo is placed there, usually where it was taken from.'));
    }

    async function open(id, fly = false) {
      const a = state.articles.find((x) => x.id === +id);
      if (a) return articleCard(a, fly), true;
      const p = state.photos.find((x) => x.id === +id);
      if (p) return photoCard(p, fly), true;
      return false;
    }

    // ---- on / off ----
    function stop() {
      stopIdle?.();
      stopIdle = null;
      clearTimeout(sliderTimer);
      ctrl?.abort();
      cardCtrl?.abort();
      ctrl = cardCtrl = null;
      articleLayer?.destroy();
      photoLayer?.destroy();
      articleLayer = photoLayer = null;
      if (selected) ui.hideInfo();
      selected = null;
      state.search = state.view = null;
      state.articles = [];
      state.photos = [];
      state.busy = false;
      list.replaceChildren();
      grid.replaceChildren();
      list.classList.remove('stale');
      grid.classList.remove('stale');
      rows.forEach((r) => (r.style.display = 'none'));
      ui.removeLegend(ID);
      setStatus('');
      render.request();
    }

    function apply() {
      if (!active()) return stop();
      stopIdle ??= onCameraIdle(ctx, () => refresh().catch(logError), 500);
      // a kind switched off: drop it now rather than after the next search
      if (!articlesOn() && selected?.kind === 'article') (selected = null), ui.hideInfo();
      if (!photosOn() && selected?.kind === 'photo') (selected = null), ui.hideInfo();
      refresh().catch(logError);
    }

    function later() {
      if (!active()) return;
      clearTimeout(sliderTimer);
      sliderTimer = setTimeout(() => refresh().catch(logError), SLIDER_WAIT);
    }

    events.on('pick', (picked) => {
      const d = pickedData(picked, ID);
      if (d) {
        if (state.photos.includes(d)) photoCard(d);
        else articleCard(d);
      } else if (selected) {
        selected = null;
        reselect();
      }
    });
    events.on('info:hidden', () => {
      if (!selected) return;
      selected = null;
      cardCtrl?.abort();
      reselect();
    });

    settings.onChange('nearby.enabled', apply);
    settings.onChange('nearby.commons', apply);
    settings.onChange('nearby.radius', () => (syncMax(), later()));
    settings.onChange('nearby.max', () => (syncMax(), later()));

    commands.add({
      id: 'nearby.show',
      title: 'Nearby on Wikipedia',
      icon: '📖',
      hint: 'Show or hide Wikipedia articles near the view',
      keywords: 'wikipedia articles nearby what is here history',
      run: () => {
        settings.set('nearby.enabled', !settings.get('nearby.enabled'));
        if (settings.get('nearby.enabled')) sec.reveal();
      },
    });
    commands.add({
      id: 'nearby.photos',
      title: 'Nearby photos (Wikimedia Commons)',
      icon: '📷',
      hint: 'Show or hide geotagged Commons photos near the view',
      keywords: 'photos commons pictures images nearby geotagged',
      run: () => {
        settings.set('nearby.commons', !settings.get('nearby.commons'));
        if (settings.get('nearby.commons')) sec.reveal();
      },
    });

    ctx.nearby = {
      refresh,
      open,
      articles: () => state.articles,
      /** The view as the next search sees it: { lon, lat, range, rect, at, cells? }. */
      view: (cells = !(settings.get('nearby.radius') > 0)) => viewNow({ cells }),
      photos: () => state.photos,
      get state() {
        return state;
      },
      get busy() {
        return state.busy;
      },
      get shown() {
        return (articleLayer?.count || 0) + (photoLayer?.count || 0);
      },
    };

    if (active()) apply();
  },
};
