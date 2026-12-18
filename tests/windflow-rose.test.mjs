import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sectorOf, sectorName, bandOf, cell, archiveUrl, binRose, prevailing, polar, wedgePath, pctText, describeWedge, BANDS, SECTORS } from '../js/features/windflow/rose.js';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);

test('sectorOf: 16 sectors centred on the compass points, wrapping at north', () => {
  assert.equal(sectorOf(0), 0);
  assert.equal(sectorOf(11.2), 0);
  assert.equal(sectorOf(11.3), 1);
  assert.equal(sectorOf(348.8), 0);
  assert.equal(sectorOf(360), 0);
  assert.equal(sectorOf(-90), 12);
  assert.equal(sectorOf(225), 10);
  assert.equal(sectorName(250), 'WSW');
  assert.equal(sectorName(90), 'E');
});

test('bandOf: calm under 2 km/h, the top band open-ended', () => {
  assert.equal(bandOf(0), -1);
  assert.equal(bandOf(1.99), -1);
  assert.equal(bandOf(2), 0);
  assert.equal(bandOf(9.9), 0);
  assert.equal(bandOf(10), 1);
  assert.equal(bandOf(39.9), 3);
  assert.equal(bandOf(40), 4);
  assert.equal(bandOf(150), BANDS.length - 1);
  assert.equal(bandOf(NaN), -1);
});

test('cell: about 1 km across at Liverpool, and the centre lies inside it', () => {
  const a = cell(-2.99, 53.405);
  assert.equal(cell(-2.9901, 53.4051).key, a.key);
  assert.notEqual(cell(-2.99 + 0.02, 53.405).key, a.key); // ~1.3 km east
  assert.notEqual(cell(-2.99, 53.405 + 0.012).key, a.key); // ~1.3 km north
  assert.ok(Math.abs(a.lon - -2.99) < 0.016 && Math.abs(a.lat - 53.405) < 0.009);
  // its own centre maps back to it
  assert.equal(cell(a.lon, a.lat).key, a.key);
});

test('archiveUrl: five whole years of hourly wind ending a week ago', () => {
  const { url, start, end } = archiveUrl(53.405, -2.99, new Date(Date.UTC(2026, 11, 18, 15)));
  assert.equal(end, '2026-12-11');
  assert.equal(start, '2021-12-12');
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, 'https://archive-api.open-meteo.com/v1/archive');
  assert.equal(u.searchParams.get('hourly'), 'wind_speed_10m,wind_direction_10m');
  assert.equal(u.searchParams.get('latitude'), '53.4050');
  assert.equal(u.searchParams.get('longitude'), '-2.9900');
  assert.equal(u.searchParams.get('wind_speed_unit'), 'kmh');
  // the start of a month and a leap day work out too
  assert.equal(archiveUrl(0, 0, new Date(Date.UTC(2024, 2, 7))).end, '2024-02-29');
});

test('binRose: counts by sector and band, calm apart, percentages of all valid hours', () => {
  const speeds = [15, 15, 25, 5, 1, 45, null, 12, 30];
  const dirs = [225, 230, 225, 90, 10, 270, 200, null, 359];
  const r = binRose(speeds, dirs);
  // valid: 6 with a direction + 1 calm = 7 hours (a missing speed or direction is skipped)
  assert.equal(r.hours, 7);
  assert.equal(r.calm, 1);
  assert.equal(r.counts[10][1], 2); // SW, 10-20
  assert.equal(r.counts[10][2], 1); // SW, 20-30
  assert.equal(r.counts[4][0], 1); // E, 2-10
  assert.equal(r.counts[12][4], 1); // W, 40+
  assert.equal(r.counts[0][3], 1); // N (359°), 30-40
  near(r.pct[10][1], (2 / 7) * 100);
  near(r.sectorPct[10], (3 / 7) * 100);
  near(r.calmPct, (1 / 7) * 100);
  const total = r.sectorPct.reduce((a, b) => a + b, 0) + r.calmPct;
  near(total, 100, 1e-9);
  near(r.meanKmh, (15 + 15 + 25 + 5 + 1 + 45 + 30) / 7);
  assert.deepEqual(prevailing(r), { sector: 10, name: 'SW', pct: (3 / 7) * 100 });
});

test('binRose: empty or missing input gives an empty rose, not NaN', () => {
  const r = binRose(undefined, undefined);
  assert.equal(r.hours, 0);
  assert.equal(r.calmPct, 0);
  assert.equal(r.counts.length, SECTORS);
  assert.ok(r.sectorPct.every((v) => v === 0));
});

test('polar and wedgePath: compass bearings, 0 at the top, clockwise', () => {
  const [x, y] = polar(100, 100, 10, 90);
  near(x, 110);
  near(y, 100);
  const [nx, ny] = polar(100, 100, 10, 0);
  near(nx, 100);
  near(ny, 90);
  const d = wedgePath(100, 100, 10, 50, -11.25, 11.25);
  assert.match(d, /^M[\d.]+ [\d.]+A50 50 0 0 1 [\d.]+ [\d.]+L[\d.]+ [\d.]+A10 10 0 0 0 [\d.]+ [\d.]+Z$/);
  // the outer arc starts left of north and ends right of it, above the centre
  const nums = d.match(/-?[\d.]+/g).map(Number);
  assert.ok(nums[0] < 100 && nums[1] < 100);
  assert.ok(wedgePath(0, 0, 0, 5, 0, 30).includes('L0 0Z'));
});

test('pctText: whole above 10, more places below, never "0.00%" for a real value', () => {
  assert.equal(pctText(14.4), '14%');
  assert.equal(pctText(4.16), '4.2%');
  assert.equal(pctText(0.123), '0.12%');
  assert.equal(pctText(0.001), '<0.01%');
  assert.equal(pctText(0), '0%');
});

test('describeWedge: the fixed readout for all directions, one wedge, and one band of it', () => {
  const r = binRose([15, 15, 25, 5, 1, 45, 12, 30], [225, 230, 225, 90, 10, 270, 200, 359]);
  const all = describeWedge(r);
  assert.match(all.head, /^All directions, calm \(under 2 km\/h\) 13% of the time$/);
  assert.equal(all.cells.length, BANDS.length);
  assert.ok(all.cells.every((c) => c.on));
  assert.deepEqual(all.cells.map((c) => c.label), ['2–10', '10–20', '20–30', '30–40', '40+']);
  assert.equal(all.cells[1].value, pctText((3 / 8) * 100)); // two SW + one SSW at 10-20
  const sw = describeWedge(r, 10);
  assert.equal(sw.head, `From the SW (225°): ${pctText((3 / 8) * 100)} of the time`);
  assert.ok(sw.cells.every((c) => c.on));
  assert.equal(sw.cells[2].value, pctText((1 / 8) * 100));
  assert.match(sw.note, /from the SW/);
  const band = describeWedge(r, 10, 1);
  assert.deepEqual(band.cells.map((c) => c.on), [false, true, false, false, false]);
  assert.match(band.note, /10–20 km\/h from the SW/);
  // every line is short enough for one line of the 330 px window
  for (const d of [all, sw, band, describeWedge(r, 13, 4)]) for (const t of [d.head, d.note]) assert.ok(t.length <= 62, t);
});
