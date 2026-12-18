// Ambient sound: gulls, water, traffic, wind and rain, mixed from where the
// camera is, how high it is, the time and the weather.
//
//   sound/mix.js    how loud each layer should be (pure, tested)
//   sound/synth.js  the sounds themselves, made with Web Audio (no files)
//   this file       the section, the listener's surroundings, starting and stopping
//
// Twice a second, while playing, it looks at the land cover round the camera
// on the city surface model (water, buildings, trees, open ground), the
// camera's height above the ground, ctx.env (time, weather) and the volume,
// and eases each layer towards its new level.
//
// Browsers only allow sound after the user has clicked or pressed a key, so it
// waits for one. It goes silent, and the AudioContext is closed, when the tab
// is hidden or the feature is switched off.
//
// Cost: off -> nothing (no AudioContext, no timers, no listeners). On -> the
// surface model (a few MB, shared with other features), a 2 Hz timer and the
// audio graph. Nothing per frame, and the scene is never kept rendering.
//
// For scripts and tests: ctx.sound.status().

import { LAYERS, surroundings, listenRadius, mixLevels, gains } from './sound/mix.js';
import { createSynth } from './sound/synth.js';

const ID = 'sound';
const UPDATE_MS = 500;
const GRID = 9; // samples across the listening area
const NAMES = { gulls: 'Gulls', water: 'Water', traffic: 'Traffic', wind: 'Wind', rain: 'Rain' };

const CSS = `
.sound-meters { display: grid; grid-template-columns: auto 1fr; gap: 3px 8px; align-items: center; width: 100%; font-size: 11.5px; color: var(--muted); }
.sound-meters i { display: block; height: 6px; border-radius: 3px; background: var(--bg-3); overflow: hidden; }
.sound-meters b { display: block; height: 100%; width: 0; background: var(--accent); transition: width 0.4s; }
`;

export default {
  id: ID,
  title: 'Sound',
  async init(ctx) {
    const { Cesium, scene, settings, ui, env, terrain } = ctx;
    const { el } = ui;
    document.head.append(el('style', { 'data-feature': ID, text: CSS }));

    settings.define('sound.enabled', false);
    settings.define('sound.volume', 0.5);

    const sec = ui.section(ID, 'Sound', { icon: '🔊', order: 48, group: 'environment' });
    sec.toggle('Ambient sound', 'sound.enabled', {
      cost: 'low',
      hint: 'Gulls, water, traffic, wind and rain that follow the view, the time and the weather',
    });
    sec.slider('Volume', 'sound.volume', { min: 0, max: 1, step: 0.01, format: (v) => `${Math.round(v * 100)}%` });
    const statusRow = sec.note('');
    statusRow.hidden = true;
    const bars = {};
    const meters = el(
      'div',
      { class: 'sound-meters', 'aria-label': 'What you are hearing' },
      LAYERS.flatMap((k) => [el('span', { text: NAMES[k] }), el('i', {}, (bars[k] = el('b'))) ]),
    );
    const meterRow = el('div', { class: 'row' }, meters);
    meterRow.hidden = true;
    sec.body.append(meterRow);
    sec.note(
      'Made in the browser, not recordings. The mix is a guess from what is round the camera on the 5 m city model, how high it is, a typical weekday traffic pattern (not live traffic), the time and the weather. It starts after a click and is silent while this tab is hidden.',
    );
    const setStatus = (text) => {
      statusRow.hidden = !text;
      statusRow.querySelector('.note').textContent = text || '';
    };

    // ---- state ----
    let synth = null;
    let timer = null;
    let waiting = false; // for a click or key press
    let levels = null;
    let cover = null;
    let coverAt = null; // [lon, lat, radius] the cover was worked out for
    let height = 0;

    const activated = () => navigator.userActivation?.hasBeenActive ?? false;

    // ---- where the listener is ----
    function listen(t) {
      const c = scene.camera.positionCartographic;
      const lon = Cesium.Math.toDegrees(c.longitude), lat = Cesium.Math.toDegrees(c.latitude);
      const ground = t ? t.ground(lon, lat) : NaN;
      height = Math.max(0, c.height - (Number.isNaN(ground) ? 60 : ground));
      const r = listenRadius(height);
      if (!t) return (cover = null);
      // Only look again once the camera has moved a fair way.
      if (coverAt) {
        const [x0, y0] = t.frame.toLocal(coverAt[0], coverAt[1]);
        const [x1, y1] = t.frame.toLocal(lon, lat);
        if (Math.hypot(x1 - x0, y1 - y0) < r * 0.15 && Math.abs(r - coverAt[2]) < r * 0.15) return cover;
      }
      const [cx, cy] = t.frame.toLocal(lon, lat);
      const kinds = [];
      for (let j = 0; j < GRID; j++) {
        for (let i = 0; i < GRID; i++) {
          const dx = ((i / (GRID - 1)) * 2 - 1) * r, dy = ((j / (GRID - 1)) * 2 - 1) * r;
          if (dx * dx + dy * dy <= r * r) kinds.push(t.kindXY(cx + dx, cy + dy));
        }
      }
      coverAt = [lon, lat, r];
      return (cover = surroundings(kinds));
    }

    function update() {
      if (!synth) return;
      listen(terrain.ready);
      levels = mixLevels({ height, cover }, { hour: env.hour, isNight: env.isNight }, env.weather);
      synth.set(gains(levels, settings.get('sound.volume')), levels);
      for (const k of LAYERS) bars[k].style.width = `${Math.round(levels[k] * 100)}%`;
      if (synth.state() === 'suspended') setStatus('Click anywhere to start the sound.');
      else if (!terrain.ready) setStatus('Loading the city model for the mix…');
      else if (cover && !cover.known) setStatus('Outside the city model: the mix only follows the height, time and weather here.');
      else setStatus('');
    }

    // ---- start / stop ----
    function onGesture() {
      removeGesture();
      if (!settings.get('sound.enabled') || document.hidden) return;
      if (synth) synth.ac.resume();
      else play();
    }
    function waitForGesture() {
      if (waiting) return;
      waiting = true;
      setStatus('Click anywhere to start the sound.');
      window.addEventListener('pointerdown', onGesture, true);
      window.addEventListener('keydown', onGesture, true);
    }
    function removeGesture() {
      if (!waiting) return;
      waiting = false;
      window.removeEventListener('pointerdown', onGesture, true);
      window.removeEventListener('keydown', onGesture, true);
    }

    function play() {
      if (synth || document.hidden) return;
      if (!activated()) return waitForGesture();
      try {
        synth = createSynth();
      } catch (err) {
        console.warn('[sound] Web Audio', err);
        setStatus('This browser cannot play the sounds (no Web Audio).');
        return;
      }
      meterRow.hidden = false;
      // A context made without a fresh gesture can start suspended: the next click resumes it.
      if (synth.state() === 'suspended') waitForGesture();
      terrain.load().then(update, (err) => {
        console.warn('[sound] surface model', err);
      });
      update();
      timer = setInterval(update, UPDATE_MS);
    }

    function silence() {
      clearInterval(timer);
      timer = null;
      removeGesture();
      const s = synth;
      synth = null;
      s?.close().catch((err) => console.warn('[sound] close', err));
    }

    function stop() {
      silence();
      levels = null;
      coverAt = null;
      meterRow.hidden = true;
      setStatus('');
    }

    function onVisibility() {
      if (document.hidden) silence();
      else if (settings.get('sound.enabled')) play();
    }

    function apply(on) {
      if (on) {
        document.addEventListener('visibilitychange', onVisibility);
        play();
      } else {
        document.removeEventListener('visibilitychange', onVisibility);
        stop();
      }
    }
    settings.onChange('sound.enabled', apply);
    settings.onChange('sound.volume', () => synth && update());

    ctx.sound = {
      status: () => ({
        on: settings.get('sound.enabled'),
        waitingForClick: waiting,
        audio: synth ? synth.snapshot() : null,
        levels,
        heightAboveGround: Math.round(height),
        cover: cover && { water: +cover.water.toFixed(2), building: +cover.building.toFixed(2), canopy: +cover.canopy.toFixed(2), open: +cover.open.toFixed(2) },
        timer: !!timer,
      }),
    };

    if (settings.get('sound.enabled')) apply(true);
  },
};
