// node --test tests/census.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { breaks, classify, jenks, quantile, median, medianFromSingleYears, medianFromBands, overlap, contains, circleRing, labelPoint, bbox, groupApart } from '../js/features/census/stats.js';
import { createModel, format, classLabels, summary, toCsv, areasCsv } from '../js/features/census/model.js';
import { INDICATORS, TABLES, byId } from '../js/features/census/indicators.js';
import { regression } from '../js/core/charts.js';

const read = (f) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), 'utf8'));
const census = read('census.json');
const model = createModel(census, read('lsoa_imd.geojson').features);
const ind = (id) => byId.get(id);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} is not within ${tol} of ${b}`);
const square = (x, y, s) => [[[x, y], [x + s, y], [x + s, y + s], [x, y + s]]];

test('quantiles and medians', () => {
  assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(quantile([1, 2, 3, 4], 0.25), 1.75);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([4, NaN, 2]), 3);
  assert.ok(Number.isNaN(median([])));
});

test('class breaks', () => {
  const v = [0, 1, 2, 3, 4, 5, 6, 7, 8, 100];
  assert.deepEqual(breaks(v, 'equal', 4), [0, 25, 50, 75, 100]);
  assert.deepEqual(breaks([1, 2, 3, 4, 5], 'quantile', 4), [1, 2, 3, 4, 5]);
  // three obvious clumps
  assert.deepEqual(breaks([1, 2, 3, 20, 21, 22, 90, 91, 92], 'natural', 3), [1, 20, 90, 92]);
  // one far-off value is a class of its own, and is counted
  assert.deepEqual(breaks([1, 2, 3, 20, 21, 22, 900], 'natural', 3), [1, 20, 900, 900]);
  assert.deepEqual([3, 22, 900].map((v) => classify(v, [1, 20, 900, 900])), [0, 1, 2]);
  // ties collapse instead of making empty or repeated classes
  assert.deepEqual(breaks([0, 0, 0, 0, 0, 0, 0, 1, 2], 'quantile', 4), [0, 2]);
  assert.deepEqual(breaks([5, 5, 5], 'quantile', 5), [5, 5]);
  assert.deepEqual(breaks([NaN, null, undefined], 'equal', 5), []);
  // no data doesn't count
  assert.deepEqual(breaks([0, NaN, 10], 'equal', 2), [0, 5, 10]);
});

test('natural breaks are the best possible (checked against every split)', () => {
  const v = [1, 1.5, 4, 4.2, 4.4, 9, 13, 13.5, 14, 30].sort((a, b) => a - b);
  const ssd = (a) => {
    const m = a.reduce((x, y) => x + y, 0) / a.length;
    return a.reduce((x, y) => x + (y - m) ** 2, 0);
  };
  let best = Infinity, at = null;
  for (let i = 1; i < v.length - 2; i++) {
    for (let j = i + 1; j < v.length - 1; j++) {
      for (let k = j + 1; k < v.length; k++) {
        const c = ssd(v.slice(0, i)) + ssd(v.slice(i, j)) + ssd(v.slice(j, k)) + ssd(v.slice(k));
        if (c < best) (best = c), (at = [v[i], v[j], v[k]]);
      }
    }
  }
  assert.deepEqual(jenks(v, 4), at);
});

test('classify puts every value in one class, breaks go up', () => {
  const b = [0, 10, 20, 30];
  assert.deepEqual([0, 9.99, 10, 20, 30].map((v) => classify(v, b)), [0, 0, 1, 2, 2]);
  assert.equal(classify(NaN, b), -1);
  for (const method of ['quantile', 'equal', 'natural']) {
    for (const d of INDICATORS) {
      const v = model.values(d), br = breaks(v, method, 5);
      assert.ok(br.length >= 2 && br.every((x, i) => !i || x > br[i - 1] || (method === 'natural' && i === br.length - 1)), `${d.id} ${method}`);
      const seen = new Set(v.map((x) => classify(x, br)).filter((c) => c >= 0));
      if (method === 'natural') assert.equal(br.length, 6, `${d.id}: not the number of classes asked for`);
      if (method !== 'equal') assert.equal(seen.size, br.length - 1, `${d.id} ${method}: an empty class`);
      assert.equal(classLabels(d, br).length, br.length - 1);
    }
  }
});

test('median ages', () => {
  // ages 0..3 with 10, 10, 10, 30 people: person 30 of 60 is aged 2
  assert.equal(medianFromSingleYears([10, 10, 10, 30]), 2);
  assert.equal(medianFromSingleYears([0, 0, 5]), 2);
  assert.ok(Number.isNaN(medianFromSingleYears([0, 0])));
  // 10 people in 0-5, 30 in 5-10: the 20th person is a third of the way into the second band
  near(medianFromBands([10, 30], [[0, 5], [5, 10]]), 5 + 5 / 3, 1e-9);
});

test('share of an area inside a shape', () => {
  const a = [square(0, 0, 10)];
  near(overlap(a, [square(5, 0, 10)]), 0.5, 1e-9);
  near(overlap(a, [square(5, 5, 10)]), 0.25, 0.01);
  assert.equal(overlap(a, [square(20, 20, 5)]), 0);
  near(overlap(a, [square(-5, -5, 50)]), 1, 1e-9);
  // a hole in the area: 100 - 16 = 84, of which the left half holds 42
  const holed = [[square(0, 0, 10)[0], square(3, 3, 4)[0]]];
  near(overlap(holed, [[[[-5, -5], [5, -5], [5, 15], [-5, 15]]]]), 0.5, 0.01);
  // a concave C shape covers 10 x 2 + 10 x 2 + 2 x 6 = 52
  near(overlap(a, [[[[0, 0], [10, 0], [10, 2], [2, 2], [2, 8], [10, 8], [10, 10], [0, 10]]]]), 0.52, 0.01);
  // a circle of radius 5 in the middle
  const disc = Array.from({ length: 200 }, (_, i) => [5 + 5 * Math.cos((i / 100) * Math.PI), 5 + 5 * Math.sin((i / 100) * Math.PI)]);
  near(overlap(a, [[disc]]), Math.PI / 4, 0.005);
  assert.equal(contains(holed, 5, 5), false);
  assert.equal(contains(holed, 1, 1), true);
});

test('circle size and label points', () => {
  const r = circleRing(-2.98, 53.4, 1000);
  near((r[0][0] + 2.98) * 111320 * Math.cos((53.4 * Math.PI) / 180), 1000, 1);
  for (const a of model.areas) assert.ok(contains(a.polys, a.lon, a.lat), `${a.name}: label point outside`);
});

test('draped areas are grouped so that no two rectangles in a group touch', () => {
  assert.deepEqual(groupApart([[0, 0, 2, 2], [1, 1, 3, 3], [5, 0, 6, 1]]), [[0, 2], [1]]);
  assert.deepEqual(groupApart([[0, 0, 1, 1], [1.5, 0, 2, 1]], 1), [[0], [1]]); // too close
  const boxes = model.areas.flatMap((a) => a.polys.map((p) => bbox([p])));
  const groups = groupApart(boxes, 0.0002);
  assert.deepEqual(groups.flat().sort((a, b) => a - b), boxes.map((_, i) => i)); // each one once
  assert.ok(groups.length < 20, `${groups.length} groups`);
});

test('published Census 2021 figures', () => {
  const { Liverpool: L, Wirral: W, England: E } = model.refs;
  assert.equal(Math.round(model.residents(L) / 100) * 100, 486100);
  assert.equal(Math.round(model.residents(W) / 100) * 100, 320200);
  assert.deepEqual([L.medianAge, W.medianAge, E.medianAge], [35, 44, 40]);
  const pc = (id, r) => +model.value(ind(id), r).toFixed(1);
  assert.equal(pc('socialRent', L), 26.4);
  assert.equal(pc('privateRent', L), 26.1);
  assert.equal(pc('relNone', W), 37.3);
  assert.equal(pc('relChristian', W), 55);
});

test('areas cover both districts and add up to them', () => {
  assert.equal(model.areas.length, 511);
  for (const [name, n] of [['Liverpool', 302], ['Wirral', 209]]) {
    const mine = model.areas.filter((a) => a.lad === name);
    assert.equal(mine.length, n);
    const sum = model.aggregate(mine.map((rec) => ({ rec, w: 1 })));
    const ref = model.refs[name];
    near(model.residents(sum) / model.residents(ref), 1, 0.001);
    near(sum.area / ref.area, 1, 0.002);
    for (const d of INDICATORS.filter((i) => i.kind === 'share')) near(model.value(d, sum), model.value(d, ref), 0.1, `${name} ${d.id}`);
    near(model.value(ind('hhSize'), sum), model.value(ind('hhSize'), ref), 0.01);
    near(sum.medianAge, ref.medianAge, 1, `${name} median age from bands`);
  }
});

test('every share is a percentage and every table is complete', () => {
  for (const d of INDICATORS.filter((i) => i.kind === 'share')) {
    for (const a of model.areas) {
      const v = model.value(d, a);
      assert.ok(v >= 0 && v <= 100, `${d.id} ${a.name}: ${v}`);
    }
  }
  for (const t of Object.keys(TABLES)) near(model.breakdown(model.areas[0], t).reduce((a, c) => a + c.value, 0), 100, 1e-9, t);
});

test('weighted totals', () => {
  const [a, b] = model.areas;
  const half = model.aggregate([{ rec: a, w: 0.5 }, { rec: b, w: 1 }]);
  near(model.residents(half), model.residents(a) / 2 + model.residents(b), 1e-6);
  near(half.density, model.residents(half) / (a.area / 2 + b.area), 1e-6);
  // shares come from summed counts, not from averaging two percentages
  const d = ind('noCar');
  const cars = (r) => [(model.value(d, r) / 100) * model.total(r, 'TS045'), model.total(r, 'TS045')];
  const [na, ta] = cars(a), [nb, tb] = cars(b);
  near(model.value(d, half), (100 * (na / 2 + nb)) / (ta / 2 + tb), 1e-9);
  assert.ok(Number.isNaN(model.value(ind('price'), half)));
});

test('selecting with a shape', () => {
  const a = model.areas.find((x) => x.name === 'Liverpool 061C');
  // the area's own outline selects all of it, and next to nothing of its neighbours
  const parts = model.inside(a.polys[0][0]);
  near(parts.find((p) => p.rec === a).w, 1, 0.01);
  assert.ok(parts.filter((p) => p.rec !== a).every((p) => p.w < 0.1));
  assert.equal(model.areaAt(a.lon, a.lat), a);
  assert.equal(model.areaAt(-3.0035, 53.405), null); // the middle of the Mersey
  // a circle around everything is both districts
  const everything = model.aggregate(model.inside(circleRing(-3.05, 53.37, 40000)));
  near(model.residents(everything), 806287, 50);
});

test('find, rank and CSV', () => {
  const hits = model.find([{ id: 'noCar', op: 'over', value: 50 }, { id: 'age65', op: 'over', value: 20 }]);
  const want = model.areas.filter((a) => model.value(ind('noCar'), a) > 50 && model.value(ind('age65'), a) > 20);
  assert.ok(want.length > 0);
  assert.deepEqual(hits, want);
  assert.deepEqual(model.find([]), []);
  assert.deepEqual(model.find([{ id: 'noCar', op: 'over', value: NaN }]), []);
  // areas with no price never match, whichever way the condition goes
  const blank = model.areas.filter((a) => a.price === null);
  assert.ok(blank.length > 0);
  assert.ok(!model.find([{ id: 'price', op: 'under', value: 1e9 }]).some((a) => blank.includes(a)));

  const r = model.rank(ind('medianAge'));
  assert.equal(r.length, 511);
  assert.ok(r[0].value >= r[1].value && r[509].value >= r[510].value);
  const tie = r.findIndex((x, i) => i && x.value === r[i - 1].value);
  assert.equal(r[tie].rank, r[tie - 1].rank);

  assert.equal(toCsv(['a', 'b,c'], [['x "y"', 1], [null, NaN]]), 'a,"b,c"\r\n"x ""y""",1\r\n,\r\n');
  const lines = areasCsv(model, hits.slice(0, 2), [ind('noCar')]).trim().split('\r\n');
  assert.equal(lines[0], 'LSOA code,LSOA name,Neighbourhood,District,Households with no car or van (%)');
  assert.equal(lines.length, 3);
});

test('formatting and legend text', () => {
  assert.equal(format(ind('price'), 185000), '£185,000');
  assert.equal(format(ind('noCar'), 34.249), '34.2%');
  assert.equal(format(ind('density'), 4310.2), '4,310 people/km²');
  assert.equal(format(ind('hhSize'), 2.1), '2.10 people');
  assert.equal(format(ind('noCar'), NaN), 'No data');
  assert.deepEqual(classLabels(ind('noCar'), [0, 10, 20]), ['0.0 – under 10.0', '10.0 – 20.0']);
  assert.deepEqual(classLabels(ind('price'), [50000, 900000, 900000]), ['£50,000 – under £900,000', '£900,000']);
  assert.deepEqual(classLabels(ind('medianAge'), [20, 30.5, 40]), ['20 – 30', '31 – 40']);
});

test('summary only says what the figures say', () => {
  for (const a of model.areas) {
    const s = summary(model, a, model.refs[a.lad]);
    assert.ok(!/NaN|undefined|null|worst|best/i.test(s), s);
    assert.ok(s.includes(`${Math.round(model.value(ind('noCar'), a))}%`));
  }
  const L = model.refs.Liverpool;
  assert.match(summary(model, L, L), /the same as in Liverpool.*close to those of Liverpool/s);
});

test('a known relationship: no car goes with income deprivation', () => {
  const r = regression(model.areas.map((a) => ({ x: model.value(ind('noCar'), a), y: model.value(ind('imd_inc'), a) }))).r;
  assert.ok(r > 0.7 && r < 1, `r = ${r}`);
});
