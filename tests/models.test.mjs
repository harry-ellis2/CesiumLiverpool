import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  validateManifest,
  modelMatrix,
  gltfToEnu,
  enuToGltf,
  localFrame,
  ecef,
  enuAxes,
  expandFootprint,
  convexHull,
  offsetConvex,
  signedArea,
  pointInRing,
  fitRectangle,
  placement,
  edgeTexels,
  hiddenByCut,
  bakedSunEcef,
  BAKED_SUN,
} from '../js/features/models/geom.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../data/models.json', import.meta.url)));
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} ${a} vs ${b}`);
const apply = (M, [x, y, z]) => [0, 1, 2].map((i) => M[i] * x + M[4 + i] * y + M[8 + i] * z + M[12 + i]);

test('the shipped manifest is valid and its GLBs exist', () => {
  const { models, errors } = validateManifest(manifest);
  assert.deepEqual(errors, []);
  assert.ok(models.length >= 1);
  for (const m of models) {
    assert.ok(fs.existsSync(new URL(`../${m.glb}`, import.meta.url)), m.glb);
    assert.ok(m.heading >= 0 && m.heading < 360);
  }
});

test('validateManifest drops bad entries and fills defaults', () => {
  const good = { id: 'a', name: 'A', glb: 'x.glb', lon: -3, lat: 53.4, ground: 58, footprint: [[-3, 53.4], [-2.999, 53.4], [-2.999, 53.401]] };
  const { models, errors } = validateManifest({
    models: [
      good,
      { ...good }, // duplicate id
      { ...good, id: 'B C' },
      { ...good, id: 'c', glb: 'x.fbx' },
      { ...good, id: 'd', lat: 95 },
      { ...good, id: 'e', footprint: [[-3, 53.4]] },
      { ...good, id: 'f', scale: 0 },
      { ...good, id: 'g', heading: -90, margin: 99 },
    ],
  });
  assert.deepEqual(models.map((m) => m.id), ['a', 'g']);
  assert.equal(models[0].scale, 1);
  assert.equal(models[0].heading, 0);
  assert.equal(models[0].margin, 1.5);
  assert.equal(models[1].heading, 270);
  assert.equal(models[1].margin, 1.5);
  assert.equal(errors.length, 7);
  assert.match(validateManifest({}).errors[0], /no "models" list/);
});

test('glTF axes: heading is the bearing of +x, +y is up, and the inverse undoes it', () => {
  // heading 90: +x east; Cesium's Y-up -> Z-up sends glTF +z south
  const p = gltfToEnu([10, 5, 3], 90);
  near(p[0], 10, 1e-9);
  near(p[1], -3, 1e-9);
  near(p[2], 5, 1e-9);
  // heading 0: +x north
  const q = gltfToEnu([10, 0, 0], 0);
  near(q[0], 0, 1e-9);
  near(q[1], 10, 1e-9);
  // heading 239.75 (Liver Building): +x points WSW
  const r = gltfToEnu([1, 0, 0], 239.75);
  near(Math.atan2(r[0], r[1]) * (180 / Math.PI) + 360, 239.75, 1e-9);
  const back = enuToGltf(gltfToEnu([12, 34, -5], 123, 2), 123, 2);
  [12, 34, -5].forEach((v, i) => near(back[i], v, 1e-9));
});

test('modelMatrix agrees with the local frame', () => {
  const m = { lon: -2.9959, lat: 53.4058, ground: 58.2, heading: 239.75, scale: 1 };
  const M = modelMatrix(m);
  // origin
  const o = ecef(m.lon, m.lat, m.ground);
  [0, 1, 2].forEach((i) => near(M[12 + i], o[i], 1e-6));
  // a glTF point lands where gltfToEnu says, in the origin's east/north/up axes
  const zUp = (g) => [g[0], -g[2], g[1]]; // what Cesium does before the model matrix
  const gltf = [40, 90, -12];
  const world = apply(M, zUp(gltf));
  const enu = gltfToEnu(gltf, m.heading);
  const { e, n, u } = enuAxes(m.lon, m.lat);
  const d = world.map((v, i) => v - o[i]);
  const dotp = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  near(dotp(d, e), enu[0], 1e-6, 'east');
  near(dotp(d, n), enu[1], 1e-6, 'north');
  near(dotp(d, u), enu[2], 1e-6, 'up');
  // the matrix is a rotation (no shear, unit scale)
  const col = (k) => Math.hypot(M[k], M[k + 1], M[k + 2]);
  [0, 4, 8].forEach((k) => near(col(k), 1, 1e-12));
  // scale 2 doubles the columns
  const M2 = modelMatrix({ ...m, scale: 2 });
  near(Math.hypot(M2[0], M2[1], M2[2]), 2, 1e-12);
});

test('localFrame round-trips lon/lat', () => {
  const f = localFrame(-2.9959, 53.4058, 58);
  for (const [x, y] of [[0, 0], [100, -50], [-800, 900]]) {
    const [lon, lat] = f.toLonLat(x, y);
    const [x2, y2] = f.toLocal(lon, lat);
    near(x2, x, 1e-4);
    near(y2, y, 1e-4);
  }
});

test('convex hull and offset', () => {
  // a square with a notch and an inner point
  const ring = [[0, 0], [10, 0], [10, 10], [6, 10], [5, 8], [4, 10], [0, 10]];
  const hull = convexHull([...ring, [5, 5]]);
  assert.equal(hull.length, 4);
  assert.ok(signedArea(hull) > 0);
  const big = offsetConvex(hull, 1);
  near(signedArea(big), 144, 1e-9, 'square grown by 1 m');
  // a sharp corner is bevelled, not spiked
  const spike = offsetConvex([[0, 0], [100, 0], [0, 5]], 1);
  for (const [x, y] of spike) assert.ok(x < 103 && x > -3 && y > -3 && y < 8, `${x},${y}`);
});

test('expandFootprint covers the footprint with a margin, either winding', () => {
  const ring = [[0, 0], [0, 10], [20, 10], [20, 0]]; // clockwise
  const cut = expandFootprint(ring, 1.5);
  assert.ok(signedArea(cut) > 0);
  for (const p of ring) assert.ok(pointInRing(p, cut));
  assert.ok(pointInRing([-1.4, 5], cut));
  assert.ok(!pointInRing([-1.6, 5], cut));
  assert.ok(pointInRing([21.4, 11.4], cut)); // mitred corner
});

test('fitRectangle finds the size and direction of a rotated box', () => {
  const b = 30 * (Math.PI / 180); // long axis bearing 30
  const [ux, uy] = [Math.sin(b), Math.cos(b)], [vx, vy] = [Math.cos(b), -Math.sin(b)];
  const pts = [[-50, -20], [50, -20], [50, 20], [-50, 20]].map(([u, v]) => [100 + u * ux + v * vx, -40 + u * uy + v * vy]);
  const r = fitRectangle(pts);
  near(r.length, 100, 1e-6);
  near(r.width, 40, 1e-6);
  near(r.bearing, 30, 1e-6);
  near(r.cx, 100, 1e-6);
  near(r.cy, -40, 1e-6);
});

test('the Liver Building model sits on its OSM footprint', () => {
  const { models } = validateManifest(manifest);
  const m = models.find((x) => x.id === 'royal-liver-building');
  const { footprint, cut } = placement(m);
  const r = fitRectangle(footprint);
  // footprint ~98 x 55 m, long axis ENE-WSW
  near(r.length, 98, 2);
  near(r.width, 55.5, 1.5);
  near(r.bearing, 59.75, 1);
  // the model at street level (plinth x -49.2..43.7, z -28.2..28.2, portico steps to x 49.3) matches it
  const corners = [[-49.2, -28.2], [49.3, -28.2], [49.3, 28.2], [-49.2, 28.2]].map(([x, z]) => gltfToEnu([x, 0, z], m.heading, m.scale));
  const mr = fitRectangle(corners.map(([e, n]) => [e, n]));
  near(mr.cx, r.cx, 1, 'centre east');
  near(mr.cy, r.cy, 1, 'centre north');
  near(mr.bearing, r.bearing, 1);
  // the river tower (glTF +x) is the WSW end, the city tower the ENE end
  const river = gltfToEnu([33, 0, 0], m.heading), city = gltfToEnu([-38.5, 0, 0], m.heading);
  assert.ok(river[0] < city[0], 'river tower is west of the city tower');
  // every footprint vertex is inside the cut, with the margin to spare
  for (const p of footprint) assert.ok(pointInRing(p, cut));
  near(signedArea(cut) - signedArea(convexHull(footprint)), (r.length + r.width) * 2 * m.margin, 60, 'margin area');
});

test('edgeTexels: the shader cuts inside the polygon and above street level only', () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]];
  const tri = [[20, 0], [30, 0], [25, 8]];
  const e = edgeTexels([{ ring: sq, cut: 0.6 }, { ring: tri, cut: 2 }]);
  assert.equal(e.count, 1 + 4 + 1 + 3);
  assert.deepEqual(e.box, [0, 0, 30, 10]);
  assert.equal(hiddenByCut([5, 5, 10], e), true);
  assert.equal(hiddenByCut([5, 5, 0.5], e), false); // the pavement stays
  assert.equal(hiddenByCut([15, 5, 10], e), false);
  assert.equal(hiddenByCut([25, 3, 1], e), false);
  assert.equal(hiddenByCut([25, 3, 3], e), true);
});

test('bakedSunEcef: the capture sun in world axes', () => {
  const lon = -2.9959, lat = 53.4058;
  const { e, n, u } = enuAxes(lon, lat);
  const dotp = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const { sun, up } = bakedSunEcef(lon, lat, { azimuth: 90, elevation: 30 });
  near(Math.hypot(...sun), 1, 1e-12);
  near(dotp(sun, e), Math.cos(Math.PI / 6), 1e-12, 'east');
  near(dotp(sun, n), 0, 1e-12, 'north');
  near(dotp(sun, u), 0.5, 1e-12, 'up');
  near(dotp(up, u), 1, 1e-12);
  // the default is the SSE midday sun the scan's shadows show: the Liver Building's SSE face is lit, the NNW face is not
  const d = bakedSunEcef(lon, lat);
  const face = (bearing) => { const b = (bearing * Math.PI) / 180; return [0, 1, 2].map((i) => Math.sin(b) * e[i] + Math.cos(b) * n[i]); };
  assert.ok(dotp(d.sun, face(150)) > 0.4);
  assert.ok(dotp(d.sun, face(330)) < 0);
  assert.equal(validateManifest({ models: [{ ...manifest.models[0] }] }).models[0].bakedSun, BAKED_SUN);
  assert.match(validateManifest({ models: [{ ...manifest.models[0], bakedSun: { azimuth: 10, elevation: -5 } }] }).errors[0], /bakedSun/);
});
