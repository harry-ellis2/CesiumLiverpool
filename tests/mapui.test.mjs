import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toGrid, gridRef } from '../js/features/mapui/osgrid.js';
import { niceLength, metricBar, imperialBar, metresPerPixel, compassPoint, fmtHeight } from '../js/features/mapui/units.js';
import { placeBoxes } from '../js/features/mapui/layout.js';
import { makeView, EXTENT, ASPECT } from '../js/features/mapui/projection.js';
import { toOsgb, gridRef as measureGridRef } from '../js/features/measure.js';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} is not within ${tol} of ${b}`);

test('OS grid: the worked example at Caister water tower', () => {
  // OSGB36 TG 51409 13177, whose WGS84 position is 52°39'28.723"N 1°42'57.787"E
  const [e, n] = toGrid(1 + 42 / 60 + 57.787 / 3600, 52 + 39 / 60 + 28.723 / 3600);
  near(e, 651409.9, 1, 'easting');
  near(n, 313177.3, 1, 'northing');
  assert.equal(gridRef(651409.903, 313177.27, 10), 'TG 51409 13177');
});

test('OS grid: known squares, digits and limits', () => {
  assert.equal(gridRef(333900, 390350, 6), 'SJ 339 903'); // Pier Head
  assert.equal(gridRef(216677, 771282), 'NN 1667 7128'); // Ben Nevis
  assert.equal(gridRef(530000, 180000, 6), 'TQ 300 800'); // London
  assert.equal(gridRef(446500, 1141500, 6), 'HU 465 415'); // Lerwick
  assert.equal(gridRef(0, 0, 6), 'SV 000 000');
  assert.equal(gridRef(-1, 5), null);
  assert.equal(gridRef(700000, 5), null);
});

test('OS grid: agrees with the Measure tool all over the city', () => {
  for (let lon = -3.2; lon <= -2.8; lon += 0.05) {
    for (let lat = 53.3; lat <= 53.5; lat += 0.05) {
      const [e, n] = toGrid(lon, lat);
      const m = toOsgb(lat, lon);
      near(e, m.easting, 0.01);
      near(n, m.northing, 0.01);
      assert.equal(gridRef(e, n, 10), measureGridRef(e, n, 10));
    }
  }
});

test('scale bar lengths are round and fit', () => {
  assert.deepEqual([0.9, 1, 1.99, 2, 4.9, 5, 9.9, 10, 130, 260, 7000].map(niceLength), [0.5, 1, 1, 2, 2, 5, 5, 10, 100, 200, 5000]);
  assert.equal(niceLength(0), 0);
  assert.equal(niceLength(NaN), 0);
  assert.equal(niceLength(Infinity), 0);

  assert.equal(metricBar(1, 130).label, '100 m');
  assert.equal(metricBar(1, 130).px, 100);
  assert.equal(metricBar(10, 130).label, '1 km');
  assert.equal(metricBar(0.002, 130).label, '20 cm');
  assert.equal(imperialBar(1, 130).label, '200 ft');
  near(imperialBar(1, 130).px, 60.96, 0.001);
  assert.equal(imperialBar(7, 130).label, '½ mi');
  assert.equal(imperialBar(40, 130).label, '2 mi');
  near(imperialBar(40, 130).metres, 3218.688, 0.01);

  for (let k = 0.001; k < 5000; k *= 1.07) {
    for (const bar of [metricBar(k, 130), imperialBar(k, 130)]) {
      assert.ok(bar.px <= 130.001 && bar.px > 130 * 0.39, `${bar.label} at ${k} m/px is ${bar.px} px`);
      near(bar.px * k, bar.metres, bar.metres * 1e-9);
    }
  }
});

test('perspective scale: a 90° view at 100 m is 200 m tall', () => {
  near(metresPerPixel(100, Math.PI / 2, 1000) * 1000, 200, 1e-9);
});

test('compass points and heights', () => {
  assert.deepEqual([0, 11, 12, 45, 180, 270, 349, 359, -90, 720].map(compassPoint), ['N', 'N', 'NNE', 'NE', 'S', 'W', 'N', 'N', 'W', 'N']);
  assert.equal(fmtHeight(12.34), '12.3 m');
  assert.equal(fmtHeight(-4.06), '−4.1 m');
  assert.equal(fmtHeight(-0.01), '0 m');
  assert.equal(fmtHeight(3448.2), '3,448 m');
  assert.equal(fmtHeight(23400), '23.4 km');
});

// ---- layout ----
const BOXES = [
  { id: 'minimap', w: 220, h: 170 },
  { id: 'compass', w: 84, h: 104 },
  { id: 'scale', w: 150, h: 50 },
  { id: 'coords', w: 326, h: 50 },
];
const hits = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

test('layout: the first box goes to the bottom right corner', () => {
  const out = placeBoxes(BOXES, [], { x0: 342, y0: 52, x1: 1390, y1: 866 });
  assert.deepEqual(out.minimap, { x: 1170, y: 696, w: 220, h: 170 });
  assert.equal(out.compass.x, 1170 - 8 - 84);
});

for (const [W, H] of [[1400, 900], [1000, 700]]) {
  test(`layout: nothing collides at ${W}x${H} with legends, stats and an info card`, () => {
    const area = { x0: 342, y0: 52, x1: W - 10, y1: H - 34 };
    const obstacles = [
      { x: W - 170, y: H - 34 - 110, w: 160, h: 110 }, // legend
      { x: 344, y: H - 34 - 52, w: 330, h: 52 }, // stats overlay
      { x: W - 330, y: 52, w: 320, h: H - 52 - 330, soft: true }, // info card
    ];
    const out = placeBoxes(BOXES, obstacles, area);
    const spots = Object.values(out);
    assert.equal(spots.filter(Boolean).length, 4);
    for (const [i, a] of spots.entries()) {
      assert.ok(a.x >= area.x0 && a.y >= area.y0 && a.x + a.w <= area.x1 && a.y + a.h <= area.y1, 'inside the area');
      for (const o of [...obstacles, ...spots.slice(i + 1)]) assert.ok(!hits(a, o), `${JSON.stringify(a)} hits ${JSON.stringify(o)}`);
    }
  });
}

test('layout: slides under a window only when there is no other room', () => {
  const area = { x0: 0, y0: 0, x1: 300, y1: 200 };
  const full = { x: 0, y: 0, w: 300, h: 200 };
  assert.equal(placeBoxes([{ id: 'a', w: 100, h: 50 }], [full], area).a, null);
  assert.deepEqual(placeBoxes([{ id: 'a', w: 100, h: 50 }], [{ ...full, soft: true }], area).a, { x: 200, y: 150, w: 100, h: 50 });
});

// ---- overview map ----
test('overview map: whole city at zoom 1, round trips, and stays on the map', () => {
  const v = makeView({ w: 300, h: 300 / ASPECT });
  const corner = v.toPx(EXTENT.west, EXTENT.north);
  near(corner[0], 0, 1e-6);
  near(corner[1], 0, 1e-6);
  const z = makeView({ w: 220, h: 170, zoom: 6, centre: [-2.99, 53.4] });
  const [x, y] = z.toPx(-2.97, 53.41);
  const [lon, lat] = z.toLonLat(x, y);
  near(lon, -2.97, 1e-9);
  near(lat, 53.41, 1e-9);
  assert.ok(x > 110 && y < 85, 'east is right and north is up');
  const edge = makeView({ w: 220, h: 170, zoom: 6, centre: [-9, 60] });
  near(edge.toPx(EXTENT.west, EXTENT.north)[0], 0, 1e-6);
  near(edge.toPx(EXTENT.west, EXTENT.north)[1], 0, 1e-6);
});
