// node --test tests/heritage.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normaliseGrade, gradeInfo, tidyName, homesLabel, parsePoint, parsePolygons, simplifyRing, permissionLabel, ownershipLabel, links } from '../js/features/heritage/model.js';

test('grades', () => {
  assert.equal(normaliseGrade('II*'), 'II*');
  assert.equal(normaliseGrade('Grade II*'), 'II*');
  assert.equal(normaliseGrade('IIstar'), 'II*');
  assert.equal(normaliseGrade('2*'), 'II*');
  assert.equal(normaliseGrade('I'), 'I');
  assert.equal(normaliseGrade('ii'), 'II');
  assert.equal(normaliseGrade('III'), '');
  assert.equal(normaliseGrade(null), '');
  assert.equal(gradeInfo('II*').label, 'Grade II*');
  assert.equal(gradeInfo('x'), null);
});

test('capitalised names become readable; mixed case is left alone', () => {
  assert.equal(tidyName('7, UNION STREET'), '7, Union Street');
  assert.equal(tidyName('CHURCH OF ST LUKE'), 'Church of St Luke');
  assert.equal(tidyName('THE BLACK BULL PUBLIC HOUSE'), 'The Black Bull Public House');
  assert.equal(tidyName("O'CONNELL'S BAR"), "O'Connell's Bar");
  assert.equal(tidyName('PILLAR NUMBER II AND III'), 'Pillar Number II and III');
  assert.equal(tidyName('Osborne House'), 'Osborne House');
  assert.equal(tidyName(''), '');
});

test('brownfield homes as published', () => {
  assert.equal(homesLabel('10', '20'), '10 to 20');
  assert.equal(homesLabel('12', '12'), '12');
  assert.equal(homesLabel('53', '0'), 'At least 53'); // a published record with max below min
  assert.equal(homesLabel('', '40'), 'Up to 40');
  assert.equal(homesLabel('', ''), 'Not recorded');
  assert.equal(homesLabel('0', '0'), '0');
  assert.equal(permissionLabel('not-permissioned'), 'No planning permission');
  assert.equal(permissionLabel(''), 'Not recorded');
  assert.equal(ownershipLabel('owned-by-a-public-authority'), 'A public authority');
  assert.equal(ownershipLabel('something-new'), 'Something new');
});

test('WKT points and polygons', () => {
  assert.deepEqual(parsePoint('POINT (-2.99452 53.408765)'), [-2.99452, 53.408765]);
  assert.equal(parsePoint(''), null);
  assert.equal(parsePoint('LINESTRING (0 0, 1 1)'), null);
  const sq = parsePolygons('POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0), (0.2 0.2, 0.4 0.2, 0.4 0.4, 0.2 0.2))');
  assert.equal(sq.length, 1);
  assert.equal(sq[0].length, 2); // outer + hole
  assert.deepEqual(sq[0][0], [[0, 0], [1, 0], [1, 1], [0, 1]]); // closing point dropped
  const multi = parsePolygons('MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)), ((5 5, 6 5, 6 6, 5 6, 5 5), (5.1 5.1, 5.2 5.1, 5.2 5.2, 5.1 5.1)))');
  assert.equal(multi.length, 2);
  assert.equal(multi[0].length, 1);
  assert.equal(multi[1].length, 2);
  assert.deepEqual(parsePolygons('POINT (1 2)'), []);
  assert.deepEqual(parsePolygons(''), []);
});

test('ring simplification drops points within the tolerance and keeps corners', () => {
  // a 100 m square at Liverpool with extra points along its edges, off the line by ~0.1 m
  const kx = 111320 * Math.cos((53.4 * Math.PI) / 180), ky = 110574;
  const ring = [];
  for (let i = 0; i < 10; i++) ring.push([(i * 10) / kx, (i % 2 ? 0.1 : 0) / ky]);
  for (let i = 0; i < 10; i++) ring.push([100 / kx, (i * 10) / ky]);
  for (let i = 0; i < 10; i++) ring.push([(100 - i * 10) / kx, 100 / ky]);
  for (let i = 0; i < 10; i++) ring.push([0, (100 - i * 10) / ky]);
  const out = simplifyRing(ring, 0.5);
  assert.equal(out.length, 4);
  const exact = simplifyRing(ring, 0.01);
  assert.ok(exact.length > 4);
  assert.deepEqual(simplifyRing([[0, 0], [1, 0], [1, 1]], 5), [[0, 0], [1, 0], [1, 1]]);
});

test('official links', () => {
  assert.equal(links.listed('1031614'), 'https://historicengland.org.uk/listing/the-list/list-entry/1031614');
  assert.equal(links.entity(44014341), 'https://www.planning.data.gov.uk/entity/44014341');
});

test('the baked file', () => {
  const d = JSON.parse(readFileSync(new URL('../data/heritage.json', import.meta.url), 'utf8'));
  assert.ok(d.listed.length > 2000);
  assert.ok(d.conservation.length > 50);
  assert.ok(d.brownfield.length > 100);
  for (const b of d.listed) assert.ok(['I', 'II*', 'II'].includes(b.grade), `grade ${b.grade}`);
  // The Royal Liver Building is Grade I (list entry 1356370), the Cunard Building II* (1052283).
  const liver = d.listed.find((b) => b.ref === '1356370');
  assert.ok(liver, 'Royal Liver Building is in the file');
  assert.equal(liver.grade, 'I');
  assert.ok(Math.abs(liver.lon - -2.9958) < 0.003 && Math.abs(liver.lat - 53.4058) < 0.003);
  assert.equal(d.listed.find((b) => b.ref === '1052283').grade, 'II*');
  // Castle Street conservation area (Liverpool, CA003) and the council allow-list
  assert.ok(d.conservation.some((a) => a.name === 'Castle Street' && a.ref === 'CA003'));
  assert.ok(!Object.values(d.organisations).some((n) => /Newcastle/.test(n)));
});
