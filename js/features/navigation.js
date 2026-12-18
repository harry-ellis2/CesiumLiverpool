// Places, search and navigation (port of MetaLiverpool's bookmarks, building
// info pop-ups, Matterport tours, camera views and help panel).
//
//   - Landmark list (data/places.json) with fly-to and an info card
//   - Labelled landmark markers (one BillboardCollection + LabelCollection)
//   - Search: UK postcodes (postcodes.io), landmark names and OSM place names,
//     in the panel and in a magnifier box in the top-right Cesium toolbar that
//     also searches the whole world (Cesium ion geocoder)
//   - Camera modes: free, top-down, orbit and an Unreal-style fly camera
//   - Shareable view in the URL hash (#cam=lon,lat,height,heading,pitch)
//   - Screenshot, copy link, and a home button that flies to Liverpool
//   - The Help section (controls, cost badges, tips, credits)
//
// Nothing here renders per frame unless the camera is orbiting or a fly key
// is held; only then is render.setAnimating('navigation', true).

import { LIVERPOOL, fetchJson } from '../core/geo.js';

const PLACES_URL = 'data/places.json';
const POI_URL = 'resources/Points_of_Interest.geojson'; // git-ignored, may be absent
const POSTCODES_API = 'https://api.postcodes.io';
const DEG = Math.PI / 180;

const PIN_COLORS = { bookmark: '#635bff', place: '#0fe580', search: '#ffb020' };

// Full and partial UK postcodes ("L3 1HU", "L31HU", "L3", "L3 1").
const POSTCODE_FULL = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
const POSTCODE_PARTIAL = /^[A-Z]{1,2}\d[A-Z\d]?(\s*\d[A-Z]{0,2})?$/i;

const FLY_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

const CSS = `
.nav-search { position: relative; margin: 4px 0 8px; }
.nav-search input {
  width: 100%; box-sizing: border-box; padding: 6px 9px; font: inherit; color: var(--text);
  background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px; outline: none;
}
.nav-search input:focus { border-color: var(--primary); }
.nav-results {
  list-style: none; margin: 4px 0 0; padding: 0; max-height: 260px; overflow-y: auto;
  background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px;
}
.nav-results[hidden] { display: none; }
.nav-results li { display: flex; gap: 6px; align-items: baseline; padding: 5px 8px; cursor: pointer; }
.nav-results li:hover, .nav-results li.nav-active { background: rgba(99, 91, 255, 0.25); }
.nav-results li.nav-msg { cursor: default; color: var(--muted); }
.nav-results li.nav-msg:hover { background: none; }
.nav-results .nav-r-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-results .nav-r-kind { color: var(--muted); font-size: 11px; white-space: nowrap; }
.nav-results li.nav-group {
  cursor: default; padding: 6px 8px 2px; color: var(--muted); font-size: 10.5px;
  text-transform: uppercase; letter-spacing: 0.8px; border-top: 1px solid var(--bg-3);
}
.nav-results li.nav-group:first-child { border-top: 0; }
.nav-results li.nav-group:hover { background: none; }

/* Top-right search in the Cesium toolbar (replaces the stock geocoder). */
.nav-geo { display: inline-block; position: relative; vertical-align: middle; font-family: var(--font); font-size: 13px; }
.nav-geo-input {
  display: inline-block; vertical-align: middle; box-sizing: border-box; width: 0; height: 32px; margin: 2px 0;
  padding: 0; border: 0 solid #444; border-radius: 6px; opacity: 0; pointer-events: none;
  font: inherit; color: var(--text); background: rgba(37, 35, 45, 0.92); outline: none;
  transition: width 0.25s ease-in-out, opacity 0.2s ease-in-out, padding 0.25s ease-in-out;
}
.nav-geo-input::placeholder { color: var(--muted); }
.nav-geo.nav-geo-open .nav-geo-input {
  width: 270px; padding: 0 10px; border-width: 1px; opacity: 1; pointer-events: auto;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
}
.nav-geo.nav-geo-open .nav-geo-input:focus { border-color: var(--primary); }
.nav-geo.nav-geo-open .nav-geo-button { border-color: var(--primary); }
.nav-geo .nav-results {
  position: absolute; top: 38px; right: 3px; width: 340px; max-height: min(420px, calc(100vh - 120px)); margin: 0;
  z-index: 1001; color: var(--text); background: rgba(37, 35, 45, 0.97); border-color: #444;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45); text-align: left;
}
.nav-places { display: flex; flex-direction: column; gap: 2px; max-height: 236px; overflow-y: auto; margin: 2px 0 6px; }
.nav-place {
  display: flex; align-items: center; gap: 7px; width: 100%; text-align: left; font: inherit; color: var(--text);
  background: none; border: 0; border-radius: 6px; padding: 4px 6px; cursor: pointer;
}
.nav-place:hover { background: rgba(99, 91, 255, 0.18); }
.nav-place .nav-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.nav-place .nav-p-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-badge { font-size: 10px; color: var(--accent); border: 1px solid currentColor; border-radius: 4px; padding: 0 3px; }
.nav-card-img { width: 100%; height: 150px; object-fit: cover; border-radius: 6px; display: block; margin-bottom: 8px; }
.nav-card-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.nav-card-actions a, .nav-card-actions button {
  font: inherit; font-size: 12px; text-decoration: none; color: #fff; background: var(--primary);
  border: 0; border-radius: 6px; padding: 5px 9px; cursor: pointer;
}
.nav-card-actions button { background: var(--bg-3); }
.nav-card-actions a:hover, .nav-card-actions button:hover { background: var(--primary-hover); }
.nav-help h4 { margin: 10px 0 4px; font-size: 12px; color: var(--text); font-family: var(--font-head); }
.nav-help ul { margin: 0; padding-left: 16px; color: var(--muted); font-size: 11.5px; line-height: 1.5; }
.nav-help li b { color: var(--text); font-weight: 600; }
.nav-help kbd {
  font: 10.5px ui-monospace, Consolas, monospace; color: var(--text); background: var(--bg-3);
  border-radius: 3px; padding: 0 4px; border-bottom: 1px solid #0006;
}
.nav-help a { color: var(--accent); }
`;

export default {
  id: 'navigation',
  title: 'Places & Navigation',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, events, render } = ctx;
    const camera = viewer.camera;
    const { el } = ui;

    document.head.append(el('style', { 'data-feature': 'navigation', text: CSS }));

    // ---- settings ----
    settings.define('places.markers', false, { resetBefore: 3 });
    settings.define('nav.cameraMode', 'free'); // 'free' | 'topdown' | 'orbit' | 'fly'
    // Orbit is a mode you start, not a preference: don't surprise people by
    // orbiting on the next visit. A kiosk can still ask for it in the URL
    // (?set=nav.cameraMode:orbit).
    if (settings.get('nav.cameraMode') === 'orbit' && !/nav\.cameraMode/.test(location.search)) {
      settings.set('nav.cameraMode', 'free');
    }
    settings.define('nav.orbitSpeed', 5); // degrees per second
    settings.define('nav.flySpeed', 1); // multiplier

    // ---- data ----
    let places = [];
    try {
      places = (await fetchJson(PLACES_URL)).places || [];
    } catch (err) {
      console.warn('[navigation] could not load places', err);
    }

    // =====================================================================
    // Camera helpers
    // =====================================================================

    const HOME = {
      destination: Cesium.Cartesian3.fromDegrees(LIVERPOOL.lon, LIVERPOOL.lat - 0.05, 3500),
      orientation: { heading: 0, pitch: -35 * DEG, roll: 0 },
    };

    const mode = () => settings.get('nav.cameraMode');

    /** Point on the 3D tiles (or the globe) at the centre of the screen. */
    function pickCentre() {
      const canvas = scene.canvas;
      const centre = new Cesium.Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2);
      let pos;
      if (scene.pickPositionSupported) {
        try {
          pos = scene.pickPosition(centre);
        } catch {
          pos = undefined;
        }
      }
      if (!Cesium.defined(pos)) {
        const ray = camera.getPickRay(centre);
        pos = ray && scene.globe.pick(ray, scene);
      }
      // Reject points miles away (looking at the horizon).
      if (pos && Cesium.Cartesian3.distance(pos, camera.positionWC) > 60000) return undefined;
      return pos;
    }

    /**
     * Every scripted flight goes through here: it pauses an orbit and resumes it
     * once the flight has landed, so "orbit mode" orbits the new place.
     * `fly` receives { complete, cancel } to spread into the Cesium flight options.
     */
    function flyCamera(fly) {
      const resume = mode() === 'orbit';
      stopOrbit();
      fly({
        complete: () => {
          if (resume && mode() === 'orbit') startOrbit();
        },
        // The user grabbed the camera mid-flight: that ends orbit mode too.
        cancel: () => {
          if (resume && mode() === 'orbit') settings.set('nav.cameraMode', 'free');
        },
      });
    }

    function flyHome() {
      flyCamera((cb) =>
        camera.flyTo({
          ...HOME,
          orientation: { ...HOME.orientation, pitch: mode() === 'topdown' ? -90 * DEG : HOME.orientation.pitch },
          duration: 2.5,
          ...cb,
        }),
      );
    }

    /** Fly to look at a point (search results). */
    function flyToPoint(lon, lat, { height = 70, range = 650 } = {}) {
      const sphere = new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(lon, lat, height), 60);
      const pitch = mode() === 'topdown' ? -90 * DEG : -35 * DEG;
      flyCamera((cb) =>
        camera.flyToBoundingSphere(sphere, {
          offset: new Cesium.HeadingPitchRange(camera.heading, pitch, range),
          duration: 2.5,
          ...cb,
        }),
      );
    }

    function flyToPlace(p) {
      const c = p.camera;
      let destination = Cesium.Cartesian3.fromDegrees(c.lon, c.lat, c.height);
      let orientation = { heading: c.heading * DEG, pitch: c.pitch * DEG, roll: 0 };
      if (mode() === 'topdown') {
        // Straight above the landmark, as far away as the normal view.
        const range = Cesium.Cartesian3.distance(destination, Cesium.Cartesian3.fromDegrees(p.lon, p.lat, p.markerHeight));
        destination = Cesium.Cartesian3.fromDegrees(p.lon, p.lat, p.markerHeight + range);
        orientation = { heading: camera.heading, pitch: -90 * DEG, roll: 0 };
      }
      flyCamera((cb) => camera.flyTo({ destination, orientation, duration: 2.5, ...cb }));
    }

    // =====================================================================
    // Info cards
    // =====================================================================

    function showPlaceCard(p) {
      const esc = ui.escape;
      const tour = p.matterportId ? `https://my.matterport.com/show/?m=${encodeURIComponent(p.matterportId)}` : null;
      const html = `
        ${p.image ? `<img class="nav-card-img" src="${esc(p.image)}" alt="" onerror="this.remove()">` : ''}
        <p class="muted" style="margin:0 0 6px">${esc(p.address)}</p>
        <p style="margin:0">${esc(p.info)}</p>
        <div class="nav-card-actions">
          ${tour ? `<a href="${esc(tour)}" target="_blank" rel="noopener noreferrer">Open 360° tour ↗</a>` : ''}
          <button type="button" data-nav-action="fly">Fly here</button>
          <button type="button" data-nav-action="orbit">Orbit</button>
        </div>`;
      ui.showInfo({ title: p.name, html });
      // showInfo takes markup, so wire the buttons up afterwards.
      const body = document.querySelector('.info .info-body');
      body?.querySelector('[data-nav-action="fly"]')?.addEventListener('click', () => flyToPlace(p));
      body?.querySelector('[data-nav-action="orbit"]')?.addEventListener('click', () => {
        if (mode() !== 'orbit') settings.set('nav.cameraMode', 'orbit');
        flyToPlace(p);
      });
    }

    function goToPlace(p) {
      flyToPlace(p);
      showPlaceCard(p);
    }

    // =====================================================================
    // Markers
    // =====================================================================

    /** A map-pin image drawn on a canvas (no texture download). */
    function pinImage(color) {
      const s = 2; // draw at 2x for crisp edges on high-DPI screens
      const c = document.createElement('canvas');
      c.width = 26 * s;
      c.height = 36 * s;
      const g = c.getContext('2d');
      g.scale(s, s);
      g.fillStyle = color;
      g.strokeStyle = '#ffffff';
      g.lineWidth = 2;
      g.beginPath();
      g.arc(13, 12, 10, Math.PI * 0.8, Math.PI * 0.2);
      g.lineTo(13, 34);
      g.closePath();
      g.fill();
      g.stroke();
      g.fillStyle = '#ffffff';
      g.beginPath();
      g.arc(13, 12, 4, 0, Math.PI * 2);
      g.fill();
      return c;
    }
    const pinCache = new Map();
    const pin = (kind) => {
      if (!pinCache.has(kind)) pinCache.set(kind, pinImage(PIN_COLORS[kind]));
      return pinCache.get(kind);
    };

    const PIN_SCALE = new Cesium.NearFarScalar(800, 1.0, 20000, 0.55);
    const LABEL_BG = Cesium.Color.fromCssColorString('rgba(37, 35, 45, 0.85)');

    function addPin(billboards, labels, position, kind, text, id, labelFar) {
      billboards.add({
        position,
        image: pin(kind),
        width: 26,
        height: 36,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        scaleByDistance: PIN_SCALE,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        id,
      });
      if (!text) return;
      labels.add({
        position,
        text,
        font: '600 12px Inter, "Segoe UI", sans-serif',
        fillColor: Cesium.Color.WHITE,
        showBackground: true,
        backgroundColor: LABEL_BG,
        backgroundPadding: new Cesium.Cartesian2(6, 3),
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
        pixelOffset: new Cesium.Cartesian2(0, -40),
        pixelOffsetScaleByDistance: PIN_SCALE,
        distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, labelFar),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        id,
      });
    }

    let markers = null; // { billboards, labels }
    function setMarkers(on) {
      if (on && !markers && places.length) {
        markers = {
          billboards: scene.primitives.add(new Cesium.BillboardCollection({ scene })),
          labels: scene.primitives.add(new Cesium.LabelCollection({ scene })),
        };
        for (const p of places) {
          const position = Cesium.Cartesian3.fromDegrees(p.lon, p.lat, p.markerHeight);
          // Bookmarks keep their labels further out; extras only when closer, to limit clutter.
          addPin(markers.billboards, markers.labels, position, p.bookmark ? 'bookmark' : 'place', p.short || p.name, { navPlace: p }, p.bookmark ? 9000 : 4500);
        }
      } else if (!on && markers) {
        scene.primitives.remove(markers.billboards);
        scene.primitives.remove(markers.labels);
        markers = null;
      }
      render.request();
    }
    settings.onChange('places.markers', setMarkers);
    setMarkers(settings.get('places.markers'));

    // A single pin for the current search result (separate so it shows even with markers off).
    let searchPin = null;
    function setSearchPin(lon, lat, text, info, height = 90) {
      clearSearchPin();
      searchPin = {
        billboards: scene.primitives.add(new Cesium.BillboardCollection({ scene })),
        labels: scene.primitives.add(new Cesium.LabelCollection({ scene })),
      };
      addPin(searchPin.billboards, searchPin.labels, Cesium.Cartesian3.fromDegrees(lon, lat, height), 'search', text, { navSearch: info }, 20000);
      render.request();
    }
    function clearSearchPin() {
      if (!searchPin) return;
      scene.primitives.remove(searchPin.billboards);
      scene.primitives.remove(searchPin.labels);
      searchPin = null;
      render.request();
    }

    events.on('pick', (picked) => {
      const id = picked?.id;
      if (id?.navPlace) showPlaceCard(id.navPlace);
      else if (id?.navSearch) ui.showInfo(id.navSearch);
    });

    // =====================================================================
    // Search engine, shared by the panel box and the top-right toolbar box
    // =====================================================================

    // Ranks used to pick the "best" result for Enter (lower wins; ties keep
    // display order). Display order is always local first, then worldwide.
    const RANK = { exact: 0, worldExact: 1, strong: 2, world: 3, weak: 4 };

    /** exact name, a match at the start of a word, or anywhere. */
    function matchRank(name, ql) {
      const n = String(name || '').toLowerCase();
      if (n === ql) return RANK.exact;
      const i = n.indexOf(ql);
      if (i < 0) return null;
      return i === 0 || /[\s\-(,'&/]/.test(n[i - 1]) ? RANK.strong : RANK.weak;
    }

    function searchLandmarks(ql) {
      const out = [];
      for (const p of places) {
        if (!`${p.name} ${p.short || ''} ${p.tags || ''} ${p.postcode || ''}`.toLowerCase().includes(ql)) continue;
        const ranks = [matchRank(p.name, ql), matchRank(p.short, ql)].filter((r) => r !== null);
        out.push({ label: p.name, kind: 'Landmark', rank: ranks.length ? Math.min(...ranks) : RANK.weak, go: () => goToPlace(p) });
      }
      return out;
    }

    /** The sources for a query, in display order; each fills in as soon as it answers. */
    function searchGroups(q, { world, geocodeType }) {
      const ql = q.toLowerCase();
      const groups = [];
      if (POSTCODE_PARTIAL.test(q)) groups.push({ task: searchPostcodes(q) });
      groups.push({ items: searchLandmarks(ql) }, { task: searchPoi(ql) });
      if (world) groups.push({ world: true, task: searchWorld(q, geocodeType) });
      return groups;
    }

    function mergeGroups(groups, world) {
      const items = (w) => groups.filter((g) => !!g.world === w).flatMap((g) => g.items || []);
      return world ? [...items(false).slice(0, 10), ...items(true).slice(0, 5)] : items(false).slice(0, 14);
    }

    function bestIndex(items) {
      let best = items.length ? 0 : -1;
      items.forEach((r, i) => {
        if ((r.rank ?? RANK.weak) < (items[best].rank ?? RANK.weak)) best = i;
      });
      return best;
    }

    /**
     * Wire a text box and a result list to the search sources.
     * world: also ask the Cesium ion geocoder (anywhere on Earth).
     * onEscape / onChosen: extra behaviour for the box's container.
     */
    function createSearchBox({ input, list, world = false, onEscape, onChosen }) {
      let results = [];
      let active = -1;
      let moved = false; // the user picked a row with the arrow keys
      let token = 0;
      let timer = null;
      let current = null; // { q, token, done: Promise<items> }

      function renderResults(items, { pending = false, empty = 'No matches' } = {}) {
        const keep = moved ? results[active] : null;
        results = items;
        active = keep ? items.indexOf(keep) : -1;
        if (active < 0) {
          moved = false;
          active = bestIndex(items);
        }
        const rows = [];
        items.forEach((r, i) => {
          if (world && r.world && !items[i - 1]?.world) rows.push(el('li', { class: 'nav-group', text: 'Worldwide' }));
          rows.push(
            el(
              'li',
              { class: i === active ? 'nav-active' : '', 'data-i': i, title: r.title || r.label, onmousedown: (e) => (e.preventDefault(), choose(i)) },
              el('span', { class: 'nav-r-name', text: r.label }),
              el('span', { class: 'nav-r-kind', text: r.kind }),
            ),
          );
        });
        if (pending) rows.push(el('li', { class: 'nav-msg' }, el('span', { class: 'spinner' }), ' Searching…'));
        else if (!items.length) rows.push(el('li', { class: 'nav-msg', text: empty }));
        list.replaceChildren(...rows);
        list.hidden = false;
      }

      function highlight(i) {
        if (!results.length) return;
        active = (i + results.length) % results.length;
        moved = true;
        const rows = list.querySelectorAll('li[data-i]');
        rows.forEach((li, j) => li.classList.toggle('nav-active', j === active));
        rows[active]?.scrollIntoView({ block: 'nearest' });
      }

      function choose(i) {
        const r = results[i];
        if (!r) return;
        token++; // late answers must not reopen the list
        list.hidden = true;
        input.value = r.label;
        input.blur();
        onChosen?.(r);
        Promise.resolve(r.go()).catch((err) => {
          console.warn('[navigation] search result failed', err);
          ui.toast(`Couldn't go to ${r.label}`, { kind: 'error' });
        });
      }

      function run(raw, { geocodeType = Cesium.GeocodeType.AUTOCOMPLETE } = {}) {
        const my = ++token;
        const q = raw.trim();
        current = null;
        if (q.length < 2) {
          list.hidden = true;
          return null;
        }
        const groups = searchGroups(q, { world, geocodeType });
        const merged = () => mergeGroups(groups, world);
        const update = () => {
          if (my !== token) return; // a newer search has started (or this one was cancelled)
          renderResults(merged(), {
            pending: groups.some((g) => !g.items),
            empty: POI_FAILED ? 'No matches (place names unavailable)' : 'No matches',
          });
        };
        update();
        const done = Promise.all(
          groups
            .filter((g) => g.task)
            .map((g) =>
              g.task
                .catch((err) => {
                  console.warn('[navigation] search source failed:', err?.message || err);
                  return [];
                })
                .then((items) => {
                  g.items = items;
                  update();
                }),
            ),
        ).then(merged);
        current = { q, token: my, done };
        return current;
      }

      /** Enter: the row picked with the arrows, otherwise the best result once every source has answered. */
      async function submit() {
        clearTimeout(timer);
        const q = input.value.trim();
        if (q.length < 2) return;
        if (moved && !list.hidden && results[active]) return choose(active);
        const s = current && current.q === q && current.token === token ? current : run(q, { geocodeType: Cesium.GeocodeType.SEARCH });
        if (!s) return;
        const items = await s.done;
        if (s.token !== token) return; // cancelled, or the text changed meanwhile
        if (moved && results[active]) return choose(active);
        if (items.length) {
          results = items;
          choose(bestIndex(items));
        }
      }

      function cancel() {
        clearTimeout(timer);
        token++; // drop answers to the search being cancelled
        current = null;
        list.hidden = true;
      }

      input.addEventListener('input', () => {
        moved = false;
        clearTimeout(timer);
        timer = setTimeout(() => run(input.value), 250);
      });
      input.addEventListener('keydown', (e) => {
        // Typing here must never reach the app's keyboard shortcuts (fly keys etc).
        e.stopPropagation();
        if (e.key === 'ArrowDown') highlight(active + 1);
        else if (e.key === 'ArrowUp') highlight(active - 1);
        else if (e.key === 'Enter') submit();
        else if (e.key === 'Escape') {
          cancel();
          onEscape?.();
        } else return;
        e.preventDefault();
      });
      input.addEventListener('blur', () => setTimeout(() => (list.hidden = true), 150));
      input.addEventListener('focus', () => {
        if (input.value.trim().length >= 2 && results.length) list.hidden = false;
        loadPoi(); // start the (lazy) place-name download as soon as the user wants to search
      });
      input.addEventListener('search', () => {
        if (!input.value) {
          cancel();
          clearSearchPin();
        }
      });

      return { run, submit, cancel };
    }

    // ---- Cesium ion geocoder (worldwide) ----
    let ion = null;
    let ionFailed = false;
    let ionCredits = [];
    function ionService() {
      if (!ion && !ionFailed) {
        try {
          ion = new Cesium.IonGeocoderService({ scene });
        } catch (err) {
          ionFailed = true;
          console.warn('[navigation] worldwide search unavailable:', err.message);
        }
      }
      return ion;
    }

    /** Show the geocoder's attributions in the credit bar, as Cesium's own geocoder does. */
    function setIonCredits(svc, found) {
      const display = scene.frameState.creditDisplay;
      for (const c of ionCredits) display.removeStaticCredit(c);
      ionCredits = [];
      let credits = found.flatMap((r) => Cesium.GeocoderService.getCreditsFromResult(r) || []);
      if (found.length && !credits.length && svc.credit) credits = [svc.credit];
      const seen = new Set();
      for (const c of credits) {
        if (seen.has(c.html)) continue;
        seen.add(c.html);
        display.addStaticCredit(c);
        ionCredits.push(c);
      }
      render.request();
    }

    async function searchWorld(q, geocodeType) {
      const svc = ionService();
      if (!svc) return [];
      const found = (await svc.geocode(q, geocodeType)) || [];
      setIonCredits(svc, found);
      const ql = q.toLowerCase();
      return found.slice(0, 5).map((r) => {
        const name = r.displayName.split(',')[0].trim();
        const area = r.destination instanceof Cesium.Rectangle;
        return {
          label: r.displayName,
          kind: area ? 'Area' : 'Address',
          world: true,
          rank: name.toLowerCase() === ql ? RANK.worldExact : RANK.world,
          go: () => goToWorld(r, name),
        };
      });
    }

    /** Fly like Cesium's geocoder did: frame an area, or look at a point from a sensible distance. */
    function goToWorld(r, name) {
      const top = mode() === 'topdown';
      let dest = r.destination;
      let sphere = null;
      if (dest instanceof Cesium.Rectangle) {
        const s = Cesium.BoundingSphere.fromRectangle3D(dest, Cesium.Ellipsoid.WGS84, 0);
        if (s.radius > 400) sphere = s;
        else dest = Cesium.Cartographic.toCartesian(Cesium.Rectangle.center(dest)); // zero-size box: a point
      }
      const centre = Cesium.Cartographic.fromCartesian(sphere ? sphere.center : dest);
      const lon = Cesium.Math.toDegrees(centre.longitude);
      const lat = Cesium.Math.toDegrees(centre.latitude);
      // The globe has no terrain; only the Liverpool tiles stand above the ellipsoid (~60 m).
      const nearLiverpool = Math.abs(lon - LIVERPOOL.lon) < 0.4 && Math.abs(lat - LIVERPOOL.lat) < 0.25;
      const ground = nearLiverpool ? 60 : 0;

      if (sphere && (top || sphere.radius > 30000)) {
        // Countries, regions and metro areas: frame the box looking straight down, as the old geocoder did.
        flyCamera((cb) => camera.flyTo({ destination: dest, orientation: { heading: 0, pitch: -90 * DEG, roll: 0 }, ...cb }));
      } else if (sphere) {
        // Towns and districts: the same framing, tilted.
        flyCamera((cb) => camera.flyToBoundingSphere(sphere, { offset: new Cesium.HeadingPitchRange(0, -50 * DEG, 0), ...cb }));
      } else {
        const target = new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(lon, lat, ground), 60);
        flyCamera((cb) =>
          camera.flyToBoundingSphere(target, { offset: new Cesium.HeadingPitchRange(0, (top ? -90 : -40) * DEG, 1200), ...cb }),
        );
      }
      clearSearchPin();
      ui.hideInfo(); // an older result's card no longer applies
      if (!sphere || sphere.radius < 20000) {
        const info = {
          title: r.displayName,
          html: `${ui.propertiesTable({ Latitude: lat.toFixed(5), Longitude: lon.toFixed(5) })}<p class="muted" style="margin:8px 0 0">Geocoding: Cesium ion.</p>`,
        };
        setSearchPin(lon, lat, name, info, ground + (nearLiverpool ? 30 : 0));
      }
    }

    // =====================================================================
    // Section: Places & Navigation
    // =====================================================================

    const sec = ui.section('places', 'Places & Navigation', { group: 'explore', icon: '📍', order: 20 });

    // ---- search (panel) ----
    const input = el('input', {
      type: 'search',
      placeholder: 'Search postcode, landmark or place…',
      'aria-label': 'Search postcode, landmark or place',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const list = el('ul', { class: 'nav-results', hidden: true });
    sec.body.append(el('div', { class: 'nav-search' }, input, list));
    createSearchBox({
      input,
      list,
      onEscape: () => {
        input.value = '';
        clearSearchPin();
      },
    });

    // ---- search (top-right toolbar, where Cesium's geocoder used to be) ----
    const MAGNIFIER =
      'M29.772,26.433l-7.126-7.126c0.96-1.583,1.523-3.435,1.524-5.421C24.169,8.093,19.478,3.401,13.688,3.399C7.897,3.401,3.204,8.093,3.204,13.885c0,5.789,4.693,10.481,10.484,10.481c1.987,0,3.839-0.563,5.422-1.523l7.128,7.127L29.772,26.433zM7.203,13.885c0.006-3.582,2.903-6.478,6.484-6.486c3.579,0.008,6.478,2.904,6.484,6.486c-0.007,3.58-2.905,6.476-6.484,6.484C10.106,20.361,7.209,17.465,7.203,13.885z';
    const toolbar = viewer.container.querySelector('.cesium-viewer-toolbar');
    if (toolbar) {
      const geoInput = el('input', {
        type: 'search',
        class: 'nav-geo-input',
        placeholder: 'Search a place, postcode or address…',
        'aria-label': 'Search for a place anywhere',
        autocomplete: 'off',
        spellcheck: 'false',
      });
      const geoList = el('ul', { class: 'nav-results', hidden: true });
      const geoButton = el('button', {
        type: 'button',
        class: 'cesium-button cesium-toolbar-button nav-geo-button',
        title: 'Search for a place',
        'aria-label': 'Search for a place',
        html: `<svg class="cesium-svgPath-svg" width="32" height="32" viewBox="0 0 32 32"><path d="${MAGNIFIER}"/></svg>`,
      });
      const geo = el('div', { class: 'nav-geo' }, geoInput, geoButton, geoList);
      toolbar.prepend(geo);

      const isOpen = () => geo.classList.contains('nav-geo-open');
      const open = () => geo.classList.add('nav-geo-open');
      const collapse = () => {
        geo.classList.remove('nav-geo-open');
        geoList.hidden = true;
        if (document.activeElement === geoInput) geoInput.blur();
      };
      const geoBox = createSearchBox({ input: geoInput, list: geoList, world: true, onEscape: collapse, onChosen: collapse });

      geoButton.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the box
      geoButton.addEventListener('click', () => {
        if (!isOpen()) {
          open();
          geoInput.focus();
          geoInput.select();
        } else if (geoInput.value.trim().length >= 2) geoBox.submit();
        else collapse();
      });
      geoInput.addEventListener('focus', open);
      // Clicking anywhere else (the map, the panel) folds it away again.
      document.addEventListener(
        'pointerdown',
        (e) => {
          if (isOpen() && !geo.contains(e.target)) {
            geoBox.cancel();
            collapse();
          }
        },
        true,
      );
    }

    // ---- postcodes.io ----
    async function postcodeLookup(pc) {
      const res = await fetch(`${POSTCODES_API}/postcodes/${encodeURIComponent(pc)}`);
      if (res.ok) return { ...(await res.json()).result, terminated: false };
      if (res.status !== 404) throw new Error(`postcodes.io HTTP ${res.status}`);
      // Old postcodes (e.g. Carnatic Hall's L18 8DG) still have a location.
      const t = await fetch(`${POSTCODES_API}/terminated_postcodes/${encodeURIComponent(pc)}`);
      if (!t.ok) return null;
      return { ...(await t.json()).result, terminated: true };
    }

    async function goToPostcode(pc) {
      const r = await postcodeLookup(pc);
      if (!r || !Number.isFinite(r.longitude)) {
        ui.toast(`Postcode ${pc} not found`, { kind: 'warn' });
        return;
      }
      const rows = r.terminated
        ? { Status: `Terminated ${r.month_terminated}/${r.year_terminated}` }
        : { Ward: r.admin_ward, District: r.admin_district, Constituency: r.parliamentary_constituency, Region: r.region };
      const info = {
        title: r.postcode,
        html: `${ui.propertiesTable({ ...rows, Latitude: r.latitude.toFixed(5), Longitude: r.longitude.toFixed(5) })}<p class="muted" style="margin:8px 0 0">Postcode data: postcodes.io (ONS, OS, Royal Mail).</p>`,
      };
      setSearchPin(r.longitude, r.latitude, r.postcode, info);
      flyToPoint(r.longitude, r.latitude);
      ui.showInfo(info);
    }

    async function searchPostcodes(q) {
      if (POSTCODE_FULL.test(q)) {
        const pc = q.toUpperCase().replace(/\s+/g, '').replace(/(\d[A-Z]{2})$/, ' $1');
        return [{ label: pc, kind: 'Postcode', rank: RANK.exact, go: () => goToPostcode(pc) }];
      }
      const res = await fetch(`${POSTCODES_API}/postcodes/${encodeURIComponent(q)}/autocomplete?limit=6`);
      if (!res.ok) return [];
      const list = (await res.json()).result || [];
      return list.map((pc) => ({ label: pc, kind: 'Postcode', rank: RANK.strong, go: () => goToPostcode(pc) }));
    }

    // ---- OSM place names (lazy) ----
    let poiIndex = null;
    let poiPromise = null;
    let POI_FAILED = false;
    function loadPoi() {
      if (!poiPromise) {
        poiPromise = fetchJson(POI_URL)
          .then((gj) => {
            const seen = new Set();
            poiIndex = [];
            for (const f of gj.features || []) {
              const p = f.properties || {};
              const name = p['name:en'] || p.name;
              if (!name || f.geometry?.type !== 'Point') continue;
              const [lon, lat] = f.geometry.coordinates;
              const key = `${name}|${lon.toFixed(3)}|${lat.toFixed(3)}`; // drop near-duplicates
              if (seen.has(key)) continue;
              seen.add(key);
              const kind = String(p.tourism || p.amenity || p.shop || p.man_made || 'place').replace(/_/g, ' ');
              poiIndex.push({ name, lower: name.toLowerCase(), kind: kind[0].toUpperCase() + kind.slice(1), lon, lat, street: p['addr:street'] });
            }
            return poiIndex;
          })
          .catch((err) => {
            console.warn('[navigation] place-name search unavailable:', err.message);
            POI_FAILED = true;
            poiIndex = [];
            return poiIndex;
          });
      }
      return poiPromise;
    }

    async function searchPoi(ql) {
      const index = await loadPoi();
      const scored = [];
      for (const p of index) {
        const i = p.lower.indexOf(ql);
        if (i < 0) continue;
        // Prefix matches first, then word starts, then anywhere; shorter names first.
        const score = (i === 0 ? 0 : p.lower[i - 1] === ' ' ? 1 : 2) * 1000 + p.name.length;
        scored.push([score, p]);
      }
      scored.sort((a, b) => a[0] - b[0]);
      return scored.slice(0, 8).map(([, p]) => ({
        label: p.name,
        kind: p.kind,
        rank: matchRank(p.name, ql) ?? RANK.weak,
        title: p.street ? `${p.name}, ${p.street}` : p.name,
        go: () => {
          const info = {
            title: p.name,
            html: `${ui.propertiesTable({ Type: p.kind, Street: p.street })}<p class="muted" style="margin:8px 0 0">© OpenStreetMap contributors (ODbL)</p>`,
          };
          setSearchPin(p.lon, p.lat, p.name, info);
          flyToPoint(p.lon, p.lat, { range: 450 });
          ui.showInfo(info);
        },
      }));
    }

    // ---- landmark list ----
    sec.heading('Landmarks');
    const placeList = el('div', { class: 'nav-places' });
    for (const p of places) {
      placeList.append(
        el(
          'button',
          { class: 'nav-place', type: 'button', title: p.address, onclick: () => goToPlace(p) },
          el('span', { class: 'nav-dot', style: `background:${p.bookmark ? PIN_COLORS.bookmark : PIN_COLORS.place}` }),
          el('span', { class: 'nav-p-name', text: p.name }),
          p.matterportId ? el('span', { class: 'nav-badge', title: 'Has a Matterport 360° tour', text: '360°' }) : null,
        ),
      );
    }
    if (places.length) sec.body.append(placeList);
    else sec.note('Landmarks could not be loaded (data/places.json).');
    sec.toggle('Landmark markers', 'places.markers', { cost: 'low', hint: 'Labelled pins on the landmarks. Click one for its info card.' });

    // ---- camera ----
    sec.heading('Camera');
    sec.select(
      'Camera mode',
      'nav.cameraMode',
      [
        { value: 'free', label: 'Free' },
        { value: 'topdown', label: 'Top-down' },
        { value: 'orbit', label: 'Orbit' },
        { value: 'fly', label: 'Fly (WASD)' },
      ],
      { hint: 'Free: normal map controls. Top-down: plan view. Orbit: circle the point at the screen centre. Fly: game-style WASD camera.' },
    );
    const orbitRow = sec.slider('Orbit speed', 'nav.orbitSpeed', { min: 1, max: 30, step: 1, unit: '°/s' }).row;
    const flyRow = sec.slider('Fly speed', 'nav.flySpeed', { min: 0.1, max: 10, step: 0.1, format: (v) => `×${v.toFixed(1)}` }).row;
    const modeNote = sec.note('');
    const MODE_NOTES = {
      free: 'Drag to pan, scroll to zoom, middle-drag or Ctrl+drag to tilt and rotate.',
      topdown: 'Plan view looking straight down. Drag to pan, scroll to zoom.',
      orbit: 'Circles the point at the centre of the screen. Click, scroll or press a key to stop.',
      fly: 'W A S D to move, Q / E down / up, Shift for speed. Drag to look around; the mouse wheel changes speed.',
    };
    sec.buttons([
      { label: '⌂ Home', hint: 'Fly back to the Liverpool overview', onClick: flyHome },
      { label: '🔗 Copy link', hint: 'Copy a link to this exact view', onClick: copyLink },
      { label: '📷 Screenshot', hint: 'Download the current view as a PNG', onClick: screenshot },
    ]);

    // =====================================================================
    // Camera modes
    // =====================================================================

    const controller = scene.screenSpaceCameraController;
    const canvas = scene.canvas;
    const isTyping = (e) => {
      const t = e.target;
      return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    };

    // ---- orbit ----
    let orbit = null; // { centre, hpr, last, removeTick }

    function startOrbit() {
      stopOrbit();
      const centre = pickCentre();
      if (!centre) {
        ui.toast('Point the camera at the city to orbit it.', { kind: 'warn' });
        settings.set('nav.cameraMode', 'free');
        return;
      }
      const range = Math.max(50, Cesium.Cartesian3.distance(camera.positionWC, centre));
      // The centre ray runs along the view direction, so the current heading and
      // pitch are (to within the Earth's curvature) the offset from the centre.
      const pitch = Math.min(camera.pitch, -5 * DEG);
      orbit = { centre, hpr: new Cesium.HeadingPitchRange(camera.heading, pitch, range), last: performance.now() };
      orbit.removeTick = scene.preUpdate.addEventListener(() => {
        const now = performance.now();
        const dt = Math.min(0.25, (now - orbit.last) / 1000); // clamp: no jump after a stall
        orbit.last = now;
        orbit.hpr.heading = Cesium.Math.zeroToTwoPi(orbit.hpr.heading + settings.get('nav.orbitSpeed') * DEG * dt);
        camera.lookAt(orbit.centre, orbit.hpr);
      });
      canvas.addEventListener('pointerdown', onOrbitInput, true);
      canvas.addEventListener('wheel', onOrbitInput, { capture: true, passive: true });
      window.addEventListener('keydown', onOrbitKey, true);
      render.setAnimating('navigation', true);
    }

    function stopOrbit() {
      if (!orbit) return;
      orbit.removeTick();
      orbit = null;
      camera.lookAtTransform(Cesium.Matrix4.IDENTITY); // give the camera back to the controls
      canvas.removeEventListener('pointerdown', onOrbitInput, true);
      canvas.removeEventListener('wheel', onOrbitInput, { capture: true });
      window.removeEventListener('keydown', onOrbitKey, true);
      updateAnimating();
      render.request();
    }

    function onOrbitInput() {
      settings.set('nav.cameraMode', 'free');
    }
    function onOrbitKey(e) {
      if (!isTyping(e) && !['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) onOrbitInput();
    }

    // ---- top-down ----
    function enterTopDown(initial) {
      controller.enableTilt = false;
      controller.enableLook = false;
      const centre = pickCentre();
      const carto = Cesium.Cartographic.fromCartesian(centre || camera.positionWC);
      const range = centre ? Cesium.Cartesian3.distance(camera.positionWC, centre) : 0;
      const height = centre ? carto.height + Math.max(range, 300) : carto.height;
      const view = {
        destination: Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, height),
        orientation: { heading: camera.heading, pitch: -90 * DEG, roll: 0 },
      };
      if (initial) camera.setView(view);
      else camera.flyTo({ ...view, duration: 1.2 });
    }
    function exitTopDown() {
      controller.enableTilt = true;
      controller.enableLook = true;
    }
    // Zooming towards the cursor can tip the camera slightly; square it up again.
    camera.moveEnd.addEventListener(() => {
      if (mode() === 'topdown' && Math.abs(camera.pitch + 90 * DEG) > 1 * DEG) {
        camera.setView({ orientation: { heading: camera.heading, pitch: -90 * DEG, roll: 0 } });
        render.request();
      }
    });

    // ---- fly (Unreal-style free camera) ----
    const keys = new Set();
    let flyTick = null;
    let flyLast = 0;
    let look = null; // { x, y, id } while dragging to look

    function flyStep() {
      const now = performance.now();
      const dt = Math.min(0.1, (now - flyLast) / 1000);
      flyLast = now;
      // Speed scales with height above the city (ground is ~60 m ellipsoid height here).
      const h = camera.positionCartographic.height;
      let speed = Cesium.Math.clamp((h - 50) * 0.8, 10, 4000) * settings.get('nav.flySpeed');
      if (keys.has('ShiftLeft') || keys.has('ShiftRight')) speed *= 4;
      const d = speed * dt;
      if (keys.has('KeyW') || keys.has('ArrowUp')) camera.moveForward(d);
      if (keys.has('KeyS') || keys.has('ArrowDown')) camera.moveBackward(d);
      if (keys.has('KeyA') || keys.has('ArrowLeft')) camera.moveLeft(d);
      if (keys.has('KeyD') || keys.has('ArrowRight')) camera.moveRight(d);
      const vertical = (keys.has('KeyE') ? 1 : 0) - (keys.has('KeyQ') ? 1 : 0);
      if (vertical) {
        const up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(camera.positionWC, new Cesium.Cartesian3());
        camera.move(up, vertical * d);
      }
    }

    function updateFlyLoop() {
      const moving = mode() === 'fly' && [...keys].some((k) => FLY_KEYS.has(k));
      if (moving && !flyTick) {
        flyLast = performance.now();
        flyTick = scene.preUpdate.addEventListener(flyStep);
      } else if (!moving && flyTick) {
        flyTick();
        flyTick = null;
      }
      updateAnimating();
    }

    function onKeyDown(e) {
      if (mode() !== 'fly' || isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (FLY_KEYS.has(e.code) || e.code.startsWith('Shift')) {
        keys.add(e.code);
        if (FLY_KEYS.has(e.code)) e.preventDefault(); // stop arrows scrolling the panel
        updateFlyLoop();
      }
    }
    function onKeyUp(e) {
      if (keys.delete(e.code)) updateFlyLoop();
    }
    function clearKeys() {
      keys.clear();
      updateFlyLoop();
    }

    function onLookDown(e) {
      if (e.button !== 0 && e.button !== 2) return;
      look = { x: e.clientX, y: e.clientY, id: e.pointerId };
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic or already-released pointer */
      }
    }
    function onLookMove(e) {
      if (!look || e.pointerId !== look.id) return;
      const dx = e.clientX - look.x;
      const dy = e.clientY - look.y;
      look.x = e.clientX;
      look.y = e.clientY;
      const heading = camera.heading + dx * 0.0035;
      const pitch = Cesium.Math.clamp(camera.pitch - dy * 0.0035, -89.5 * DEG, 89.5 * DEG);
      camera.setView({ orientation: { heading, pitch, roll: 0 } });
      render.request();
    }
    function onLookUp(e) {
      if (look && e.pointerId === look.id) look = null;
    }
    function onFlyWheel(e) {
      e.preventDefault();
      const v = settings.get('nav.flySpeed') * (e.deltaY < 0 ? 1.25 : 0.8);
      settings.set('nav.flySpeed', Math.round(Cesium.Math.clamp(v, 0.1, 10) * 10) / 10);
      ui.status(`Fly speed ×${settings.get('nav.flySpeed').toFixed(1)}`);
    }
    const noMenu = (e) => e.preventDefault();

    function enterFly() {
      controller.enableInputs = false; // our own mouse-look replaces Cesium's controls
      canvas.addEventListener('pointerdown', onLookDown);
      canvas.addEventListener('pointermove', onLookMove);
      canvas.addEventListener('pointerup', onLookUp);
      canvas.addEventListener('pointercancel', onLookUp);
      canvas.addEventListener('wheel', onFlyWheel, { passive: false });
      canvas.addEventListener('contextmenu', noMenu);
    }
    function exitFly() {
      controller.enableInputs = true;
      canvas.removeEventListener('pointerdown', onLookDown);
      canvas.removeEventListener('pointermove', onLookMove);
      canvas.removeEventListener('pointerup', onLookUp);
      canvas.removeEventListener('pointercancel', onLookUp);
      canvas.removeEventListener('wheel', onFlyWheel);
      canvas.removeEventListener('contextmenu', noMenu);
      look = null;
      clearKeys();
    }
    // Key listeners are always attached but return early unless in fly mode.
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', clearKeys);

    function updateAnimating() {
      render.setAnimating('navigation', !!orbit || !!flyTick);
    }

    // ---- switching ----
    let currentMode = null;
    function applyMode(next, initial = false) {
      if (currentMode === 'orbit') stopOrbit();
      if (currentMode === 'topdown') exitTopDown();
      if (currentMode === 'fly') exitFly();
      currentMode = next;
      if (next === 'topdown') enterTopDown(initial);
      else if (next === 'fly') enterFly();
      else if (next === 'orbit' && !initial) startOrbit();
      orbitRow.style.display = next === 'orbit' ? '' : 'none';
      flyRow.style.display = next === 'fly' ? '' : 'none';
      modeNote.firstChild.textContent = MODE_NOTES[next] || '';
      render.request();
    }
    settings.onChange('nav.cameraMode', (m) => applyMode(m));

    // =====================================================================
    // Shareable view (URL hash), copy link, screenshot, home button
    // =====================================================================

    /** Parse "#cam=lon,lat,height,heading,pitch" (other hash parameters are kept). */
    function readHash() {
      const params = new URLSearchParams(location.hash.slice(1));
      const out = {};
      const cam = params.get('cam');
      if (cam) {
        const [lon, lat, height, heading = 0, pitch = -35] = cam.split(',').map(Number);
        if ([lon, lat, height, heading, pitch].every(Number.isFinite) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && height > -500) {
          out.cam = { lon, lat, height, heading, pitch: Cesium.Math.clamp(pitch, -90, 90) };
        }
      }
      const placeId = params.get('place');
      if (placeId) out.place = places.find((p) => p.id === placeId);
      return out;
    }

    function camString() {
      const c = camera.positionCartographic;
      return [
        Cesium.Math.toDegrees(c.longitude).toFixed(5),
        Cesium.Math.toDegrees(c.latitude).toFixed(5),
        Math.round(c.height),
        Math.round(Cesium.Math.toDegrees(camera.heading)) % 360,
        Math.round(Cesium.Math.toDegrees(camera.pitch)),
      ].join(',');
    }

    let lastHash = '';
    function writeHash() {
      const others = location.hash
        .slice(1)
        .split('&')
        .filter((kv) => kv && !kv.startsWith('cam=') && !kv.startsWith('place='));
      const hash = '#' + [`cam=${camString()}`, ...others].join('&');
      if (hash === location.hash) return;
      lastHash = hash;
      try {
        history.replaceState(history.state, '', hash);
      } catch {
        /* some embedded contexts forbid it */
      }
    }
    camera.moveEnd.addEventListener(() => {
      if (!orbit) writeHash();
    });

    // Someone pasted / edited a link in the address bar.
    window.addEventListener('hashchange', () => {
      if (location.hash === lastHash) return;
      const { cam, place } = readHash();
      if (place) goToPlace(place);
      else if (cam) {
        flyCamera((cb) =>
          camera.flyTo({
            destination: Cesium.Cartesian3.fromDegrees(cam.lon, cam.lat, cam.height),
            orientation: { heading: cam.heading * DEG, pitch: cam.pitch * DEG, roll: 0 },
            duration: 2,
            ...cb,
          }),
        );
      }
    });

    async function copyLink() {
      writeHash();
      const url = location.href;
      try {
        await navigator.clipboard.writeText(url);
        ui.toast('Link to this view copied.', { kind: 'success' });
        return;
      } catch {
        /* not a secure context (e.g. http://<LAN IP>): fall back below */
      }
      const ta = el('textarea', { style: 'position:fixed;opacity:0' });
      ta.value = url;
      document.body.append(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      if (ok) ui.toast('Link to this view copied.', { kind: 'success' });
      else ui.showInfo({ title: 'Link to this view', html: `<p>Copy this link:</p><input readonly style="width:100%" value="${ui.escape(url)}" onfocus="this.select()">` });
    }

    // The WebGL canvas is created without preserveDrawingBuffer, so read it in
    // postRender: the frame is still in the drawing buffer at that point.
    function screenshot() {
      const remove = scene.postRender.addEventListener(() => {
        remove();
        try {
          const url = scene.canvas.toDataURL('image/png');
          const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
          const a = el('a', { href: url, download: `metaliverpool-${stamp}.png` });
          document.body.append(a);
          a.click();
          a.remove();
          ui.toast('Screenshot saved.', { kind: 'success' });
        } catch (err) {
          console.warn('[navigation] screenshot failed', err);
          ui.toast('Screenshot failed (see console).', { kind: 'error' });
        }
      });
      render.request();
    }

    // Cesium's home button flies to the whole globe by default; send it to Liverpool.
    viewer.homeButton?.viewModel.command.beforeExecute.addEventListener((e) => {
      e.cancel = true;
      flyHome();
    });

    // ---- initial view and mode ----
    const initial = readHash();
    if (initial.place) {
      const c = initial.place.camera;
      camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(c.lon, c.lat, c.height),
        orientation: { heading: c.heading * DEG, pitch: c.pitch * DEG, roll: 0 },
      });
      events.on('app:ready', () => showPlaceCard(initial.place));
    } else if (initial.cam) {
      const c = initial.cam;
      camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(c.lon, c.lat, c.height),
        orientation: { heading: c.heading * DEG, pitch: c.pitch * DEG, roll: 0 },
      });
    }
    applyMode(mode(), true);
    // Orbiting needs something under the screen centre, so start it once everything has loaded.
    if (mode() === 'orbit') events.on('app:ready', () => mode() === 'orbit' && startOrbit());

    // =====================================================================
    // Section: Help
    // =====================================================================

    const help = ui.section('help', 'Help', { group: 'system', icon: '❓', order: 95 });
    help.body.append(
      el('div', {
        class: 'nav-help',
        html: `
<h4>Mouse</h4>
<ul>
  <li><b>Left-drag</b> pan the map</li>
  <li><b>Scroll</b> or <b>right-drag</b> zoom</li>
  <li><b>Middle-drag</b> or <kbd>Ctrl</kbd> + <b>left-drag</b> tilt and rotate</li>
  <li><b>Click</b> a pin, building or data point for details</li>
</ul>
<h4>Touch</h4>
<ul>
  <li><b>One finger</b> pan, <b>pinch</b> zoom</li>
  <li><b>Two-finger drag</b> tilt, <b>two-finger twist</b> rotate</li>
</ul>
<h4>Keyboard (Fly camera mode)</h4>
<ul>
  <li><kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> or arrows move, <kbd>Q</kbd> / <kbd>E</kbd> down / up</li>
  <li><kbd>Shift</kbd> move faster; mouse wheel changes the speed</li>
  <li><b>Drag</b> with either mouse button to look around</li>
</ul>
<h4>Finding places</h4>
<ul>
  <li>Search for a <b>postcode</b> (e.g. L3 1HU), a <b>landmark</b> or a <b>place name</b></li>
  <li>The <b>🔍 magnifier</b> top right also finds places anywhere in the world; <kbd>↑</kbd> <kbd>↓</kbd> pick, <kbd>Enter</kbd> flies, <kbd>Esc</kbd> closes</li>
  <li><b>⌂ Home</b> (here or top right) returns to the city overview</li>
  <li><b>🔗 Copy link</b> shares the exact view; the address bar always holds it</li>
</ul>
<h4>Performance badges</h4>
<ul>
  <li><span class="cost cost-low">●</span> low cost: safe on any machine</li>
  <li><span class="cost cost-medium">●●</span> medium: noticeable on integrated graphics</li>
  <li><span class="cost cost-high">●●●</span> high: needs a dedicated GPU</li>
</ul>
<h4>Slow machine?</h4>
<ul>
  <li>Pick the <b>Low</b> quality preset at the top of this panel</li>
  <li>Load <b>one</b> 3D tileset at a time and turn off ●●● options</li>
  <li>Laptops with two GPUs: see <b>Enable GPU rendering</b> in the README to run Chrome on the dedicated GPU</li>
  <li>Close other heavy browser tabs</li>
</ul>
<h4>Data &amp; credits</h4>
<ul>
  <li>Map data © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors (ODbL)</li>
  <li>3D globe: <a href="https://cesium.com/platform/cesiumjs/" target="_blank" rel="noopener">CesiumJS</a> and Cesium ion</li>
  <li>Weather: <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a> (CC BY 4.0)</li>
  <li>Postcodes: <a href="https://postcodes.io/" target="_blank" rel="noopener">postcodes.io</a> (contains OS, Royal Mail and ONS data © Crown copyright)</li>
  <li>Landmark info, photos and 360° tours: MetaLiverpool / Matterport</li>
</ul>`,
      }),
    );
  },
};
