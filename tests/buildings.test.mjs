import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { makeFrame, createTerrain, decodeSurface, encodeAbove, KIND } from '../js/core/terrain.js';
import { encodeBuildings, decodeBuildings, ringsOf } from '../js/features/buildings/format.js';
import { USES, useOf, dateOf, heightTag, levelsTag, nameOf } from '../js/features/buildings/tags.js';
import { inside, createIndex, simplifyRing, edgeDistance } from '../js/features/buildings/geom.js';
import { estimate, estimateAll } from '../js/features/buildings/height.js';
import { heightBand, windowFor, windowOk, aboutMetres, useGroupTable, USE_GROUPS, USE_COLORS, HEIGHT_COLORS, HEIGHT_BANDS, heightLabel, selectColor } from '../js/features/buildings/paint.js';

const useId = (tags) => USES[useOf(tags).use].id;

// ---- tags ----

test('uses come from building=*, then the amenity, shop or office on the outline', () => {
  assert.equal(useId({ building: 'house' }), 'home');
  assert.equal(useId({ building: 'apartments' }), 'home');
  assert.equal(useOf({ building: 'apartments' }).label, 'Flats');
  assert.equal(useId({ building: 'cathedral' }), 'religious');
  assert.equal(useId({ building: 'yes', amenity: 'place_of_worship' }), 'religious');
  assert.equal(useOf({ building: 'yes', amenity: 'pub' }).label, 'Pub');
  assert.equal(useId({ building: 'yes', amenity: 'pub' }), 'hospitality');
  assert.equal(useId({ building: 'yes', shop: 'supermarket' }), 'retail');
  assert.equal(useOf({ building: 'yes', shop: 'supermarket' }).label, 'Supermarket (shop)');
  assert.equal(useId({ building: 'yes', office: 'insurance' }), 'office');
  assert.equal(useId({ building: 'commercial', amenity: 'cinema' }), 'leisure');
  assert.equal(useId({ building: 'garage' }), 'minor');
  assert.equal(useId({ building: 'construction' }), 'construction');
});

test('a building with no use recorded is "unknown", never a guess', () => {
  assert.equal(useId({ building: 'yes' }), 'unknown');
  assert.equal(useOf({ building: 'yes' }).label, '');
  assert.equal(useId({ building: 'yes', name: 'Somewhere House' }), 'unknown');
  assert.equal(useId({ building: 'yes', 'building:levels': '4' }), 'unknown');
  // an unusual but recorded value is kept as itself
  assert.equal(useId({ building: 'bunker' }), 'other');
  assert.equal(useOf({ building: 'bunker' }).label, 'Bunker');
  assert.equal(useId({ building: 'yes', man_made: 'tower' }), 'other');
  assert.equal(useId({ building: 'yes', man_made: 'silo' }), 'industry');
});

test('build dates are kept as recorded, only tidied', () => {
  assert.equal(dateOf({}), '');
  assert.equal(dateOf({ start_date: '1911' }), '1911');
  assert.equal(dateOf({ start_date: '1911-01-01' }), '1911');
  assert.equal(dateOf({ start_date: '1911-07' }), '1911');
  assert.equal(dateOf({ start_date: '1911-07-19' }), '1911-07-19');
  assert.equal(dateOf({ start_date: '~1850' }), 'about 1850');
  assert.equal(dateOf({ start_date: 'c1850' }), 'about 1850');
  assert.equal(dateOf({ start_date: 'circa 1850' }), 'about 1850');
  assert.equal(dateOf({ start_date: '1904..1978' }), '1904 to 1978');
  assert.equal(dateOf({ start_date: 'C19' }), '19th century');
  assert.equal(dateOf({ start_date: 'C21' }), '21st century');
  assert.equal(dateOf({ construction_date: '1960s' }), '1960s');
  assert.equal(dateOf({ start_date: ' ', year_of_construction: '1975' }), '1975');
});

test('recorded heights, floors and names', () => {
  assert.equal(heightTag('98'), 98);
  assert.equal(heightTag('98 m'), 98);
  assert.equal(heightTag('12.5'), 12.5);
  assert.equal(heightTag("100'"), 30.5);
  assert.equal(heightTag('10\'6"'), 3.2);
  assert.ok(Number.isNaN(heightTag('tall')));
  assert.ok(Number.isNaN(heightTag(undefined)));
  assert.equal(levelsTag('13'), 13);
  assert.equal(levelsTag('2.5'), 3);
  assert.equal(levelsTag('0'), 0);
  assert.equal(levelsTag('many'), 0);
  assert.equal(nameOf({ name: ' Royal Liver Building ' }), 'Royal Liver Building');
  assert.equal(nameOf({ 'name:en': 'Cathedral' }), 'Cathedral');
  assert.equal(nameOf({ building: 'yes' }), '');
});

// ---- format ----

const square = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
const SAMPLE = [
  { id: 24611033, rings: [square(-100, 50, 40)], use: 7, label: 'Church', name: 'St Example', date: '1911', height: 98, levels: 13 },
  { id: 5, relation: true, rings: [square(0, 0, 30), square(10, 10, 10)], use: 0, label: '', name: '', date: '', height: NaN, levels: 0 },
  { id: 24611000, rings: [[[-9400.3, -9000.1], [-9390, -9000.1], [-9395, -8990.7]]], use: 1, label: 'House', name: '', date: '', height: 0, levels: 2 },
];
const pack = (list, q = 0.2) => {
  const { bytes, columns, strings } = encodeBuildings(list, q);
  const rings = list.reduce((s, b) => s + b.rings.length, 0);
  const vertices = list.reduce((s, b) => s + b.rings.reduce((t, r) => t + r.length, 0), 0);
  return decodeBuildings({ count: list.length, rings, vertices, quantum: q, columns, strings }, bytes);
};

test('buildings survive the round trip through the file format', () => {
  const d = pack(SAMPLE);
  assert.equal(d.count, 3);
  assert.deepEqual([...d.id], [24611033, 5, 24611000]);
  assert.deepEqual([...d.relation], [0, 1, 0]);
  assert.equal(d.strings.names[d.name[0]], 'St Example');
  assert.equal(d.strings.labels[d.label[0]], 'Church');
  assert.equal(d.strings.dates[d.date[0]], '1911');
  assert.equal(d.strings.dates[d.date[1]], '');
  assert.equal(d.height[0], 98);
  assert.ok(Number.isNaN(d.height[1]) && Number.isNaN(d.height[2]));
  assert.deepEqual([...d.levels], [13, 0, 2]);
  assert.deepEqual([...d.use], [7, 0, 1]);
  assert.equal(ringsOf(d, 1).length, 2);
  SAMPLE.forEach((b, i) => {
    const back = ringsOf(d, i);
    b.rings.forEach((ring, r) => ring.forEach(([x, y], v) => assert.ok(Math.hypot(back[r][v][0] - x, back[r][v][1] - y) <= 0.15, `${i}/${r}/${v}`)));
  });
  assert.deepEqual([...d.box.slice(0, 4)], [-100, 50, -60, 90]);
});

// ---- geometry ----

test('points inside a courtyard are not inside the building', () => {
  const d = pack(SAMPLE);
  assert.ok(inside(d, 1, 5, 5));
  assert.ok(!inside(d, 1, 15, 15), 'the courtyard');
  assert.ok(!inside(d, 1, 35, 5));
  assert.ok(Math.abs(edgeDistance(d, 1, 35, 5) - 5) < 1e-6);
});

test('the index finds the clicked building, a near miss within the slack, and nothing beyond', () => {
  const d = pack(SAMPLE);
  const idx = createIndex(d, 50);
  assert.equal(idx.at(-80, 70), 0);
  assert.equal(idx.at(5, 5), 1);
  assert.equal(idx.at(15, 15), -1, 'courtyard, no slack');
  assert.equal(idx.at(32, 5, 3), 1, '2 m outside, 3 m slack');
  assert.equal(idx.at(36, 5, 3), -1, '6 m outside');
  assert.equal(idx.at(-9394, -8997), 2);
});

test('a tower mapped inside its podium is found before the podium', () => {
  const d = pack([
    { id: 1, rings: [square(0, 0, 100)], use: 3, label: '', name: 'Podium', date: '', height: 0, levels: 0 },
    { id: 2, rings: [square(40, 40, 20)], use: 3, label: '', name: 'Tower', date: '', height: 0, levels: 0 },
  ]);
  const idx = createIndex(d);
  assert.equal(idx.at(50, 50, 3), 1);
  assert.equal(idx.at(10, 10, 3), 0);
});

test('simplifying drops points on straight walls and keeps corners', () => {
  const ring = [[0, 0], [5, 0.05], [10, 0], [10, 10], [5, 10], [0, 10]];
  assert.deepEqual(simplifyRing(ring, 0.25), [[0, 0], [10, 0], [10, 10], [0, 10]]);
  const tri = [[0, 0], [10, 0], [0, 10]];
  assert.deepEqual(simplifyRing(tri, 0.25), tri);
});

// ---- heights on a made-up model ----

function fakeTerrain(cells) {
  // 10 x 10 cells of 5 m from (0, 0), flat ground at 10 m; cells: [[i, j, height, kind]]
  const above = new Uint8Array(100), kind = new Uint8Array(100);
  for (const [i, j, h, k] of cells) {
    above[j * 10 + i] = encodeAbove(h);
    kind[j * 10 + i] = k;
  }
  const meta = {
    origin: { lon: -2.9552, lat: 53.4017, height: 0 },
    curvature: { inv2N: 0, inv2M: 0 },
    x0: 0,
    y0: 0,
    ground: { nx: 2, ny: 2, cell: 25 },
    above: { nx: 10, ny: 10, cell: 5 },
  };
  return createTerrain({ meta, ground: new Float32Array([10, 10, 10, 10]), above, kind });
}

test('the estimate is the highest roof cell inside the outline, and the median roof', () => {
  const t = fakeTerrain([
    [2, 2, 20, KIND.BUILDING], [3, 2, 20, KIND.BUILDING], [2, 3, 20, KIND.BUILDING], [3, 3, 32, KIND.BUILDING],
    [4, 2, 45, KIND.BUILDING], // next door, outside the outline
    [1, 2, 15, KIND.CANOPY], // a tree in the garden, outside too
  ]);
  const d = pack([{ id: 1, rings: [square(10, 10, 10)], use: 1, label: '', name: '', date: '', height: 0, levels: 0 }]);
  const e = estimate(d, 0, t);
  assert.equal(e.cells, 4);
  assert.equal(e.top, 32);
  assert.equal(e.roof, 20);
});

test('a tree over a roof does not count when the model has building cells', () => {
  const t = fakeTerrain([[2, 2, 6, KIND.BUILDING], [3, 2, 6, KIND.BUILDING], [2, 3, 14, KIND.CANOPY], [3, 3, 6, KIND.BUILDING]]);
  const d = pack([{ id: 1, rings: [square(10, 10, 10)], use: 1, label: '', name: '', date: '', height: 0, levels: 0 }]);
  assert.equal(estimate(d, 0, t).top, 6);
});

test('a lone spike far above the rest (a crane caught in a cell) is passed over', () => {
  const cells = [];
  for (let i = 2; i < 6; i++) for (let j = 2; j < 4; j++) cells.push([i, j, 30, KIND.BUILDING]);
  cells[0][2] = 80;
  const t = fakeTerrain(cells);
  const d = pack([{ id: 1, rings: [square(10, 10, 20)], use: 3, label: '', name: '', date: '', height: 0, levels: 0 }]);
  assert.equal(estimate(d, 0, t).top, 30);
});

test('a shed smaller than a cell uses the cell under it; outside the model it is NaN', () => {
  const t = fakeTerrain([[4, 4, 3, KIND.BUILDING]]);
  const d = pack([
    { id: 1, rings: [square(21, 21, 3)], use: 12, label: '', name: '', date: '', height: 0, levels: 0 },
    { id: 2, rings: [square(500, 500, 10)], use: 12, label: '', name: '', date: '', height: 0, levels: 0 },
  ]);
  const all = estimateAll(d, t);
  assert.equal(all.top[0], 3);
  assert.ok(Number.isNaN(all.top[1]));
});

// ---- the real data: known buildings against the surface model ----

const file = (f) => new URL(`../data/${f}`, import.meta.url);
const smeta = JSON.parse(readFileSync(file('surface.json'), 'utf8'));
const city = createTerrain(decodeSurface(smeta, new Uint8Array(zlib.gunzipSync(readFileSync(file('surface.bin.gz'))))));
const bmeta = JSON.parse(readFileSync(file('buildings.json'), 'utf8'));
const real = decodeBuildings(bmeta, new Uint8Array(zlib.gunzipSync(readFileSync(file('buildings.bin.gz')))));
const frame = makeFrame(bmeta.origin, bmeta.curvature);
const realIndex = createIndex(real);
const find = (lon, lat) => realIndex.at(...frame.toLocal(lon, lat), 3);

test('the data file covers the 3D city and uses the surface model frame', () => {
  assert.deepEqual(bmeta.origin, smeta.origin);
  assert.ok(real.count > 200000, `${real.count} buildings`);
  assert.ok([...real.use].every((u) => u < USES.length));
  assert.ok([...real.name].every((n) => n < bmeta.strings.names.length));
  assert.ok([...real.date].every((n) => n < bmeta.strings.dates.length));
});

test('the Liver Building and the Cathedral carry their OSM names and recorded dates', () => {
  const liver = find(-2.99586, 53.40584), cathedral = find(-2.97326, 53.39746);
  assert.equal(bmeta.strings.names[real.name[liver]], 'Royal Liver Building');
  assert.equal(bmeta.strings.dates[real.date[liver]], '1911');
  assert.equal(bmeta.strings.names[real.name[cathedral]], 'Liverpool Cathedral');
  assert.equal(bmeta.strings.dates[real.date[cathedral]], '1904 to 1978');
});

test('Royal Liver Building: about 98 m to the top of the Liver Birds; the model says 85-100 m', () => {
  const b = find(-2.99586, 53.40584);
  assert.ok(b >= 0, 'outline found');
  const e = estimate(real, b, city);
  assert.ok(e.top >= 85 && e.top <= 100, `top ${e.top}`);
  assert.ok(e.roof < e.top - 10, `the main roof (${e.roof}) is well below the clock towers`);
});

test('Liverpool Cathedral: the tower is 101 m; the model says 95-110 m', () => {
  const b = find(-2.97326, 53.39746);
  assert.ok(b >= 0, 'outline found');
  const e = estimate(real, b, city);
  assert.ok(e.top >= 95 && e.top <= 110, `top ${e.top}`);
  assert.ok(e.cells > 200, 'a big footprint');
});

test('a terraced house in Anfield comes out under 15 m', () => {
  const b = find(-2.96305, 53.43195); // a terrace near Rockfield Road
  assert.ok(b >= 0, 'outline found');
  assert.equal(USES[real.use[b]].id, 'home');
  const e = estimate(real, b, city);
  assert.ok(e.top > 2 && e.top < 15, `top ${e.top}`);
});

// ---- colours and the texture window ----

test('height bands and wording', () => {
  assert.equal(heightBand(NaN), -1);
  assert.equal(heightBand(0), 0);
  assert.equal(heightBand(4.9), 0);
  assert.equal(heightBand(5), 1);
  assert.equal(heightBand(8), 2);
  assert.equal(heightBand(98), HEIGHT_BANDS.length - 1);
  assert.equal(heightLabel(0), '0–5 m');
  assert.equal(heightLabel(HEIGHT_BANDS.length - 1), '50 m and over');
  assert.equal(HEIGHT_COLORS.length, HEIGHT_BANDS.length);
  assert.equal(aboutMetres(92.3), 'about 92 m');
  assert.equal(aboutMetres(7.3), 'about 7.5 m');
  assert.equal(aboutMetres(NaN), '');
});

test('height colours are a spectrum: all different hues, none near black or white, none the selection colour', () => {
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const hue = ([r, g, b]) => {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
  };
  // past red into crimson counts on from 0 (360 -> 0 -> -20)
  const hues = HEIGHT_COLORS.map((c) => hue(rgb(c))).map((h) => (h > 300 ? h - 360 : h));
  // low = blue (~230), tall = crimson (~-25): hue falls all the way, band by band
  for (let k = 1; k < hues.length; k++) assert.ok(hues[k] < hues[k - 1] - 8, `band ${k} hue ${hues[k]} after ${hues[k - 1]}`);
  assert.ok(hues[0] - hues.at(-1) > 200, 'spans blue to red');
  for (const c of HEIGHT_COLORS) {
    const [r, g, b] = rgb(c);
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    assert.ok(luma > 0.12 && luma < 0.85, `${c} luma ${luma}`);
  }
  assert.ok(!HEIGHT_COLORS.includes(selectColor('height')));
  assert.ok(!USE_COLORS.includes(selectColor('use')));
});

test('in the city centre the height bands spread the buildings out', () => {
  const [x0, y0] = frame.toLocal(-3.0, 53.398), [x1, y1] = frame.toLocal(-2.965, 53.415);
  const count = new Array(HEIGHT_BANDS.length).fill(0);
  let n = 0;
  for (let b = 0; b < real.count; b++) {
    const bx = (real.box[b * 4] + real.box[b * 4 + 2]) / 2, by = (real.box[b * 4 + 1] + real.box[b * 4 + 3]) / 2;
    if (bx < x0 || bx > x1 || by < y0 || by > y1) continue;
    const k = heightBand(estimate(real, b, city).top);
    if (k < 0) continue;
    count[k]++;
    n++;
  }
  assert.ok(n > 1000, `${n} buildings`);
  assert.ok(Math.max(...count) / n < 0.3, `largest band ${Math.max(...count)} of ${n}: ${count}`);
  assert.ok(count.filter((c) => c / n > 0.03).length >= 7, `bands with over 3%: ${count}`);
  assert.ok(count.at(-1) > 5, 'the towers have a band of their own');
});

test('every use has exactly one colour group, and at most 8 colours plus grey', () => {
  const table = useGroupTable(USES.map((u) => u.id));
  assert.ok(table.every((g) => g >= 0 && g < USE_GROUPS.length));
  assert.equal(USE_COLORS.length, USE_GROUPS.length);
  assert.ok(USE_GROUPS.length <= 9);
  assert.equal(USE_GROUPS[table[0]].label, 'Not recorded or other');
});

test('the texture window grows with height in steps and is kept for small moves', () => {
  const low = windowFor(0, 0, 100);
  assert.equal(low.size, 1500);
  assert.deepEqual([low.x, low.y], [-750, -750]);
  const high = windowFor(0, 0, 3500);
  assert.ok(high.size >= 3500 * 5 && high.size <= 3500 * 5 * 1.5);
  assert.equal(windowFor(0, 0, 1e6).size, 20000);
  assert.ok(windowOk(low, windowFor(100, -100, 120)));
  assert.ok(!windowOk(low, windowFor(400, 0, 100)), 'moved more than a sixth');
  assert.ok(!windowOk(low, windowFor(0, 0, 600)), 'zoomed out');
  assert.ok(!windowOk(null, low));
});
