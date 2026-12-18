// Works out the wind field for windflow.js off the main thread.
//   in:  { init: terrain.buffers() } once, then { id, cx, cy, size, cell, layer, u, v }
//   out: { id, field } (arrays transferred) or { id, error }
// A newer request makes older ones pointless, so only the latest is answered.

import { createTerrain } from '../../core/terrain.js';
import { buildField } from './field.js';

let terrain = null;

self.onmessage = ({ data }) => {
  if (data.init) {
    terrain = createTerrain(data.init);
    return;
  }
  const { id } = data;
  try {
    if (!terrain) throw new Error('the surface model has not arrived');
    const t0 = performance.now();
    const f = buildField(terrain, data);
    const field = { ...f, ms: Math.round(performance.now() - t0) };
    self.postMessage({ id, field }, [f.u.buffer, f.v.buffer, f.z.buffer, f.solid.buffer, f.height.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
