import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold, matchItem, rank, segments, recencyBonus } from '../js/features/palette/fuzzy.js';
import { shortcutFor, isPaletteKey } from '../js/features/palette/keys.js';
import { sunHours } from '../js/features/palette/sun.js';

const item = (title, extra = {}) => ({ id: title, title, ...extra });
const ITEMS = [
  item('Buses', { sub: 'Live Transport' }),
  item('Show bus routes', { sub: 'Public Transport Network' }),
  item('Seagulls', { sub: 'Wildlife', hint: 'Flocks over the docks' }),
  item('Royal Liver Building', { keywords: 'three graces liver birds' }),
  item('Liverpool Cathedral'),
  item("St George's Hall", { keywords: 'concert hall' }),
  item('Weather'),
  item('Weather: rain'),
  item('Rain and snow', { sub: 'Weather' }),
  item('Trees'),
  item('Street lamps'),
  item('Save this view', { keywords: 'bookmark snapshot' }),
  item('Surprise me'),
  item('Café Nero'),
];
const top = (q, opts) => rank(ITEMS, q, opts).map((r) => r.item.title);

test('ranking: exact, then prefix and whole words, then word starts, then the rest', () => {
  assert.equal(top('weather')[0], 'Weather');
  assert.equal(top('weather')[1], 'Weather: rain');
  assert.equal(top('rain')[0], 'Rain and snow');
  assert.ok(top('rain').includes('Weather: rain'));
  assert.deepEqual(top('bu').slice(0, 2), ['Buses', 'Show bus routes']);
  assert.equal(top('liver')[0], 'Royal Liver Building', 'a complete word beats a longer one');
  assert.equal(top('liver')[1], 'Liverpool Cathedral');
  assert.equal(top('liverp')[0], 'Liverpool Cathedral');
});

test('ranking: several words in any order, and words side by side win', () => {
  assert.equal(top('liver building')[0], 'Royal Liver Building');
  assert.equal(top('building liver')[0], 'Royal Liver Building');
  assert.equal(top('rain weather')[0], 'Weather: rain');
  assert.deepEqual(top('liver zebra'), []);
});

test('ranking: initials', () => {
  assert.equal(top('rlb')[0], 'Royal Liver Building');
  assert.equal(top('lb')[0], 'Royal Liver Building');
  assert.equal(top('stv')[0], 'Save this view');
});

test('ranking: missing letters, without matching everything', () => {
  assert.equal(top('wthr')[0], 'Weather');
  assert.equal(top('cthdrl')[0], 'Liverpool Cathedral');
  assert.equal(top('seagl')[0], 'Seagulls');
  assert.deepEqual(top('xyz'), []);
  assert.deepEqual(top('qqq'), []);
});

test('ranking: keywords, sections and hints count, but less than titles', () => {
  assert.equal(top('bookmark')[0], 'Save this view');
  assert.deepEqual(top('docks'), ['Seagulls']);
  const t = top('tra');
  assert.ok(t.includes('Buses') && t.includes('Show bus routes'), 'found through "Transport"');
});

test('apostrophes, accents and case are ignored', () => {
  assert.equal(top('st georges')[0], "St George's Hall");
  assert.equal(top("ST GEORGE'S")[0], "St George's Hall");
  assert.equal(top('cafe')[0], 'Café Nero');
  assert.equal(fold('St George’s').text, 'st georges');
});

test('recently used items move up, but not past a clearly better match', () => {
  const now = Date.UTC(2026, 11, 15);
  const recent = new Map([['Weather: rain', now - 60e3]]);
  assert.equal(top('wea', { now, recent })[0], 'Weather: rain');
  assert.equal(top('wea', { now })[0], 'Weather');
  assert.equal(top('buses', { now, recent: new Map([['Show bus routes', now]]) })[0], 'Buses');
  assert.ok(recencyBonus(now, now) > recencyBonus(now - 864e5, now));
  assert.equal(recencyBonus(undefined, now), 0);
});

test('highlighting marks the characters of the original title', () => {
  const mark = (q, t) => segments(t, matchItem(q, item(t)).hit).map((s) => (s.hit ? `[${s.text}]` : s.text)).join('');
  assert.equal(mark('liver', 'Royal Liver Building'), 'Royal [Liver] Building');
  assert.equal(mark('rlb', 'Royal Liver Building'), '[R]oyal [L]iver [B]uilding');
  assert.equal(mark('georges', "St George's Hall"), "St [George]'[s] Hall");
  assert.equal(mark('cafe', 'Café Nero'), '[Café] Nero');
  assert.equal(mark('hall st', "St George's Hall"), "[St] George's [Hall]");
});

test('an empty query matches nothing', () => {
  assert.deepEqual(top(''), []);
  assert.deepEqual(top('   '), []);
});

// ---- shortcuts ----
const body = { tagName: 'BODY' };
const key = (code, k, extra = {}) => ({ code, key: k, target: body, ...extra });
const SHIFT_S = key('KeyS', 'S', { shiftKey: true });

test('shortcuts: names', () => {
  assert.equal(shortcutFor(SHIFT_S), 'Shift+S');
  assert.equal(shortcutFor(key('Slash', '/')), '/');
  assert.equal(shortcutFor(key('Slash', '?', { shiftKey: true })), '?');
  assert.equal(shortcutFor(key('KeyK', 'k', { ctrlKey: true })), null);
  assert.equal(shortcutFor(key('ArrowUp', 'ArrowUp')), null);
});

test('shortcuts keep out of the way', () => {
  assert.equal(shortcutFor({ ...SHIFT_S, target: { tagName: 'INPUT', type: 'text' } }), null);
  assert.equal(shortcutFor({ ...SHIFT_S, target: { tagName: 'TEXTAREA' } }), null);
  assert.equal(shortcutFor({ ...SHIFT_S, target: { tagName: 'INPUT', type: 'checkbox' } }), 'Shift+S');
  assert.equal(shortcutFor({ ...SHIFT_S, repeat: true }), null);
  assert.equal(shortcutFor({ ...SHIFT_S, defaultPrevented: true }), null);
  assert.equal(shortcutFor(SHIFT_S, { blocked: true }), null);
  assert.equal(shortcutFor(SHIFT_S, { sketching: true }), null);
  assert.equal(shortcutFor(SHIFT_S, { tool: true }), null);
  assert.equal(shortcutFor(key('Slash', '?'), { tool: true }), '?');
  // Shift+S is "backwards, fast" in fly mode; Shift+H isn't a fly key
  assert.equal(shortcutFor(SHIFT_S, { flying: true }), null);
  assert.equal(shortcutFor(key('KeyW', 'w'), { flying: true }), null);
  assert.equal(shortcutFor(key('KeyH', 'H', { shiftKey: true }), { flying: true }), 'Shift+H');
});

test('Ctrl+K and Cmd+K open the palette', () => {
  assert.ok(isPaletteKey(key('KeyK', 'k', { ctrlKey: true })));
  assert.ok(isPaletteKey(key('KeyK', 'k', { metaKey: true })));
  assert.ok(!isPaletteKey(key('KeyK', 'k')));
  assert.ok(!isPaletteKey(key('KeyK', 'K', { ctrlKey: true, shiftKey: true })));
});

test('sunrise and sunset in Liverpool', () => {
  const near = (a, h, m) => assert.ok(Math.abs(a - (h + m / 60)) < 0.12, `${a} vs ${h}:${m}`);
  const winter = sunHours(new Date(Date.UTC(2026, 11, 21)));
  near(winter.sunrise, 8, 26);
  near(winter.sunset, 15, 56);
  const summer = sunHours(new Date(Date.UTC(2026, 5, 21))); // British Summer Time
  near(summer.sunrise, 4, 43);
  near(summer.sunset, 21, 45);
});
