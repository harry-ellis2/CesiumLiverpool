// Framing, lens and output size maths of photo mode.
// Run: node --test tests/photo.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { ASPECTS, captureFov, fileName, focalFromFov, fovFromFocal, frameRect, layout, outputSize, screenFov, wrapCredits } from '../js/features/photo/framing.js';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} ${a} should be within ${eps} of ${b}`);
const limits = { side: 16384, area: 64e6 };
const size = (id, o) => outputSize(id, { ratio: 16 / 9, screenWidth: 1600, screenHeight: 900, customWidth: 0, customHeight: 0, limits, ...o });

test('the frame is the largest that fits, in the middle', () => {
  assert.deepEqual(frameRect(1600, 1000, 1), { x: 300, y: 0, width: 1000, height: 1000 });
  assert.deepEqual(frameRect(1600, 1000, 16 / 9), { x: 0, y: 50, width: 1600, height: 900 });
  assert.deepEqual(frameRect(800, 600, null), { x: 0, y: 0, width: 800, height: 600 });
});

test('a caption strip fits on the screen and the finished picture keeps its shape', () => {
  for (const [id, { ratio }] of Object.entries(ASPECTS)) {
    for (const [w, h] of [[1600, 900], [900, 1600], [1000, 1000]]) {
      const { picture: p, strip } = layout(w, h, ratio, 0.085);
      const whole = ratio ?? w / h;
      near(p.width / (p.height + strip), whole, 1e-9, `${id} ${w}x${h}`);
      near(strip, 0.085 * Math.min(p.width, p.height + strip), 1e-9);
      near(p.x + p.width / 2, w / 2, 1e-9, 'centred across');
      near(p.y + p.height / 2, h / 2, 1e-9, 'centred down');
      assert.ok(p.x >= -1e-9 && p.y + p.height + strip <= h + 1e-9, `${id} ${w}x${h} fits`);
    }
  }
});

test('the photo shows exactly what the frame on screen shows', () => {
  const fov = Math.PI / 3; // across the 1600 px
  // A square in the middle of a 1600 x 800 screen is half as wide.
  near(Math.tan(captureFov(fov, 1600, 800, frameRect(1600, 800, 1)) / 2), Math.tan(fov / 2) / 2, 1e-12);
  // An upright frame: Cesium measures the angle down its longer side, the 800 px.
  near(Math.tan(captureFov(fov, 1600, 800, frameRect(1600, 800, 9 / 16)) / 2), Math.tan(fov / 2) / 2, 1e-12);
  const rect = frameRect(1600, 800, 4 / 3);
  near(screenFov(captureFov(fov, 1600, 800, rect), 1600, 800, rect), fov, 1e-12, 'round trip');
  near(captureFov(fov, 1600, 800, frameRect(1600, 800, null)), fov, 1e-12);
});

test('focal lengths', () => {
  near(focalFromFov(Math.PI / 2), 18, 1e-9);
  near((fovFromFocal(50) * 180) / Math.PI, 39.6, 0.05, 'a 50 mm lens');
  near(focalFromFov(fovFromFocal(85)), 85, 1e-9);
});

test('output sizes', () => {
  assert.deepEqual(size('2x'), { width: 3200, height: 1800, scaled: false });
  assert.deepEqual(size('4k'), { width: 3840, height: 2160, scaled: false });
  assert.deepEqual(size('4k', { ratio: 9 / 16 }), { width: 2160, height: 3840, scaled: false });
  assert.deepEqual(size('a4', { ratio: 297 / 210 }), { width: 3508, height: 2480, scaled: false });
  assert.deepEqual(size('a4', { ratio: 210 / 297 }), { width: 2480, height: 3508, scaled: false });
  assert.deepEqual(size('a3', { ratio: 297 / 210 }).width, 4961);
  assert.deepEqual(size('custom', { customWidth: 1234, customHeight: 567 }), { width: 1234, height: 567, scaled: false });
});

test('sizes the graphics card cannot draw are scaled down in shape', () => {
  const s = size('4x', { limits: { side: 4096, area: 64e6 } });
  assert.equal(s.scaled, true);
  assert.ok(s.width <= 4096);
  near(s.width / s.height, 16 / 9, 0.002);
  const a = size('custom', { customWidth: 16000, customHeight: 9000 });
  assert.ok(a.scaled && a.width * a.height <= 64e6);
});

test('file names are safe', () => {
  const n = fileName('St George’s Hall / Lime Street: "dusk"', new Date(2026, 11, 16, 9, 5, 7), 'png');
  assert.match(n, /\.png$/);
  assert.match(n, /2026/);
  assert.doesNotMatch(n, /[\\/:*?"<>|]/);
  assert.match(fileName('', new Date(), 'jpg'), /^[\w-]+\.jpg$/);
});

test('no credit is lost when they are wrapped', () => {
  const items = ['© OpenStreetMap contributors', 'Esri, Maxar, Earthstar Geographics', 'CesiumJS and Cesium ion', 'Something with a very long name that does not fit by itself on one line'];
  for (const max of [30, 60, 500]) {
    const lines = wrapCredits(items, max, (t) => t.length);
    const all = lines.join(' ');
    for (const i of items) for (const word of i.split(' ')) assert.ok(all.includes(word), `${word} at ${max}`);
  }
  assert.equal(wrapCredits(items, 500, (t) => t.length).length, 1);
});
