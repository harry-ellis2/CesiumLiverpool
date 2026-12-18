import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { makeFrame, encodeAbove, decodeAbove, createTerrain, decodeSurface, KIND } from '../js/core/terrain.js';

const data = (f) => new URL(`../data/${f}`, import.meta.url);
const meta = JSON.parse(readFileSync(data('surface.json'), 'utf8'));
const city = createTerrain(decodeSurface(meta, new Uint8Array(zlib.gunzipSync(readFileSync(data('surface.bin.gz'))))));

test('local frame round-trips to better than a millimetre across the model', () => {
  const f = makeFrame(meta.origin, meta.curvature);
  for (const [x, y] of [[0, 0], [9000, 8500], [-9400, -9000], [123.4, -5678.9]]) {
    const [bx, by] = f.toLocal(...f.toLonLat(x, y));
    assert.ok(Math.hypot(bx - x, by - y) < 1e-3, `${x},${y} came back as ${bx},${by}`);
  }
});

test('local frame distances match the geodesic scale at Liverpool', () => {
  const f = makeFrame(meta.origin, meta.curvature);
  const [, y] = f.toLocal(meta.origin.lon, meta.origin.lat + 0.01);
  const [x] = f.toLocal(meta.origin.lon + 0.01, meta.origin.lat);
  assert.ok(Math.abs(y - 1113.0) < 1, `0.01 degrees of latitude = ${y} m`);
  assert.ok(Math.abs(x - 665.2) < 1, `0.01 degrees of longitude = ${x} m`);
});

test('height bytes decode to within their step, and 255 means no data', () => {
  for (const h of [0, 0.3, 2.5, 17.1, 49.7]) assert.ok(Math.abs(decodeAbove(encodeAbove(h)) - h) <= 0.125 + 1e-9, `${h}`);
  for (const h of [50, 66, 101, 140]) assert.ok(Math.abs(decodeAbove(encodeAbove(h)) - h) <= 1, `${h}`);
  assert.equal(encodeAbove(-3), 0);
  assert.equal(encodeAbove(500), 254);
  assert.ok(Number.isNaN(decodeAbove(255)));
});

test('ground interpolates between cell centres; surface adds what stands there', () => {
  const t = createTerrain({
    meta: { origin: meta.origin, curvature: meta.curvature, x0: 0, y0: 0, ground: { nx: 2, ny: 2, cell: 10 }, above: { nx: 4, ny: 4, cell: 5 } },
    ground: Float32Array.from([10, 20, 10, 20]),
    above: Uint8Array.from({ length: 16 }, (_, i) => (i === 5 ? encodeAbove(12) : i === 15 ? 255 : 0)),
    kind: Uint8Array.from({ length: 16 }, (_, i) => (i === 5 ? KIND.BUILDING : 0)),
  });
  assert.equal(t.groundXY(10, 10), 15);
  assert.equal(t.groundXY(1, 1), 10); // clamped at the edge
  assert.equal(t.aboveXY(7, 7), 12);
  assert.equal(t.surfaceXY(7.5, 7.5), 12.5 + 12);
  assert.equal(t.kindXY(7, 7), KIND.BUILDING);
  assert.equal(t.kindXY(19, 19), KIND.NONE);
  assert.ok(Number.isNaN(t.surfaceXY(19, 19)));
  assert.ok(Number.isNaN(t.groundXY(-1, 5)));
});

test('the built model agrees with known places', () => {
  // Anglican Cathedral: tower 101 m. Everton Brow stands well above the Pier Head.
  assert.ok(Math.abs(city.above(-2.97335, 53.39745) - 101) < 4);
  assert.equal(city.kind(-2.97335, 53.39745), KIND.BUILDING);
  assert.equal(city.kind(-3.01, 53.4), KIND.WATER);
  assert.ok(city.odn(city.ground(-2.971, 53.418)) > 35);
  assert.ok(city.odn(city.ground(-2.9965, 53.4045)) < 10);
  assert.equal(city.contains(-2.5, 53.4), false);
});
