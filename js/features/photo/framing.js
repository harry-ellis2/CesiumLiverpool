// Sizes and angles for photo mode and video recording: aspect ratios, the part
// of the screen that ends up in the picture, focal lengths and output sizes.
// Pure maths (tests/photo.test.mjs).

/** width / height; null = whatever shape the screen is. A4 is 1 : √2. */
export const ASPECTS = {
  screen: { label: 'Screen', ratio: null },
  '16:9': { label: '16:9', ratio: 16 / 9 },
  '4:3': { label: '4:3', ratio: 4 / 3 },
  '1:1': { label: '1:1', ratio: 1 },
  '9:16': { label: '9:16', ratio: 9 / 16 },
  a4: { label: 'A4 landscape', ratio: 297 / 210 },
  a4p: { label: 'A4 portrait', ratio: 210 / 297 },
};

/** The largest rectangle of the given shape in the middle of a width x height screen. */
export function frameRect(width, height, ratio) {
  if (!ratio) return { x: 0, y: 0, width, height };
  const w = Math.min(width, height * ratio);
  const h = w / ratio;
  return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h };
}

/**
 * The picture and its caption strip on screen: the strip hangs below the
 * picture, and the picture stays in the middle of the screen (the lens points
 * there), so both are shrunk until the strip fits. `strip` is its height as a
 * share of the finished picture's shorter side, or 0.
 */
export function layout(width, height, ratio, strip = 0) {
  const whole = ratio || width / height;
  if (!strip) return { picture: frameRect(width, height, ratio), strip: 0, pictureRatio: whole };
  // Finished picture 'whole' wide and 1 high.
  const s = strip * Math.min(whole, 1);
  const pictureRatio = whole / (1 - s);
  const h = Math.min(height / (1 + s), width / whole); // finished height: picture + strip, with room for a strip above too
  const w = h * whole;
  const ph = h * (1 - s);
  return { picture: { x: (width - w) / 2, y: (height - ph) / 2, width: w, height: ph }, strip: h * s, pictureRatio };
}

/**
 * Cesium's frustum.fov is the angle across the longer side of the canvas.
 * Return the fov (radians) for a picture that holds exactly what `rect`, in the
 * middle of a width x height screen, shows when the screen's own fov is `fov`.
 */
export function captureFov(fov, width, height, rect) {
  const long = Math.tan(fov / 2) / Math.max(width, height); // tangent per pixel
  return 2 * Math.atan(long * Math.max(rect.width, rect.height));
}

/** The reverse: the screen fov that gives the picture `fov` across its longer side. */
export function screenFov(fov, width, height, rect) {
  return 2 * Math.atan((Math.tan(fov / 2) / Math.max(rect.width, rect.height)) * Math.max(width, height));
}

/** Focal length (mm) on a full-frame 36 x 24 mm camera, for the angle across the long side. */
export const focalFromFov = (fov) => 18 / Math.tan(fov / 2);
export const fovFromFocal = (mm) => 2 * Math.atan(18 / mm);

const MM = 300 / 25.4; // pixels a millimetre at 300 dpi

/** Output sizes. `size` returns [width, height] for the picture's shape and the size it has on screen. */
export const SIZES = {
  '1x': { label: 'Screen size', size: (ratio, w, h) => [w, h] },
  '2x': { label: '2× screen', size: (ratio, w, h) => [w * 2, h * 2] },
  '4x': { label: '4× screen', size: (ratio, w, h) => [w * 4, h * 4] },
  '4k': { label: '4K (3840 px long side)', size: (ratio) => longSide(3840, ratio) },
  a4: { label: 'A4 at 300 dpi', size: (ratio) => fitPaper(297, 210, ratio) },
  a3: { label: 'A3 at 300 dpi', size: (ratio) => fitPaper(420, 297, ratio) },
  custom: { label: 'Exact size…', size: (ratio, w, h, cw, ch) => [cw, ch] },
};

const longSide = (px, ratio) => (ratio >= 1 ? [px, px / ratio] : [px * ratio, px]);

/** The largest picture of this shape that fits a sheet of paper, either way up. */
function fitPaper(longMm, shortMm, ratio) {
  const L = longMm * MM, S = shortMm * MM;
  const [pw, ph] = ratio >= 1 ? [L, S] : [S, L];
  const w = Math.min(pw, ph * ratio);
  return [w, w / ratio];
}

/**
 * Whole, even pixel size for a choice, shrunk to the GPU's limit if need be.
 * limits: { side, area }. Returns { width, height, scaled: true if it was shrunk }.
 */
export function outputSize(id, { ratio, screenWidth, screenHeight, customWidth, customHeight, limits }) {
  const def = SIZES[id] || SIZES['1x'];
  let [w, h] = def.size(ratio || screenWidth / screenHeight, screenWidth, screenHeight, customWidth, customHeight);
  w = Math.max(16, Number(w) || 0);
  h = Math.max(16, Number(h) || 0);
  const k = Math.min(1, limits.side / Math.max(w, h), Math.sqrt(limits.area / (w * h)));
  const whole = (v) => Math.max(2, Math.round(v));
  const cut = (v) => Math.max(2, Math.floor(v));
  return k < 1 ? { width: cut(w * k), height: cut(h * k), scaled: true } : { width: whole(w), height: whole(h), scaled: false };
}

/** A safe file name: "metaliverpool-royal-liver-building-20261215-1430.png". */
export function fileName(place, date, ext) {
  const slug = String(place || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`;
  return `metaliverpool-${slug ? `${slug}-` : ''}${stamp}.${ext}`;
}

/** Break credits into lines no wider than `max`, measured with `width(text)`. Nothing is ever dropped. */
export function wrapCredits(items, max, width, gap = '  ·  ') {
  const lines = [];
  let line = '';
  for (const item of items) {
    const next = line ? line + gap + item : item;
    if (line && width(next) > max) {
      lines.push(line);
      line = item;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}
