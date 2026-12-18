// Wind flow: moving streamlines that show the current wind (ctx.env.weather)
// bending round the buildings in view. An illustration, not a wind study.
//
//   windflow/field.js   the maths: wind from the forecast, potential flow round
//                       buildings on the 5 m surface model, a wake behind them
//   windflow/worker.js  builds the field off the main thread
//   windflow/rose.js    wind rose maths (16 sectors x speed bands)
//   windflow/roseview.js the wind rose drawing (SVG) in a floating window
//   this file           the section, the streamlines and when to rebuild
//
// The wind is the Weather section's (live or its preset) unless "Wind" is set
// to Custom, which uses the direction and speed sliders here instead.
// The wind rose window shows how often the wind has blown from each direction
// at the middle of the view: five years of hourly wind from Open-Meteo's
// historical archive, fetched only while the window is open, kept per ~1 km
// cell (in memory and in localStorage), with the wind now marked on it.
//
// The field covers a square round the middle of the view, 600 m to 2.4 km
// across depending on how far away the camera is, at one height above the
// ground. It is rebuilt when the view moves well away from it, when the wind
// changes or when the height is changed. Streamlines are short trails behind
// particles that drift with it, sped up so the flow can be seen.
//
// Cost: off -> nothing (no worker, no primitives, no per-frame listener). On ->
// the surface model (a few MB, shared) and a worker with its own copy (about
// 100 MB) while on; a field takes 0.1 to 0.5 s to build. Particles move every
// frame only while the area is in view and the tab is visible; otherwise the
// scene goes back to rendering on demand.
//
// For scripts and tests: ctx.windflow.status(), .field, .rebuild(), .wind(), .rose.

import { windVector, profileFactor, sampleWind, sampleArray, isSolidAt } from './windflow/field.js';
import { cell, archiveUrl, binRose, BANDS } from './windflow/rose.js';
import { createRoseView } from './windflow/roseview.js';

const ID = 'windflow';
const TRAIL_POINTS = 10;
const TRAIL_SECONDS = 1.2; // display seconds of history behind each particle
const CROSS_SECONDS = 25; // the free wind crosses the area in about this long on screen
const MAX_RANGE = 8000; // m from the camera to the middle of the view
const CALM_KMH = 2;
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const compass = (deg) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
const ROSE_STORE = 'cesiumLiverpool.windflow.roses'; // { cellKey: { rose, meta, at } }
const ROSE_KEEP = 20; // cells kept in localStorage
const ROSE_DAYS = 30; // and for how long
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthYear = (ymd) => `${MONTHS[+ymd.slice(5, 7) - 1]} ${ymd.slice(0, 4)}`;
const latLon = (lat, lon) => `${Math.abs(lat).toFixed(3)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(3)}°${lon >= 0 ? 'E' : 'W'}`;

const TRAIL_SOURCE = `
czm_material czm_getMaterial(czm_materialInput materialInput) {
  czm_material m = czm_getDefaultMaterial(materialInput);
  float s = materialInput.st.s; // 0 at the tail, 1 at the particle
  m.diffuse = color.rgb;
  m.emission = color.rgb * 0.7;
  m.alpha = color.a * s * s;
  return m;
}`;

export default {
  id: ID,
  title: 'Wind flow',
  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env, terrain, charts } = ctx;
    const { Cartesian3, Cartesian2 } = Cesium;
    const TRAIL_COLOR = new Cesium.Color(0.78, 0.93, 1.0, 0.9);

    settings.define('windflow.enabled', false);
    settings.define('windflow.height', 20); // m above the ground
    settings.define('windflow.count', 700, { presets: { low: 300, medium: 700, high: 1200, ultra: 2000 } });
    settings.define('windflow.source', 'live'); // 'live': the Weather section's wind; 'custom': the sliders below
    settings.define('windflow.direction', 250); // custom: degrees the wind blows FROM
    settings.define('windflow.speed', 25); // custom: km/h at 10 m
    settings.define('windflow.rose', false); // the wind rose window

    const sec = ui.section(ID, 'Wind flow', { icon: '🌬️', order: 37, group: 'environment' });
    sec.toggle('Wind round buildings', 'windflow.enabled', {
      cost: 'medium',
      hint: 'Streamlines of the current wind bending round the buildings in view. An illustration, not a wind study.',
    });
    sec.select(
      'Wind',
      'windflow.source',
      [
        { value: 'live', label: 'Live (Weather section)' },
        { value: 'custom', label: 'Custom' },
      ],
      { hint: 'Live: the wind from the Weather section (live from Open-Meteo, or its preset). Custom: choose a direction and speed here.' },
    );
    const dirRow = sec.slider('Wind from', 'windflow.direction', {
      min: 0,
      max: 360,
      step: 2.5, // so the 16 compass points (22.5° apart) can all be chosen
      format: (v) => `${compass(v)} (${v % 360}°)`,
      hint: 'The direction the wind blows from: 0° north, 90° east, 180° south, 270° west.',
    }).row;
    const speedRow = sec.slider('Wind speed', 'windflow.speed', { min: 5, max: 80, step: 1, format: (v) => `${v} km/h`, hint: 'At 10 m above the ground, as forecasts give it.' }).row;
    const syncSource = () => {
      const custom = settings.get('windflow.source') === 'custom';
      dirRow.style.display = speedRow.style.display = custom ? '' : 'none';
    };
    syncSource();
    sec.select(
      'Height',
      'windflow.height',
      [10, 20, 40, 80].map((h) => ({ value: h, label: `${h} m above the ground` })),
      { hint: 'The layer of air shown. Buildings taller than this stand in the way; lower ones are passed over.' },
    );
    sec.slider('Streamlines', 'windflow.count', { min: 100, max: 2500, step: 100, cost: 'medium', format: (v) => `${v}` });
    sec.toggle('Wind rose for this spot', 'windflow.rose', {
      cost: 'low',
      hint: 'How often the wind has blown from each direction at the middle of the view, from five years of hourly records (Open-Meteo archive). Fetched only while shown.',
    });
    const statusNote = sec.note('');
    // .row sets display: flex, which beats the hidden attribute, so hide it inline.
    statusNote.hidden = true;
    statusNote.style.display = 'none';
    sec.note(
      'An illustration, not a wind study. A simple model of air flowing round the buildings at one height, with calmer air behind them, worked out on a 5 m model of the city. Real wind gusts, swirls and changes with height in ways this does not show. Trees are left out. Wind speed and direction: from the Weather section (live from Open-Meteo, or the preset chosen there), or your own with Wind: Custom.',
    );
    const setStatus = (text) => {
      statusNote.hidden = !text;
      statusNote.style.display = text ? '' : 'none';
      statusNote.querySelector('.note').textContent = text || '';
    };

    // ---- state ----
    let on = false;
    let worker = null;
    let requestId = 0;
    let field = null; // the latest field, with its placement (see place())
    let pending = null; // { cx, cy, size, ... } of the field being built
    let collection = null;
    let removeTick = null;
    let removeMoveEnd = null;
    let animating = false;
    let lastTime = 0;
    let parts = null; // particle arrays
    let settle = null; // resolves the request the worker is working on
    let countTimer = 0;
    let workerFailures = 0; // after two, stop retrying until switched off and on
    let windTimer = 0;

    // ---- the field ----
    /** The wind to show: { speed (km/h at 10 m), from (degrees), custom, label }. */
    function wind() {
      if (settings.get('windflow.source') === 'custom') {
        return { speed: +settings.get('windflow.speed') || 0, from: (+settings.get('windflow.direction') || 0) % 360, custom: true, label: 'custom (set in Wind flow)' };
      }
      const w = env.weather || {};
      const label = settings.get('weather.mode') === 'live' ? 'live from Open-Meteo' : 'the Weather section preset';
      return { speed: w.windSpeedKmh || 0, from: w.windDirectionDeg || 0, custom: false, label };
    }

    /** Where the middle of the view is on the ground, and how far away. */
    function viewCentre() {
      const canvas = scene.canvas;
      const mid = new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2);
      let p = null;
      const ray = scene.camera.getPickRay(mid);
      if (ray && scene.globe) p = scene.globe.pick(ray, scene);
      if (!p) p = scene.camera.pickEllipsoid(mid);
      if (!p) return null;
      const c = Cesium.Cartographic.fromCartesian(p);
      return { lon: Cesium.Math.toDegrees(c.longitude), lat: Cesium.Math.toDegrees(c.latitude), range: Cartesian3.distance(scene.camera.positionWC, p) };
    }

    async function rebuild(force = false) {
      if (!on) return;
      const w = wind();
      if (w.speed < CALM_KMH) {
        clearParticles();
        field = null;
        setStatus('Calm: there is hardly any wind to show. Choose a windier preset in the Weather section, or set Wind to Custom, to see the flow.');
        return;
      }
      const c = viewCentre();
      if (!c || c.range > MAX_RANGE) {
        setStatus('Zoom in closer to the buildings to see the wind flow.');
        if (!field) return;
        return;
      }
      let t;
      try {
        t = await terrain.load();
      } catch (err) {
        console.warn('[windflow] surface model', err);
        setStatus('The city surface model could not be loaded, so the flow cannot be worked out.');
        return;
      }
      if (!on) return;
      const [cx, cy] = t.frame.toLocal(c.lon, c.lat);
      if (!t.contains(c.lon, c.lat)) {
        setStatus('Move the view over the city to see the wind flow.');
        return;
      }
      const size = Math.min(2400, Math.max(600, c.range * 1.5));
      const layer = settings.get('windflow.height');
      const key = { cx, cy, size, layer, speed: w.speed, from: w.from, custom: w.custom };
      const base = pending || field;
      if (!force && base) {
        const moved = Math.hypot(cx - base.cx, cy - base.cy);
        const same = base.layer === layer && base.speed === w.speed && base.from === w.from;
        if (same && moved < base.size * 0.25 && size / base.size < 1.6 && base.size / size < 1.6) {
          // Nothing to rebuild, but an earlier note ("Zoom in closer…") may still show.
          setStatus(field ? describe(field) : 'Working out the flow…');
          return;
        }
      }
      // The terrain frame's axes are turned a little from true north away from its origin.
      const e0 = t.frame.toLocal(c.lon, c.lat), e1 = t.frame.toLocal(c.lon + 1e-3, c.lat);
      const turn = Math.atan2(e1[1] - e0[1], e1[0] - e0[0]);
      const tw = windVector(w.speed, w.from);
      const f = profileFactor(layer);
      const u = (tw.u * Math.cos(turn) - tw.v * Math.sin(turn)) * f;
      const v = (tw.u * Math.sin(turn) + tw.v * Math.cos(turn)) * f;
      const cell = Math.max(5, size / 240);
      if (workerFailures >= 2) {
        setStatus('The wind flow could not be worked out in this browser.');
        return;
      }
      const id = ++requestId;
      pending = { ...key, turn, lon: c.lon, lat: c.lat };
      if (!field) setStatus('Working out the flow…');
      if (!worker) {
        const wk = new Worker(new URL('./windflow/worker.js', import.meta.url), { type: 'module' });
        worker = wk;
        // A failed load or an uncaught error leaves the worker useless: drop it
        // (the next rebuild starts a fresh one) and settle the waiting request,
        // so nothing stays stuck until the feature is switched off and on.
        wk.onerror = (e) => {
          e.preventDefault?.();
          console.error('[windflow] worker', e.message || e);
          wk.terminate();
          workerFailures++;
          if (worker === wk) worker = null;
          pending = null;
          settle?.({ error: 'worker', workerFailed: true });
        };
        wk.postMessage({ init: t.buffers() });
      }
      const wk = worker;
      settle?.({ error: 'superseded' }); // an older request still waiting gives way
      const result = await new Promise((resolve) => {
        const onMessage = ({ data }) => {
          if (data.id === id) done(data);
        };
        const done = (data) => {
          wk.removeEventListener('message', onMessage);
          if (settle === done) settle = null;
          resolve(data);
        };
        settle = done;
        wk.addEventListener('message', onMessage);
        wk.postMessage({ id, cx, cy, size, cell, layer, u, v, iterations: 300 });
      });
      if (!on || id !== requestId) return;
      pending = null;
      if (result.error) {
        if (!result.workerFailed) console.error('[windflow]', result.error);
        setStatus(result.workerFailed ? 'The wind flow could not be worked out in this browser.' : 'The wind flow could not be worked out here.');
        return;
      }
      field = Object.assign(result.field, key, { turn, lon: c.lon, lat: c.lat, speedKmh: w.speed });
      place(field);
      setStatus(describe(field));
      render.request();
    }

    function describe(f) {
      const blocking = f.solid.reduce((a, b) => a + b, 0);
      const pct = Math.round((blocking / f.solid.length) * 100);
      const shown = Math.round(f.speedup);
      return (
        `${f.custom ? 'Custom wind' : 'Wind'} from the ${compass(f.from)} (${Math.round(f.from)}°) at ${Math.round(f.speedKmh)} km/h at 10 m, about ${Math.round(f.speedKmh * profileFactor(f.layer))} km/h at ${f.layer} m (estimate). ` +
        `Area ${(f.size / 1000).toFixed(1)} km across; buildings cover ${pct}% of it at this height. Shown about ${shown} times faster than real.`
      );
    }

    // ---- streamlines ----
    // Positions are local metres east / north / up at the middle of the area,
    // handed to the collection's modelMatrix, so moving a point is plain arithmetic.
    function place(f) {
      const free = Math.hypot(f.u0, f.v0);
      f.speedup = Math.min(60, Math.max(1, f.size / (CROSS_SECONDS * free)));
      f.cos = Math.cos(-f.turn);
      f.sin = Math.sin(-f.turn);
      f.modelMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(f.lon, f.lat, 0));
      f.sphere = new Cesium.BoundingSphere(Cartesian3.fromDegrees(f.lon, f.lat, 100), f.size * 0.75);
      buildParticles(f);
    }

    function clearParticles() {
      if (collection) scene.primitives.remove(collection); // also destroys it
      collection = null;
      parts = null;
      setAnimating(false);
    }

    function buildParticles(f) {
      const n = Math.max(1, Math.round(settings.get('windflow.count')));
      if (!collection || parts?.n !== n) {
        clearParticles();
        collection = new Cesium.PolylineCollection();
        collection.keepInFirstPerson = true;
        parts = { n, x: new Float32Array(n), y: new Float32Array(n), age: new Float32Array(n), life: new Float32Array(n), lines: [] };
        for (let i = 0; i < n; i++) {
          const positions = Array.from({ length: TRAIL_POINTS }, (_, k) => new Cartesian3(k, 0, 0));
          // One material each: a polyline destroys its material along with itself.
          // The collection still draws them all in one batch, as they share a type.
          const material = new Cesium.Material({ fabric: { type: 'WindflowTrail', uniforms: { color: TRAIL_COLOR }, source: TRAIL_SOURCE }, translucent: true });
          parts.lines.push({ positions, line: collection.add({ positions, width: 2, material }) });
        }
        scene.primitives.add(collection);
      }
      collection.modelMatrix = f.modelMatrix;
      for (let i = 0; i < n; i++) spawn(f, i, Math.random());
      draw(f, 0);
    }

    const free = [0, 0];
    function spawn(f, i, ageFrac = 0) {
      const p = parts;
      const s0 = Math.hypot(f.u0, f.v0);
      for (let tries = 0; tries < 12; tries++) {
        const x = f.x0 + Math.random() * (f.nx - 1) * f.cell;
        const y = f.y0 + Math.random() * (f.ny - 1) * f.cell;
        if (isSolidAt(f, x, y) || !sampleWind(f, x, y, free)) continue;
        if (Math.hypot(free[0], free[1]) < 0.15 * s0) continue; // still air: nothing to show
        if (Number.isNaN(sampleArray(f, f.z, x, y))) continue;
        p.x[i] = x;
        p.y[i] = y;
        break;
      }
      p.life[i] = 3 + Math.random() * 4;
      p.age[i] = p.life[i] * ageFrac;
    }

    const w = [0, 0];
    const pt = [0, 0];
    /** Move every particle on by dt display seconds, then redraw the trails. */
    function draw(f, dt) {
      const p = parts;
      const k = f.speedup;
      const s0 = Math.hypot(f.u0, f.v0);
      for (let i = 0; i < p.n; i++) {
        p.age[i] += dt;
        let ok = p.age[i] < p.life[i];
        if (ok && dt > 0) {
          // midpoint step, inline to stay allocation-free
          ok = sampleWind(f, p.x[i], p.y[i], w);
          if (ok) {
            const mx = p.x[i] + w[0] * k * dt * 0.5, my = p.y[i] + w[1] * k * dt * 0.5;
            ok = sampleWind(f, mx, my, w);
            if (ok) {
              p.x[i] += w[0] * k * dt;
              p.y[i] += w[1] * k * dt;
            }
          }
          ok = ok && !isSolidAt(f, p.x[i], p.y[i]) && Math.hypot(w[0], w[1]) > 0.05 * s0;
        }
        if (!ok) spawn(f, i);
        trail(f, i);
      }
    }

    function trail(f, i) {
      const p = parts;
      const { positions, line } = p.lines[i];
      const age = p.age[i], life = p.life[i];
      // Grows from nothing when a particle appears and shrinks before it goes.
      const span = Math.max(0.08, Math.min(age, life - age, TRAIL_SECONDS));
      const h = (span * f.speedup) / (TRAIL_POINTS - 1);
      pt[0] = p.x[i];
      pt[1] = p.y[i];
      const s0 = Math.hypot(f.u0, f.v0);
      for (let j = TRAIL_POINTS - 1; j >= 0; j--) {
        const z = sampleArray(f, f.z, pt[0], pt[1]);
        const dx = pt[0] - f.cx, dy = pt[1] - f.cy;
        const c = positions[j];
        c.x = dx * f.cos - dy * f.sin;
        c.y = dx * f.sin + dy * f.cos;
        c.z = Number.isNaN(z) ? (j < TRAIL_POINTS - 1 ? positions[j + 1].z : 0) : z;
        if (j === 0) break;
        // Step back upstream. Where the air is nearly still, step along the free wind
        // instead so trail points never coincide (the collection would rebuild).
        if (!sampleWind(f, pt[0], pt[1], w) || Math.hypot(w[0], w[1]) < 0.05 * s0) (w[0] = f.u0 * 0.05), (w[1] = f.v0 * 0.05);
        pt[0] -= w[0] * h;
        pt[1] -= w[1] * h;
      }
      line.positions = positions;
    }

    // ---- frame loop ----
    function setAnimating(v) {
      if (animating === v) return;
      animating = v;
      render.setAnimating(ID, v);
    }

    function tick() {
      if (!field || !parts || !collection) return setAnimating(false);
      const cam = scene.camera;
      const visible =
        !document.hidden &&
        Cartesian3.distance(cam.positionWC, field.sphere.center) < field.size * 5 &&
        cam.frustum.computeCullingVolume(cam.positionWC, cam.directionWC, cam.upWC).computeVisibility(field.sphere) !== Cesium.Intersect.OUTSIDE;
      const now = performance.now();
      let dt = (now - lastTime) / 1000;
      lastTime = now;
      if (!animating || !(dt > 0) || dt > 0.5) dt = 1 / 30;
      if (visible) draw(field, dt);
      setAnimating(visible);
    }

    function onVisibility() {
      if (document.hidden) setAnimating(false);
      else render.request(); // the next frame's tick decides whether to animate
    }

    // ---- on / off ----
    function start() {
      if (on) return;
      on = true;
      removeTick = scene.preRender.addEventListener(tick);
      removeMoveEnd = scene.camera.moveEnd.addEventListener(() => rebuild());
      document.addEventListener('visibilitychange', onVisibility);
      rebuild(true);
    }

    function stop() {
      if (!on) return;
      on = false;
      removeTick?.();
      removeMoveEnd?.();
      removeTick = removeMoveEnd = null;
      document.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(countTimer);
      clearTimeout(windTimer);
      clearParticles();
      settle?.({ error: 'stopped' }); // let a waiting rebuild finish (it sees on === false)
      worker?.terminate();
      worker = null;
      field = pending = null;
      workerFailures = 0;
      requestId++;
      setStatus('');
      render.request();
    }

    settings.onChange('windflow.enabled', (v) => (v ? start() : stop()));
    settings.onChange('windflow.height', () => on && rebuild(true));
    // The slider sets the count on every input event while dragged; rebuilding up
    // to 2500 polylines each time would stutter, so wait until it settles.
    settings.onChange('windflow.count', () => {
      clearTimeout(countTimer);
      countTimer = setTimeout(() => on && field && buildParticles(field), 300);
    });
    events.on('env:weather', () => {
      if (rose.win && settings.get('windflow.source') !== 'custom') rose.mark();
      if (!on) return;
      const w2 = wind();
      if (!field || field.speed !== w2.speed || field.from !== w2.from) rebuild(true);
    });
    // Custom wind: rebuild once the sliders settle (they set the value on every input event).
    const windChanged = (now) => {
      syncSource();
      rose.mark();
      clearTimeout(windTimer);
      if (!on) return;
      if (now) rebuild(true);
      else windTimer = setTimeout(() => on && rebuild(true), 300);
    };
    settings.onChange('windflow.source', () => windChanged(true));
    settings.onChange('windflow.direction', () => settings.get('windflow.source') === 'custom' && windChanged(false));
    settings.onChange('windflow.speed', () => settings.get('windflow.source') === 'custom' && windChanged(false));

    // ---- wind rose ----
    const rose = {
      win: null,
      view: null,
      key: null, // the ~1 km cell shown or being fetched
      abort: null,
      timer: 0,
      removeMove: null,
      memory: new Map(), // cell key -> { rose, meta }
      state: 'closed', // closed | loading | ready | error | nowhere
      /** Put the wind now on the rose. */
      mark() {
        if (this.view) this.view.setCurrent(wind());
      },
    };

    function readStore() {
      try {
        return JSON.parse(localStorage.getItem(ROSE_STORE)) || {};
      } catch {
        return {};
      }
    }
    function cached(key) {
      if (rose.memory.has(key)) return rose.memory.get(key);
      const hit = readStore()[key];
      if (hit && Date.now() - hit.at < ROSE_DAYS * 864e5 && hit.rose?.pct?.length === 16) {
        rose.memory.set(key, hit);
        return hit;
      }
      return null;
    }
    function keep(key, entry) {
      rose.memory.set(key, entry);
      try {
        const all = readStore();
        all[key] = { ...entry, at: Date.now() };
        const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
        for (const k of keys.slice(ROSE_KEEP)) delete all[k];
        localStorage.setItem(ROSE_STORE, JSON.stringify(all));
      } catch {
        /* storage full or blocked: the memory copy still serves this visit */
      }
    }

    function roseHere() {
      if (!rose.win) return;
      const c = viewCentre();
      if (!c) {
        rose.key = null;
        rose.abort?.abort();
        rose.state = 'nowhere';
        rose.view.setPlace('');
        rose.view.error('Point the view at the ground to see a wind rose for the middle of it.');
        return;
      }
      rose.view.setPlace(`For the middle of the view, ${latLon(c.lat, c.lon)}`);
      const cl = cell(c.lon, c.lat);
      if (cl.key === rose.key) return;
      rose.key = cl.key;
      loadRose(cl);
    }

    async function loadRose(cl) {
      rose.abort?.abort();
      rose.abort = null;
      const hit = cached(cl.key);
      if (hit) {
        rose.state = 'ready';
        rose.view.show(hit.rose, hit.meta);
        return;
      }
      rose.state = 'loading';
      rose.view.loading();
      const ab = (rose.abort = new AbortController());
      try {
        const { url, start, end } = archiveUrl(cl.lat, cl.lon);
        const res = await fetch(url, { signal: ab.signal });
        const j = await res.json().catch(() => null);
        if (!res.ok || !j || j.error) throw new Error(j?.reason || `HTTP ${res.status}`);
        const r = binRose(j.hourly?.wind_speed_10m, j.hourly?.wind_direction_10m);
        if (!r.hours) throw new Error('no wind records for this spot');
        const meta = {
          period: `${monthYear(start)} to ${monthYear(end)}`,
          source: `Hourly wind at 10 m from the Open-Meteo historical archive (reanalysis), nearest grid point ${latLon(j.latitude, j.longitude)}. The grid is about 10–30 km across, so nearby spots share a rose, and streets between tall buildings differ.`,
        };
        keep(cl.key, { rose: r, meta });
        if (ab !== rose.abort || !rose.win) return;
        rose.abort = null;
        rose.state = 'ready';
        rose.view.show(r, meta);
      } catch (err) {
        if (ab.signal.aborted) return;
        console.warn('[windflow] wind rose', err);
        rose.abort = null;
        rose.key = null; // moving or Try again fetches it again
        rose.state = 'error';
        rose.view.error(`The wind records could not be fetched (${err.message || err}). Check the connection and try again.`);
      }
    }

    function openRose() {
      if (rose.win) return;
      rose.view = createRoseView({
        charts,
        onPick(sector, band) {
          settings.set('windflow.direction', sector * 22.5);
          if (band >= 0) settings.set('windflow.speed', BANDS[band].mid);
          settings.set('windflow.source', 'custom');
          if (!settings.get('windflow.enabled')) ui.toast('Custom wind set. Switch on Wind round buildings to see it flow.');
        },
        onRetry() {
          rose.key = null;
          roseHere();
        },
      });
      rose.win = ui.window('windflow-rose', {
        title: 'Wind rose',
        width: 330,
        onClose() {
          rose.win = null;
          closeRose();
          settings.set('windflow.rose', false);
        },
      });
      rose.win.body.append(rose.view.root);
      rose.mark();
      rose.removeMove = scene.camera.moveEnd.addEventListener(() => {
        clearTimeout(rose.timer);
        rose.timer = setTimeout(roseHere, 400);
      });
      roseHere();
    }

    function closeRose() {
      clearTimeout(rose.timer);
      rose.removeMove?.();
      rose.removeMove = null;
      rose.abort?.abort();
      rose.abort = null;
      rose.key = null;
      rose.state = 'closed';
      const w = rose.win;
      rose.win = null;
      rose.view = null;
      w?.close();
    }
    settings.onChange('windflow.rose', (v) => (v ? openRose() : closeRose()));

    ctx.windflow = {
      get field() {
        return field;
      },
      rebuild: () => rebuild(true),
      status: () => ({
        on,
        worker: !!worker,
        particles: parts?.n ?? 0,
        animating,
        primitives: collection ? 1 : 0,
        field: field && { size: Math.round(field.size), cell: field.cell, nx: field.nx, layer: field.layer, ms: field.ms, speedup: +field.speedup.toFixed(1), from: field.from, speedKmh: field.speedKmh, custom: !!field.custom },
        text: statusNote.hidden ? '' : statusNote.textContent,
      }),
      wind,
      rose: {
        state: () => ({ open: !!rose.win, state: rose.state, cell: rose.key, cached: rose.memory.size, loading: !!rose.abort }),
      },
    };

    if (settings.get('windflow.enabled')) start();
    if (settings.get('windflow.rose')) openRose();
    // A window reopened from the last visit may have opened before the camera was placed.
    events.on('app:ready', () => rose.win && rose.state === 'nowhere' && roseHere());
  },
};
