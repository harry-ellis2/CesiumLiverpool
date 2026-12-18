// Building explorer worker: estimates every building's height from the city
// surface model (once), and paints the outlines into the picture the tileset
// shader uses to colour the 3D city (each time the view moves far enough).
//
// Messages in:
//   { type: 'geometry', count, xy, vertStart, ringStart, box }
//   { type: 'heights', job, terrain: terrain.buffers() }      -> { type: 'heights', job, top, roof }
//   { type: 'classes', classes: Uint8Array (0 = not drawn, k = palette[k - 1]), palette: ['#rrggbb'], select: '#rrggbb' }
//   { type: 'draw', job, win: { x, y, size }, px, selected, alpha } -> { type: 'draw', job, win, px, pixels }

import { createTerrain } from '../../core/terrain.js';
import { estimateAll } from './height.js';

let geo = null;
let classes = null, palette = [], select = '#ffd84a';
let base = null; // { key, image } of the last picture without the selection

function paint(g, win, px, list, scale) {
  // one path per colour: thousands of fills cost far more than one big one
  const paths = palette.map(() => new Path2D());
  const { xy, vertStart, ringStart, box } = geo;
  const x1 = win.x + win.size, y1 = win.y + win.size;
  for (let b = 0; b < geo.count; b++) {
    const c = list ? list(b) : 0;
    if (!c) continue;
    if (box[b * 4 + 2] < win.x || box[b * 4] > x1 || box[b * 4 + 3] < win.y || box[b * 4 + 1] > y1) continue;
    const p = paths[c - 1];
    // Building the paths is what costs (one call per vertex), not filling them:
    // an outline under ~2 pixels is drawn as its box, and points closer than
    // a pixel to the last one drawn are skipped. A wide view drops from tens
    // of seconds to about one.
    const w = (box[b * 4 + 2] - box[b * 4]) * scale, h = (box[b * 4 + 3] - box[b * 4 + 1]) * scale;
    if (w < 2.5 && h < 2.5) {
      p.rect((box[b * 4] - win.x) * scale, (box[b * 4 + 1] - win.y) * scale, Math.max(w, 0.7), Math.max(h, 0.7));
      continue;
    }
    for (let r = ringStart[b]; r < ringStart[b + 1]; r++) {
      const s = vertStart[r], e = vertStart[r + 1];
      let lx = (xy[s * 2] - win.x) * scale, ly = (xy[s * 2 + 1] - win.y) * scale;
      p.moveTo(lx, ly);
      for (let v = s + 1; v < e; v++) {
        const x = (xy[v * 2] - win.x) * scale, y = (xy[v * 2 + 1] - win.y) * scale;
        if (v < e - 1 && Math.abs(x - lx) < 1 && Math.abs(y - ly) < 1) continue;
        p.lineTo(x, y);
        lx = x;
        ly = y;
      }
      p.closePath();
    }
  }
  // The scanned walls rarely sit exactly on the mapped line: a thin stroke
  // (about 1 m) reaches them, when that's more than a fraction of a pixel.
  const stroke = scale >= 0.4;
  g.lineWidth = scale * 1.2;
  g.lineJoin = 'round';
  paths.forEach((p, k) => {
    g.fillStyle = g.strokeStyle = palette[k];
    g.fill(p, 'evenodd');
    if (stroke) g.stroke(p);
  });
}

function draw({ win, px, selected, alpha }) {
  const canvas = new OffscreenCanvas(px, px);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const scale = px / win.size;
  // The canvas is drawn with y going down; the texture's first row is the
  // window's south edge, so canvas row 0 = south and no flip is needed.
  const key = `${win.x},${win.y},${win.size},${px},${alpha}`;
  if (base?.key === key) g.putImageData(base.image, 0, 0);
  else {
    g.globalAlpha = alpha;
    if (classes) paint(g, win, px, (b) => classes[b], scale);
    g.globalAlpha = 1;
    base = { key, image: g.getImageData(0, 0, px, px) };
  }
  if (selected >= 0 && selected < geo.count) {
    const keep = palette;
    palette = [select];
    paint(g, win, px, (b) => (b === selected ? 1 : 0), scale);
    palette = keep;
  }
  return new Uint8Array(g.getImageData(0, 0, px, px).data.buffer);
}

self.onmessage = ({ data: m }) => {
  try {
    if (m.type === 'geometry') {
      geo = m;
      base = null;
    } else if (m.type === 'heights') {
      const { top, roof } = estimateAll(geo, createTerrain(m.terrain));
      self.postMessage({ type: 'heights', job: m.job, top, roof }, [top.buffer, roof.buffer]);
    } else if (m.type === 'classes') {
      classes = m.classes;
      palette = m.palette;
      if (m.select) select = m.select;
      base = null;
    } else if (m.type === 'draw') {
      const pixels = draw(m);
      self.postMessage({ type: 'draw', job: m.job, win: m.win, px: m.px, pixels }, [pixels.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', job: m.job, message: err.message || String(err) });
  }
};
