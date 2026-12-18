// node --test tests/history.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { standsIn, standing, yearsLabel, yearFor, parts, toEastNorth, placed, topOf, footprint, validate } from '../js/features/history/model.js';

const data = JSON.parse(readFileSync(new URL('../data/history.json', import.meta.url), 'utf8'));
const byId = Object.fromEntries(data.landmarks.map((l) => [l.id, l]));
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('the data file passes its own checks', () => {
  assert.deepEqual(validate(data), []);
  assert.ok(data.landmarks.length >= 8);
});

test('validate catches missing sources and bad years', () => {
  const bad = { landmarks: [{ ...byId.castle, id: 'x', sources: [] }, { ...byId.castle, id: 'y', from: 1800, to: 1700 }] };
  const problems = validate(bad);
  assert.ok(problems.some((p) => p.startsWith('x: needs sources')));
  assert.ok(problems.some((p) => p.startsWith('y: bad years')));
});

test('a landmark stands from its first year until the year it went', () => {
  const dock = byId['old-dock']; // 1715 to 1826
  assert.equal(standsIn(dock, 1714), false);
  assert.equal(standsIn(dock, 1715), true);
  assert.equal(standsIn(dock, 1825), true);
  assert.equal(standsIn(dock, 1826), false);
  assert.equal(yearsLabel(dock), '1715–1826');
});

test('what stood in a given year', () => {
  const ids = (y) => standing(data.landmarks, y).map((l) => l.id);
  // 1720: the castle (ruins removed in 1726), St Peter's (1700) and the Old Dock (1715), oldest first
  assert.deepEqual(ids(1720), ['castle', 'st-peters', 'old-dock']);
  // the castle site: castle until 1726, then St George's Church from 1734
  assert.ok(ids(1725).includes('castle') && !ids(1725).includes('st-georges'));
  assert.ok(!ids(1730).includes('castle') && !ids(1730).includes('st-georges'));
  assert.ok(ids(1734).includes('st-georges'));
  // the Old Dock site: dock, then the Custom House
  assert.ok(ids(1825).includes('old-dock') && !ids(1825).includes('custom-house'));
  assert.ok(ids(1830).includes('custom-house') && !ids(1830).includes('old-dock'));
  // none of these lost landmarks stands today
  assert.deepEqual(ids(2026), []);
  // oldest first
  const list = standing(data.landmarks, 1900);
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].from <= list[i].from);
});

test('choosing a landmark picks a year when it stood', () => {
  const dock = byId['old-dock'];
  assert.equal(yearFor(dock, 1800), 1800); // already standing
  assert.equal(yearFor(dock, 1950), 1725); // ten years after it opened
  assert.equal(yearFor({ from: 2000, to: 2004 }, 1900), 2002); // short-lived: the middle
  for (const l of data.landmarks) assert.ok(standsIn(l, yearFor(l, 1200)));
});

test('compass bearings turn the local frame the right way', () => {
  const [e1, n1] = toEastNorth(10, 0, 0); // long side due north
  close(e1, 0); close(n1, 10);
  const [e2, n2] = toEastNorth(10, 0, 90); // due east
  close(e2, 10); close(n2, 0);
  const [e3, n3] = toEastNorth(0, 5, 90); // across, to the right of east = south
  close(e3, 0); close(n3, -5);
  const [e4, n4] = toEastNorth(0, 5, 0); // right of north = east
  close(e4, 5); close(n4, 0);
});

test('shapes keep their sourced sizes', () => {
  const market = parts(byId['st-johns-market'].shape);
  assert.equal(market.length, 1);
  assert.equal(market[0].w, 167);
  assert.equal(market[0].d, 41);
  // St Peter's tower: 33 m
  assert.equal(topOf(byId['st-peters'].shape), 33);
  // the Old Dock's area: 1.4 ha (3.5 acres)
  close(footprint(byId['old-dock'].shape) / 1e4, 1.4, 0.05);
  // George's Dock: slightly over 1.2 ha (3 acres)
  const g = footprint(byId['georges-dock'].shape) / 1e4;
  assert.ok(g > 1.2 && g < 1.3, String(g));
  // Central High Level's shed: 20 m (65 ft)
  assert.equal(topOf(byId['central-high-level'].shape), 20);
  // docks are water, buildings are not
  assert.ok(parts(byId['old-dock'].shape).every((p) => p.water));
  assert.ok(parts(byId['custom-house'].shape).every((p) => !p.water));
});

test('compound shapes fit inside their stated footprint', () => {
  for (const id of ['castle', 'st-georges', 'custom-house', 'central-high-level', 'st-peters']) {
    const s = byId[id].shape;
    for (const p of parts(s)) {
      const hw = p.type === 'cyl' ? p.r : p.w / 2, hd = p.type === 'cyl' ? p.r : p.d / 2;
      const slack = p.type === 'cyl' ? p.r : 1e-9; // corner towers stand out from the walls
      assert.ok(Math.abs(p.x) + hw <= s.w / 2 + slack, `${id} too long`);
      assert.ok(Math.abs(p.y) + hd <= s.d / 2 + slack, `${id} too wide`);
    }
  }
  // the castle: four walls and four round towers
  const castle = parts(byId.castle.shape);
  assert.equal(castle.filter((p) => p.type === 'box').length, 4);
  assert.equal(castle.filter((p) => p.type === 'cyl').length, 4);
});

test('placing a shape applies the bearing and the offset', () => {
  const p = placed({ kind: 'church', w: 30, d: 10, h: 10, tower: { size: 10, h: 30 }, rot: 90, offset: [0, -14] });
  const tower = p.find((x) => x.h === 30);
  // tower at the start of the long side: 10 m west of the centre when the long side points east
  close(tower.east, -10); close(tower.north, -14);
  assert.equal(tower.heading, 90);
});
