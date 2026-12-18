// node --test tests/citydata-view.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleRect, groundHit, footprint, boxOf, boxArea, toLocal, snapStep } from '../js/features/citydata/view.js';
import * as geo from '../js/features/nearby/geo.js';
import * as view from '../js/features/citydata/view.js';

/** A pinhole camera in local metres (x east, y north, z up), like Cesium's: heading from north, pitch down negative. */
function camera({ x, y, z, heading, pitch, fovy = Math.PI / 3, width = 1400, height = 900 }) {
  const ch = Math.cos(heading), sh = Math.sin(heading), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const fwd = [sh * cp, ch * cp, sp];
  const right = [ch, -sh, 0];
  const up = [-sh * sp, -ch * sp, cp];
  const t = Math.tan(fovy / 2);
  const ray = (sx, sy) => {
    const u = ((2 * sx) / width - 1) * t * (width / height), v = (1 - (2 * sy) / height) * t;
    return { x: fwd[0] + u * right[0] + v * up[0], y: fwd[1] + u * right[1] + v * up[1], z: fwd[2] + u * right[2] + v * up[2] };
  };
  return { pos: { x, y, z }, ray, width, height };
}

const LON = -2.9837, LAT = 53.4048; // Church Street
const PANEL = { left: 10, right: 310, top: 10, bottom: 890 };
const inside = (b, [lon, lat]) => lon >= b.west && lon <= b.east && lat >= b.south && lat <= b.north;

test('nearby uses the same view geometry as the city data features', () => {
  for (const name of ['metresPerDegree', 'toLocal', 'toLonLat', 'visibleRect', 'groundHit', 'boxOf', 'snapStep', 'snapBox', 'boxArea']) assert.equal(geo[name], view[name], name);
});

test('a tilted view: the middle is that of the visible canvas and the box is its ground footprint', () => {
  // 600 m south-west of Church Street and 600 m up, looking north-east 45 degrees down,
  // with the side panel over the left of the canvas
  const cam = camera({ x: -424, y: -424, z: 600, heading: Math.PI / 4, pitch: -Math.PI / 4 });
  const rect = visibleRect({ width: 1400, height: 900 }, PANEL);
  const hitAt = (sx, sy) => groundHit(cam.pos, cam.ray(sx, sy), 2500);
  // the canvas middle is Church Street; the middle of what is seen is to the right of it (south-east, as the camera faces north-east)
  const canvasMid = hitAt(700, 450), seenMid = hitAt(rect.cx, rect.cy);
  assert.ok(Math.hypot(canvasMid.x, canvasMid.y) < 1);
  assert.ok(seenMid.x > 50 && seenMid.y < -50, `seen middle at ${seenMid.x}, ${seenMid.y}`);

  const fp = footprint(rect, hitAt);
  assert.equal(fp.sky, false); // 45 degrees down: the top of the screen is still 15 degrees below the horizon
  for (const [x, y] of fp.pts) assert.ok(Math.hypot(x, y) <= 2500 + 1e-6);
  const box = boxOf(LON, LAT, fp.pts);
  // the box holds the middle of the view and the near corners of the screen
  for (const [sx, sy] of [[rect.cx, rect.cy], [rect.x0, rect.y1], [rect.x1, rect.y1]]) {
    const h = hitAt(sx, sy);
    assert.ok(inside(box, view.toLonLat(LON, LAT, h.x, h.y)));
  }
  // it lies mostly ahead of the camera (north-east): its middle is north-east of the view's middle
  const mid = toLocal(LON, LAT, (box.west + box.east) / 2, (box.south + box.north) / 2);
  assert.ok(mid.x + mid.y > 0);
  // and no bigger than the square around the reach
  assert.ok(boxArea(box) <= 5000 * 5000 * 1.01);
  // the part hidden by the panel is left out: the canvas's bottom-left corner lands outside the box
  const hidden = hitAt(0, 899);
  assert.ok(!inside(box, view.toLonLat(LON, LAT, hidden.x, hidden.y)));
});

test('looking straight down: a box the size of the view, not clipped', () => {
  const cam = camera({ x: 0, y: 0, z: 800, heading: 0, pitch: -Math.PI / 2 + 1e-6 });
  const rect = visibleRect({ width: 1400, height: 900 }, null);
  const fp = footprint(rect, (sx, sy) => groundHit(cam.pos, cam.ray(sx, sy), 2500));
  assert.equal(fp.clipped, false);
  assert.equal(fp.sky, false);
  const box = boxOf(LON, LAT, fp.pts);
  const sw = toLocal(LON, LAT, box.west, box.south), ne = toLocal(LON, LAT, box.east, box.north);
  // 60 degrees high at 800 m: about 924 m north-south, 1437 m east-west, centred on the camera
  assert.ok(Math.abs(ne.y - sw.y - 924) < 5, `${ne.y - sw.y}`);
  assert.ok(Math.abs(ne.x - sw.x - 1437) < 5, `${ne.x - sw.x}`);
  assert.ok(Math.abs(ne.x + sw.x) < 1 && Math.abs(ne.y + sw.y) < 1);
});

test('a view of only sky has no footprint; the horizon and a high view are clipped to the reach', () => {
  const flat = camera({ x: 0, y: -300, z: 100, heading: 0, pitch: -0.3 });
  const fh = footprint(visibleRect({ width: 1400, height: 900 }, PANEL), (sx, sy) => groundHit(flat.pos, flat.ray(sx, sy), 2500));
  assert.ok(fh.sky && fh.clipped);
  const fb = boxOf(LON, LAT, fh.pts);
  assert.ok(toLocal(LON, LAT, fb.east, fb.north).y > 2400); // reaches out to the reach ahead
  assert.ok(toLocal(LON, LAT, fb.west, fb.south).y > -300); // and not behind the camera
  const up = camera({ x: 0, y: 0, z: 100, heading: 0, pitch: 0.6 });
  assert.equal(footprint(visibleRect({ width: 1400, height: 900 }, null), (sx, sy) => groundHit(up.pos, up.ray(sx, sy), 2500)), null);
  const high = camera({ x: 0, y: 0, z: 20000, heading: 0, pitch: -Math.PI / 2 + 1e-6 });
  const fp = footprint(visibleRect({ width: 1400, height: 900 }, null), (sx, sy) => groundHit(high.pos, high.ray(sx, sy), 2500));
  assert.ok(fp.clipped && !fp.sky);
  const box = boxOf(LON, LAT, fp.pts);
  assert.ok(boxArea(box) <= 5000 * 5000 * 1.01 && boxArea(box) > 4000 * 4000);
});

test('snapping grows with the distance looked at', () => {
  assert.equal(snapStep(100), 10);
  assert.equal(snapStep(600), 25);
  assert.equal(snapStep(2000), 100);
  assert.equal(snapStep(1e6), 1000);
});
