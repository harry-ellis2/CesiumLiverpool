// Camera paths, tour flights, the tour file and the WebM writer.
// Run: node --test tests/tours.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { EASES, clock, compile, direction, distance, drift, ease, exportPath, hourAt, importPath, localFrame, nearestAngles, normalisePath, planFlight, poseLookingAt, readingSeconds, suggestDuration, wrap180, wrap360 } from '../js/features/tours/path.js';
import { checkTours, poseClearance, stopPose, stopText } from '../js/features/tours/stops.js';
import { concat, createWebm, uint, vint } from '../js/features/tours/webm.js';
import { createTerrain, decodeSurface } from '../js/core/terrain.js';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} ${a} should be within ${eps} of ${b}`);
const file = (p) => readFileSync(new URL(`../${p}`, import.meta.url));
const frame = localFrame(-2.99, 53.405);
const key = (x, y, height, heading, pitch = -20, extra = {}) => {
  const [lon, lat] = frame.from(x, y);
  return { lon, lat, height, heading, pitch, roll: 0, duration: 4, ease: 'steady', ...extra };
};

test('angles wrap', () => {
  assert.equal(wrap180(190), -170);
  assert.equal(wrap180(-190), 170);
  assert.equal(wrap360(-10), 350);
});

test('distance: one minute of latitude is a nautical mile', () => {
  near(distance({ lon: -3, lat: 53.4, height: 0 }, { lon: -3, lat: 53.4 + 1 / 60, height: 0 }), 1852, 10);
  near(distance({ lon: -3, lat: 53.4, height: 10 }, { lon: -3, lat: 53.4, height: 60 }), 50, 1e-6);
});

test('every easing runs from 0 to 1 and never backwards', () => {
  for (const name of Object.keys(EASES)) {
    assert.equal(ease(name, 0), 0, name);
    near(ease(name, 1), 1, 1e-12, name);
    let last = 0;
    for (let t = 0; t <= 1.0001; t += 0.01) {
      const v = ease(name, Math.min(1, t));
      assert.ok(v >= last - 1e-12, `${name} at ${t}`);
      last = v;
    }
  }
  near(ease('inout', 0.5), 0.5, 1e-12);
});

test('a path goes through its keyframes at the right times', () => {
  const keys = [key(0, 0, 100, 10), key(200, 50, 150, 40, -30, { duration: 7 }), key(300, 400, 120, 90)];
  const t = compile({ keyframes: keys });
  assert.equal(t.duration, 11);
  assert.equal(t.legs, 2);
  [0, 4, 11].forEach((time, i) => {
    const p = t.at(time);
    near(distance(p, keys[i]), 0, 0.01, `keyframe ${i + 1}`);
    near(wrap180(p.heading - keys[i].heading), 0, 1e-6);
    near(p.pitch, keys[i].pitch, 1e-6);
  });
  // Clamped outside its length
  near(distance(t.at(99), keys[2]), 0, 0.01);
  near(distance(t.at(-5), keys[0]), 0, 0.01);
});

test('the camera does not jerk at a keyframe between steady legs', () => {
  const t = compile({ keyframes: [key(0, 0, 100, 0), key(200, 0, 130, 30, -20, { duration: 8 }), key(300, 300, 180, 80)] });
  const e = 1e-3;
  const before = distance(t.at(4 - e), t.at(4)) / e;
  const after = distance(t.at(4), t.at(4 + e)) / e;
  assert.ok(before > 1, 'still moving as it passes');
  near(before / after, 1, 0.02, 'speed before / after');
});

test('no overshoot: height, pitch and heading stay between their keyframes', () => {
  const keys = [key(0, 0, 100, 0, -10), key(100, 0, 100, 0, -10), key(200, 0, 300, 90, -60, { duration: 1 }), key(300, 0, 300, 90, -60)];
  const t = compile({ keyframes: keys });
  for (let time = 0; time <= t.duration; time += 0.02) {
    const p = t.at(time);
    assert.ok(p.height >= 99.999 && p.height <= 300.001, `height ${p.height} at ${time}`);
    assert.ok(p.pitch <= -9.999 && p.pitch >= -60.001, `pitch ${p.pitch} at ${time}`);
    assert.ok(p.heading >= -0.001 && p.heading <= 90.001, `heading ${p.heading} at ${time}`);
  }
});

test('headings take the short way through north', () => {
  const t = compile({ keyframes: [key(0, 0, 100, 350), key(50, 0, 100, 10)] });
  for (let time = 0; time <= 4; time += 0.1) assert.ok(Math.abs(wrap180(t.at(time).heading)) <= 10.001);
  assert.equal(nearestAngles({ heading: 350, pitch: 0, roll: 0 }, { heading: 10, pitch: 0, roll: 0 }).heading, 370);
});

test('tipping past straight down does not spin the camera', () => {
  // Tilting on through nadir flips the angles Cesium reports: 0/-88/0 becomes
  // 180/-88/180, though the camera has only turned by 4 degrees.
  const t = compile({ keyframes: [key(0, 0, 300, 0, -88), key(0, 10, 300, 180, -88, { roll: 180 })] });
  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
  const turn = (a, b) => (Math.acos(Math.min(1, dot(direction(a.heading, a.pitch), direction(b.heading, b.pitch)))) * 180) / Math.PI;
  let travelled = 0;
  let prev = t.at(0);
  for (let time = 0.05; time <= 4.0001; time += 0.05) {
    const p = t.at(time);
    near(wrap180(p.heading), 0, 1e-6, 'heading holds');
    near(wrap180(p.roll), 0, 1e-6, 'roll holds');
    travelled += turn(prev, p);
    prev = p;
  }
  near(travelled, 4, 0.01, 'total turn in degrees');
});

test('a loop joins up', () => {
  const keys = [key(0, 0, 100, 0), key(100, 0, 120, 90), key(100, 100, 100, 180), key(0, 100, 120, 270)];
  const t = compile({ keyframes: keys, loop: true, loopDuration: 6 });
  assert.equal(t.duration, 4 * 3 + 6);
  assert.equal(t.legs, 4);
  near(distance(t.at(t.duration - 1e-6), keys[0]), 0, 0.01);
  near(distance(t.at(t.duration + 4), keys[1]), 0, 0.01, 'wraps');
  const e = 1e-3;
  near(distance(t.at(t.duration - e), t.at(0)) / distance(t.at(0), t.at(e)), 1, 0.02, 'speed across the join');
});

test('a single keyframe is a still, and silly durations are raised', () => {
  const one = compile({ keyframes: [key(0, 0, 100, 45)] });
  assert.equal(one.duration, 0);
  assert.equal(one.at(3).heading, 45);
  assert.ok(compile({ keyframes: [key(0, 0, 1, 0, 0, { duration: 0 }), key(9, 0, 1, 0)] }).duration > 0);
});

test('the hour of day runs forwards, over midnight if need be', () => {
  assert.equal(hourAt({ hours: null }, 1, 2), null);
  assert.equal(hourAt({ hours: { from: 6, to: 18 } }, 5, 10), 12);
  assert.equal(hourAt({ hours: { from: 22, to: 2 } }, 5, 10), 0);
});

test('suggested leg lengths grow with distance and turn', () => {
  const a = key(0, 0, 100, 0);
  const s = [key(10, 0, 100, 0), key(400, 0, 100, 0), key(4000, 0, 100, 0)].map((b) => suggestDuration(a, b));
  assert.ok(s[0] >= 2 && s[0] < s[1] && s[1] < s[2] && s[2] <= 20, s.join());
  near(suggestDuration(a, key(0, 0, 100, 180)), 12, 1e-9, 'half a turn at 15 degrees a second');
});

test('poseLookingAt puts the target on the line of sight', () => {
  const target = { lon: -2.9958, lat: 53.4058, height: 100 };
  const p = poseLookingAt(target, { heading: 75, pitch: -8, range: 320 });
  near(distance(p, target), 320, 0.5);
  const f = localFrame(p.lon, p.lat);
  const [x, y] = f.to(target.lon, target.lat);
  const d = direction(p.heading, p.pitch);
  [x, y, target.height - p.height].forEach((v, i) => near(v / 320, d[i], 0.003));
});

test('drift swings round the target at a constant distance, starting gently', () => {
  const target = { lon: -2.99, lat: 53.4, height: 60 };
  const view = { heading: 350, pitch: -20, range: 200 };
  near(distance(drift(target, view, 0), stopPose({ target, view })), 0, 1e-6);
  const p = drift(target, view, 21.5, 0.5);
  near(wrap180(p.heading - 0), 0, 1e-9, '20 s at half a degree a second');
  near(distance(p, target), 200, 0.5);
  assert.ok(distance(drift(target, view, 0), drift(target, view, 0.1)) < 0.02);
});

test('a flight clears a tower in its way', () => {
  const a = key(-400, 0, 80, 90), b = key(400, 0, 80, 90);
  const tower = (lon, lat) => {
    const [x, y] = frame.to(lon, lat);
    return Math.abs(x - 60) < 30 && Math.abs(y) < 30 ? 200 : 50;
  };
  const f = planFlight(a, b, { surface: tower, clearance: 25 });
  near(distance(f.at(0), a), 0, 0.01);
  near(distance(f.at(1), b), 0, 0.01);
  let top = 0;
  for (let t = 0; t <= 1; t += 0.002) {
    const p = f.at(t);
    const [x] = frame.to(p.lon, p.lat);
    if (Math.abs(x - 60) < 30) assert.ok(p.height > 220, `${p.height} over the tower`);
    top = Math.max(top, p.height);
  }
  assert.ok(top < 300, `climbs no more than it has to: ${top}`);
  assert.equal(planFlight(a, b, { surface: () => NaN }).rise > 0, true, 'a long hop still arcs');
});

test('captions stay up long enough, within reason', () => {
  assert.equal(readingSeconds(''), 7);
  near(readingSeconds('word '.repeat(28)), 13, 1e-9);
  assert.equal(readingSeconds('word '.repeat(500)), 30);
  assert.equal(clock(65), '1:05');
});

test('paths survive a round trip through a file', () => {
  const path = { name: 'Pier Head', keyframes: [key(0, 0, 100, 10), key(50, 60, 90, 300, -5, { ease: 'inout', duration: 2.5 })], loop: true, loopDuration: 3, hours: { from: 17, to: 22 } };
  assert.deepEqual(importPath(exportPath(path)), normalisePath(path));
});

test('bad path files get a readable message', () => {
  assert.throws(() => importPath('{'), /not JSON/);
  assert.throws(() => importPath('{"type":"FeatureCollection"}'), /no keyframes/);
  assert.throws(() => importPath('{"format":"other","keyframes":[]}'), /not a camera path/);
  assert.throws(() => importPath('{"keyframes":[{"lon":-3,"lat":153,"height":1}]}'), /Keyframe 1: lat/);
  assert.throws(() => importPath('{"keyframes":[{"lon":-3,"lat":53}]}'), /Keyframe 1: height/);
  assert.equal(importPath('{"keyframes":[{"lon":-3,"lat":53,"height":9,"ease":"toString"}]}').keyframes[0].ease, 'steady');
});

// ---- the tours themselves ----
const tours = JSON.parse(file('data/tours.json'));
const terrain = createTerrain(decodeSurface(JSON.parse(file('data/surface.json')), new Uint8Array(gunzipSync(file('data/surface.bin.gz')))));

test('tours.json is complete and well formed', () => {
  assert.deepEqual(checkTours(tours), []);
  assert.ok(tours.tours.length >= 5 && tours.tours.length <= 7);
});

test('checkTours notices what is wrong', () => {
  const bad = structuredClone(tours);
  bad.tours[0].stops[0].sources = [];
  bad.tours[1].id = bad.tours[0].id;
  bad.tours[2].stops.length = 3;
  assert.equal(checkTours(bad).length, 3);
});

test('no stop has the camera in a building, a tree or the ground, even after drifting', () => {
  for (const t of tours.tours) {
    for (const s of t.stops) {
      for (const seconds of [0, readingSeconds(stopText(s)) * 2]) {
        const { above } = poseClearance(terrain, drift(s.target, s.view, seconds), s.target);
        assert.ok(above > 15, `${t.id}: ${s.title} is only ${above.toFixed(0)} m above the roofs after ${seconds} s`);
      }
    }
  }
});

test('nothing stands between the camera and the landmark', () => {
  for (const t of tours.tours) {
    for (const s of t.stops) {
      const { free } = poseClearance(terrain, stopPose(s), s.target);
      assert.ok(free > 0.75, `${t.id}: ${s.title} is hidden (${free.toFixed(2)})`);
    }
  }
});

test('flights between the stops never go through the city', () => {
  for (const t of tours.tours) {
    for (let i = 1; i < t.stops.length; i++) {
      const a = drift(t.stops[i - 1].target, t.stops[i - 1].view, readingSeconds(stopText(t.stops[i - 1])));
      const f = planFlight(a, stopPose(t.stops[i]), { surface: terrain.surface });
      assert.ok(f.rise < 800, `${t.id}: ${f.rise.toFixed(0)} m up on the way to ${t.stops[i].title}`);
      for (let u = 0; u <= 1; u += 0.01) {
        const p = f.at(u);
        const top = terrain.surface(p.lon, p.lat);
        if (Number.isFinite(top)) assert.ok(p.height > top + 8, `${t.id}: ${(p.height - top).toFixed(0)} m over the roofs on the way to ${t.stops[i].title} (${u.toFixed(2)})`);
      }
    }
  }
});

// ---- WebM ----
/** A minimal EBML reader: enough to check the writer against the format. */
function parse(bytes, start = 0, end = bytes.length) {
  const MASTERS = new Set([0x1a45dfa3, 0x18538067, 0x1549a966, 0x1654ae6b, 0xae, 0xe0, 0x1c53bb6b, 0xbb, 0xb7, 0x1f43b675]);
  const out = [];
  let i = start;
  const length = (b) => Math.clz32(b) - 23;
  while (i < end) {
    const at = i;
    const n = length(bytes[i]);
    let id = 0;
    for (let k = 0; k < n; k++) id = id * 256 + bytes[i++];
    const m = length(bytes[i]);
    let size = bytes[i++] & (0xff >> m);
    for (let k = 1; k < m; k++) size = size * 256 + bytes[i++];
    assert.ok(i + size <= end, `element ${id.toString(16)} runs past its parent`);
    out.push({ id, at, start: i, data: bytes.subarray(i, i + size), children: MASTERS.has(id) ? parse(bytes, i, i + size) : null });
    i += size;
  }
  return out;
}
const find = (list, id) => list.find((e) => e.id === id);
const number = (e) => e.data.reduce((n, b) => n * 256 + b, 0);

test('EBML numbers', () => {
  assert.deepEqual([...uint(0)], [0]);
  assert.deepEqual([...uint(1000000)], [0x0f, 0x42, 0x40]);
  assert.deepEqual([...vint(5)], [0x85]);
  assert.deepEqual([...vint(127)], [0x40, 0x7f], '127 in one byte means "unknown size"');
  assert.deepEqual([...vint(500)], [0x41, 0xf4]);
  assert.deepEqual([...vint(1, 8)], [1, 0, 0, 0, 0, 0, 0, 1]);
});

test('a WebM file has the right size, duration, frames and seek points', () => {
  const fps = 25;
  const w = createWebm({ width: 640, height: 360, codec: 'V_VP9', fps });
  for (let i = 0; i < 300; i++) w.add(Uint8Array.of(i & 255, 7), (i * 1000) / fps, i % 50 === 0);
  const bytes = concat(w.finish());
  const [head, segment] = parse(bytes);
  assert.equal(head.id, 0x1a45dfa3);
  assert.equal(String.fromCharCode(...find(head.children, 0x4282).data), 'webm');
  const info = find(segment.children, 0x1549a966).children;
  const d = find(info, 0x4489).data;
  assert.equal(new DataView(d.buffer, d.byteOffset, 8).getFloat64(0), 12000);
  const track = find(find(segment.children, 0x1654ae6b).children, 0xae).children;
  assert.equal(number(find(find(track, 0xe0).children, 0xb0)), 640);
  assert.equal(number(find(find(track, 0xe0).children, 0xba)), 360);

  const clusters = segment.children.filter((e) => e.id === 0x1f43b675);
  const times = [];
  for (const c of clusters) {
    const base = number(c.children[0]);
    const blocks = c.children.slice(1);
    assert.ok(blocks[0].data[3] & 0x80, 'each cluster starts on a key frame');
    for (const b of blocks) times.push(base + b.data[1] * 256 + b.data[2]);
  }
  assert.deepEqual(times, Array.from({ length: 300 }, (_, i) => i * 40));

  const cues = find(segment.children, 0x1c53bb6b).children;
  assert.equal(cues.length, clusters.length);
  cues.forEach((c, i) => {
    assert.equal(segment.start + number(find(find(c.children, 0xb7).children, 0xf1)), clusters[i].at, 'cue points at its cluster');
  });
});
