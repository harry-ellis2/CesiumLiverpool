// Drive: take a car round the city with the keyboard and a chase camera.
//
//   drive/physics.js  the car, walls, bridges, ground following and camera (pure, tested)
//   this file         the model, keys, camera, heads-up display and the panel section
//
// The car starts on the main road nearest the middle of the view. Heights and
// walls come from the 5 m city surface model (ctx.terrain): building outlines
// are walls, the car rolls under trees and onto bridge decks that the
// photography caught, and crosses gaps the model has no bridge for (docks,
// cuttings) on a level deck when there is land on the far side within 70 m.
// The open river and steep drops stop it. See physics.js for the details.
//
// While driving: the mouse no longer moves the camera, map pins and labels are
// hidden (they would float in front of the car), tiles keep loading while the
// camera moves, ctx.keyboardOwner is 'drive' and ctx.drive.active is true (the
// command palette keeps its shortcuts quiet). Everything is put back on Esc,
// including the camera, which flies back to where it was.
//
// Cost: nothing until "Start driving". Then one model and a little maths per
// frame, and the scene draws continuously (render.setAnimating('drive')).
//
// For tests: app.drive.start(), .stop(), .state(), .placeAt(lon, lat, headingDeg).

import { fetchJson } from '../core/geo.js';
import { isTyping } from '../core/commands.js';
import { VEHICLES, PHYSICS, makeCar, moveCar, standAt, nearestOnLines, chaseCamera, wrap } from './drive/physics.js';

const ID = 'drive';
const MODEL_DIR = 'assets/models/vehicles/';
const MPH = 2.23694;
const START_RADIUS = 2500; // m: how far from the middle of the view the car may start
const KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'KeyR', 'Escape']);

const CSS = `
.drive-hud { position: absolute; left: 50%; bottom: 34px; transform: translateX(-50%); z-index: 1400; display: flex; align-items: center; gap: 14px;
  padding: 8px 10px 8px 16px; border-radius: 22px; background: rgba(37, 35, 45, 0.9); color: var(--text); box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4); font-size: 12px; }
.drive-speed { font: 600 24px/1 var(--font-head); min-width: 66px; text-align: right; font-variant-numeric: tabular-nums; }
.drive-speed small { font-size: 11px; font-weight: 400; color: var(--muted); margin-left: 3px; }
.drive-keys { color: var(--muted); line-height: 1.45; }
.drive-keys b { color: var(--text); font-weight: 600; }
.drive-msg { color: var(--warn); min-height: 1em; }
.drive-hud .btn { width: auto; border-radius: 14px; }
`;

// The vehicle GLBs mark parts with pure key colours (see assets/models/vehicles/CREDITS.md).
const CAR_FS = /* glsl */ `
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material)
{
    vec3 c = material.diffuse;
    vec3 hi = step(vec3(0.99), c);
    vec3 lo = step(c, vec3(0.01));
    float isKey = step(0.5, (hi.x + lo.x) * (hi.y + lo.y) * (hi.z + lo.z));
    if (isKey < 0.5) {
    } else if (hi.x > 0.5 && lo.y > 0.5 && hi.z > 0.5) {   // paint
        material.diffuse = czm_srgbToLinear(model_color.rgb);
        material.roughness = 0.3;
        material.specular = vec3(0.06);
    } else if (hi.x > 0.5 && lo.y > 0.5 && lo.z > 0.5) {   // glass
        material.diffuse = vec3(0.012, 0.016, 0.022);
        material.roughness = 0.06;
        material.specular = vec3(0.09);
    } else if (lo.x > 0.5 && hi.y > 0.5 && hi.z > 0.5) {   // headlights
        material.diffuse = vec3(0.75, 0.75, 0.72);
        material.emissive = u_night * vec3(8.0, 7.4, 6.0);
    } else if (lo.x > 0.5 && hi.y > 0.5 && lo.z > 0.5) {   // tail lights, brighter when braking
        material.diffuse = vec3(0.32, 0.012, 0.01);
        material.emissive = vec3(0.05, 0.0, 0.0) + max(u_night, u_brake) * vec3(4.5, 0.12, 0.06) * (0.6 + 0.4 * u_brake);
    } else if (lo.x > 0.5 && lo.y > 0.5 && hi.z > 0.5) {   // blue beacon (off)
        material.diffuse = vec3(0.03, 0.06, 0.5);
    } else if (hi.x > 0.5 && hi.y > 0.5 && lo.z > 0.5) {   // taxi sign
        material.diffuse = vec3(0.8, 0.6, 0.12);
        material.emissive = u_night * vec3(3.0, 2.0, 0.4);
    }
    material.diffuse *= u_dim;
    material.specular *= u_dim;
}
`;

const damp = (a, b, rate, dt) => a + (b - a) * (1 - Math.exp(-rate * dt));

export default {
  id: ID,
  title: 'Drive',
  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, render, events, env, terrain, commands } = ctx;
    const { el } = ui;
    const { Cartesian3, Matrix4 } = Cesium;
    const camera = scene.camera;
    const canvas = scene.canvas;
    const controller = scene.screenSpaceCameraController;

    settings.define('drive.vehicle', 'hatch');

    // ---- section ----
    const sec = ui.section(ID, 'Drive', { icon: '🚗', order: 70, group: 'play' });
    sec.select(
      'Vehicle',
      'drive.vehicle',
      Object.entries(VEHICLES).map(([value, v]) => ({ value, label: v.label })),
    );
    const startBtn = sec.button('Start driving', () => (api.active ? stop() : start()), { hint: 'Starts on the main road nearest the middle of the view' });
    sec.note(
      'W or ↑ to go, S or ↓ to brake and reverse, A D or ← → to steer, Space for the handbrake, R to get back on the road, Esc to stop.',
    );
    sec.note(
      'Walls and heights come from a 5 m model of the city, so the car can pass through small things (cars, lamp posts) and stop at narrow gaps. The model has no bridges over water: the car crosses a gap of up to 70 m level with the far side. Other traffic is not solid.',
    );

    // ---- state ----
    let active = false;
    let starting = false;
    let phase = 'off'; // 'intro' (camera flying in) | 'play'
    let t = null; // terrain
    let V = VEHICLES.hatch;
    let car = null;
    let model = null;
    let shader = null;
    let hud = null;
    let saved = null;
    let offs = [];
    let lastT = 0;
    let msgUntil = 0;
    const cam = { heading: 0 };
    const shown = { z: 0, pitch: 0, roll: 0 }; // smoothed pose for drawing
    const keys = new Set();
    const mat = new Matrix4();
    const hpr = new Cesium.HeadingPitchRoll();
    let roadLines = null;

    // ---- where to start ----
    async function roads() {
      if (roadLines) return roadLines;
      const gj = await fetchJson('data/roads_major.geojson');
      // Tunnels are below the model's ground; the car would appear on top of them.
      roadLines = gj.features
        .filter((f) => !f.properties.t && f.geometry?.type === 'LineString')
        .map((f) => f.geometry.coordinates.map(([lon, lat]) => t.frame.toLocal(lon, lat)));
      return roadLines;
    }

    /** A spot on a main road near (x, y) the car fits on, facing roughly `heading`; or null. */
    async function roadSpot(x, y, heading) {
      let lines = [];
      try {
        lines = await roads();
      } catch (err) {
        console.warn('[drive] no road file; starting off-road', err);
      }
      for (const c of nearestOnLines(lines, x, y, 40)) {
        if (c.dist > START_RADIUS) break;
        // Face the way the camera looks, unless that's the wrong way down a one-way road.
        let h = c.heading;
        const turn = Math.abs(((heading - h + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
        if (turn > Math.PI / 2) h = wrap(h + Math.PI);
        for (const along of [0, 6, -6, 12, -12]) {
          const px = c.x + Math.sin(h) * along, py = c.y + Math.cos(h) * along;
          const z = standAt(t, px, py, h, V);
          if (Number.isFinite(z)) return { x: px, y: py, z, heading: h };
        }
      }
      // No road nearby that the car fits on: any open ground, spiralling out.
      for (let r = 0; r <= 300; r += 5) {
        const n = Math.max(1, Math.round((2 * Math.PI * r) / 5));
        for (let i = 0; i < n; i++) {
          const a = (i / n) * 2 * Math.PI;
          const px = x + Math.sin(a) * r, py = y + Math.cos(a) * r;
          const z = standAt(t, px, py, heading, V);
          if (Number.isFinite(z)) return { x: px, y: py, z, heading };
        }
      }
      return null;
    }

    /** The middle of the view on the map, in local metres. */
    function viewCentre() {
      const p = ctx.sketch.pickAt(new Cesium.Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2)) || camera.positionWC;
      const c = Cesium.Cartographic.fromCartesian(p);
      return t.frame.toLocal(Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude));
    }

    // ---- taking over the viewer (all undone in stop()) ----
    const hidden = new Set();
    function hideMarkers(coll) {
      for (let i = 0; i < coll.length; i++) {
        const p = coll.get(i);
        if (p === model || p instanceof Cesium.Cesium3DTileset) continue;
        const marker = p instanceof Cesium.BillboardCollection || p instanceof Cesium.LabelCollection || p instanceof Cesium.PointPrimitiveCollection;
        if (marker && !p.keepInFirstPerson) {
          if (p.show) {
            hidden.add(p);
            p.show = false;
          }
        } else if (p instanceof Cesium.PrimitiveCollection && p.show) hideMarkers(p);
      }
    }
    // Pins and labels would float in front of the car. Features may show their
    // layers again when they update, so this runs before every frame.
    function hideAllMarkers() {
      hideMarkers(scene.primitives);
      for (let i = 0; i < viewer.dataSources.length; i++) {
        const ds = viewer.dataSources.get(i);
        if (ds.show) {
          hidden.add(ds);
          ds.show = false;
        }
      }
      if (viewer.entities.show) {
        hidden.add(viewer.entities);
        viewer.entities.show = false;
      }
    }

    const culling = new Map(); // tileset -> its cullRequestsWhileMoving before driving
    function keepLoading() {
      for (const ts of ctx.tilesets) {
        if (!culling.has(ts)) culling.set(ts, ts.cullRequestsWhileMoving);
        ts.cullRequestsWhileMoving = false;
      }
    }

    function takeOver() {
      saved = {
        position: Cartesian3.clone(camera.positionWC),
        heading: camera.heading,
        pitch: camera.pitch,
        roll: camera.roll,
        inputs: controller.enableInputs,
        collision: controller.enableCollisionDetection,
        near: camera.frustum.near,
        navMode: settings.get('nav.cameraMode'),
        keyboardOwner: ctx.keyboardOwner,
      };
      camera.cancelFlight?.();
      if (saved.navMode && saved.navMode !== 'free') settings.set('nav.cameraMode', 'free');
      controller.enableInputs = false;
      controller.enableCollisionDetection = false;
      camera.frustum.near = 0.2;
      ui.hideInfo?.();
      ctx.tool.claim(ID, () => stop());
      ctx.keyboardOwner = ID;
      hideAllMarkers();
      keepLoading();
      offs.push(
        scene.preRender.addEventListener(hideAllMarkers),
        scene.preUpdate.addEventListener(tick),
        events.on('tileset:added', keepLoading),
      );
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('keyup', onKeyUp, true);
      window.addEventListener('blur', onBlur);
      render.setAnimating(ID, true);
    }

    function giveBack() {
      for (const off of offs) off();
      offs = [];
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      keys.clear();
      for (const o of hidden) if (!o.isDestroyed?.()) o.show = true;
      hidden.clear();
      for (const [ts, v] of culling) if (!ts.isDestroyed()) ts.cullRequestsWhileMoving = v;
      culling.clear();
      controller.enableInputs = saved.inputs;
      controller.enableCollisionDetection = saved.collision;
      camera.frustum.near = saved.near;
      if (saved.navMode && saved.navMode !== 'free') settings.set('nav.cameraMode', saved.navMode);
      if (ctx.keyboardOwner === ID) ctx.keyboardOwner = saved.keyboardOwner ?? null;
      ctx.tool.release(ID);
      render.setAnimating(ID, false);
    }

    // ---- the car's model ----
    async function loadModel() {
      shader = new Cesium.CustomShader({
        uniforms: {
          u_night: { type: Cesium.UniformType.FLOAT, value: env.isNight ? 1 : 0 },
          u_brake: { type: Cesium.UniformType.FLOAT, value: 0 },
          u_dim: { type: Cesium.UniformType.FLOAT, value: dayLight() },
        },
        fragmentShaderText: CAR_FS,
      });
      const m = await Cesium.Model.fromGltfAsync({
        url: MODEL_DIR + V.file,
        upAxis: Cesium.Axis.Z,
        forwardAxis: Cesium.Axis.X,
        customShader: shader,
        color: Cesium.Color.fromCssColorString(V.paint),
        colorBlendMode: Cesium.ColorBlendMode.MIX,
        colorBlendAmount: 0.0001, // keeps model_color for the shader without tinting
        shadows: settings.get('lighting.shadows') ? Cesium.ShadowMode.ENABLED : Cesium.ShadowMode.DISABLED,
        environmentMapOptions: { enabled: false },
        releaseGltfJson: true,
        show: false,
      });
      return m;
    }
    /** Bodywork brightness: 1 by day, 0.2 at night, as the traffic models. */
    function dayLight() {
      const e = env.sunElevationDeg;
      if (e === undefined) return env.isNight ? 0.2 : 1;
      return Math.min(1, Math.max(0.2, 0.2 + (0.8 * (e + 6)) / 12));
    }

    // ---- heads-up display ----
    function makeHud() {
      const speed = el('div', { class: 'drive-speed' });
      const msg = el('div', { class: 'drive-msg' });
      const root = el(
        'div',
        { class: 'drive-hud', role: 'status' },
        speed,
        el('div', {}, el('div', { class: 'drive-keys', html: '<b>W</b> go · <b>S</b> brake, reverse · <b>A D</b> steer · <b>Space</b> handbrake · <b>R</b> back on the road' }), msg),
        el('button', { class: 'btn small', text: 'Stop (Esc)', onclick: () => stop() }),
      );
      document.getElementById('app-ui').append(root);
      let lastMph = -1, lastMsg = null;
      return {
        update(mph, text) {
          if (mph !== lastMph) {
            speed.innerHTML = `${mph}<small>mph</small>`;
            lastMph = mph;
          }
          if (text !== lastMsg) msg.textContent = lastMsg = text;
        },
        destroy: () => root.remove(),
      };
    }
    function say(text, ms = 2500) {
      hud.message = text;
      msgUntil = performance.now() + ms;
    }

    // ---- keys ----
    function onKeyDown(e) {
      if (!KEYS.has(e.code) || isTyping(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.code === 'Escape') return stop();
      if (e.code === 'KeyR') {
        if (!e.repeat) backOnRoad();
        return;
      }
      keys.add(e.code);
    }
    function onKeyUp(e) {
      if (!KEYS.has(e.code)) return;
      keys.delete(e.code);
    }
    function onBlur() {
      keys.clear();
    }
    const down = (...codes) => codes.some((c) => keys.has(c));
    function input() {
      return {
        throttle: (down('KeyW', 'ArrowUp') ? 1 : 0) - (down('KeyS', 'ArrowDown') ? 1 : 0),
        steer: (down('KeyD', 'ArrowRight') ? 1 : 0) - (down('KeyA', 'ArrowLeft') ? 1 : 0),
        handbrake: down('Space'),
      };
    }

    // ---- per frame ----
    function place(dt) {
      // Smooth what is drawn, so a kerb or a bump doesn't jolt the picture.
      shown.z = car.z > shown.z ? damp(shown.z, car.z, 18, dt) : car.z;
      shown.pitch = damp(shown.pitch, car.pitch, 8, dt);
      shown.roll = damp(shown.roll, car.roll, 8, dt);
      const [lon, lat] = t.frame.toLonLat(car.x, car.y);
      const pos = Cartesian3.fromDegrees(lon, lat, shown.z);
      hpr.heading = car.heading - Math.PI / 2; // the model's forward axis is +X (east at heading 0)
      hpr.pitch = shown.pitch;
      hpr.roll = shown.roll;
      Cesium.Transforms.headingPitchRollToFixedFrame(pos, hpr, Cesium.Ellipsoid.WGS84, undefined, mat);
      model.modelMatrix = mat;
      model.show = true;
    }
    function aim(dt) {
      const c = chaseCamera({ ...car, z: shown.z }, cam, dt, t, { back: 7 + V.length / 2, up: 1.6 + V.height });
      const [lon, lat] = t.frame.toLonLat(c.x, c.y);
      camera.setView({ destination: Cartesian3.fromDegrees(lon, lat, c.z), orientation: { heading: c.heading, pitch: c.pitch, roll: 0 } });
    }

    let safeAt = 0;
    let lastSafe = null;
    function tick() {
      if (!active || phase !== 'play' || !model) return;
      if (controller.enableInputs) controller.enableInputs = false; // a camera flight turns them back on when it ends
      const now = performance.now();
      const dt = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
      lastT = now;
      const inp = input();
      // Small steps keep collisions honest at speed (5 m cells, up to 31 m/s).
      const n = Math.ceil(dt / (1 / 120));
      let hit = false;
      for (let i = 0; i < n; i++) {
        moveCar(car, inp, dt / n, t, V, PHYSICS);
        hit ||= car.hit;
      }
      if (hit && Math.abs(car.speed) > 1) say('Bump', 800);
      if (car.water) say('In the water. Press R to get back on the road.', 600);
      if (!car.airborne && !car.water && !hit && now - safeAt > 500) {
        lastSafe = { x: car.x, y: car.y, z: car.z, heading: car.heading };
        safeAt = now;
      }
      place(dt);
      aim(dt);
      const braking = (inp.throttle < 0 && car.speed > 0.5) || (inp.throttle > 0 && car.speed < -0.5) || inp.handbrake;
      shader.setUniform('u_brake', braking ? 1 : 0);
      hud.update(Math.round(Math.abs(car.speed) * MPH), now < msgUntil ? hud.message : '');
    }

    async function backOnRoad() {
      if (!car) return;
      const spot = (await roadSpot(car.x, car.y, car.heading)) || lastSafe;
      if (!spot || !active) return;
      Object.assign(car, makeCar(spot.x, spot.y, spot.z, spot.heading));
      shown.z = car.z;
      cam.heading = car.heading;
      say('Back on the road');
    }

    // ---- start and stop ----
    // Each start is one generation: stop() while it is still loading ends it,
    // and it checks after every wait whether it is still wanted.
    let startGen = 0;
    /** Another mode that owns the camera or the keys (web mode, or a future keyboard owner). */
    const otherMode = () => (ctx.webswing?.active ? 'web mode' : ctx.keyboardOwner && ctx.keyboardOwner !== ID ? ctx.keyboardOwner : '');
    async function start() {
      if (active || starting) return;
      if (ctx.webswing?.active) return ui.toast('Leave web mode first (type the code again).', { kind: 'warn' });
      const my = ++startGen;
      const wanted = () => my === startGen;
      starting = true;
      startBtn.disabled = true;
      let m = null;
      try {
        ui.status?.('Loading the city model for driving…');
        const terr = await terrain.load();
        if (!wanted()) return;
        t = terr;
        V = VEHICLES[settings.get('drive.vehicle')] || VEHICLES.hatch;
        const [x, y] = viewCentre();
        const spot = await roadSpot(x, y, camera.heading);
        if (!wanted()) return;
        if (!spot) {
          ui.toast('There is nothing to drive on here. Move the view over the streets of the 3D city and try again.', { kind: 'warn', timeout: 6000 });
          return;
        }
        m = await loadModel();
        if (!wanted()) return;
        const other = otherMode();
        if (other) {
          ui.toast(`Driving did not start: ${other} is on.`, { kind: 'warn' });
          return;
        }
        model = m;
        m = null;
        car = makeCar(spot.x, spot.y, spot.z, spot.heading);
        lastSafe = { ...spot };
        shown.z = car.z;
        shown.pitch = shown.roll = 0;
        cam.heading = car.heading;
        scene.primitives.add(model);
        active = true;
        takeOver();
        hud = makeHud();
        hud.update(0, '');
        startBtn.textContent = 'Stop driving';
        place(0);
        // Fly down to the chase camera, then hand over the keys.
        const c = chaseCamera({ ...car }, cam, 0, t, { back: 7 + V.length / 2, up: 1.6 + V.height });
        const [lon, lat] = t.frame.toLonLat(c.x, c.y);
        phase = 'intro';
        const go = () => {
          if (!active) return;
          phase = 'play';
          lastT = performance.now();
        };
        camera.flyTo({
          destination: Cartesian3.fromDegrees(lon, lat, c.z),
          orientation: { heading: c.heading, pitch: c.pitch, roll: 0 },
          duration: 1.6,
          complete: go,
          cancel: go,
        });
      } catch (err) {
        if (!wanted()) return; // stopped meanwhile: nothing to report
        console.error('[drive] could not start', err);
        ui.toast(`Driving could not start: ${err.message}`, { kind: 'warn' });
        if (active) stop();
        else if (model) model.destroy(), (model = null), (shader = null);
      } finally {
        // a model loaded for a start that is no longer wanted never reaches the scene
        if (m) m.destroy(), shader === m.customShader && (shader = null);
        if (wanted()) {
          starting = false;
          startBtn.disabled = false;
          ui.status?.('');
        }
      }
    }

    function stop() {
      if (!active) {
        if (starting) {
          // still loading: cancel that start (it checks after each wait)
          startGen++;
          starting = false;
          startBtn.disabled = false;
          ui.status?.('');
        }
        return;
      }
      active = false;
      phase = 'off';
      camera.cancelFlight?.();
      giveBack();
      if (model) scene.primitives.remove(model); // destroys it
      model = null;
      shader = null;
      hud?.destroy();
      hud = null;
      car = null;
      startBtn.textContent = 'Start driving';
      const back = saved;
      camera.flyTo({
        destination: back.position,
        orientation: { heading: back.heading, pitch: back.pitch, roll: back.roll },
        duration: 1.2,
      });
      render.request();
    }

    // Light follows the time of day while driving.
    events.on('env:time', () => {
      if (!shader) return;
      shader.setUniform('u_night', env.isNight ? 1 : 0);
      shader.setUniform('u_dim', dayLight());
    });

    // ---- api, commands ----
    const api = {
      start,
      stop,
      get active() {
        return active;
      },
      /** True while start() is still loading (stop() cancels it). */
      get starting() {
        return starting;
      },
      /** For tests and the console: where the car is and what it's doing. */
      state() {
        if (!car) return null;
        const [lon, lat] = t.frame.toLonLat(car.x, car.y);
        return {
          phase,
          lon,
          lat,
          z: car.z,
          heading: (car.heading * 180) / Math.PI,
          mph: Math.abs(car.speed) * MPH,
          speed: car.speed,
          hit: car.hit,
          bridge: car.bridge,
          water: car.water,
          airborne: car.airborne,
          keys: [...keys],
        };
      },
      /**
       * For tests: run the physics for `seconds` with the keys held now, as fast
       * as it computes (headless browsers draw a few frames a second).
       */
      simulate(seconds) {
        if (!car || phase !== 'play') return null;
        const inp = input();
        for (let i = 0; i < Math.round(seconds * 120); i++) moveCar(car, inp, 1 / 120, t, V, PHYSICS);
        shown.z = car.z;
        place(0);
        aim(1);
        render.request();
        return api.state();
      },
      /** Put the car at a spot (degrees), e.g. to test a bridge. Returns false if it doesn't fit there. */
      placeAt(lon, lat, headingDeg = 0) {
        if (!car) return false;
        const [x, y] = t.frame.toLocal(lon, lat);
        const h = wrap((headingDeg * Math.PI) / 180);
        const z = standAt(t, x, y, h, V);
        if (!Number.isFinite(z)) return false;
        Object.assign(car, makeCar(x, y, z, h));
        shown.z = z;
        cam.heading = h;
        return true;
      },
    };
    ctx.drive = api;
    commands.add({
      id: 'drive.start',
      title: 'Drive a car',
      icon: '🚗',
      hint: 'Keyboard driving with a chase camera',
      keywords: 'car game play driving vehicle',
      when: () => !active,
      run: start,
    });
    commands.add({ id: 'drive.stop', title: 'Stop driving', icon: '🚗', when: () => active, run: stop });
    document.head.append(el('style', { 'data-feature': ID, text: CSS }));
  },
};
