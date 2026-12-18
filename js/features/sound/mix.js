// How loud each ambient layer should be, from where the listener is, the time
// and the weather. Pure numbers: no Web Audio, no Cesium, so it can be tested.
//
// Every level is 0..1 and none of them is a measurement: they are guesses at
// what a place would sound like, made from the surface model's land cover
// round the camera, its height above the ground, a typical weekday traffic
// pattern and the weather.

import { KIND } from '../../core/terrain.js';

export const LAYERS = ['gulls', 'water', 'traffic', 'wind', 'rain'];

/**
 * The loudest each layer is allowed to be, before the volume slider. They add
 * up to 1, so all five at full level can't clip the output.
 */
export const LAYER_MAX = { gulls: 0.16, water: 0.2, traffic: 0.22, wind: 0.2, rain: 0.22 };

const clamp01 = (v) => (v > 1 ? 1 : v > 0 ? v : 0);
const smoothstep = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const bump = (x, mid, width) => Math.exp(-(((x - mid) / width) ** 2));

/** Share of each kind of land cover in a list of KIND values; cells outside the model are ignored. */
export function surroundings(kinds) {
  const out = { water: 0, building: 0, canopy: 0, open: 0, known: 0 };
  for (const k of kinds) {
    if (k === KIND.WATER) out.water++;
    else if (k === KIND.BUILDING) out.building++;
    else if (k === KIND.CANOPY) out.canopy++;
    else if (k === KIND.OPEN) out.open++;
    else continue;
    out.known++;
  }
  if (out.known) for (const key of ['water', 'building', 'canopy', 'open']) out[key] /= out.known;
  return out;
}

/** How far round the camera to look (m) for a given height above the ground: wider from higher up. */
export const listenRadius = (height) => Math.min(800, Math.max(60, 60 + 0.8 * Math.max(0, height)));

/**
 * Sounds from the ground fade as the listener rises: 1 up to 10 m, a half at
 * 10 + reach, a quarter at 10 + 3 reach.
 */
export const nearness = (height, reach = 150) => 1 / (1 + Math.max(0, height - 10) / reach);

/**
 * Typical weekday traffic through the day, 0..1: quiet before dawn (about
 * 0.12), peaks near 08:00 and 17:15 (about 1), about 0.75 through the middle
 * of the day. A shape, not a count.
 */
export function trafficByHour(hour) {
  const h = (((hour % 24) + 24) % 24);
  const day = smoothstep(5.5, 8, h) * (1 - smoothstep(19, 23.5, h));
  const peaks = bump(h, 8, 1.1) + bump(h, 17.25, 1.4);
  return Math.min(1, 0.12 + 0.63 * day + 0.25 * peaks);
}

/**
 * Levels 0..1 for each layer.
 *   place:   { height (m above ground), cover (from surroundings()) }
 *   time:    { hour, isNight }
 *   weather: ctx.env.weather ({ type, precipitation, windSpeedKmh, lightning })
 */
export function mixLevels({ height = 0, cover }, { hour = 12, isNight = false } = {}, weather = {}) {
  const c = cover && cover.known ? cover : { water: 0, building: 0, canopy: 0, open: 1 };
  const h = Math.max(0, height);
  const windNorm = clamp01((weather.windSpeedKmh || 0) / 50);
  const precip = clamp01(weather.precipitation || 0);
  const snow = weather.type === 'snow';
  const storm = weather.type === 'storm' || !!weather.lightning;

  const urban = clamp01(c.building * 1.5 + c.open * 0.5);
  const traffic = trafficByHour(hour) * (0.15 + 0.85 * urban) * nearness(h);

  // Lapping water carries further, and waves grow with the wind.
  const water = Math.pow(c.water, 0.7) * nearness(h, 300) * (0.45 + 0.55 * windNorm);

  // Gulls: mostly by the water, by day; quieter in rain and hiding in storms.
  const gulls = (0.25 + 0.75 * c.water) * (isNight ? 0.12 : 1) * (1 - 0.7 * precip) * (storm ? 0.25 : 1) * nearness(h, 400);

  // Wind is heard more the higher up you are.
  const wind = Math.pow(windNorm, 0.8) * (0.35 + 0.65 * Math.min(1, h / 400));

  // Rain is heard on the roofs and streets round you; snow hardly at all.
  const rain = precip * (snow ? 0.12 : 1) * (0.4 + 0.6 * nearness(h, 250));

  return { gulls: clamp01(gulls), water: clamp01(water), traffic: clamp01(traffic), wind: clamp01(wind), rain: clamp01(rain) };
}

/** Volume slider (0..1) to gain: squared, so the slider feels even to the ear. */
export const masterGain = (volume) => clamp01(volume) ** 2;

/** Final gain for each layer: level x the layer's share x the master gain. */
export function gains(levels, volume) {
  const m = masterGain(volume);
  const out = {};
  for (const k of LAYERS) out[k] = clamp01(levels[k] || 0) * LAYER_MAX[k] * m;
  return out;
}

/**
 * Seconds until the next call of an occasional sound (gull calls, passing
 * cars). Busier with a higher level; never more often than `minGap`.
 * Returns Infinity when the level is (almost) zero. `r` is a 0..1 random number.
 */
export function nextGap(level, r, { busiest = 1.5, minGap = 0.6 } = {}) {
  if (!(level > 0.02)) return Infinity;
  const mean = busiest / level;
  return Math.max(minGap, -Math.log(1 - Math.min(r, 0.999)) * mean);
}
