// Landmark hunt: a GeoGuessr-style game about the city's landmarks.
//
//   Each round shows a landmark (its name and a fact about it) over a high
//   view straight down on the 3D areas that are switched on (the same view
//   every round, so it gives nothing away). Click where you think it is.
//   The reveal marks your guess (amber), the place (green) and the line between
//   them, says how far out you were, flies to show both and shows a picture of
//   it (only then: a picture would give the answer away). Points by distance;
//   the hint (a circle the place is in) halves them. 5 landmarks a game.
//
//   quiz/game.js     the rules: pool, distances, points, hint circle, best score (pure, tested)
//   quiz/picture.js  finding a picture and its credit: Wikipedia, else Wikimedia Commons (tested)
//   this file        the camera, the markers, the window and the panel section
//
// Places and facts come only from data/places.json and data/tours.json. Only
// places inside the 3D areas that are switched on are asked about. The best
// total is kept in this browser (localStorage).
//
// While a round is on, map pins, labels and data layers are hidden so they
// can't give the answer away (and put back when it's revealed).
//
// Cost: nothing until a game starts. During one: a few markers, and the
// pictures of this round and the next, fetched in the background so the
// reveal shows them at once (anonymous requests to Wikipedia and Wikimedia
// Commons, kept for the session). Nothing animates.
//
// For tests: app.quiz.start({ seed }), .guess(lon, lat), .hint(), .skip(),
// .next(), .stop(), .state(), .pool(), .picture(id).

import { fetchJson } from '../core/geo.js';
import { ROUNDS, buildPool, safeLink, distance, sayDistance, guessPoints, hintCircle, areaBox, pickRounds, seeded, readBest, saveBest, forgetOldBest } from './quiz/game.js';
import { findPicture } from './quiz/picture.js';

const ID = 'quiz';
const TITLE = 'Landmark hunt';
const EDGE = 300; // m: places this close to the edge of a loaded area are skipped (the tiles thin out)
const HINT_RADIUS = 800; // m
const GOOD = '#0fe580';
const GUESS = '#ffb020';

const CSS = `
.quiz-win p { margin: 6px 0; }
.quiz-round { color: var(--muted); font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.04em; }
.quiz-big { font: 600 20px/1.2 var(--font-head); margin: 4px 0; }
.quiz-clue { margin: 8px 0; padding: 8px 10px; border-left: 3px solid var(--primary); background: var(--bg-2); border-radius: 0 6px 6px 0; line-height: 1.45; max-height: 9.5em; overflow-y: auto; scrollbar-width: thin; }
.quiz-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
.quiz-row .btn { width: auto; flex: 1 1 auto; }
.quiz-fact { line-height: 1.45; }
.quiz-src { font-size: 11px; color: var(--muted); overflow-wrap: anywhere; }
.quiz-scores { display: grid; grid-template-columns: 1fr auto; gap: 2px 10px; font-size: 12px; margin: 8px 0; }
.quiz-scores span:nth-child(even) { text-align: right; font-variant-numeric: tabular-nums; }
.quiz-new { color: var(--accent); font-weight: 600; }
.quiz-pic { margin: 8px 0 4px; }
.quiz-pic-frame { height: 180px; border-radius: 6px; background: var(--bg-2); display: flex; align-items: center; justify-content: center; overflow: hidden; }
.quiz-pic-frame img { max-width: 100%; max-height: 100%; object-fit: contain; display: block; }
.quiz-pic-msg { color: var(--muted); font-size: 12px; text-align: center; padding: 0 12px; }
.quiz-pic[data-state='none'] .quiz-pic-frame { height: auto; padding: 10px 0; }
.quiz-pic figcaption { font-size: 10.5px; color: var(--muted); margin-top: 3px; overflow-wrap: anywhere; line-height: 1.35; }
.quiz-pic figcaption a { color: var(--muted); text-decoration: underline; }
`;

export default {
  id: ID,
  title: TITLE,
  async init(ctx) {
    const { Cesium, viewer, scene, ui, render, env, commands } = ctx;
    const { el } = ui;
    const { Cartesian3 } = Cesium;
    const camera = scene.camera;
    const storage = (() => {
      try {
        return window.localStorage;
      } catch {
        return null;
      }
    })();
    forgetOldBest(storage); // the old two-game scores ({ where, hunt }) mean nothing now

    // ---- section ----
    const sec = ui.section(ID, TITLE, { icon: '🔎', order: 71, group: 'play' });
    sec.buttons([{ label: '🔎 Play landmark hunt', onClick: () => start(), hint: `Read a landmark's name and a fact, click where it is on the map, then see it (${ROUNDS} landmarks)` }]);
    const bestNote = sec.note('');
    const showBest = () => {
      bestNote.querySelector('.note').textContent = `Best in this browser: ${readBest(storage)} of ${ROUNDS * 1000}.`;
    };
    showBest();
    sec.note('Landmarks and facts are from the landmark list and the tours, and only from the areas of the 3D city that are switched on. Pictures from Wikipedia and Wikimedia Commons.');

    // ---- game state ----
    let places = null;
    let game = null; // { items, round, scores, phase, item, hints, circle, last, rand }
    let win = null;
    let layer = null; // answer and hint markers

    async function loadPool() {
      if (!places) {
        const [p, t] = await Promise.all([fetchJson('data/places.json'), fetchJson('data/tours.json').catch(() => ({ tours: [] }))]);
        places = buildPool(p, t);
      }
      return places.filter(inLoadedArea);
    }

    /** The id of a tileset's area, from its folder name ('ne', 'sw', ...), or null. */
    const areaId = (ts) => /(NE|SE|NW|SW)_Liverpool/i.exec(ts.resource?.url || ts.basePath || '')?.[1]?.toLowerCase() ?? null;
    const boxOf = (ts) => ts.root?.boundingVolume?.rectangle;

    /** Inside a 3D area that is switched on (one its tour needs, if it's a tour stop), and not right at its edge. */
    function inLoadedArea(item) {
      const lat = Cesium.Math.toRadians(item.lat), lon = Cesium.Math.toRadians(item.lon);
      const dLat = EDGE / 6371000, dLon = dLat / Math.cos(lat);
      return ctx.tilesets.some((ts) => {
        const r = boxOf(ts);
        if (!r) return false;
        // The areas' boxes overlap (North Liverpool's reaches over Birkenhead), so a
        // tour stop also needs an area its tour lists.
        const id = areaId(ts);
        if (item.tiles && id && !item.tiles.includes(id)) return false;
        return lon > r.west + dLon && lon < r.east - dLon && lat > r.south + dLat && lat < r.north - dLat;
      });
    }

    // ---- pictures (Wikipedia, else Wikimedia Commons), this round's and the next ----
    const pictures = new Map(); // place id -> Promise<picture | null>
    const getJson = (url) => fetchJson(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10000) });
    function picture(item) {
      if (!item) return Promise.resolve(null);
      if (!pictures.has(item.id)) {
        const p = findPicture(item, getJson)
          .catch((err) => {
            console.warn('[quiz] no picture for', item.name, err?.message || err);
            return null;
          })
          .then((pic) => {
            if (pic) {
              // Fetch the image itself too (not into the page), so it shows at once in the reveal.
              const img = new Image();
              img.referrerPolicy = 'no-referrer';
              img.src = pic.src;
            }
            return pic;
          });
        pictures.set(item.id, p);
      }
      return pictures.get(item.id);
    }
    const link = (href, text) => (href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text }) : text);
    /** The picture and its credit, for the reveal only (before the guess it would give the place away). */
    function pictureBlock(item) {
      const msg = el('div', { class: 'quiz-pic-msg', text: 'Finding a picture…' });
      const frame = el('div', { class: 'quiz-pic-frame' }, msg);
      const caption = el('figcaption');
      const fig = el('figure', { class: 'quiz-pic' }, frame, caption);
      const none = () => {
        msg.textContent = 'No picture found for this landmark.';
        frame.replaceChildren(msg);
        caption.replaceChildren();
        fig.dataset.state = 'none';
      };
      picture(item).then((pic) => {
        if (!pic) return none();
        const img = el('img', { referrerpolicy: 'no-referrer', alt: `Picture of ${item.name}`, decoding: 'async', src: pic.src });
        img.addEventListener('error', none, { once: true });
        frame.replaceChildren(img);
        fig.dataset.state = 'ok';
        const by = pic.author ? [`Photo: ${pic.author}, `] : ['Photo: '];
        const where = pic.from === 'wikipedia' ? [' · from the Wikipedia article ', link(pic.article?.url, pic.article?.title || 'article')] : [' · from Wikimedia Commons'];
        caption.replaceChildren(...by, link(pic.licenceUrl, pic.licence), ' (', link(pic.page, 'file page'), ')', ...where);
      });
      return fig;
    }

    // ---- keeping the answer hidden ----
    const hidden = new Set();
    let known = new WeakSet(); // marker layers that existed when the round began
    const isMarker = (p) => p instanceof Cesium.BillboardCollection || p instanceof Cesium.LabelCollection || p instanceof Cesium.PointPrimitiveCollection;
    function hideIn(coll, snapshot) {
      for (let i = 0; i < coll.length; i++) {
        const p = coll.get(i);
        if (p === layer || p instanceof Cesium.Cesium3DTileset) continue;
        if (isMarker(p)) {
          // part of the scene, not a map marker (birds, traffic, lamp glows, the sky show): leave it
          if (p.keepInFirstPerson) continue;
          if (snapshot) known.add(p);
          if (known.has(p) && p.show) {
            hidden.add(p);
            p.show = false;
          }
        } else if (p instanceof Cesium.PrimitiveCollection && p.show) hideIn(p, snapshot);
      }
    }
    function hideClues(snapshot = false) {
      hideIn(scene.primitives, snapshot);
      for (let i = 0; i < viewer.dataSources.length; i++) {
        const ds = viewer.dataSources.get(i);
        if (ds.show) hidden.add(ds), (ds.show = false);
      }
      if (viewer.entities.show) hidden.add(viewer.entities), (viewer.entities.show = false);
    }
    let offHide = null;
    function startHiding() {
      known = new WeakSet();
      hideClues(true);
      // Features may show their layers again when they refresh: hide them before each frame.
      offHide ??= scene.preRender.addEventListener(() => hideClues(false));
      ui.hideInfo?.();
    }
    function stopHiding() {
      offHide?.();
      offHide = null;
      for (const o of hidden) if (!o.isDestroyed?.()) o.show = true;
      hidden.clear();
      render.request();
    }

    // ---- markers ----
    function clearMarkers() {
      if (layer) scene.primitives.remove(layer);
      layer = null;
      render.request();
    }
    function markers() {
      if (!layer) layer = scene.primitives.add(new Cesium.PrimitiveCollection());
      return layer;
    }
    const heightAt = (lon, lat, h) => {
      if (Number.isFinite(h)) return h;
      const s = ctx.terrain.ready?.surface(lon, lat);
      return Number.isFinite(s) ? s : 60;
    };
    const label = (labels, position, text, size = 15) =>
      labels.add({
        position,
        text,
        font: `600 ${size}px sans-serif`,
        fillColor: Cesium.Color.WHITE,
        outlineColor: Cesium.Color.BLACK,
        outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        pixelOffset: new Cesium.Cartesian2(0, -12),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
    function drawAnswer(item, guess) {
      clearMarkers();
      const root = markers();
      const dots = root.add(new Cesium.PointPrimitiveCollection());
      const labels = root.add(new Cesium.LabelCollection());
      // Everything at one height over the roofs: seen from above, markers at different
      // heights would sit off the line between them.
      const top = Math.max(heightAt(item.lon, item.lat, item.height), guess ? heightAt(guess.lon, guess.lat, guess.height) : -Infinity) + 30;
      const at = Cartesian3.fromDegrees(item.lon, item.lat, top);
      const dot = (position, color) =>
        dots.add({ position, pixelSize: 14, color: Cesium.Color.fromCssColorString(color), outlineColor: Cesium.Color.WHITE, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY });
      dot(at, GOOD);
      label(labels, at, item.name);
      if (guess) {
        const g = Cartesian3.fromDegrees(guess.lon, guess.lat, top);
        dot(g, GUESS);
        label(labels, g, 'Your guess', 13);
        const d = distance(guess, item);
        const n = Math.max(2, Math.min(60, Math.ceil(d / 50)));
        const along = (f) => Cartesian3.fromDegrees(guess.lon + (item.lon - guess.lon) * f, guess.lat + (item.lat - guess.lat) * f, top);
        root.add(new Cesium.PolylineCollection()).add({
          positions: Array.from({ length: n + 1 }, (_, i) => along(i / n)),
          width: 3,
          material: Cesium.Material.fromType('PolylineDash', { color: Cesium.Color.fromCssColorString(GUESS), dashLength: 16 }),
        });
        if (d > 80) label(labels, along(0.5), sayDistance(d), 14);
      }
      render.request();
    }
    function drawHint(c) {
      const h = heightAt(c.lon, c.lat) + 60;
      const centre = Cartesian3.fromDegrees(c.lon, c.lat, h);
      const enu = Cesium.Transforms.eastNorthUpToFixedFrame(centre);
      const positions = Array.from({ length: 97 }, (_, i) => {
        const a = (i / 96) * Math.PI * 2;
        return Cesium.Matrix4.multiplyByPoint(enu, new Cartesian3(Math.cos(a) * c.radius, Math.sin(a) * c.radius, 0), new Cartesian3());
      });
      markers()
        .add(new Cesium.PolylineCollection())
        .add({ positions, width: 3, material: Cesium.Material.fromType('PolylineDash', { color: Cesium.Color.fromCssColorString(GOOD), dashLength: 20 }) });
      render.request();
    }

    // ---- camera ----
    /** Fly to look straight down on a box (degrees). */
    function lookDown(b, duration = 2) {
      camera.flyTo({ destination: Cesium.Rectangle.fromDegrees(b.west, b.south, b.east, b.north), orientation: { heading: 0, pitch: -Cesium.Math.PI_OVER_TWO, roll: 0 }, duration });
    }
    /** Look straight down on a box around some places, padded (more across: the panel and the window cover the sides). */
    function overview(points, pad = 0.4, min = 0.003) {
      let w = Infinity, e = -Infinity, s = Infinity, n = -Infinity;
      for (const p of points) (w = Math.min(w, p.lon)), (e = Math.max(e, p.lon)), (s = Math.min(s, p.lat)), (n = Math.max(n, p.lat));
      const dx = Math.max(e - w, min * 1.6), dy = Math.max(n - s, min);
      const cx = (w + e) / 2, cy = (s + n) / 2;
      const px = 0.5 + pad * 2, py = 0.5 + pad;
      lookDown({ west: cx - dx * px, south: cy - dy * py, east: cx + dx * px, north: cy + dy * py });
    }
    /**
     * The start of every round: straight down on all the 3D areas that are on,
     * the same view whatever the landmark, so the camera gives nothing away.
     */
    function areaView(duration = 2) {
      const D = Cesium.Math.toDegrees;
      const box = areaBox(ctx.tilesets.map(boxOf).filter(Boolean).map((r) => ({ west: D(r.west), south: D(r.south), east: D(r.east), north: D(r.north) })));
      if (box) lookDown(box, duration);
      else overview(game.area, 0.1);
    }
    function showPlace(item, duration = 2.5) {
      const v = item.view;
      if (Number.isFinite(v.range)) {
        const target = Cartesian3.fromDegrees(item.lon, item.lat, heightAt(item.lon, item.lat, item.height));
        camera.flyToBoundingSphere(new Cesium.BoundingSphere(target, 0), {
          offset: new Cesium.HeadingPitchRange(Cesium.Math.toRadians(v.heading), Cesium.Math.toRadians(v.pitch), v.range),
          duration,
        });
      } else {
        camera.flyTo({
          destination: Cartesian3.fromDegrees(v.lon, v.lat, v.height),
          orientation: { heading: Cesium.Math.toRadians(v.heading), pitch: Cesium.Math.toRadians(v.pitch), roll: 0 },
          duration,
        });
      }
    }

    // ---- the window ----
    function openWindow() {
      win = ui.window(ID, { title: TITLE, width: 340, position: 'right', className: 'quiz-win', onClose: () => stop(true) });
      return win;
    }
    function setBody(...nodes) {
      win.body.replaceChildren(...nodes.filter(Boolean));
      win.body.scrollTop = 0;
    }
    const button = (text, onclick, primary) => el('button', { class: primary ? 'btn' : 'btn small', text, onclick });
    const roundLine = () => el('div', { class: 'quiz-round', text: `Landmark ${game.round + 1} of ${game.items.length} · ${game.scores.reduce((a, b) => a + b, 0)} points so far` });
    function sourcesBlock(item) {
      const sources = item.sources.map(safeLink).filter(Boolean); // http(s) only
      return sources.length
        ? el('div', { class: 'quiz-src' }, 'Sources: ', ...sources.flatMap((u, i) => [i ? ', ' : '', el('a', { href: u, target: '_blank', rel: 'noopener', text: u.replace(/^https:\/\/(en\.)?/, '') })]))
        : el('div', { class: 'quiz-src', text: 'From the landmark list.' });
    }

    // ---- a round ----
    function round() {
      const item = game.items[game.round];
      Object.assign(game, { phase: 'guess', item, hints: 0, circle: null, last: null });
      clearMarkers();
      startHiding();
      areaView();
      const hintOut = el('p', { class: 'note' });
      const hintBtn = button('Hint (halves the points)', () => hint());
      game.view = { hintOut, hintBtn };
      setBody(
        roundLine(),
        el('p', { class: 'quiz-big', text: item.name }),
        el('div', { class: 'quiz-clue', text: item.facts[0] }),
        el('p', {}, el('strong', { text: 'Click where it is on the map.' }), ' Zoom and pan as you like; Esc skips it.'),
        env.isNight ? el('p', { class: 'note', text: 'It is night in the city: places are easier to spot by day (Time and lighting).' }) : null,
        hintOut,
        el('div', { class: 'quiz-row' }, hintBtn, button('Whole area', () => areaView(1.5)), button('Skip', () => skip()), button('Stop', () => stop())),
      );
      picture(item); // fetched now, shown in the reveal
      picture(game.items[game.round + 1]); // ready for the next round
      waitForClick();
    }
    async function waitForClick() {
      const r = game.round;
      const pts = await ctx.sketch.draw(ID, { type: 'point', hint: `Click where ${game.item.name} is (Esc skips)`, color: GUESS });
      if (!game || game.round !== r || game.phase !== 'guess') return; // answered another way, or stopped
      if (pts) return guess(pts[0].lon, pts[0].lat, pts[0].height);
      // Cancelled: Esc skips the landmark; another tool taking the mouse ends the game.
      if (ctx.tool.active && ctx.tool.active !== ID) return stop();
      reveal(null);
    }
    function hint() {
      if (game?.phase !== 'guess' || game.hints) return null;
      game.hints = 1;
      game.circle = hintCircle(game.item, game.rand, HINT_RADIUS);
      game.view.hintBtn.disabled = true;
      game.view.hintBtn.textContent = 'Hint used';
      game.view.hintOut.textContent = `It is somewhere in the dashed green circle (${sayDistance(HINT_RADIUS * 2)} across). Points for this one are halved.`;
      drawHint(game.circle);
      const dLat = (HINT_RADIUS * 1.5) / 111320, dLon = dLat / Math.cos(Cesium.Math.toRadians(game.circle.lat));
      lookDown({ west: game.circle.lon - dLon, south: game.circle.lat - dLat, east: game.circle.lon + dLon, north: game.circle.lat + dLat }, 1.5);
      return { ...game.circle };
    }
    function guess(lon, lat, height) {
      if (game?.phase !== 'guess') return null;
      if (ctx.sketch.active === ID) ctx.sketch.cancel(ID);
      return reveal({ lon, lat, height });
    }
    function skip() {
      if (game?.phase !== 'guess') return null;
      if (ctx.sketch.active === ID) ctx.sketch.cancel(ID);
      return reveal(null);
    }
    function reveal(at) {
      const item = game.item;
      game.phase = 'reveal';
      stopHiding();
      const d = at ? distance(at, item) : NaN;
      const pts = at ? guessPoints(d, game.hints) : 0;
      game.scores.push(pts);
      game.last = { distance: d, points: pts, guess: at && { lon: at.lon, lat: at.lat } };
      drawAnswer(item, at);
      if (at) overview([at, item]);
      else showPlace(item, 2);
      const last = game.round === game.items.length - 1;
      setBody(
        roundLine(),
        el('p', { class: 'quiz-big', text: at ? `${sayDistance(d)} away: ${pts} points` : 'Skipped: 0 points' }),
        el('p', {}, at ? [el('strong', { text: item.name }), ' is the green dot; your guess is the amber one.'] : ['This is ', el('strong', { text: item.name }), '.'], game.hints ? ' (Hint used: points halved.)' : ''),
        pictureBlock(item),
        ...item.facts.slice(1).map((f) => el('p', { class: 'quiz-fact', text: f })),
        sourcesBlock(item),
        el('div', { class: 'quiz-row' }, button(last ? 'See your score' : 'Next landmark', () => next(), true), button('Look closer', () => showPlace(item, 2)), button('Stop', () => stop())),
      );
      return game.last;
    }

    // ---- the game ----
    async function start({ seed } = {}) {
      stop(true);
      let pool;
      try {
        pool = await loadPool();
      } catch (err) {
        console.error('[quiz] could not load the places', err);
        ui.toast('The landmark hunt could not load its places.', { kind: 'warn' });
        return null;
      }
      if (pool.length < ROUNDS) {
        ui.toast('Too few landmarks in the areas of the 3D city that are switched on. Switch on more in 3D City.', { kind: 'warn', timeout: 6000 });
        return null;
      }
      ctx.drive?.stop?.(); // also cancels a drive that is still loading
      if (ctx.webswing?.active) ctx.webswing.exit(); // the game needs the view from above and the mouse
      const rand = seed === undefined ? Math.random : seeded(seed);
      const items = pickRounds(pool, ROUNDS, rand);
      game = { items, round: 0, scores: [], phase: '', area: pool, rand };
      picture(items[0]);
      openWindow();
      round();
      return api.state();
    }

    function next() {
      if (game?.phase !== 'reveal') return;
      if (game.round < game.items.length - 1) {
        game.round++;
        return round();
      }
      finish();
    }

    function finish() {
      const total = game.scores.reduce((a, b) => a + b, 0);
      const { best, isNew } = saveBest(storage, total);
      showBest();
      game.phase = 'done';
      clearMarkers();
      setBody(
        el('div', { class: 'quiz-round', text: 'Final score' }),
        el('p', { class: 'quiz-big', text: `${total} of ${game.items.length * 1000}` }),
        isNew ? el('p', { class: 'quiz-new', text: 'A new best score in this browser.' }) : el('p', { text: `Best in this browser: ${best}.` }),
        el('div', { class: 'quiz-scores' }, ...game.items.flatMap((it, i) => [el('span', { text: it.name }), el('span', { text: String(game.scores[i]) })])),
        el('div', { class: 'quiz-row' }, button('Play again', () => start(), true), button('Close', () => stop())),
      );
    }

    function stop(quiet = false) {
      if (!game && !win) return;
      if (ctx.sketch.active === ID) ctx.sketch.cancel(ID);
      stopHiding();
      clearMarkers();
      game = null;
      const w = win;
      win = null;
      w?.close(); // its onClose calls stop(true) again, which now does nothing
      if (!quiet) render.request();
    }

    // ---- api, commands ----
    const api = {
      start,
      stop: () => stop(),
      guess,
      hint,
      skip,
      next,
      /** The places the game can ask about now (in the loaded areas). */
      pool: async () => (await loadPool()).map(({ id, name, lon, lat }) => ({ id, name, lon, lat })),
      /** The picture found for a place in the current game (null: none, undefined: not looked for). */
      picture: async (id) => (pictures.has(id) ? await pictures.get(id) : undefined),
      state() {
        if (!game) return null;
        return {
          phase: game.phase,
          round: game.round,
          rounds: game.items.length,
          scores: [...game.scores],
          item: game.item && { id: game.item.id, name: game.item.name, lon: game.item.lon, lat: game.item.lat },
          next: game.items[game.round + 1]?.id ?? null,
          hints: game.hints,
          circle: game.circle,
          last: game.last,
          hidden: hidden.size,
        };
      },
    };
    ctx.quiz = api;
    commands.add({ id: 'quiz.hunt', title: 'Landmark hunt', icon: '🔎', hint: 'Read about a landmark, click where it is on the map', keywords: 'game quiz play guess geoguessr landmarks where map', run: () => start() });
    document.head.append(el('style', { 'data-feature': ID, text: CSS }));
  },
};
