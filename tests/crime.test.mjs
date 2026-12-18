// node --test tests/crime.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATEGORIES, categoryName, TILE, tilesFor, polyParam, normalise, merge, groupByPlace, countByCategory, inBox, monthLabel, placeName } from '../js/features/crime/model.js';

// Shaped like data.police.uk /crimes-street records, 2026-10.
const api = (id, cat, lat, lon, street = 'On or near Parking Area', outcome = null) => ({
  category: cat, location_type: 'Force', location: { latitude: String(lat), street: { id: 1, name: street }, longitude: String(lon) },
  context: '', outcome_status: outcome, persistent_id: '', id, location_subtype: '', month: '2026-10',
});

test('grid tiles cover the box, nearest the middle first', () => {
  const box = { west: -2.995, east: -2.985, south: 53.400, north: 53.410 };
  const tiles = tilesFor(box);
  for (const [lon, lat] of [[box.west, box.south], [box.east, box.north], [-2.99, 53.405]]) assert.ok(tiles.some((t) => inBox(t, lon, lat)), `${lon},${lat} is covered`);
  for (const t of tiles) {
    assert.ok(Math.abs(t.east - t.west - TILE.lon) < 1e-9);
    assert.ok(Math.abs(t.north - t.south - TILE.lat) < 1e-9);
  }
  assert.ok(inBox(tiles[0], -2.99, 53.405)); // the middle's tile comes first
  for (let i = 1; i < tiles.length; i++) assert.ok(tiles[i].d >= tiles[i - 1].d);
  // the same place always gets the same tile, so the cache works across views
  assert.equal(tilesFor({ west: -2.99, east: -2.99, south: 53.405, north: 53.405 })[0].key, tilesFor({ west: -2.991, east: -2.989, south: 53.404, north: 53.406 }).find((t) => inBox(t, -2.99, 53.405)).key);
  // -2.995..-2.905 spans columns -100..-97; 53.38..53.43 spans rows 2965..2968 (0.03 by 0.018 degree tiles)
  assert.equal(tilesFor({ west: -2.995, east: -2.905, south: 53.38, north: 53.43 }).length, 16);
});

test('poly parameter: lat,lng pairs round the tile', () => {
  assert.equal(polyParam({ west: -3, east: -2.97, south: 53.4, north: 53.418 }), '53.4,-3:53.4,-2.97:53.418,-2.97:53.418,-3');
});

test('crimes are merged without repeats and grouped by map point', () => {
  const a = [api(1, 'burglary', 53.41, -2.99), api(2, 'drugs', 53.41, -2.99), api(3, 'robbery', 53.42, -2.98, 'On or near Bold Street', { category: 'Unable to prosecute suspect', date: '2026-11' })].map(normalise);
  const b = [api(3, 'robbery', 53.42, -2.98, 'On or near Bold Street'), api(4, 'burglary', 53.41, -2.99)].map(normalise);
  const all = merge([a, b, [normalise(api(9, 'drugs', 'x', 'y'))]]);
  assert.equal(all.length, 4); // 3 appears twice; 9 has no location
  const places = groupByPlace(all);
  assert.equal(places.length, 2);
  assert.equal(places[0].crimes.length, 3); // biggest first
  assert.equal(places[1].street, 'On or near Bold Street');
  assert.equal(a[2].outcome, 'Unable to prosecute suspect');
  assert.equal(a[0].outcome, '');
  assert.deepEqual(countByCategory(all), [
    { id: 'burglary', name: 'Burglary', count: 2 },
    { id: 'drugs', name: 'Drugs', count: 1 },
    { id: 'robbery', name: 'Robbery', count: 1 },
  ]);
});

test('names and labels', () => {
  assert.equal(CATEGORIES.length, 14);
  assert.equal(categoryName('violent-crime'), 'Violence and sexual offences');
  assert.equal(categoryName('new-thing'), 'New thing');
  assert.equal(monthLabel('2026-10'), 'October 2026');
  assert.equal(monthLabel('2026-01'), 'January 2026');
  assert.equal(placeName('On or near Parking Area'), 'Parking Area');
  assert.equal(placeName('Lime Street Station'), 'Lime Street Station');
  assert.equal(placeName(''), 'an unnamed place');
});
