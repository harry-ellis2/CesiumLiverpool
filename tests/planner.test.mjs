import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import * as S from '../js/features/planner/shapes.js';
import * as P from '../js/features/planner/state.js';
import { ASSETS, GROUPS } from '../js/features/planner/assets.js';
import { exportGlb, instancedGlb, paintVehicle, parseGlb, readAccessor } from '../js/features/planner/glb.js';

const near = (a, b, tol = 1e-6, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} is not within ${tol} of ${b}`);
const L = [[0, 0], [20, 0], [20, 8], [8, 8], [8, 20], [0, 20]]; // 160 + 96 = 256 m²
const HERE = { lon: -2.99, lat: 53.405 };
const building = (o = {}) => P.sanitiseObject({ id: 'b', type: 'building', ...HERE, h: 60, raise: 0, rot: 90, ring: S.rectangle(30, 20), storeys: 10, floorH: 3, use: 'residential', ...o });
const prop = (o = {}) => P.sanitiseObject({ id: 'p', type: 'prop', asset: 'tree-lime', ...HERE, h: 60, ...o });

/** Sum of signed tetrahedra: the volume if the mesh is closed and faces outwards. */
function volume(m) {
  let v = 0;
  const p = (i) => m.positions.slice(i * 3, i * 3 + 3);
  for (let i = 0; i < m.indices.length; i += 3) {
    const [a, b, c] = [p(m.indices[i]), p(m.indices[i + 1]), p(m.indices[i + 2])];
    v += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
  }
  return v;
}
const triArea = (ring, tri) => {
  let a = 0;
  for (let i = 0; i < tri.length; i += 3) {
    const t = S.signedArea([ring[tri[i]], ring[tri[i + 1]], ring[tri[i + 2]]]);
    assert.ok(t > 0, 'every triangle is counter-clockwise');
    a += t;
  }
  return a;
};

test('metres per degree match published values at Liverpool', () => {
  const m = S.metresPerDegree(53.4);
  near(m.lat, 111300, 30);
  near(m.lon, 66510, 60);
});

test('bearing 90 leaves local x pointing east; bearing 0 turns it north', () => {
  const a = S.toEN([1, 0], 90), b = S.toEN([1, 0], 0);
  near(a[0], 1);
  near(a[1], 0);
  near(b[0], 0);
  near(b[1], 1);
  const p = S.fromEN(S.toEN([3, -7], 33), 33);
  near(p[0], 3);
  near(p[1], -7);
});

test('area, centroid and cleaning', () => {
  assert.equal(S.area(L), 256);
  const c = S.centroid(S.rectangle(10, 4).map(([x, y]) => [x + 3, y - 2]));
  near(c[0], 3);
  near(c[1], -2);
  // clockwise, with a repeated corner and a point half way along a side
  const r = S.cleanRing([[0, 0], [0, 10], [5, 10], [10, 10], [10, 10], [10, 0]]);
  assert.equal(r.length, 4);
  assert.equal(S.signedArea(r), 100);
});

test('self-intersection and convexity', () => {
  assert.equal(S.selfIntersects([[0, 0], [10, 10], [10, 0], [0, 10]]), true);
  assert.equal(S.selfIntersects(L), false);
  assert.equal(S.isConvex(L), false);
  assert.equal(S.isConvex(S.rectangle(5, 5)), true);
});

test('triangulation covers concave shapes exactly', () => {
  near(triArea(L, S.triangulate(L)), 256);
  const comb = [[0, 0], [10, 0], [10, 10], [8, 10], [8, 2], [6, 2], [6, 10], [4, 10], [4, 2], [2, 2], [2, 10], [0, 10]];
  near(triArea(comb, S.triangulate(comb)), S.area(comb));
  const star = Array.from({ length: 14 }, (_, i) => [Math.cos((i * Math.PI) / 7) * (i % 2 ? 4 : 10), Math.sin((i * Math.PI) / 7) * (i % 2 ? 4 : 10)]);
  near(triArea(star, S.triangulate(star)), S.area(star), 1e-6);
});

test('inset: exact on rectangles and Ls, refuses when nothing is left', () => {
  assert.deepEqual(S.asRectangle(S.inset(S.rectangle(30, 20), 5)), { width: 20, depth: 10 });
  near(S.area(S.inset(L, 1)), 256 - S.perimeter(L) + 4); // convex corners (5) lose 1 m² each, the reflex one gains it
  assert.equal(S.inset(S.rectangle(30, 20), 10.5), null);
  const eased = S.insetUpTo(S.rectangle(30, 20), 15);
  assert.ok(eased.setback < 10 && eased.setback > 5);
});

test('clicked corners become a footprint with its long side along local x', () => {
  // a 40 x 15 m block whose long side runs north-east (bearing 45), clicked clockwise
  const corners = [[0, 0], [40, 0], [40, 15], [0, 15]].map((p) => S.offsetLonLat(HERE.lon, HERE.lat, ...S.toEN(p, 45))).reverse();
  const f = S.footprintFromLonLat(corners);
  near(f.rot % 180, 45, 0.01);
  const r = S.asRectangle(f.ring);
  near(r.width, 40, 0.01);
  near(r.depth, 15, 0.01);
  assert.equal(S.footprintFromLonLat(corners.slice(0, 2)), null);
  assert.equal(S.footprintFromLonLat([corners[0], corners[2], corners[1], corners[3]]), null, 'a bow tie is refused');
});

test('hipped roofs: ridge height, watertight plan and choices per shape', () => {
  const r = S.roofFaces(S.rectangle(20, 10), 'hip', 45);
  near(r.height, 5); // half the short side at 45 degrees
  near(r.faces.reduce((s, f) => s + S.area(f.pts), 0), 200);
  assert.equal(r.faces.length, 4);
  const hex = Array.from({ length: 6 }, (_, i) => [10 * Math.cos((i * Math.PI) / 3), 10 * Math.sin((i * Math.PI) / 3)]);
  const h = S.roofFaces(hex, 'hip', 30);
  near(h.height, 10 * Math.cos(Math.PI / 6) * Math.tan(Math.PI / 6), 1e-6);
  assert.deepEqual(S.roofOptions(L), ['flat']);
  assert.deepEqual(S.roofOptions(hex), ['flat', 'hip']);
  assert.deepEqual(S.roofOptions(S.rectangle(3, 4)), ['flat', 'hip', 'gable']);
  assert.equal(S.roofFaces(L, 'hip', 30).type, 'flat', 'falls back to flat');
});

test('gable ridge runs along the longer direction', () => {
  for (const ring of [S.rectangle(20, 10), S.rectangle(10, 20)]) {
    const r = S.roofFaces(ring, 'gable', 45);
    near(r.height, 5);
    near(r.faces.reduce((s, f) => s + S.area(f.pts), 0), 200);
  }
});

test('building meshes are closed, face outwards and have the right volume', () => {
  const below = 2;
  const box = S.buildingMesh(building(), { below });
  near(volume(box), 600 * (30 + below), 1e-6);
  const gable = S.buildingMesh(building({ roof: 'gable', pitch: 45 }), { below });
  near(volume(gable), 600 * (30 + below) + (30 * 20 * 10) / 2, 1e-6);
  const hip = S.buildingMesh(building({ roof: 'hip', pitch: 45 }), { below });
  // hipped roof over a x b at 45 degrees: b²(3a - b) / 12
  near(volume(hip), 600 * (30 + below) + (400 * (90 - 20)) / 12, 1e-6);
  const ell = S.buildingMesh(building({ ring: L }), { below: 0 });
  near(volume(ell), 256 * 30, 1e-6);
  const tower = S.buildingMesh(building({ podium: { storeys: 2, setback: 5 } }), { below: 0 });
  // the tower has no underside where it stands on the podium roof; that adds area × height / 3 to the sum
  near(volume(tower), 600 * 6 + 200 * 24 + (200 * 6) / 3, 1e-6);
});

test('walls count storeys for the floor lines', () => {
  const m = S.buildingMesh(building({ floorH: 3.7 }));
  let top = 0;
  m.colors.forEach((v, i) => i % 4 === 3 && v === S.KIND.HOMES && (top = Math.max(top, m.st[((i - 3) / 4) * 2 + 1])));
  near(top, 10);
});

test('a cleared site follows the ground without cracks', () => {
  const slope = (x, y) => 0.1 * x + 0.02 * y;
  const m = S.siteMesh(L, S.KIND.GRASS, '#6f8f4e', slope, { maxEdge: 4, skirt: 3 });
  let plan = 0;
  const p = (i) => [m.positions[i * 3], m.positions[i * 3 + 1]];
  for (let i = 0; i < m.indices.length; i += 3) {
    const tri = [0, 1, 2].map((k) => m.indices[i + k]);
    if (m.colors[tri[0] * 4 + 3] !== S.KIND.GRASS) continue;
    for (const k of tri) near(m.positions[k * 3 + 2], slope(...p(k)), 1e-9);
    const a = S.signedArea(tri.map(p));
    assert.ok(a > 0);
    plan += a;
  }
  near(plan, 256, 1e-6);
});

test('rows keep their spacing round corners', () => {
  const r = S.layoutRow([[0, 0], [25, 0], [25, 25]], 10);
  assert.equal(r.length, 6); // 50 m: 0, 10, 20, 30, 40, 50
  assert.deepEqual(r.map((p) => [+p.x.toFixed(6), +p.y.toFixed(6)]), [[0, 0], [10, 0], [20, 0], [25, 5], [25, 15], [25, 25]]);
  near(r[4].yaw, Math.PI / 2);
  assert.equal(S.layoutRow([[0, 0], [1000, 0]], 1, 50).length, 50);
  assert.equal(S.layoutRow([[0, 0], [10, 0]], 0).length, 0);
});

test('rays for dragging', () => {
  const ray = { o: [0, 0, 10], d: [1, 0, -1] };
  assert.deepEqual(S.rayPlaneZ(ray, 0), [10, 0, 0]);
  assert.equal(S.rayPlaneZ({ o: [0, 0, 10], d: [1, 0, 0.1] }), null);
  near(S.rayVertical(ray, 4, 0), 6);
  assert.equal(S.rayVertical({ o: [0, 0, 10], d: [0, 0, -1] }), null);
  near(S.rayBox(ray, [4, -1, 0], [6, 1, 20]), 4);
  assert.equal(S.rayBox(ray, [4, 5, 0], [6, 7, 20]), null);
});

test('floor area, homes and jobs', () => {
  const f = P.buildingFigures(building());
  near(f.gfa, 6000);
  assert.equal(f.homes, Math.floor((6000 * 0.8) / 65)); // 73
  assert.equal(f.jobs, 0);
  assert.equal(f.height, 30);
  const office = P.buildingFigures(building({ use: 'office' }));
  assert.equal(office.jobs, 400); // 4,800 m² net at 12 m² each
  const mixed = P.buildingFigures(building({ use: 'mixed', shops: 2, podium: { storeys: 2, setback: 5 } }));
  near(mixed.areas.retail, 1200);
  near(mixed.areas.residential, 8 * 200);
  const s = P.schemeFigures([building(), building({ id: 'c', storeys: 20 }), prop(), P.sanitiseObject({ type: 'site', ...HERE, h: 50, ring: S.rectangle(100, 60) })]);
  near(s.gfa, 18000);
  near(s.plotRatio, 3);
  assert.deepEqual([s.buildings, s.storeys, s.trees, s.props], [2, 20, 1, 0]);
});

test('exact heights keep whole storeys', () => {
  const b = P.withHeight(building(), 65);
  assert.equal(b.storeys, 22);
  near(b.storeys * b.floorH, 65);
});

test('group moves, turns and scales', () => {
  const objs = [prop({ id: 'a' }), P.moveObjects([prop({ id: 'b' })], 10, 0, null)[0]];
  const c = P.centreOf(objs);
  const turned = P.rotateObjects(objs, 90, c, null); // clockwise: the eastern one ends up south
  const d = S.deltaEN([turned[0].lon, turned[0].lat], [turned[1].lon, turned[1].lat]);
  near(d[0], 0, 1e-3);
  near(d[1], -10, 1e-3);
  assert.equal(turned[0].rot, 90);
  const big = P.scaleObjects(objs, 2, c, null);
  near(S.deltaEN([big[0].lon, big[0].lat], [big[1].lon, big[1].lat])[0], 20, 1e-3);
  assert.equal(big[0].scale, 2);
  assert.equal(objs[0].scale, 1, 'originals are untouched');
});

// a ground that rises 1 m for every 10 m east, with a 40 m wide block on it
const E0 = [HERE.lon, HERE.lat];
const terrain = {
  cell: 5,
  ground: (lon, lat) => 60 + S.deltaEN(E0, [lon, lat])[0] / 10,
  frame: { toLocal: (lon, lat) => S.deltaEN(E0, [lon, lat]) },
  bounds: { x0: -500, y0: -500 },
  kindXY: (x) => (x >= 0 && x < 40 ? 1 : 0),
  aboveXY: () => 10,
};

test('moved objects follow the ground and keep their offset', () => {
  const [t] = P.moveObjects([prop({ h: 60.4 })], 50, 0, terrain);
  near(t.h, 65.4, 1e-3);
});

test('base height trusts clicks near the ground and ignores roofs', () => {
  const b = building();
  near(P.baseHeight(b, terrain, []), 60, 1e-6);
  const at = (dh) => ({ ...HERE, height: 60 + dh });
  near(P.baseHeight(b, terrain, [at(0.8), at(0.8), at(25)]), 60.8, 1e-6);
  near(P.baseHeight(b, null, [at(2), at(1)]), 61);
});

test('cleared sites report what stands there now', () => {
  const site = P.sanitiseObject({ type: 'site', ...HERE, h: 60, rot: 90, ring: [[0, 0], [100, 0], [100, 50], [0, 50]] });
  const c = P.clearedBuildings(site, terrain);
  near(c.built, 2000, 1);
  near(c.volume, 20000, 10);
});

test('editing a footprint recentres it without moving the walls', () => {
  const b = building({ rot: 30, roof: 'gable' });
  const pts = b.ring.map((p) => [...p]);
  pts[1][0] += 10;
  const corner = (o, i) => S.offsetLonLat(o.lon, o.lat, ...S.toEN(o.ring[i], o.rot));
  const before = corner(b, 3);
  const n = P.withRing(b, pts, null);
  const i = n.ring.findIndex((_, k) => Math.hypot(...S.deltaEN(before, corner(n, k))) < 0.01);
  assert.ok(i >= 0, 'an untouched corner is still where it was');
  near(S.centroid(n.ring)[0], 0, 1e-9);
  assert.equal(n.roof, 'gable');
  assert.equal(P.withRing(b, [[0, 0], [10, 10], [10, 0], [0, 10]], null), null);
  assert.equal(P.withRing(b, L, null).roof, 'flat', 'a gable can’t survive an L shape');
});

test('duplicates get new ids and new row groups', () => {
  const row = [prop({ id: 'a', group: 'g1' }), prop({ id: 'b', group: 'g1' })];
  const c = P.duplicateObjects(row, null);
  assert.equal(new Set([...row, ...c].map((o) => o.id)).size, 4);
  assert.equal(c[0].group, c[1].group);
  assert.notEqual(c[0].group, 'g1');
});

test('undo, redo and merging of quick edits', () => {
  const h = new P.History(['a'], { limit: 3 });
  h.push(['b'], 'height', 1000);
  h.push(['c'], 'height', 1500);
  h.push(['d'], 'height', 5000);
  assert.equal(h.undo(), true);
  assert.deepEqual(h.state, ['c']);
  h.undo();
  assert.deepEqual(h.state, ['a'], 'b and c were one step');
  assert.equal(h.undo(), false);
  h.redo();
  h.redo();
  assert.deepEqual(h.state, ['d']);
  h.undo();
  h.push(['e']);
  assert.equal(h.redo(), false, 'a new edit drops the redo steps');
  for (const x of 'fghij') h.push([x]);
  assert.equal(h.past.length, 3);
});

test('schemes survive a round trip', () => {
  const s = P.newScheme('Option A', [building({ podium: { storeys: 3, setback: 4 }, roof: 'hip', name: 'Tower' }), prop(), P.sanitiseObject({ type: 'prop', asset: 'police', ...HERE, h: 1, colour: '#FF0000' })]);
  const back = P.deserialise(P.serialise([s], { active: s.id }));
  assert.equal(back.active, s.id);
  assert.equal(back.dropped, 0);
  assert.deepEqual(back.schemes[0].objects, s.objects);
});

test('imports are checked: junk is dropped, numbers are clamped', () => {
  assert.throws(() => P.deserialise('nope'), /JSON/);
  assert.throws(() => P.deserialise('{"a":1}'), /planner file/);
  const bad = [
    null,
    { type: 'prop', asset: '__proto__', ...HERE, h: 0 },
    { type: 'prop', asset: 'bench', lon: 'x', lat: 1, h: 0 },
    { type: 'building', ...HERE, h: 0, ring: [[0, 0], [1, null], [2, 2]] },
    { type: 'building', ...HERE, h: 0, ring: [[0, 0], [10, 10], [10, 0], [0, 10]] },
    { type: 'site', ...HERE, h: 0, ring: S.rectangle(5, 5), surface: 'lava', name: '<b>x</b>' },
    { type: 'building', ...HERE, h: 0, ring: S.rectangle(5, 5), storeys: 1e9, colour: 'url(x)', rot: -90 },
    { type: 'prop', asset: 'bench', ...HERE, h: 0, id: 'same' },
    { type: 'prop', asset: 'bench', ...HERE, h: 0, id: 'same' },
  ];
  const { schemes, dropped } = P.deserialise(JSON.stringify({ format: P.FORMAT, version: 1, schemes: [{ name: 'x', objects: bad }] }));
  const o = schemes[0].objects;
  assert.equal(dropped, 5);
  assert.equal(o.length, 4);
  assert.equal(o[0].surface, 'grass');
  assert.equal(o[1].storeys, P.LIMITS.storeys);
  assert.equal(o[1].rot, 270);
  assert.match(o[1].colour, /^#[0-9a-f]{6}$/);
  assert.notEqual(o[2].id, o[3].id);
});

test('scheme names stay unique', () => {
  const s = [{ name: 'A' }, { name: 'A (2)' }];
  assert.equal(P.freeName('A', s), 'A (3)');
  assert.equal(P.freeName('A (2)', s), 'A (3)');
  assert.equal(P.freeName('B', s), 'B');
});

test('GeoJSON has closed WGS84 rings of the right size', () => {
  const g = P.toGeoJson(P.newScheme('x', [building({ rot: 20 }), prop()]));
  const ring = g.features[0].geometry.coordinates[0];
  assert.deepEqual(ring[0], ring.at(-1));
  near(S.signedArea(ring.slice(1).map((p) => S.deltaEN(ring[0], p))), 600, 1);
  assert.equal(g.features[0].properties.gross_floor_area_m2, 6000);
  near(g.features[0].properties.ground_m_aod, 8.2, 1e-9);
  assert.equal(g.features[1].geometry.type, 'Point');
});

test('every asset exists, has a group and one untransformed mesh node', () => {
  for (const [id, a] of Object.entries(ASSETS)) {
    const file = a.tree ? `${a.file}_lod1.gltf` : a.file;
    assert.ok(existsSync(file), `${id}: ${file}`);
    assert.ok(GROUPS.includes(a.group), id);
    const json = a.tree ? JSON.parse(readFileSync(file, 'utf8')) : parseGlb(readFileSync(file)).json;
    assert.equal(json.nodes.length, 1, id);
    assert.ok(!json.nodes[0].matrix && !json.nodes[0].scale && !json.nodes[0].rotation, id);
    // the click box should roughly match the model
    const acc = json.meshes[0].primitives.map((p) => json.accessors[p.attributes.POSITION]);
    const axis = a.zUp ? 2 : 1;
    const top = Math.max(...acc.map((x) => x.max[axis]));
    assert.ok(Math.abs(top - a.box[5]) < Math.max(0.35, 0.12 * top), `${id}: ${top} tall, box says ${a.box[5]}`);
    const front = Math.max(...acc.map((x) => x.max[0]));
    if (!a.tree && a.group !== 'People') assert.ok(Math.abs(front - a.box[3]) < Math.max(0.35, 0.1 * front), `${id}: front ${front}, box says ${a.box[3]}`);
  }
});

test('instancing keeps the mesh and stands y-up models upright', () => {
  const src = parseGlb(readFileSync(ASSETS.bench.file));
  const out = parseGlb(instancedGlb(src, [{ x: 1, y: 2, z: 3, yaw: Math.PI / 2, scale: 1.5 }, { x: -4, y: 0, z: 0, yaw: 0, scale: 1 }]));
  const pos = src.json.meshes[0].primitives[0].attributes.POSITION;
  assert.deepEqual(readAccessor(out, pos), readAccessor(src, pos));
  const at = out.json.nodes[0].extensions.EXT_mesh_gpu_instancing.attributes;
  assert.deepEqual([...readAccessor(out, at.TRANSLATION)], [1, 2, 3, -4, 0, 0]);
  assert.deepEqual(out.json.accessors[at.TRANSLATION].max, [1, 2, 3]);
  const q = readAccessor(out, at.ROTATION);
  const rotate = (v, [x, y, z, w]) => {
    const c = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const t = c([x, y, z], v).map((k) => 2 * k), u = c([x, y, z], t);
    return v.map((k, i) => k + w * t[i] + u[i]);
  };
  const up = rotate([0, 1, 0], [...q.slice(0, 4)]), fwd = rotate([1, 0, 0], [...q.slice(0, 4)]);
  near(up[2], 1, 1e-6, 'glTF up is up');
  near(fwd[1], 1, 1e-6, 'forward points along yaw');
});

test('painting a vehicle swaps the key colours and leaves the rest', () => {
  const src = parseGlb(readFileSync(ASSETS.van.file));
  const i = src.json.meshes[0].primitives[0].attributes.COLOR_0;
  const before = readAccessor(src, i), after = readAccessor(paintVehicle(src, '#ff0000'), i);
  let paint = 0, kept = 0;
  for (let k = 0; k < before.length; k += 4) {
    const b = before.slice(k, k + 3), a = after.slice(k, k + 3);
    if (b[0] > 0.99 && b[1] < 0.01 && b[2] > 0.99) {
      assert.deepEqual([...a], [1, 0, 0]);
      paint++;
    } else if (b.some((v) => v > 0.01 && v < 0.99)) {
      assert.deepEqual([...a], [...b]);
      kept++;
    }
  }
  assert.ok(paint > 0 && kept > 0);
  assert.deepEqual(readAccessor(src, i), before, 'the source is untouched');
});

test('exported .glb is y up and readable', () => {
  const b = building();
  const g = parseGlb(exportGlb([{ name: 'b', ...S.buildingMesh(b, { below: 0 }) }], { origin: [1, 2, 3] }));
  const p = readAccessor(g, g.json.meshes[0].primitives[0].attributes.POSITION);
  let top = 0;
  for (let i = 1; i < p.length; i += 3) top = Math.max(top, p[i]);
  assert.equal(top, 30);
  assert.deepEqual(g.json.asset.extras.origin, [1, 2, 3]);
  assert.equal(g.json.buffers[0].byteLength, g.bin.length);
});
