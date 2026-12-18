import test from 'node:test';
import assert from 'node:assert/strict';
import {
  kindOf, pickMeasure, stationFromDetail, parseReadings, latestByMeasure, trend, turningPoints, hourlyTotals, totalSince,
  riverState, parseFloods, parseMarine, clock, ago, until, asWritten, hourTicks, cdToOdn, isLate, lagMs,
} from '../js/features/tides/model.js';

const H = 3600e3;
const MIN = 60e3;

test('kindOf sorts measures into tide, river and rain, and skips the rest', () => {
  assert.equal(kindOf({ parameter: 'level', qualifier: 'Tidal Level' }), 'tide');
  assert.equal(kindOf({ parameter: 'level', qualifier: 'Stage' }), 'river');
  assert.equal(kindOf({ parameter: 'rainfall', qualifier: 'Tipping Bucket Raingauge' }), 'rain');
  assert.equal(kindOf({ parameter: 'wind', qualifier: 'Direction' }), null);
  assert.equal(kindOf({ parameter: 'flow' }), null);
});

test('pickMeasure prefers the plain stage in metres', () => {
  const m = pickMeasure([
    { '@id': 'a', parameter: 'level', qualifier: 'Stage', unitName: '---' },
    { '@id': 'b', parameter: 'level', qualifier: 'Downstream Stage', unitName: 'm' },
    { '@id': 'c', parameter: 'level', qualifier: 'Stage', unitName: 'm' },
    { '@id': 'd', parameter: 'wind', qualifier: 'Direction', unitName: 'deg' },
  ]);
  assert.equal(m['@id'], 'c');
  assert.equal(pickMeasure([{ parameter: 'wind' }]), null);
  assert.equal(pickMeasure({ '@id': 'x', parameter: 'rainfall', unitName: 'mm' })['@id'], 'x');
});

test('stationFromDetail keeps what the feature needs', () => {
  const s = stationFromDetail({
    stationReference: '685513',
    label: 'Davis Road',
    lat: 53.411889,
    long: -3.088778,
    riverName: 'River Birket',
    town: 'Moreton',
    RLOIid: '5041',
    measures: { '@id': 'http://x/id/measures/685513-level-stage-i-15_min-m', parameter: 'level', qualifier: 'Stage', unitName: 'm', period: 900 },
    stageScale: { typicalRangeLow: 0.408, typicalRangeHigh: 1.188, maxOnRecord: { dateTime: '2021-01-21T04:00:00', value: 3.265 } },
  });
  assert.deepEqual(s, {
    id: '685513', name: 'Davis Road', kind: 'river', lon: -3.088778, lat: 53.411889, measure: '685513-level-stage-i-15_min-m',
    unit: 'm', period: 900, river: 'River Birket', town: 'Moreton', rloi: '5041', typical: [0.408, 1.188], max: { v: 3.265, t: '2021-01-21' },
  });
  assert.equal(stationFromDetail({ stationReference: 'w', lat: 53, long: -3, measures: [{ parameter: 'wind' }] }), null);
  assert.equal(stationFromDetail({ stationReference: 'n', measures: [{ parameter: 'level', qualifier: 'Stage' }] }), null);
});

test('parseReadings sorts, drops bad values and duplicates', () => {
  const r = parseReadings([
    { dateTime: '2026-12-17T11:15:00Z', value: 3.8 },
    { dateTime: '2026-12-17T11:00:00Z', value: 3.6 },
    { dateTime: '2026-12-17T11:00:00Z', value: 3.6 },
    { dateTime: 'nonsense', value: 1 },
    { dateTime: '2026-12-17T10:45:00Z', value: [1, 2] }, // the EA sometimes sends two values for one time
    { dateTime: '2026-12-17T10:30:00Z', value: '3.1' },
  ]);
  assert.deepEqual(r.map((p) => p[1]), [3.1, 3.6, 3.8]);
  assert.equal(r[2][0], Date.UTC(2026, 11, 17, 11, 15));
});

test('latestByMeasure keys the newest reading by measure id', () => {
  const m = latestByMeasure([
    { measure: 'http://x/id/measures/A', dateTime: '2026-12-17T12:00:00Z', value: 1 },
    { measure: 'http://x/id/measures/A', dateTime: '2026-12-17T11:00:00Z', value: 9 },
    { measure: 'http://x/id/measures/B', dateTime: '2026-12-17T11:15:00Z', value: 0 },
  ]);
  assert.deepEqual(m.get('A'), { t: Date.UTC(2026, 11, 17, 12), v: 1 });
  assert.equal(m.get('B').v, 0);
});

test('trend reads rising, falling, steady, and gives up over a gap', () => {
  const t0 = Date.UTC(2026, 0, 1);
  const s = (vals, step = 15 * MIN) => vals.map((v, i) => [t0 + i * step, v]);
  assert.equal(trend(s([1, 1.1, 1.2, 1.3])), 'rising');
  assert.equal(trend(s([1.3, 1.2, 1.1, 1.0])), 'falling');
  assert.equal(trend(s([1, 1.005, 1.0, 1.01])), 'steady');
  assert.equal(trend(s([1, 2], 10 * H)), null);
  assert.equal(trend([[t0, 1]]), null);
});

// A semidiurnal tide: 5.6 m mean, 2.6 m amplitude, period 12.42 h, sampled every 15 min.
const PERIOD = 12.42 * H;
const T0 = Date.UTC(2026, 11, 16, 0, 0);
const tide = (from, to, step = 15 * MIN) => {
  const out = [];
  for (let t = from; t <= to; t += step) out.push([t, 5.6 + 2.6 * Math.sin((2 * Math.PI * (t - T0)) / PERIOD)]);
  return out;
};

test('turningPoints finds high and low water to within a few minutes', () => {
  const series = tide(T0, T0 + 30 * H);
  const turns = turningPoints(series);
  // Highs at T0 + P/4 + kP, lows at T0 + 3P/4 + kP; full windows exist for the ones between 2.5 h and 27.5 h.
  const expected = [];
  for (let k = 0; k < 3; k++) {
    expected.push({ t: T0 + PERIOD / 4 + k * PERIOD, type: 'high' }, { t: T0 + (3 * PERIOD) / 4 + k * PERIOD, type: 'low' });
  }
  const inside = expected.filter((e) => e.t >= T0 + 2.5 * H && e.t <= T0 + 27.5 * H).sort((a, b) => a.t - b.t);
  assert.equal(turns.length, inside.length);
  turns.forEach((p, i) => {
    assert.equal(p.type, inside[i].type);
    assert.ok(Math.abs(p.t - inside[i].t) < 3 * MIN, `turn ${i} off by ${(p.t - inside[i].t) / MIN} min`);
    assert.ok(Math.abs(p.v - (p.type === 'high' ? 8.2 : 3.0)) < 0.01);
  });
});

test('turningPoints never calls the last reading high water and alternates', () => {
  // rising to the end: no turn at the end
  const rising = tide(T0, T0 + PERIOD / 4 - 15 * MIN);
  assert.deepEqual(turningPoints(rising), []);
  // a noisy flat top gives one high, not several
  const top = tide(T0, T0 + PERIOD / 2).map(([t, v], i) => [t, v + (i % 2 ? 0.003 : 0)]);
  const turns = turningPoints(top);
  assert.equal(turns.filter((p) => p.type === 'high').length, 1);
  for (let i = 1; i < turns.length; i++) assert.notEqual(turns[i].type, turns[i - 1].type);
});

test('hourlyTotals adds 15-minute rain into hours ending at the newest reading', () => {
  const t = (h, m) => Date.UTC(2026, 11, 17, h, m);
  // readings at 10:15..12:00 (each the rain in the 15 minutes before)
  const series = [
    [t(10, 15), 0.2], [t(10, 30), 0.4], [t(10, 45), 0], [t(11, 0), 0.2],
    [t(11, 15), 1], [t(11, 30), 1], [t(11, 45), 0.4], [t(12, 0), 0.2],
  ];
  const h = hourlyTotals(series, 3);
  assert.deepEqual(h, [
    { start: t(9, 0), total: null, n: 0 },
    { start: t(10, 0), total: 0.8, n: 4 },
    { start: t(11, 0), total: 2.6, n: 4 },
  ]);
  assert.equal(totalSince(series, t(11, 0)), 2.6);
  assert.equal(totalSince(series, t(12, 0)), null);
});

test('riverState compares with the usual range', () => {
  assert.equal(riverState(1.0, [0.4, 1.2]), 'normal');
  assert.equal(riverState(1.3, [0.4, 1.2]), 'high');
  assert.equal(riverState(0.3, [0.4, 1.2]), 'low');
  assert.equal(riverState(1.0, undefined), null);
});

test('parseFloods puts the most severe first and keeps text as text', () => {
  const f = parseFloods([
    { floodAreaID: 'A', description: 'Ended area', severityLevel: 4, timeMessageChanged: '2026-12-17T08:00:00' },
    { floodAreaID: 'B', description: '<b>River</b> area', severityLevel: 3, timeMessageChanged: '2026-12-17T07:00:00', isTidal: true, floodArea: { county: 'Merseyside', riverOrSea: 'Mersey' }, message: ' Be ready. ' },
    { floodAreaID: 'C', description: 'Bad', severityLevel: 9 },
  ]);
  assert.deepEqual(f.map((x) => x.id), ['B', 'A']);
  assert.equal(f[0].severity, 'Flood alert');
  assert.equal(f[0].area, '<b>River</b> area'); // escaped when shown, never parsed
  assert.equal(f[0].message, 'Be ready.');
  assert.equal(f[0].tidal, true);
});

test('parseMarine reads the 15-minute block and skips gaps', () => {
  const m = parseMarine({ minutely_15: { time: [1765929600, 1765930500, 1765931400], sea_level_height_msl: [1.5, null, -0.25] } });
  assert.deepEqual(m, [[1765929600000, 1.5], [1765931400000, -0.25]]);
  assert.deepEqual(parseMarine({ hourly: { time: [1], sea_level_height_msl: [2] } }), [[1000, 2]]);
  assert.deepEqual(parseMarine(null), []);
});

test('clock speaks UK time, with today, yesterday and summer time', () => {
  const now = Date.UTC(2026, 11, 17, 12, 0);
  assert.equal(clock(Date.UTC(2026, 11, 17, 9, 5), now), '09:05');
  assert.equal(clock(Date.UTC(2026, 11, 16, 22, 15), now), '22:15 yesterday');
  assert.equal(clock(Date.UTC(2026, 11, 18, 1, 0), now), '01:00 tomorrow');
  assert.equal(clock(Date.UTC(2026, 11, 12, 6, 30), now), '06:30, 12 Dec');
  // July: UK clocks are an hour ahead of UTC
  const july = Date.UTC(2026, 6, 1, 12, 0);
  assert.equal(clock(Date.UTC(2026, 6, 1, 23, 30), july), '00:30 tomorrow');
});

test('ago, until and times as written', () => {
  const now = Date.UTC(2026, 11, 17, 12, 0);
  assert.equal(ago(now - 30e3, now), 'just now');
  assert.equal(ago(now - 45 * MIN, now), '45 min ago');
  assert.equal(ago(now - 5 * H, now), '5 h ago');
  assert.equal(ago(now - 3 * 24 * H, now), '3 days ago');
  assert.equal(until(now + 25 * MIN, now), 'in 25 min');
  assert.equal(until(now + 190 * MIN, now), 'in 3 h 10 min');
  assert.equal(asWritten('2026-12-17T08:35:21'), '08:35, 17 Dec 2026');
  assert.equal(asWritten(''), '');
});

test('hourTicks lands on UK clock hours', () => {
  const now = Date.UTC(2026, 11, 17, 12, 20);
  const t = hourTicks(now - 24 * H, now, now, 6);
  assert.deepEqual(t.map((x) => x.label), ['18:00', '00:00', '06:00', '12:00']);
  assert.ok(Math.abs(t[3].x - -20 / 60) < 1e-9);
  // in summer the ticks are on BST hours, not UTC ones
  const july = Date.UTC(2026, 6, 1, 12, 0);
  const s = hourTicks(july - 7 * H, july, july, 6);
  assert.deepEqual(s.map((x) => x.label), ['06:00', '12:00']);
  assert.equal(s[1].x, -1); // 12:00 BST is 11:00 UTC
});

test('Chart Datum to ODN and late readings', () => {
  assert.ok(Math.abs(cdToOdn(9.3) - 4.37) < 1e-9); // MHWS at Liverpool, about +4.4 m ODN
  const now = Date.UTC(2026, 11, 17, 12);
  assert.equal(isLate(now - 2 * H, now, 900), false);
  assert.equal(isLate(now - 4 * H, now, 900), true);
});

test('lagMs is the median gap between matching turns', () => {
  const g = [{ t: 100 * MIN, type: 'high' }, { t: 500 * MIN, type: 'low' }, { t: 900 * MIN, type: 'high' }];
  const m = [{ t: 60 * MIN, type: 'high' }, { t: 470 * MIN, type: 'low' }, { t: 865 * MIN, type: 'high' }, { t: 880 * MIN, type: 'low' }];
  assert.equal(lagMs(g, m), 35 * MIN);
  assert.equal(lagMs(g, [{ t: 0, type: 'high' }], 30 * MIN), null);
  assert.equal(lagMs([], m), null);
});
