// Recentre the tree models (assets/models/trees) on their crowns.
//
// The tree data (data/trees.bin.gz) places each tree at its crown centre as seen
// in the canopy height model, and js/features/trees.js gives every instance a
// random heading and a scale of up to ~2x. A model whose crown is off to one
// side of its origin (oak_1's crown is ~4.5 m off its trunk) then throws the
// crown up to 10+ m from the right spot, e.g. out over the Sefton Park lake.
//
// This shifts every LOD of a variant horizontally so the bounding-box centre of
// its crown (vertices above extras.crownBase, from LOD0) is at x = z = 0, and
// rewrites crownRadius about the new origin. Variants already within MIN_SHIFT
// are left alone. Re-running it is a no-op.
//
//   node tools/recentre-trees.mjs [--dry]
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'models', 'trees');
const MIN_SHIFT = 0.5; // m
const dry = process.argv.includes('--dry');

const variants = readdirSync(DIR).filter((f) => /^[a-z]+_\d+\.gltf$/.test(f)).map((f) => f.slice(0, -5));
for (const name of variants) {
  const files = ['', '_lod1', '_lod2'].map((s) => path.join(DIR, `${name}${s}.gltf`));
  const gltfs = files.map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const binFile = path.join(DIR, gltfs[0].buffers[0].uri);
  if (gltfs.some((g) => g.buffers.length !== 1 || path.join(DIR, g.buffers[0].uri) !== binFile)) throw new Error(`${name}: LODs don't share one buffer`);
  const bin = readFileSync(binFile);
  const positions = (g) =>
    g.meshes[0].primitives.map((p) => {
      const a = g.accessors[p.attributes.POSITION];
      if (a.componentType !== 5126) throw new Error(`${name}: POSITION is not float`);
      const bv = g.bufferViews[a.bufferView];
      return { a, off: (bv.byteOffset || 0) + (a.byteOffset || 0), stride: bv.byteStride || 12 };
    });

  // crown centre from LOD0
  const crownBase = gltfs[0].extras.crownBase;
  const mn = [Infinity, Infinity], mx = [-Infinity, -Infinity];
  for (const { a, off, stride } of positions(gltfs[0]))
    for (let i = 0; i < a.count; i++) {
      const o = off + i * stride;
      if (bin.readFloatLE(o + 4) < crownBase) continue;
      const x = bin.readFloatLE(o), z = bin.readFloatLE(o + 8);
      mn[0] = Math.min(mn[0], x); mx[0] = Math.max(mx[0], x);
      mn[1] = Math.min(mn[1], z); mx[1] = Math.max(mx[1], z);
    }
  const cx = (mn[0] + mx[0]) / 2, cz = (mn[1] + mx[1]) / 2;
  const shift = Math.hypot(cx, cz);
  const radius = Math.max(mx[0] - mn[0], mx[1] - mn[1]) / 2;
  console.log(`${name.padEnd(12)} crown centre (${cx.toFixed(2)}, ${cz.toFixed(2)}) m, shift ${shift.toFixed(2)} m, crown radius ${gltfs[0].extras.crownRadius} -> ${radius.toFixed(3)}${shift < MIN_SHIFT ? '  (left alone)' : ''}`);
  if (shift < MIN_SHIFT || dry) continue;

  const done = new Set(); // byte offsets already shifted (LODs may share vertex data)
  for (const g of gltfs) {
    const seen = new Set(); // accessors shared by primitives: shift their min/max once
    for (const { a, off, stride } of positions(g)) {
      if (seen.has(a)) continue;
      seen.add(a);
      if (!done.has(off)) {
        done.add(off);
        for (let i = 0; i < a.count; i++) {
          const o = off + i * stride;
          bin.writeFloatLE(bin.readFloatLE(o) - cx, o);
          bin.writeFloatLE(bin.readFloatLE(o + 8) - cz, o + 8);
        }
      }
      a.min = [a.min[0] - cx, a.min[1], a.min[2] - cz];
      a.max = [a.max[0] - cx, a.max[1], a.max[2] - cz];
    }
    if (g.extras) g.extras.crownRadius = Number(radius.toFixed(3));
  }
  writeFileSync(binFile, bin);
  gltfs.forEach((g, k) => writeFileSync(files[k], JSON.stringify(g)));
}
