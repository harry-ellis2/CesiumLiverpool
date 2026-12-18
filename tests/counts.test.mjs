// node --test tests/counts.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VEHICLES, ALL, groupRows, compactRow, isCounted, rowFor, flow, series, methodSummary, change } from '../js/features/counts/model.js';

const row = (id, year, all, extra = {}) => ({
  count_point_id: id, year, local_authority_id: 161, road_name: 'A59', road_category: 'PA', road_type: 'Major',
  start_junction_road_name: 'A5054', end_junction_road_name: 'A5089', latitude: '53.42762200', longitude: '-2.97969667', link_length_km: '0.6',
  estimation_method_detailed: 'Manual count', pedal_cycles: 10, two_wheeled_motor_vehicles: 20, cars_and_taxis: all - 100, buses_and_coaches: 30,
  lgvs: 40, all_hgvs: 30, all_motor_vehicles: all, ...extra,
});

test('rows are grouped by point and sorted by year, with the newest road details', () => {
  const rows = [row(1, 2002, 1200), row(1, 2000, 1000, { estimation_method_detailed: 'Estimated using AADF from previous year on this link' }), row(2, 2001, 500, { road_name: 'B5180', road_type: 'Minor' })];
  rows[0].road_name = 'A59 renamed';
  const { methods, points } = groupRows(rows, { 161: 'Liverpool' });
  assert.equal(points.length, 2);
  const p = points.find((q) => q.id === 1);
  assert.deepEqual(p.rows.map((r) => r[0]), [2000, 2002]);
  assert.equal(p.road, 'A59 renamed');
  assert.equal(p.la, 'Liverpool');
  assert.equal(p.major, true);
  assert.equal(points.find((q) => q.id === 2).major, false);
  assert.equal(p.lon, -2.979697);
  assert.equal(methods.length, 2);
  assert.equal(flow(p, 2000), 1000);
  assert.equal(flow(p, 'latest'), 1200);
  assert.ok(Number.isNaN(flow(p, 2001)));
  assert.equal(rowFor(p, 1999), null);
  assert.deepEqual(methodSummary(p, methods), { counted: 1, estimated: 1 });
  const ch = change(p);
  assert.equal(ch.from, 2000);
  assert.equal(ch.to, 2002);
  assert.ok(Math.abs(ch.ratio - 0.2) < 1e-12);
});

test('a compact row keeps the vehicle order and nulls', () => {
  const methods = [];
  const r = compactRow(row(1, 2010, 500, { pedal_cycles: null }), methods);
  assert.equal(r[0], 2010);
  assert.equal(methods[r[1]], 'Manual count');
  assert.equal(r.length, 2 + VEHICLES.length);
  assert.equal(r[2 + ALL], 500);
  assert.equal(r[2 + VEHICLES.findIndex((v) => v.key === 'pedal_cycles')], null);
});

test('counted or estimated', () => {
  assert.equal(isCounted('Manual count'), true);
  assert.equal(isCounted('Automatic counter'), true);
  assert.equal(isCounted('Counted'), true);
  assert.equal(isCounted('Estimated using AADF from previous year on this link'), false);
  assert.equal(isCounted('Estimated'), false);
  assert.equal(isCounted(''), false);
});

test('series: one per vehicle type without the total, skipping gaps', () => {
  const { points } = groupRows([row(1, 2000, 1000, { pedal_cycles: null }), row(1, 2001, 1100)]);
  const s = series(points[0]);
  assert.equal(s.length, VEHICLES.length - 1);
  assert.ok(!s.some((q) => q.name === 'All motor vehicles'));
  assert.deepEqual(s.find((q) => q.name === 'Pedal cycles').values, [[2001, 10]]);
  assert.deepEqual(s.find((q) => q.name === 'Cars and taxis').values, [[2000, 900], [2001, 1000]]);
  assert.equal(series(points[0], { withTotal: true }).length, VEHICLES.length);
});

test('the baked file: Liverpool and Wirral only, sane figures', () => {
  const d = JSON.parse(readFileSync(new URL('../data/counts.json', import.meta.url), 'utf8'));
  assert.deepEqual(d.vehicles, VEHICLES.map((v) => v.key));
  assert.ok(d.points.length > 400);
  assert.deepEqual([...new Set(d.points.map((p) => p.la))].sort(), ['Liverpool', 'Wirral']);
  for (const p of d.points) {
    assert.ok(p.lon > -3.25 && p.lon < -2.75 && p.lat > 53.28 && p.lat < 53.52, `point ${p.id} is outside Merseyside`);
    for (const r of p.rows) assert.ok(r[2 + ALL] == null || (r[2 + ALL] >= 0 && r[2 + ALL] < 200000));
  }
  // Count point 6586 (A59, Liverpool) from the API on 2026-12-17: 28,938 motor vehicles a day in 2000.
  assert.equal(flow(d.points.find((p) => p.id === 6586), 2000), 28938);
});
