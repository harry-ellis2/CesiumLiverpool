// node --test tests/food.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { RATINGS, ratingKey, ratingLabel, ratingT, scores, inspectionDate, normalise, filter, search, countByRating } from '../js/features/food/model.js';

// Shaped like api.ratings.food.gov.uk (x-api-version: 2) records, 2026-12-17.
const api = (o) => ({
  AddressLine1: '40 Hope Street', AddressLine2: '', AddressLine3: 'Liverpool', AddressLine4: '', BusinessName: '1931',
  BusinessType: 'Restaurant/Cafe/Canteen', FHRSID: 1571033, LocalAuthorityName: 'Liverpool', NewRatingPending: false, PostCode: 'L1 9DA',
  RatingDate: '2023-02-13T00:00:00', RatingValue: '5', RightToReply: '', geocode: { longitude: '-2.9710969', latitude: '53.4009327' },
  scores: { Hygiene: 5, Structural: 5, ConfidenceInManagement: 5 }, ...o,
});

test('rating values, statuses as themselves', () => {
  assert.equal(ratingKey('5'), '5');
  assert.equal(ratingKey(0), '0');
  assert.equal(ratingKey('AwaitingInspection'), 'awaiting');
  assert.equal(ratingKey('Awaiting Publication'), 'awaiting');
  assert.equal(ratingKey('Exempt'), 'exempt');
  assert.equal(ratingKey('Pass'), 'other');
  assert.equal(ratingLabel('0').long, '0: Urgent improvement necessary');
  assert.equal(ratingLabel('5').long, '5: Very good');
  assert.match(ratingLabel('awaiting').long, /not yet rated/);
  assert.match(ratingLabel('awaiting', { publication: true }).long, /awaiting publication/);
  assert.match(ratingLabel('exempt').long, /not rated/);
  // statuses never get a place on the score scale
  assert.equal(ratingT('awaiting'), null);
  assert.equal(ratingT('exempt'), null);
  assert.equal(ratingT('5'), 0);
  assert.equal(ratingT('0'), 1);
  assert.ok(ratingT('3') < 0.4 && ratingT('2') > 0.6, 'no rating sits on the grey middle');
});

test('scores are penalty points with the FSA words', () => {
  const s = scores({ Hygiene: 15, Structural: 0, ConfidenceInManagement: 30 });
  assert.deepEqual(s.map((x) => [x.points, x.max, x.words]), [
    [15, 25, 'Improvement necessary'],
    [0, 25, 'Very good'],
    [30, 30, 'Urgent improvement necessary'],
  ]);
  assert.equal(scores({ Hygiene: 20, Structural: 5, ConfidenceInManagement: 20 })[2].words, 'Major improvement necessary');
  assert.deepEqual(scores({ Hygiene: null, Structural: null, ConfidenceInManagement: null }), []);
  assert.deepEqual(scores(null), []);
});

test('dates: the 1901 placeholder means none', () => {
  assert.equal(inspectionDate('2023-02-13T00:00:00'), '13 February 2023');
  assert.equal(inspectionDate('1901-01-01T00:00:00'), '');
  assert.equal(inspectionDate(null), '');
});

test('normalise', () => {
  const p = normalise(api({}));
  assert.equal(p.id, 1571033);
  assert.equal(p.rating, '5');
  assert.equal(p.address, '40 Hope Street, Liverpool');
  assert.ok(Math.abs(p.lon - -2.9710969) < 1e-9);
  assert.equal(p.scores.length, 3);
  const q = normalise(api({ RatingValue: 'AwaitingInspection', RatingDate: '1901-01-01T00:00:00', geocode: { longitude: '', latitude: '' }, BusinessName: '  ' }));
  assert.equal(q.rating, 'awaiting');
  assert.equal(q.date, '');
  assert.ok(Number.isNaN(q.lon));
  assert.equal(q.name, 'Unnamed business');
  assert.ok(Number.isNaN(normalise(api({ geocode: null })).lat));
});

test('filter, search and counts', () => {
  const places = [
    normalise(api({ FHRSID: 1, BusinessName: 'Mersey Kebab House', RatingValue: '1', BusinessType: 'Takeaway/sandwich shop', PostCode: 'L8 1AA' })),
    normalise(api({ FHRSID: 2, BusinessName: 'The Kebab Shop', RatingValue: '5', BusinessType: 'Takeaway/sandwich shop' })),
    normalise(api({ FHRSID: 3, BusinessName: 'Kebab', RatingValue: 'AwaitingInspection' })),
    normalise(api({ FHRSID: 4, BusinessName: 'Corner Shop', RatingValue: 'Exempt', BusinessType: 'Retailers - other' })),
    normalise(api({ FHRSID: 5, BusinessName: 'Odd One', RatingValue: 'Pass' })),
  ];
  assert.deepEqual(filter(places, { ratings: new Set(['1', '5']), type: 'all' }).map((p) => p.id), [1, 2]);
  assert.deepEqual(filter(places, { ratings: new Set(RATINGS), type: 'Takeaway/sandwich shop' }).map((p) => p.id), [1, 2]);
  assert.deepEqual(filter(places, { ratings: new Set(['awaiting']) }).map((p) => p.id), [3, 5]);
  assert.deepEqual(filter(places, { ratings: new Set() }), []);
  assert.deepEqual(search(places, 'kebab').map((p) => p.id), [3, 1, 2]); // exact name first, then by name
  assert.equal(search(places, 'mersey')[0].id, 1);
  assert.deepEqual(search(places, 'kebab house').map((p) => p.id), [1]);
  assert.deepEqual(search(places, 'l8').map((p) => p.id), [1]); // postcode
  assert.deepEqual(search(places, 'ebab'), []); // words must start a word
  assert.deepEqual(search(places, '  '), []);
  const c = countByRating(places);
  assert.equal(c['1'], 1);
  assert.equal(c['5'], 1);
  assert.equal(c.awaiting, 2);
  assert.equal(c.exempt, 1);
});
