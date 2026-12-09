// Builds the procedural textures used by the "Ocean" water quality in
// js/features/water.js. No inputs and no dependencies: everything is generated
// here, so the output is ours (CC0, see assets/water/CREDITS.md).
//
//   node tools/build-water-textures.mjs
//
// Output:
//   assets/water/foam.png   512x512 tileable greyscale sea foam: a network of
//                           bubble walls (Worley F2-F1) broken up by fbm patches.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'assets', 'water');

// ---- tiny PNG writer (8-bit greyscale) ----
const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function pngGrey(width, height, pixels) {
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter: none
    for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = pixels[y * width + x];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- deterministic noise ----
let seed = 1234567;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

/** Tileable Worley noise: returns [F1, F2] in cell units. */
function makeWorley(cells) {
  const pts = [];
  for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) pts.push([i + rand(), j + rand()]);
  return (u, v) => {
    const x = u * cells;
    const y = v * cells;
    const ci = Math.floor(x);
    const cj = Math.floor(y);
    let f1 = 9;
    let f2 = 9;
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        const ii = ci + di;
        const jj = cj + dj;
        const p = pts[(((jj % cells) + cells) % cells) * cells + (((ii % cells) + cells) % cells)];
        const px = p[0] + (ii - (((ii % cells) + cells) % cells));
        const py = p[1] + (jj - (((jj % cells) + cells) % cells));
        const d = Math.hypot(px - x, py - y);
        if (d < f1) (f2 = f1), (f1 = d);
        else if (d < f2) f2 = d;
      }
    return [f1, f2];
  };
}

/** Tileable value noise with `period` lattice cells per tile. */
function makeValue(period) {
  const g = Array.from({ length: period * period }, rand);
  const at = (i, j) => g[(((j % period) + period) % period) * period + (((i % period) + period) % period)];
  const s = (t) => t * t * (3 - 2 * t);
  return (u, v) => {
    const x = u * period;
    const y = v * period;
    const i = Math.floor(x);
    const j = Math.floor(y);
    const fx = s(x - i);
    const fy = s(y - j);
    const a = at(i, j) + (at(i + 1, j) - at(i, j)) * fx;
    const b = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * fx;
    return a + (b - a) * fy;
  };
}

function foam(size) {
  const w1 = makeWorley(14);
  const w2 = makeWorley(37);
  const octaves = [4, 8, 16, 32].map(makeValue);
  const px = new Uint8Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      const [a1, a2] = w1(u, v);
      const [b1, b2] = w2(u, v);
      // Bubble walls: bright where the two nearest cells are equidistant.
      const walls = Math.exp(-(a2 - a1) * 14) * 0.6 + Math.exp(-(b2 - b1) * 10) * 0.5;
      const holes = Math.min(1, b1 * 1.6); // dark bubble interiors
      let fbm = 0;
      let amp = 0.5;
      for (const n of octaves) (fbm += n(u, v) * amp), (amp *= 0.5);
      // Patchy coverage: dense foam in some places, thin lace in others.
      const patches = Math.min(1, Math.max(0, (fbm - 0.38) * 3));
      const val = Math.min(1, patches * (0.35 + 0.65 * holes) * (0.75 + 0.5 * walls) + walls * 0.3 * (1 - patches));
      px[y * size + x] = Math.round(Math.pow(val, 1.1) * 255);
    }
  return px;
}

mkdirSync(OUT, { recursive: true });
const SIZE = 512;
writeFileSync(path.join(OUT, 'foam.png'), pngGrey(SIZE, SIZE, foam(SIZE)));
console.log(`wrote ${path.relative(ROOT, path.join(OUT, 'foam.png'))}`);
