// Web-slinging easter egg: type the Konami code (↑ ↑ ↓ ↓ ← → ← → B A) to
// swing through the city in first person; type it again to stop.
//
// This module only listens for the code. The game itself (three.js arms,
// physics, effects) lives in ./webswing/ and is loaded the first time the code
// is entered, so it costs nothing until then.
//
// For tests and the console: app.webswing.enter({ noLock: true, spawn: 'liver' }),
// app.webswing.exit(), app.webswing.game.debug.

import { createAudio } from './webswing/audio.js';
import { PHYSICS_DEFAULTS } from './webswing/tuning.js';

const KONAMI = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'KeyB', 'KeyA'];

const isTyping = (e) => {
  const t = e.target;
  return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
};

export default {
  id: 'webswing',
  title: 'Web-slinging',

  async init(ctx) {
    const { settings, scene, ui } = ctx;
    settings.define('webswing.sensitivity', 1);
    settings.define('webswing.fov', 85); // degrees, across the wider side of the screen
    settings.define('webswing.volume', 0.8);
    settings.define('webswing.invertY', false);
    // Swing physics and reeling, set from the in-game menu (Esc).
    for (const [k, v] of Object.entries(PHYSICS_DEFAULTS)) settings.define(k, v);

    let game = null;
    let starting = false;
    let progress = 0;

    async function enter(opts = {}) {
      if (game || starting) return game;
      starting = true;
      // Both need the key press that completed the code (a user gesture).
      const audio = createAudio();
      audio.setVolume(settings.get('webswing.volume'));
      audio.resume();
      if (!opts.noLock) {
        try {
          const r = scene.canvas.requestPointerLock({ unadjustedMovement: true });
          r?.catch?.(() => scene.canvas.requestPointerLock()?.catch?.(() => {}));
        } catch {
          /* pointer lock unavailable; the game shows "click to play" */
        }
      }
      try {
        const { createGame } = await import('./webswing/game.js');
        game = await createGame(ctx, {
          audio,
          noLock: !!opts.noLock,
          spawn: opts.spawn || 'auto',
          onExit: () => {
            game = null;
            api.game = null;
          },
        });
        api.game = game;
        return game;
      } catch (err) {
        console.error('[webswing] failed to start', err);
        audio.close();
        if (document.pointerLockElement) document.exitPointerLock();
        // The usual cause: a server started before the /vendor/three/ route was added.
        const threeOk = await fetch('./vendor/three/build/three.module.min.js', { method: 'HEAD' })
          .then((r) => r.ok)
          .catch(() => false);
        const why = threeOk
          ? err.message
          : 'three.js is not being served. Restart the server (npm start), and run npm install if node_modules/three is missing.';
        ui.toast(`Web mode failed to start: ${why}`, { kind: 'warn', timeout: 9000 });
        return null;
      } finally {
        starting = false;
      }
    }

    function exit() {
      game?.exit();
    }

    window.addEventListener(
      'keydown',
      (e) => {
        if (isTyping(e) || e.repeat) return;
        if (e.code === KONAMI[progress]) {
          progress++;
          if (progress === KONAMI.length) {
            progress = 0;
            if (game) exit();
            else enter();
          }
        } else {
          // An extra ↑ keeps the ↑ ↑ you already typed (↑ ↑ ↑ ↓ ↓ ... still works).
          progress = e.code === 'ArrowUp' ? Math.min(progress, 2) || 1 : 0;
        }
      },
      true,
    );

    const api = {
      enter,
      exit,
      game: null,
      get active() {
        return !!game;
      },
    };
    ctx.webswing = api;
  },
};
