import test from 'node:test';
import assert from 'node:assert/strict';
import { ticks, num, regression, sequential, diverging } from '../js/core/charts.js';

test('ticks are round and stay inside the range', () => {
  assert.deepEqual(ticks(0, 100, 4), [0, 25, 50, 75, 100]);
  assert.deepEqual(ticks(0, 1, 5), [0, 0.2, 0.4, 0.6, 0.8, 1]);
  assert.deepEqual(ticks(-12, 13, 5), [-10, -5, 0, 5, 10]);
  assert.deepEqual(ticks(5, 5), [5]);
  for (const v of ticks(3.7, 91.2, 6)) assert.ok(v >= 3.7 && v <= 91.2);
});

test('numbers are compact', () => {
  assert.equal(num(1234), '1,234');
  assert.equal(num(12345), '12.3k');
  assert.equal(num(4500000), '4.5M');
  assert.equal(num(0.123), '0.12');
  assert.equal(num(NaN), '–');
});

test('regression recovers a known line and r', () => {
  const r = regression([0, 1, 2, 3].map((x) => ({ x, y: 3 * x - 2 })));
  assert.ok(Math.abs(r.slope - 3) < 1e-12 && Math.abs(r.intercept + 2) < 1e-12 && Math.abs(r.r - 1) < 1e-12);
  assert.equal(regression([{ x: 1, y: 1 }, { x: 1, y: 5 }]).r, 0);
});

test('ramps hit their ends and clamp', () => {
  assert.equal(sequential(0), '#0e3d7e');
  assert.equal(sequential(1), '#cce3fd');
  assert.equal(sequential(9), sequential(1));
  assert.equal(diverging(0.5), '#8f8d9c');
});
