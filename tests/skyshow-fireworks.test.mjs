import test from 'node:test';
import assert from 'node:assert/strict';
import { G, positionAt, launchSpeed, timeToApex, apexHeight, maxInWindow, rng } from '../js/features/skyshow/physics.js';
import { programme, createShow, apexOf, LOOP, GENTLE, BARGES } from '../js/features/skyshow/fireworks.js';
import { createNight, NIGHT_HOURS } from '../js/features/skyshow/night.js';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} expected ${b}, got ${a}`);

// ---- shell launch ----

test('without drag the launch speed is sqrt(2gh)', () => {
  near(launchSpeed(200, 0), Math.sqrt(2 * G * 200), 1e-6);
  near(apexHeight(Math.sqrt(2 * G * 200), 0), 200, 1e-9);
});

test('a shell launched at launchSpeed(h, k) stops rising at height h after timeToApex', () => {
  for (const [h, k] of [[230, 0.12], [320, 0.12], [150, 0.5]]) {
    const v0 = launchSpeed(h, k);
    const t = timeToApex(v0, k);
    const top = positionAt([0, 0, 0], [0, 0, 0], [0, 0, v0], k, t)[2];
    near(top, h, 1e-3, `h ${h}`);
    // just before and after are lower: it is the top
    assert.ok(positionAt([0, 0, 0], [0, 0, 0], [0, 0, v0], k, t - 0.05)[2] < top);
    assert.ok(positionAt([0, 0, 0], [0, 0, 0], [0, 0, v0], k, t + 0.05)[2] < top);
  }
  assert.ok(launchSpeed(250, 0.12) > launchSpeed(250, 0), 'drag needs a faster launch');
});

// ---- the script ----

test('a show opens, builds and ends in a finale barrage, within one loop', () => {
  const cues = programme(rng(7));
  assert.ok(cues.every((c, i) => i === 0 || c.t >= cues[i - 1].t), 'sorted');
  assert.ok(cues[cues.length - 1].t < LOOP - 8, 'quiet at the end for the last embers');
  const shellsIn = (a, b) => cues.filter((c) => c.type === 'shell' && c.t >= a && c.t < b).length;
  assert.ok(shellsIn(61, 71) >= 60, `finale: ${shellsIn(61, 71)} shells in 10 s`);
  assert.ok(shellsIn(10, 20) < shellsIn(61, 71) / 3, 'the main part is more relaxed');
  assert.ok(cues.some((c) => c.type === 'comets'));
  const kinds = new Set(cues.filter((c) => c.type === 'shell').map((c) => c.kind));
  for (const k of ['peony', 'chrysanthemum', 'willow', 'brocade', 'palm', 'ring', 'crossette', 'crackle', 'strobe']) assert.ok(kinds.has(k), k);
  // the last salvos are gold willows
  assert.equal(cues.filter((c) => c.type === 'shell').slice(-3)[0].kind, 'willow');
});

test('with reduced motion nothing blinks, pops or splits, and shells are far apart', () => {
  for (const seed of [1, 2, 3]) {
    const cues = programme(rng(seed), true);
    const shells = cues.filter((c) => c.type === 'shell');
    assert.ok(shells.every((c) => GENTLE[c.kind]), 'gentle kinds only');
    assert.ok(cues.every((c) => c.type !== 'comets' || !c.crackle));
    assert.ok(shells.filter((c) => c.t < 62).length < 35);
  }
});

test('shells of a salvo burst at the same height (so at the same moment)', () => {
  const cues = programme(rng(3)).filter((c) => c.type === 'shell' && c.t > 61 && c.t < 71);
  const byTime = Map.groupBy ? Map.groupBy(cues, (c) => c.t.toFixed(3)) : null;
  if (!byTime) return; // Node < 21
  for (const group of byTime.values()) {
    if (group.length < 2) continue;
    const apex = apexOf(group[0]);
    for (const c of group) near(apexOf(c), apex, 1e-9);
  }
  // bursts high over the river, above the Liver Building (~100 m)
  for (const c of cues) assert.ok(apexOf(c) > 180 && apexOf(c) < 300, `${apexOf(c)}`);
});

// ---- the simulation ----

function run(show, seconds, opts = {}, dt = 1 / 30, each = () => {}) {
  for (let t = 0; t < seconds; t += dt) {
    show.update(dt, opts);
    each(show);
  }
}

test('a whole show: never more than three flashes a second, within the particle budget', () => {
  const show = createShow({ stars: 80, capacity: 12000, seed: 5 });
  const out = new Float32Array(12000 * 8);
  let maxVisible = 0, bad = 0, lowest = Infinity;
  run(show, LOOP, {}, 1 / 30, (s) => {
    const n = s.fill(out);
    maxVisible = Math.max(maxVisible, n);
    for (let i = 0; i < n * 8; i++) if (!Number.isFinite(out[i])) bad++;
    for (let i = 0; i < n; i++) lowest = Math.min(lowest, out[i * 8 + 2]);
  });
  const st = show.status();
  assert.equal(bad, 0, 'all finite');
  assert.ok(st.peak <= 12000 && maxVisible <= 12000);
  assert.ok(st.bursts > 100, `bursts ${st.bursts}`);
  assert.ok(st.fizzled <= st.bursts * 0.1, `fizzled ${st.fizzled}`);
  assert.ok(maxInWindow(st.flashTimes, 1000) <= 3, 'flash limit');
  assert.ok(lowest > -60, `embers fall a little, not into the river bed: ${lowest}`);
});

test('the finale fills the budget: trails thin out, shells still burst', () => {
  const show = createShow({ stars: 80, capacity: 6000, seed: 9 });
  show.seek(66);
  run(show, 5);
  const st = show.status();
  assert.ok(st.peak >= 6000 * 0.75, `peak ${st.peak}`);
  assert.ok(st.peak <= 6000);
  assert.ok(st.bursts > 20, `bursts ${st.bursts}`);
});

test('reduced motion: at most one burst a second, and no glow lights', () => {
  const show = createShow({ stars: 60, capacity: 8000, seed: 11 });
  let lights = 0;
  run(show, LOOP, { reduced: true }, 1 / 30, (s) => (lights += s.lights().length));
  assert.ok(maxInWindow(show.status().flashTimes, 1000) <= 1);
  assert.equal(lights, 0);
});

test('a burst lights the scene briefly, then the light dies away', () => {
  const show = createShow({ stars: 40, capacity: 8000, seed: 2 });
  let best = 0;
  run(show, 10, {}, 1 / 30, (s) => (best = Math.max(best, s.lights(1)[0]?.intensity ?? 0)));
  assert.ok(best > 0.6, `peak light ${best}`);
});

test('stars stay over the river, near the barges', () => {
  const show = createShow({ stars: 60, capacity: 10000, seed: 4 });
  const out = new Float32Array(10000 * 8);
  let far = 0;
  const ys = BARGES.map((b) => b[1]);
  run(show, 40, {}, 1 / 20, (s) => {
    const n = s.fill(out);
    for (let i = 0; i < n; i++) if (Math.abs(out[i * 8]) > 250 || out[i * 8 + 1] < Math.min(...ys) - 300 || out[i * 8 + 1] > Math.max(...ys) + 300) far++;
  });
  assert.equal(far, 0);
});

test('a strong wind carries the sparks downwind', () => {
  const drift = (wind) => {
    const show = createShow({ stars: 40, capacity: 8000, seed: 8 });
    const out = new Float32Array(8000 * 8);
    run(show, 12, { wind });
    const n = show.fill(out);
    let sx = 0;
    for (let i = 0; i < n; i++) sx += out[i * 8];
    return sx / n;
  };
  assert.ok(drift([12, 0]) - drift([0, 0]) > 10);
});

test('between shows nothing is alive and the show says when to wake it', () => {
  const show = createShow({ stars: 40, capacity: 8000, seed: 6 });
  show.seek(LOOP - 0.5); // the quiet at the end: the last embers are long gone
  assert.equal(show.update(0.1), false);
  assert.ok(show.wakeIn() > 0 && show.wakeIn() < 1.5, `wake in ${show.wakeIn()}`);
  show.update(show.wakeIn() + 0.6); // the new show's first comets go up
  assert.ok(show.count > 0);
});

test('long steps after a pause keep the timing (the same show as small steps)', () => {
  const a = createShow({ stars: 40, capacity: 8000, seed: 3 });
  const b = createShow({ stars: 40, capacity: 8000, seed: 3 });
  a.update(3);
  run(b, 3, {}, 0.1);
  assert.equal(a.status().bursts, b.status().bursts);
});

// ---- Night time ----

function fakeLighting({ sunAt = (h) => (h >= 21.5 || h < 4 ? -15 : 10) } = {}) {
  const values = new Map([['lighting.mode', 'live'], ['lighting.hour', 13.5], ['lighting.timelapse', false]]);
  const listeners = new Map();
  const env = { sunElevationDeg: sunAt(13.5) };
  const handlers = {};
  const settings = {
    keys: () => [...values.keys()],
    get: (k) => values.get(k),
    set(k, v) {
      if (values.get(k) === v) return;
      values.set(k, v);
      if (k === 'lighting.hour') env.sunElevationDeg = sunAt(v);
      for (const fn of listeners.get(k) || []) fn(v);
    },
    onChange(k, fn) {
      if (!listeners.has(k)) listeners.set(k, new Set());
      listeners.get(k).add(fn);
    },
  };
  const events = { on: (n, fn) => (handlers[n] = fn), emit: (n) => handlers[n]?.() };
  return { ctx: { settings, env, events }, values, events };
}

const memory = new Map();
globalThis.localStorage ??= { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };

test('Night time sets 10 pm and gives the live clock back', () => {
  const { ctx, values } = fakeLighting();
  let changes = 0;
  const night = createNight(ctx, () => changes++);
  night.on();
  assert.equal(values.get('lighting.mode'), 'custom');
  assert.equal(values.get('lighting.hour'), NIGHT_HOURS[0]);
  assert.equal(night.active, true);
  assert.equal(night.previous, 'the live time');
  night.off();
  assert.equal(values.get('lighting.mode'), 'live');
  assert.equal(night.active, false);
  assert.equal(changes, 2);
});

test('Night time on a summer evening waits for a dark sky', () => {
  const { ctx, values } = fakeLighting({ sunAt: (h) => (h >= 23.5 ? -12 : h >= 22 ? -6 : 20) });
  const night = createNight(ctx);
  night.on();
  assert.equal(values.get('lighting.hour'), 23.75);
});

test('the user changing the time keeps their choice; a closed tab is put right next time', () => {
  const a = fakeLighting();
  a.values.set('lighting.mode', 'custom');
  a.values.set('lighting.hour', 9);
  const night = createNight(a.ctx);
  night.on();
  assert.equal(night.previous, '09:00');
  a.ctx.settings.set('lighting.hour', 20); // the user moves the slider
  assert.equal(night.active, false);
  night.off(); // nothing to give back
  assert.equal(a.values.get('lighting.hour'), 20);

  // the tab closed at night: the next start puts the old clock back
  const b = fakeLighting();
  createNight(b.ctx).on();
  const c = fakeLighting();
  c.values.set('lighting.mode', 'custom');
  c.values.set('lighting.hour', 22);
  createNight(c.ctx);
  c.events.emit('app:ready');
  assert.equal(c.values.get('lighting.mode'), 'live');
});
