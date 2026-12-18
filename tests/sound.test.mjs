import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAYERS, LAYER_MAX, surroundings, listenRadius, nearness, trafficByHour, mixLevels, masterGain, gains, nextGap } from '../js/features/sound/mix.js';
import { KIND } from '../js/core/terrain.js';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);

test('surroundings: shares of land cover, ignoring cells outside the model', () => {
  const s = surroundings([KIND.WATER, KIND.WATER, KIND.BUILDING, KIND.OPEN, KIND.NONE, KIND.NONE]);
  assert.equal(s.known, 4);
  near(s.water, 0.5);
  near(s.building, 0.25);
  near(s.open, 0.25);
  near(s.canopy, 0);
  assert.equal(surroundings([KIND.NONE]).known, 0);
});

test('nearness and listenRadius: known points', () => {
  near(nearness(0), 1);
  near(nearness(10), 1);
  near(nearness(160), 0.5);
  near(nearness(460), 0.25);
  near(nearness(310, 300), 0.5);
  near(listenRadius(0), 60);
  near(listenRadius(100), 140);
  near(listenRadius(5000), 800);
});

test('trafficByHour: quiet at night, peaks at the rush hours, steady by day', () => {
  near(trafficByHour(3), 0.12, 1e-3);
  assert.ok(trafficByHour(8) > 0.97, `8:00 ${trafficByHour(8)}`);
  assert.ok(trafficByHour(17.25) > 0.97);
  assert.ok(Math.abs(trafficByHour(13) - 0.75) < 0.02, `13:00 ${trafficByHour(13)}`);
  near(trafficByHour(27), trafficByHour(3)); // wraps
  for (let h = 0; h < 24; h += 0.25) assert.ok(trafficByHour(h) <= 1 && trafficByHour(h) >= 0.12 - 1e-9);
});

test('mixLevels: the river by day is gulls and water, a street at rush hour is traffic', () => {
  const river = mixLevels({ height: 5, cover: surroundings(Array(10).fill(KIND.WATER)) }, { hour: 12, isNight: false }, { windSpeedKmh: 10, precipitation: 0 });
  const street = mixLevels({ height: 5, cover: surroundings([...Array(6).fill(KIND.BUILDING), ...Array(4).fill(KIND.OPEN)]) }, { hour: 8 }, { windSpeedKmh: 10 });
  near(river.gulls, 1);
  near(river.water, 0.45 + 0.55 * 0.2);
  near(river.traffic, trafficByHour(12) * 0.15); // only a distant hum over open water
  assert.ok(street.traffic > 0.95);
  near(street.water, 0);
  near(street.gulls, 0.25);
});

test('mixLevels: height, night and weather', () => {
  const cover = surroundings([KIND.BUILDING, KIND.OPEN, KIND.WATER]);
  const low = mixLevels({ height: 10, cover }, { hour: 13 }, { windSpeedKmh: 50 });
  const high = mixLevels({ height: 1510, cover }, { hour: 13 }, { windSpeedKmh: 50 });
  near(low.wind, 0.35 + 0.65 * (10 / 400));
  near(high.wind, 1);
  near(high.traffic / low.traffic, 1 / 11); // nearness(1510) = 1 / 11
  const night = mixLevels({ height: 10, cover }, { hour: 2, isNight: true }, {});
  near(night.gulls / mixLevels({ height: 10, cover }, { hour: 2 }, {}).gulls, 0.12);
  const rain = mixLevels({ height: 10, cover }, {}, { type: 'rain', precipitation: 0.5 });
  const snow = mixLevels({ height: 10, cover }, {}, { type: 'snow', precipitation: 0.5 });
  near(rain.rain, 0.5);
  near(snow.rain, 0.06);
  const storm = mixLevels({ height: 10, cover }, {}, { type: 'storm', precipitation: 1 });
  near(storm.gulls, mixLevels({ height: 10, cover }, {}, {}).gulls * 0.3 * 0.25);
  // No cover known (outside the model): treated as open ground, so still some traffic.
  assert.ok(mixLevels({ height: 0 }, { hour: 13 }, {}).traffic > 0);
});

test('gains: shares add up to 1 so nothing clips; volume is squared', () => {
  near(LAYERS.reduce((s, k) => s + LAYER_MAX[k], 0), 1);
  near(masterGain(0.5), 0.25);
  near(masterGain(2), 1);
  near(masterGain(-1), 0);
  const all = gains({ gulls: 1, water: 1, traffic: 1, wind: 1, rain: 1 }, 1);
  near(Object.values(all).reduce((a, b) => a + b, 0), 1);
  const half = gains({ gulls: 0.5, water: 0, traffic: 1, wind: 0, rain: 0 }, 0.5);
  near(half.gulls, 0.5 * LAYER_MAX.gulls * 0.25);
  near(half.traffic, LAYER_MAX.traffic * 0.25);
  near(half.water, 0);
});

test('nextGap: silent at zero, busier when louder, never closer than the minimum', () => {
  assert.equal(nextGap(0, 0.5), Infinity);
  near(nextGap(1, 1 - Math.exp(-1)), 1.5, 1e-9); // the mean gap at full level
  near(nextGap(0.5, 1 - Math.exp(-1)), 3, 1e-9);
  near(nextGap(1, 0), 0.6);
});
