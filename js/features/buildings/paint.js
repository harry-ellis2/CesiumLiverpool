// Colours and wording for the building explorer. Pure (tests import it).

import { COLORS } from '../../core/charts.js';

/**
 * Height bands (m above the ground, estimated) for "colour by height".
 * Not even steps: of the ~180,000 buildings inside the 3D model, 80% are
 * houses of 6-10 m, and the city centre is mostly 5-30 m with a few dozen
 * towers over 50 m (up to ~130 m). Narrow bands where buildings are common
 * and wider ones up the scale (roughly even on a log scale) put the houses
 * in three colours and spread the centre over the whole range, where even
 * steps put almost everything into one band.
 */
export const HEIGHT_BANDS = [0, 5, 7, 9, 12, 16, 22, 30, 50];
export function heightBand(h) {
  if (!(h >= 0)) return -1;
  let k = 0;
  while (k + 1 < HEIGHT_BANDS.length && h >= HEIGHT_BANDS[k + 1]) k++;
  return k;
}
export const heightLabel = (k) => (k + 1 < HEIGHT_BANDS.length ? `${HEIGHT_BANDS[k]}–${HEIGHT_BANDS[k + 1]} m` : `${HEIGHT_BANDS[k]} m and over`);
// Low to tall: blue, cyan, green, yellow, orange, red, crimson (a "turbo"-like
// spectrum, cool = low, hot = tall; the towers in crimson so they don't
// merge with the red band on brick). Picked in OKLab so neighbouring bands are about
// equally far apart (0.11-0.16), and both ends kept away from black (lightness
// 0.5 or more) and from white, so every band still shows through dark roofs
// and pale stone once the shader mixes in the scan's light and shade. There is
// no pink or magenta in it: that is the selected building's colour here.
export const HEIGHT_COLORS = ['#3f51d6', '#2f8ff5', '#1fc1dc', '#2edb8f', '#8ee83b', '#f0d22a', '#ff9a1f', '#e8401c', '#b4185f'];

/** The selected building's colour: one that the current colouring doesn't use. */
export const selectColor = (mode) => (mode === 'height' ? '#ff3df2' : '#ffd84a');

// "Colour by use": the 15 uses of tags.js drawn as 8 colours (the chart house
// rule), plus grey for nothing recorded.
export const USE_GROUPS = [
  { label: 'Homes', uses: ['home'] },
  { label: 'Shops, hotels and food', uses: ['retail', 'hospitality'] },
  { label: 'Offices and commercial', uses: ['office'] },
  { label: 'Industry and storage', uses: ['industry', 'construction'] },
  { label: 'Education and health', uses: ['education', 'health'] },
  { label: 'Transport and parking', uses: ['transport'] },
  { label: 'Worship, civic and culture', uses: ['religious', 'civic', 'leisure'] },
  { label: 'Garages and outbuildings', uses: ['minor'] },
  { label: 'Not recorded or other', uses: ['unknown', 'other'] },
];
export const USE_COLORS = [...COLORS.slice(0, 8), '#8f8d9c'];

/** USES index (tags.js order) -> USE_GROUPS index. */
export function useGroupTable(useIds) {
  return useIds.map((id) => USE_GROUPS.findIndex((g) => g.uses.includes(id)));
}

/** '#rrggbb' -> [r, g, b] */
export const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/**
 * The texture window for a camera: square, centred on what the camera looks
 * at, wider the higher it flies. Sizes snap to steps of x1.5 so small moves
 * reuse the picture. -> { x, y, size } (local metres, x/y = south-west corner)
 */
export function windowFor(cx, cy, altitude, { min = 1500, max = 20000 } = {}) {
  const want = Math.max(min, Math.min(max, altitude * 5));
  const size = Math.min(max, min * 1.5 ** Math.ceil(Math.log(want / min) / Math.log(1.5) - 1e-9));
  return { x: cx - size / 2, y: cy - size / 2, size };
}

/** Is the current window still good for this one (centre within a sixth, same size)? */
export const windowOk = (cur, want) =>
  !!cur && cur.size === want.size && Math.abs(cur.x - want.x) < want.size / 6 && Math.abs(cur.y - want.y) < want.size / 6;

/** 'about 92 m' with sensible rounding for an estimate. */
export function aboutMetres(h) {
  if (!Number.isFinite(h)) return '';
  return `about ${h < 10 ? Math.round(h * 2) / 2 : Math.round(h)} m`;
}
