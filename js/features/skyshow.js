// Sky show: fireworks and a drone light show over the river at the Pier Head.
// Two separate effects, each started and stopped with its own button; both
// look best at night, so a Night time button sets the clock to 10 pm (and
// back again when pressed again).
//
//   skyshow/fireworks.js  a fireworks display from barges off the Pier Head
//   skyshow/drones.js     a drone light show over the river in front of the Three Graces
//   skyshow/physics.js    the maths: star motion, flash limit, darkness, geography
//   skyshow/night.js      the Night time button (borrows Time and lighting's clock)
//   skyshow/shapes.js     drone formations, which drone goes where
//
// Comfort: no effect flashes more than three times a second (fireworks bursts
// go through a limiter; everything else changes over a second or more), and a
// reduced-motion setting, which by default follows the device's own setting
// (prefers-reduced-motion), slows everything down, makes bursts rarer (one a
// second at most), stills the drones' flapping and turning shapes and jumps the camera
// instead of flying it.
//
// In web-slinging first person the fireworks and drones stay
// visible (keepInFirstPerson): they are part of the scene, not map markers.
//
// Cost: nothing while both are stopped (no primitives, no per-frame
// listener, not in render.animatingIds()). While one runs, the scene renders
// continuously only while that effect is in view, moving and the tab is
// visible (the drones holding a shape, or the fireworks between shows, need
// no frames: a timer wakes the show when something next moves).
//
// For scripts and tests: ctx.skyshow.start(id), .stop(id), .stopAll(), .status().

import { darkness, reducedMotion, lookAt } from './skyshow/physics.js';
import { createFireworks, FIREWORKS_VIEW } from './skyshow/fireworks.js';
import { createDrones, DRONES_VIEW } from './skyshow/drones.js';
import { createNight } from './skyshow/night.js';

const ID = 'skyshow';

const CSS = `
.skyshow-row { gap: 8px; }
.row > .skyshow-icon { flex: 0 0 22px; font-size: 17px; text-align: center; }
.skyshow-text { flex: 1 1 auto; min-width: 0; line-height: 1.25; }
.skyshow-text small { display: block; color: var(--muted); font-size: 11px; }
.skyshow-row .btn { width: auto; flex: none; }
.skyshow-row .skyshow-go { min-width: 52px; }
.skyshow-row .skyshow-go[aria-pressed='true'] { background: var(--primary); }
`;

/** A camera looking from `cam` at a target point, as flyTo's options. */
function viewFrom(cam, target) {
  const { heading, pitch } = lookAt(cam, target);
  return { ...cam, heading, pitch };
}

export default {
  id: ID,
  title: 'Sky show',
  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env, commands } = ctx;
    const { Cartesian3 } = Cesium;

    if (!document.querySelector(`style[data-feature="${ID}"]`)) {
      document.head.append(ui.el('style', { 'data-feature': ID, text: CSS }));
    }

    const EFFECTS = [
      {
        id: 'fireworks',
        key: 'skyshow.fireworks',
        label: 'Fireworks',
        icon: '🎆',
        where: 'From barges in front of the Three Graces',
        create: () => createFireworks(ctx, { stars: settings.get('skyshow.stars'), glow: settings.get('skyshow.glow') }),
        view: () => viewFrom(FIREWORKS_VIEW.cam, FIREWORKS_VIEW.target), // from the river near the Wirral side, looking east at the Three Graces
      },
      {
        id: 'drones',
        key: 'skyshow.drones',
        label: 'Drone light show',
        icon: '🛸',
        where: 'Over the river in front of the Three Graces',
        create: () => createDrones(ctx, { count: settings.get('skyshow.droneCount') }),
        view: () => viewFrom(DRONES_VIEW.camera, DRONES_VIEW.target), // from the river, the show above the waterfront
      },
    ];

    for (const e of EFFECTS) settings.define(e.key, false);
    settings.define('skyshow.motion', 'auto'); // 'auto' (follow the device) | 'reduced' | 'full'
    settings.define('skyshow.stars', 80, { presets: { low: 40, medium: 80, high: 120, ultra: 160 } });
    settings.define('skyshow.glow', true, { presets: { low: false, medium: true, high: true, ultra: true } });
    settings.define('skyshow.droneCount', 400, { presets: { low: 300, medium: 400, high: 600, ultra: 800 } });

    const sec = ui.section(ID, 'Sky show', { icon: '🎆', order: 72, group: 'play' });
    sec.note('Two shows over the river at the Pier Head. Each starts and stops on its own. Best at night.');

    // ---- Night time: sets the clock to 10 pm, and back ----
    const nightBtn = ui.el('button', { class: 'btn small skyshow-go', 'aria-pressed': 'false', text: 'Night', onclick: () => night.toggle() });
    const nightRow = ui.el(
      'div',
      { class: 'row skyshow-row' },
      ui.el('span', { class: 'skyshow-icon', 'aria-hidden': 'true', text: '🌙' }),
      ui.el('div', { class: 'skyshow-text' }, ui.el('span', { text: 'Night time' }), ui.el('small', { text: 'Sets the clock to 10 pm. Press again to go back.' })),
      nightBtn,
    );
    sec.body.append(nightRow);
    const night = createNight(ctx, syncNight);
    function syncNight() {
      const on = night.active;
      nightBtn.textContent = on ? 'Back' : 'Night';
      nightBtn.setAttribute('aria-pressed', String(on));
      nightBtn.title = on ? `Go back to ${night.previous}` : 'Set the clock to 10 pm tonight (Time and lighting)';
      nightRow.hidden = !night.available;
    }

    const rows = new Map();
    for (const e of EFFECTS) {
      const go = ui.el('button', { class: 'btn small skyshow-go', 'aria-pressed': 'false', text: 'Start', onclick: () => settings.set(e.key, !settings.get(e.key)) });
      const view = ui.el('button', { class: 'btn small', title: 'Fly to a good place to watch', text: 'View', onclick: () => flyTo(e) });
      sec.body.append(
        ui.el(
          'div',
          { class: 'row skyshow-row' },
          ui.el('span', { class: 'skyshow-icon', 'aria-hidden': 'true', text: e.icon }),
          ui.el('div', { class: 'skyshow-text' }, ui.el('span', { text: e.label }), ui.el('small', { text: e.where })),
          go,
          view,
        ),
      );
      rows.set(e.id, go);
      // Listed with the switches so the command palette, saved views and
      // "Turn off every feature" see each show.
      sec.toggles.push({ label: e.label, key: e.key, hint: `Sky show: ${e.where.toLowerCase()}` });
    }

    const mql = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const deviceReduced = () => !!mql?.matches;
    sec.select(
      'Motion',
      'skyshow.motion',
      [
        { value: 'auto', label: "Follow this device's setting" },
        { value: 'reduced', label: 'Reduced: slower and gentler' },
        { value: 'full', label: 'Full' },
      ],
      { hint: 'Reduced motion: slower moves, at most one firework burst a second, no spinning, and the camera jumps instead of flying.' },
    );
    sec.slider('Stars per firework', 'skyshow.stars', { min: 20, max: 200, step: 10, cost: 'medium', format: (v) => `${v}` });
    sec.toggle('Bursts light the waterfront', 'skyshow.glow', { cost: 'low', hint: 'Each firework burst lights the buildings, water and haze near it for a moment' });
    sec.slider('Drones', 'skyshow.droneCount', { min: 300, max: 800, step: 50, cost: 'medium', format: (v) => `${v}` });
    const statusNote = sec.note('');
    statusNote.hidden = true;
    sec.note(
      'For fun, not a record of real events: no show is planned here. Nothing flashes more than three times a second. Firework smoke and sparks drift with the wind from the Weather section.',
    );

    // ---- running effects ----
    const running = new Map(); // id -> effect instance
    let removeTick = null;
    let animating = false;
    let lastTime = 0;

    function setAnimating(v) {
      if (animating === v) return;
      animating = v;
      render.setAnimating(ID, v);
    }

    const state = { reduced: false, dark: 0 };
    function readState() {
      state.reduced = reducedMotion(settings.get('skyshow.motion'), deviceReduced());
      state.dark = darkness(env.sunElevationDeg);
      return state;
    }

    function inView(effect) {
      const cam = scene.camera;
      if (Cartesian3.distance(cam.positionWC, effect.sphere.center) > effect.range + effect.sphere.radius) return false;
      const cull = cam.frustum.computeCullingVolume(cam.positionWC, cam.directionWC, cam.upWC);
      return cull.computeVisibility(effect.sphere) !== Cesium.Intersect.OUTSIDE;
    }

    // Effects holding still in view (the drones between moves): they need no
    // frames, so the scene goes back to rendering on demand and a timer asks
    // for a frame when the next move starts. Their clock keeps running in real
    // time meanwhile (nothing on screen changes, so a long step is safe).
    const idle = new Set();
    let wakeTimer = 0;
    function clearWake() {
      clearTimeout(wakeTimer);
      wakeTimer = 0;
    }

    function tick() {
      const now = performance.now();
      let real = (now - lastTime) / 1000;
      lastTime = now;
      if (!(real >= 0)) real = 0;
      // after a pause, start again from where it stopped rather than jumping ahead
      const dt = animating ? Math.min(real, 0.1) : 0; // slow frames slow the show down rather than skip
      readState();
      let any = false;
      let wake = Infinity;
      if (!document.hidden) {
        for (const effect of running.values()) {
          if (!inView(effect)) {
            idle.delete(effect); // out of view: its show time pauses
            continue;
          }
          if (effect.update(idle.has(effect) ? real : dt, state)) {
            any = true;
            idle.delete(effect);
          } else if (effect.wakeIn?.() > 0) {
            idle.add(effect);
            wake = Math.min(wake, effect.wakeIn());
          } else idle.delete(effect);
        }
      } else idle.clear();
      setAnimating(any);
      clearWake();
      if (!any && wake < Infinity) wakeTimer = setTimeout(() => ((wakeTimer = 0), render.request()), wake * 1000 + 20);
      updateStatus();
    }

    function onVisibility() {
      if (document.hidden) {
        setAnimating(false);
        idle.clear();
        clearWake();
      } else render.request(); // the next frame decides
    }

    function start(id) {
      if (running.has(id)) return;
      const e = EFFECTS.find((x) => x.id === id);
      if (!e) return;
      let effect;
      try {
        effect = e.create();
      } catch (err) {
        console.error(`[${ID}] ${id}`, err);
        ui.toast(`The ${e.label.toLowerCase()} could not start in this browser.`, { kind: 'error' });
        settings.set(e.key, false);
        return;
      }
      running.set(id, effect);
      if (!removeTick) {
        removeTick = scene.preRender.addEventListener(tick);
        document.addEventListener('visibilitychange', onVisibility);
      }
      readState();
      effect.update(0, state); // place everything before the first frame
      if (ctx.ready && !inView(effect)) ui.toast(`${e.label} started: ${e.where.toLowerCase()}. Press View to watch.`);
      syncButtons();
      render.request();
    }

    function stop(id) {
      const effect = running.get(id);
      if (!effect) return;
      running.delete(id);
      idle.delete(effect);
      effect.destroy();
      if (!running.size) {
        removeTick?.();
        removeTick = null;
        document.removeEventListener('visibilitychange', onVisibility);
        setAnimating(false);
        clearWake();
      }
      syncButtons();
      updateStatus();
      render.request();
    }

    function restart(id) {
      if (!running.has(id)) return;
      stop(id);
      start(id);
    }

    function syncButtons() {
      for (const e of EFFECTS) {
        const on = running.has(e.id);
        const btn = rows.get(e.id);
        btn.textContent = on ? 'Stop' : 'Start';
        btn.setAttribute('aria-pressed', String(on));
        btn.title = on ? `Stop the ${e.label.toLowerCase()}` : `Start the ${e.label.toLowerCase()}`;
      }
    }

    let lastStatus = null;
    function updateStatus() {
      const notes = [];
      if (running.size && state.dark < 0.5) {
        notes.push(night.available ? 'It is light in the viewer: these look best at night. Press Night above.' : 'It is light in the viewer: these look best at night.');
      }
      if (running.size && state.reduced) notes.push(settings.get('skyshow.motion') === 'auto' ? 'Reduced motion is on, following this device.' : 'Reduced motion is on.');
      const text = notes.join(' ');
      if (text === lastStatus) return;
      lastStatus = text;
      statusNote.hidden = !text;
      statusNote.querySelector('.note').textContent = text;
    }

    // ---- views ----
    function flyTo(e) {
      const v = e.view();
      const destination = Cartesian3.fromDegrees(v.lon, v.lat, v.height);
      const orientation = { heading: Cesium.Math.toRadians(v.heading), pitch: Cesium.Math.toRadians(v.pitch), roll: 0 };
      if (readState().reduced) scene.camera.setView({ destination, orientation });
      else scene.camera.flyTo({ destination, orientation, duration: 3 });
      render.request();
    }

    // ---- wiring ----
    for (const e of EFFECTS) settings.onChange(e.key, (on) => (on ? start(e.id) : stop(e.id)));
    // Sliders set their key on every input event while dragged; rebuilding the
    // pools (up to 9000 stars or 800 drones) each time would stutter, so
    // restart once the value has settled.
    const restartTimers = {};
    const restartSoon = (id) => {
      clearTimeout(restartTimers[id]);
      restartTimers[id] = setTimeout(() => restart(id), 300);
    };
    settings.onChange('skyshow.stars', () => restartSoon('fireworks'));
    settings.onChange('skyshow.glow', () => restart('fireworks'));
    settings.onChange('skyshow.droneCount', () => restartSoon('drones'));
    settings.onChange('skyshow.motion', () => running.size && render.request());
    events.on('env:time', () => running.size && render.request()); // the daylight note may change

    commands.add({
      id: 'skyshow.stop',
      title: 'Stop every sky show',
      icon: '🎆',
      hint: 'Fireworks and drones',
      keywords: 'fireworks drones',
      when: () => running.size > 0,
      run: () => EFFECTS.forEach((e) => settings.set(e.key, false)),
    });
    commands.add({
      id: 'skyshow.night',
      title: 'Night time for the sky show',
      icon: '🌙',
      hint: 'Sets the clock to 10 pm; run again to go back',
      keywords: 'night dark fireworks drones evening time',
      when: () => night.available,
      run: () => night.toggle(),
    });

    ctx.skyshow = {
      start: (id) => settings.set(`skyshow.${id}`, true),
      stop: (id) => settings.set(`skyshow.${id}`, false),
      stopAll: () => EFFECTS.forEach((e) => settings.set(e.key, false)),
      view: (id) => flyTo(EFFECTS.find((e) => e.id === id)),
      /** Night time on (true), off (false) or toggled (no argument). */
      night: (on) => (on === undefined ? night.toggle() : on ? night.on() : night.off()),
      /** The running effect objects, for tests (e.g. effects.drones.jump('word')). */
      get effects() {
        return Object.fromEntries(running);
      },
      status: () => ({
        running: [...running.keys()],
        animating,
        listening: !!removeTick,
        reduced: state.reduced,
        dark: +state.dark.toFixed(2),
        effects: Object.fromEntries([...running].map(([id, e]) => [id, e.status()])),
        text: statusNote.hidden ? '' : statusNote.textContent,
        night: night.active,
      }),
    };

    syncButtons();
    syncNight();
    events.on('app:ready', syncNight); // Time and lighting may have loaded after this
    for (const e of EFFECTS) if (settings.get(e.key)) start(e.id);
  },
};
