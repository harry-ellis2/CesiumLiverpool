import { test } from 'node:test';
import assert from 'node:assert/strict';

// The settings store reads these when it loads.
const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k) };
};
globalThis.localStorage = memory();
globalThis.location = { search: '' };

const { settings } = await import('../js/core/settings.js');
const S = await import('../js/features/snapshots/state.js');
const T = await import('../js/features/snapshots/store.js');

const presets = { low: false, medium: true, high: true };
settings.define('tiles.ne', true);
settings.define('tiles.se', false);
settings.define('tiles.sse', 16, { presets: { low: 32, medium: 16, high: 8 } });
settings.define('tiles.skipLod', false, { presets });
settings.define('perf.hud', false);
settings.define('lighting.mode', 'live');
settings.define('lighting.hour', 13);
settings.define('lighting.day', 0);
settings.define('lighting.timelapse', false);
settings.define('lighting.hdr', false, { presets });
settings.define('weather.mode', 'live');
settings.define('weather.clouds', true);
settings.define('water.quality', 'off', { off: 'off', presets: { low: 'simple', medium: 'animated', high: 'animated' } });
settings.define('water.tide', 0);
settings.define('flood.enabled', false);
settings.define('flood.level', 6.1);
settings.define('flood.scenario', 'extreme');
settings.define('flood.animate', false, { presets });
settings.define('trees.enabled', false);
settings.define('trees.hideScanned', true);
settings.define('transit.rail', false);
settings.define('transit.bus', false);
settings.define('transit.labels', true);
settings.define('transit.busRoute', 'all');

const sec = (title, ...keys) => ({ title, toggles: keys.map((key) => ({ key, label: key.split('.')[1] })) });
const sections = [
  sec('3D City', 'tiles.ne', 'tiles.se'),
  sec('Time', 'lighting.timelapse', 'lighting.hdr'),
  sec('Weather', 'weather.clouds'),
  sec('Flood', 'flood.enabled', 'flood.animate'),
  sec('Trees', 'trees.enabled', 'trees.hideScanned'),
  sec('Transit', 'transit.rail', 'transit.bus', 'transit.labels'),
  sec('Performance', 'perf.hud', 'tiles.skipLod'),
];
const START = Object.fromEntries(settings.keys().map((k) => [k, settings.get(k)]));
const reset = () => Object.entries(START).forEach(([k, v]) => settings.set(k, v));
const values = () => Object.fromEntries(settings.keys().map((k) => [k, settings.get(k)]));
const camera = { lon: -2.99594, lat: 53.40583, height: 219, heading: 75.25, pitch: -15, roll: 0 };

test('quality settings are told apart without changing anything', () => {
  reset();
  const keys = S.presetKeys(settings);
  for (const k of ['tiles.sse', 'lighting.hdr', 'flood.animate', 'quality.preset']) assert.ok(keys.has(k), k);
  for (const k of ['flood.enabled', 'trees.hideScanned', 'tiles.ne']) assert.ok(!keys.has(k), k);
  assert.deepEqual(values(), START);
});

test('feature switches: layers and main switches, not options or quality', () => {
  reset();
  assert.deepEqual(S.featureSwitches(settings, sections).map((s) => s.key), ['flood.enabled', 'trees.enabled', 'transit.rail', 'transit.bus', 'water.quality']);
});

test('saving and opening a view brings the features back', () => {
  reset();
  settings.set('flood.enabled', true);
  settings.set('flood.level', 7.5);
  settings.set('transit.rail', true);
  settings.set('tiles.se', true);
  settings.set('water.quality', 'animated');
  settings.set('water.tide', 1.5);
  const features = JSON.parse(JSON.stringify(S.captureFeatures(settings, sections)));
  assert.equal(features['flood.level'], 7.5);
  assert.equal(features['trees.hideScanned'], undefined, 'options of features that are off are not saved');
  assert.equal(features['flood.animate'], undefined, 'nor is quality');
  assert.equal(features['lighting.mode'], undefined);
  const saved = values();

  reset();
  settings.set('trees.enabled', true);
  settings.set('transit.bus', true);
  settings.set('perf.hud', true);
  S.applyFeatures(settings, sections, features);
  assert.deepEqual(values(), { ...saved, 'perf.hud': true });
});

test('opening keeps the water quality someone is already using', () => {
  reset();
  settings.set('water.quality', 'simple');
  S.applyFeatures(settings, sections, { 'water.quality': 'animated' });
  assert.equal(settings.get('water.quality'), 'simple');
  S.applyFeatures(settings, sections, {});
  assert.equal(settings.get('water.quality'), 'off');
});

test('unknown, wrongly typed and off-limits keys are ignored', () => {
  reset();
  S.applyFeatures(settings, sections, { 'nope.enabled': true, 'flood.level': 'high', 'flood.enabled': 'yes', 'perf.hud': true, 'tiles.sse': 1, 'quality.preset': 'ultra' });
  assert.deepEqual(values(), START);
});

test('time and weather', () => {
  reset();
  assert.deepEqual(S.captureEnv(settings), { 'lighting.mode': 'live', 'weather.mode': 'live' });
  settings.set('lighting.mode', 'custom');
  settings.set('lighting.hour', 20.5);
  settings.set('weather.mode', 'storm');
  const env = S.captureEnv(settings);
  assert.deepEqual(env, { 'lighting.mode': 'custom', 'lighting.hour': 20.5, 'lighting.day': 0, 'weather.mode': 'storm' });
  reset();
  settings.set('lighting.timelapse', true);
  S.applyEnv(settings, env);
  assert.deepEqual(S.captureEnv(settings), env);
  assert.equal(settings.get('lighting.timelapse'), false);
});

test('clean slate turns everything off, says what, and can be undone', () => {
  reset();
  settings.set('flood.enabled', true);
  settings.set('transit.bus', true);
  settings.set('water.quality', 'simple');
  settings.set('lighting.timelapse', true);
  const before = values();
  const was = S.turnAllOff(settings, sections);
  assert.deepEqual(was.map((w) => w.key).sort(), ['flood.enabled', 'lighting.timelapse', 'transit.bus', 'water.quality']);
  assert.deepEqual(values(), START);
  for (const w of was) settings.set(w.key, w.value);
  assert.deepEqual(values(), before);
  reset();
  assert.deepEqual(S.turnAllOff(settings, sections), []);
});

test('a link carries the view through the ?set= and #cam= formats', () => {
  const view = {
    camera,
    features: { 'tiles.ne': true, 'tiles.se': false, 'flood.enabled': true, 'flood.level': 7.5, 'transit.busRoute': '86 & 86A', 'x.year': '2021', 'x.list': 'a,b' },
    env: { 'lighting.mode': 'live', 'weather.mode': 'rain' },
  };
  const url = new URL(S.shareLink('http://example.test/viewer/', view));
  assert.equal(url.hash, '#cam=-2.99594,53.40583,219,75.3,-15');
  // read it back exactly as js/core/settings.js does
  const got = {};
  for (const pair of url.searchParams.get('set').split(',')) {
    const i = pair.indexOf(':');
    const raw = pair.slice(i + 1).trim();
    got[pair.slice(0, i)] = raw === 'true' ? true : raw === 'false' ? false : raw !== '' && !Number.isNaN(Number(raw)) ? Number(raw) : raw;
  }
  assert.deepEqual(got, { 'flood.enabled': true, 'flood.level': 7.5, 'transit.busRoute': '86 & 86A', 'lighting.mode': 'live', 'weather.mode': 'rain' });
  assert.equal(S.shareLink('http://h/', { camera, features: null, env: null }), 'http://h/#cam=-2.99594,53.40583,219,75.3,-15');
  assert.ok(S.shareLink('http://h/', { camera, features: { 'tiles.ne': false }, env: null }).includes('tiles.ne:false'));
});

// ---- the list ----
const THUMB = `data:image/jpeg;base64,${'A'.repeat(4000)}`;
const view = (id, extra = {}) => ({ id, name: id, created: 1000, camera: { ...camera }, features: { 'flood.enabled': true }, env: { 'weather.mode': 'rain' }, thumb: THUMB, ...extra });

test('views survive storing, and exporting then importing', () => {
  const store = memory();
  const list = [view('a'), view('b', { features: null, env: null, thumb: null })];
  assert.deepEqual(T.save(store, list), { ok: true, dropped: 0 });
  assert.deepEqual(T.load(store), list);
  assert.deepEqual(T.fromFile(T.toFile(list)), { views: list, skipped: 0 });
  const again = T.fromFile(T.toFile(list), new Set(['a'])).views;
  assert.notEqual(again[0].id, 'a', 'a clash gets a new id');
  assert.equal(again[1].id, 'b');
});

test('imports are checked', () => {
  assert.throws(() => T.fromFile('{'), /valid JSON/);
  assert.throws(() => T.fromFile('{}'), /no saved views/);
  assert.throws(() => T.fromFile('{"version":2,"views":[]}'), /newer version/);
  assert.throws(() => T.fromFile('[{"name":"x"}]'), /could be read/);
  const { views, skipped } = T.fromFile(
    JSON.stringify([
      { camera, name: '  Pier\n Head ', extra: 1, thumb: 'javascript:alert(1)', features: { 'a.b': true, '__proto__.x': 1, bad: 1, 'a.c': { x: 1 }, 'a.d': null } },
      { camera: { ...camera, lat: 95 } },
      { camera: { ...camera, height: null } },
      null,
    ]),
  );
  assert.equal(skipped, 3);
  assert.deepEqual({ ...views[0], id: 0, created: 0 }, { id: 0, name: 'Pier Head', created: 0, camera, features: { 'a.b': true }, env: null, thumb: null });
});

test('damaged storage gives an empty list', () => {
  const store = memory();
  store.setItem(T.STORE_KEY, '{oops');
  assert.deepEqual(T.load(store), []);
  store.setItem(T.STORE_KEY, '{"a":1}');
  assert.deepEqual(T.load(store), []);
});

test('when storage is full, pictures go before views: the new one first, then the oldest', () => {
  const small = (limit) => {
    const m = memory();
    return { ...m, setItem: (k, v) => (v.length > limit ? assert.fail('QuotaExceededError') : m.setItem(k, v)) };
  };
  const list = [view('old', { created: 1 }), view('mid', { created: 2 }), view('new', { created: 3 })];
  assert.deepEqual(T.save(small(9500), list, 'new'), { ok: true, dropped: 1 });
  assert.deepEqual(list.map((v) => !!v.thumb), [true, true, false]);
  const store = small(5500);
  assert.deepEqual(T.save(store, list, 'new'), { ok: true, dropped: 1 });
  assert.deepEqual(list.map((v) => !!v.thumb), [false, true, false]);
  assert.equal(T.load(store).length, 3);
  assert.deepEqual(T.save(small(10), list), { ok: false, dropped: 1 });
});

test('order, names and nearby landmarks', () => {
  const list = ['a', 'b', 'c'].map((id) => ({ id, name: id }));
  const ids = () => list.map((v) => v.id).join('');
  T.move(list, 'a', 1);
  assert.equal(ids(), 'bac');
  T.move(list, 'b', -1);
  assert.equal(ids(), 'bac');
  T.move(list, 'b', 9);
  assert.equal(ids(), 'acb');
  T.move(list, 'zzz', 1);
  assert.equal(ids(), 'acb');
  assert.equal(T.freeName('a', list), 'a 2');
  assert.equal(T.freeName('d', list), 'd');
  const places = [{ name: 'Royal Liver Building', short: 'Liver Building', lon: -2.99594, lat: 53.40583 }, { name: 'Tower', lon: -2.98, lat: 53.41 }];
  assert.equal(T.nearestPlace(places, -2.9955, 53.4055), 'Liver Building');
  assert.equal(T.nearestPlace(places, -2.9, 53.3), null);
});
