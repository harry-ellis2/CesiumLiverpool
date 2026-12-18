// node --test tests/underground.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { joinWays, simplify, distances, depthProfile, nearest, lerpAt, metres, densify } from '../js/features/underground/geom.js';

const close = (a, b, eps) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b} (±${eps})`);

test('metres: a thousandth of a degree north is about 111 m', () => {
  close(metres([-2.99, 53.4], [-2.99, 53.401]), 111.2, 0.1);
  close(metres([-2.99, 53.4], [-2.989, 53.4]), 66.3, 0.1);
});

test('joinWays chains ways that meet end to end, in either direction', () => {
  const a = [[0, 0], [1, 0]];
  const b = [[2, 0], [1, 0]]; // reversed
  const c = [[2, 0], [3, 0]];
  const lines = joinWays([a, c, b]);
  assert.equal(lines.length, 1);
  const xs = lines[0].map((p) => p[0]);
  assert.ok(JSON.stringify(xs) === '[0,1,2,3]' || JSON.stringify(xs) === '[3,2,1,0]', JSON.stringify(xs));
});

test('joinWays leaves a three-way junction as separate lines', () => {
  const lines = joinWays([[[0, 0], [1, 0]], [[1, 0], [2, 0]], [[1, 0], [1, 1]]]);
  assert.equal(lines.length, 3);
  assert.equal(joinWays([[[0, 0]]]).length, 0); // a single point is not a line
});

test('simplify drops points on a straight line and keeps a real bend', () => {
  const straight = [[-2.99, 53.4], [-2.989, 53.4], [-2.988, 53.4], [-2.987, 53.4]];
  assert.deepEqual(simplify(straight, 1), [straight[0], straight[3]]);
  const bend = [[-2.99, 53.4], [-2.989, 53.4005], [-2.988, 53.4]]; // middle point 55 m off the chord
  assert.equal(simplify(bend, 2).length, 3);
  assert.equal(simplify(bend, 100).length, 2);
});

test('distances run along the line', () => {
  const d = distances([[-2.99, 53.4], [-2.99, 53.401], [-2.99, 53.403]]);
  close(d[0], 0, 0); close(d[1], 111.2, 0.1); close(d[2], 333.6, 0.1);
});

test('depthProfile: flat target stays flat away from portals', () => {
  const dist = [0, 100, 200, 300, 400];
  const d = depthProfile(dist, [20, 20, 20, 20, 20], { portals: [false, false] });
  for (const v of d) close(v, 20, 1e-9);
});

test('depthProfile: a portal brings the line up to the surface at the grade', () => {
  const dist = [0, 100, 200, 400, 800, 1000];
  const d = depthProfile(dist, dist.map(() => 30), { portals: [true, false], grade: 0.05, smooth: 0 });
  assert.deepEqual([...d], [0, 5, 10, 20, 30, 30]);
  const both = depthProfile(dist, dist.map(() => 30), { portals: [true, true], grade: 0.05, smooth: 0 });
  assert.deepEqual([...both], [0, 5, 10, 20, 10, 0]);
});

test('depthProfile: smoothing softens a step (deeper under the river)', () => {
  const dist = [0, 100, 200, 300, 400, 500, 600];
  const target = [20, 20, 20, 40, 40, 40, 40];
  const d = depthProfile(dist, target, { smooth: 150 });
  // monotonic rise, no overshoot, and the step is spread out
  for (let i = 1; i < d.length; i++) assert.ok(d[i] >= d[i - 1] - 1e-9);
  assert.ok(d[0] >= 20 && d[6] <= 40);
  assert.ok(d[2] > 20 && d[3] < 40);
  // triangle weights over ±150 m around 300 m: points at 200 (w 1/3), 300 (1), 400 (1/3)
  close(d[3], (20 / 3 + 40 + 40 / 3) / (5 / 3), 1e-9);
});

test('nearest finds the closest point on the closest line', () => {
  const lines = [
    [[-2.99, 53.4], [-2.98, 53.4]],
    [[-2.99, 53.41], [-2.98, 53.41]],
  ];
  const hit = nearest(lines, [-2.985, 53.4009]);
  assert.equal(hit.line, 0);
  assert.equal(hit.seg, 0);
  close(hit.t, 0.5, 1e-9);
  close(hit.dist, 100.08, 0.1);
  close(lerpAt([10, 30], hit), 20, 1e-9);
  assert.equal(nearest([], [0, 0]), null);
});

test('the built data: every tunnel and station has sources, facts and lines', () => {
  const data = JSON.parse(readFileSync(new URL('../data/underground.json', import.meta.url), 'utf8'));
  const ids = data.tunnels.map((t) => t.id);
  for (const want of ['queensway', 'kingsway', 'mersey-railway', 'loop', 'link', 'wapping', 'victoria', 'waterloo']) assert.ok(ids.includes(want), want);
  for (const t of data.tunnels) {
    assert.ok(['road', 'rail', 'freight'].includes(t.kind), t.id);
    assert.ok(t.facts.length && t.sources.length && t.sources.every((s) => /^https:\/\//.test(s.url)), t.id);
    assert.ok(t.depthNote && t.depth.land > 0, t.id);
    assert.ok(t.lines.length, t.id);
    for (const l of t.lines) {
      assert.ok(l.c.length >= 2 && l.p.length === 2);
      for (const [lon, lat] of l.c) assert.ok(lon > -3.07 && lon < -2.9 && lat > 53.37 && lat < 53.43, `${t.id} ${lon},${lat}`);
    }
  }
  // the lengths OpenStreetMap gives agree with the published ones
  const len = (id) => Math.max(...data.tunnels.find((t) => t.id === id).lines.map((l) => { const d = distances(l.c); return d[d.length - 1]; }));
  close(len('loop'), 3200, 150); // 2 miles (3.2 km)
  close(len('victoria'), 2474, 60); // 2.474 km
  close(len('waterloo'), 779, 30); // 779 m
  close(len('wapping'), 2030, 150); // 2,030 m with the short exit tunnel
  close(len('crown-street'), 266, 20); // 266 m
  close(len('kingsway'), 2400, 300); // 2.4 km, plus approach
  assert.equal(data.stations.length, 6);
  for (const s of data.stations) assert.ok(s.facts.length && s.sources.length && s.depthNote, s.name);
});

test('densify splits long steps evenly and keeps the original points', () => {
  const line = [[-2.99, 53.4], [-2.99, 53.401]]; // 111 m
  const d = densify(line, 25);
  assert.equal(d.length, 6); // 5 steps of 22 m
  assert.deepEqual(d[0], line[0]);
  assert.deepEqual(d[5], line[1]);
  const steps = distances(d);
  for (let i = 1; i < d.length; i++) close(steps[i] - steps[i - 1], 111.2 / 5, 0.05);
  assert.equal(densify([[0, 0], [0, 0]], 25).length, 2);
});
