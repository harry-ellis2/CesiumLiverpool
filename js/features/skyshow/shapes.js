// Drone formations for the sky show, with no Cesium in them: the shapes,
// which drone flies to which point, and the gentle movement of the shapes
// that keep moving while they hold (flapping wings, a turning cube).
//
// Formations are in the show's own frame, in metres: u to the right as the
// audience sees it, w towards the audience, z up from the water. Each returns
// { pos: Float32Array [u, w, z, ...], on: Uint8Array, part: Uint8Array } for
// exactly n drones; `part` says which piece of the picture a drone belongs to
// (drones.js colours by it). Drones a shape doesn't need have on = 0 (lights
// off) and wait in a row behind the picture, as in real shows.
//
// The pictures are drawn in "design units": x from -80 to 80, y from -50 to
// 50, centred on the picture; one unit is SHOW.height / 100 metres. They are
// clear silhouettes and lettering, not copies of anybody's logo.

export const SHOW = { width: 200, height: 125, base: 125 }; // picture size and the height of its bottom edge
const UNIT = SHOW.height / 100; // metres per design unit
const GAP = 2.4 / UNIT; // the drone spacing we aim for along a line: 2.4 m

/** n points evenly spaced along a path of [x, y] points (closed: back to the start). */
export function samplePath(path, n, closed = true) {
  if (n <= 0) return [];
  const pts = closed ? [...path, path[0]] : path;
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = cum[cum.length - 1];
  const out = [];
  let j = 1;
  for (let i = 0; i < n; i++) {
    const d = closed ? (total * i) / n : n === 1 ? total / 2 : (total * i) / (n - 1);
    while (j < pts.length - 1 && cum[j] < d) j++;
    const seg = cum[j] - cum[j - 1] || 1;
    const t = Math.min(1, Math.max(0, (d - cum[j - 1]) / seg));
    out.push([pts[j - 1][0] + (pts[j][0] - pts[j - 1][0]) * t, pts[j - 1][1] + (pts[j][1] - pts[j - 1][1]) * t]);
  }
  return out;
}

export function pathLength(path, closed = true) {
  let s = 0;
  const m = closed ? path.length : path.length - 1;
  for (let i = 0; i < m; i++) s += Math.hypot(path[i][0] - path[(i + 1) % path.length][0], path[i][1] - path[(i + 1) % path.length][1]);
  return s;
}

/** Points on a circular arc, angles in degrees (0 = right, 90 = up). */
export function arc(cx, cy, r, a0, a1, steps = 12) {
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const a = ((a0 + ((a1 - a0) * i) / steps) * Math.PI) / 180;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

const circle = (cx, cy, r, steps = 24) => arc(cx, cy, r, 90, 90 + 360 * (1 - 1 / steps), steps - 1);

/** Is [x, y] inside the closed polygon? (even-odd rule) */
export function inside(poly, x, y) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

function distToPath(poly, x, y) {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
}

/** A square grid inside a polygon, kept off its outline, with about `count` points. */
export function fillPolygon(poly, count) {
  if (count <= 0) return [];
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const grid = (s) => {
    const out = [];
    for (let y = y1 - s / 2; y > y0; y -= s) for (let x = x0 + s / 2; x < x1; x += s) if (inside(poly, x, y) && distToPath(poly, x, y) > s * 0.6) out.push([x, y]);
    return out;
  };
  // the widest spacing that still gives enough points
  let lo = 0.5, hi = Math.max(x1 - x0, y1 - y0);
  for (let k = 0; k < 24; k++) {
    const mid = (lo + hi) / 2;
    if (grid(mid).length >= count) lo = mid;
    else hi = mid;
  }
  const pts = grid(lo);
  return evenPick(pts, count);
}

/** `count` items spread evenly through a list. */
function evenPick(list, count) {
  if (count >= list.length) return list.slice();
  return Array.from({ length: count }, (_, i) => list[Math.floor(((i + 0.5) * list.length) / count)]);
}

// ---- lettering: a 5 x 7 capital font ----

export const FONT = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
};
export const WORD = 'LIVERPOOL';

/** Lit pixels of `text` as [column, row] (row 0 at the top), letters one column apart. */
export function textPixels(text) {
  const px = [];
  [...text].forEach((ch, k) => {
    const rows = FONT[ch];
    if (!rows) return; // a space
    rows.forEach((line, r) => [...line].forEach((bit, c) => bit === '1' && px.push([k * 6 + c, r])));
  });
  return px;
}

/**
 * Lines of text centred on (cx, cy) in design units, as large as fits a
 * w x h box. Each pixel is `dense` x `dense` drones (2 makes bold letters).
 */
export function textBlock(lines, { cx = 0, cy = 0, w = 170, h = 96, dense = 1, lineGap = 3 } = {}) {
  const cols = Math.max(...lines.map((l) => l.length * 6 - 1));
  const rows = lines.length * 7 + (lines.length - 1) * lineGap;
  const step = Math.min(w / Math.max(1, cols - 1), h / Math.max(1, rows - 1));
  const out = [];
  lines.forEach((line, li) => {
    const lineCols = line.length * 6 - 1;
    const top = li * (7 + lineGap);
    for (const [c, r] of textPixels(line)) {
      for (let a = 0; a < dense; a++) {
        for (let b = 0; b < dense; b++) {
          const dx = dense > 1 ? (a / (dense - 1) - 0.5) * step * 0.5 : 0;
          const dy = dense > 1 ? (b / (dense - 1) - 0.5) * step * 0.5 : 0;
          out.push([cx + (c - (lineCols - 1) / 2) * step + dx, cy + ((rows - 1) / 2 - top - r) * step + dy]);
        }
      }
    }
  });
  return out;
}

// ---- putting a picture together ----

function make(n) {
  return { pos: new Float32Array(3 * n), on: new Uint8Array(n), part: new Uint8Array(n) };
}

/** Put the drones a shape doesn't use in a dark row behind the picture. */
function park(f, from, n) {
  const spare = n - from;
  for (let i = from; i < n; i++) {
    f.pos[3 * i] = spare > 1 ? -SHOW.width / 2 + (SHOW.width * (i - from)) / (spare - 1) : 0;
    f.pos[3 * i + 1] = -25;
    f.pos[3 * i + 2] = SHOW.base + SHOW.height + 15;
    f.on[i] = 0;
    f.part[i] = 0;
  }
  return f;
}

/** Split `total` into whole numbers in proportion to `weights` (largest remainder). */
export function share(weights, total) {
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const exact = weights.map((w) => (w * total) / sum);
  const out = exact.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => [e - Math.floor(e), i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) out[order[k][1]]++;
  return out;
}

/**
 * Lay out a picture made of pieces for n drones. Pieces:
 *   { line: [[x, y], ...], closed, part }   drones spaced along a line
 *   { dots: [[x, y(, w)], ...], part, keep } one drone on each point (text, details)
 *   { fill: [[x, y], ...], part, max }      a grid inside an outline, from what is left
 * Lines and dots get what they need. With too few drones, pieces marked
 * `keep` (lettering, which can't lose pixels) stay whole and the others
 * share what is left. Fills take the rest (at most `max` of the picture),
 * and any drones still over are parked dark.
 */
export function compose(n, pieces) {
  const fixed = pieces.filter((p) => !p.fill);
  const want = fixed.map((p) => (p.line ? Math.max(2, Math.round(pathLength(p.line, p.closed) / GAP)) : p.dots.length));
  const need = want.reduce((a, b) => a + b, 0);
  let counts = want;
  if (need > n) {
    const keep = fixed.map((p, k) => (p.keep ? want[k] : 0));
    const kept = keep.reduce((a, b) => a + b, 0);
    if (kept >= n) counts = share(keep, n);
    else {
      const rest = share(fixed.map((p, k) => (p.keep ? 0 : want[k])), n - kept);
      counts = fixed.map((p, k) => (p.keep ? want[k] : rest[k]));
    }
  }
  const left = n - Math.min(n, need);
  const fills = pieces.filter((p) => p.fill);
  const fillCounts = fills.length && left > 0 ? share(fills.map((p) => p.weight ?? 1), Math.min(left, Math.round(n * Math.max(...fills.map((p) => p.max ?? 0.4))))) : fills.map(() => 0);

  const f = make(n);
  let i = 0;
  const put = (x, y, w, part) => {
    f.pos[3 * i] = x * UNIT;
    f.pos[3 * i + 1] = (w || 0) * UNIT;
    f.pos[3 * i + 2] = SHOW.base + SHOW.height / 2 + y * UNIT;
    f.on[i] = 1;
    f.part[i] = part;
    i++;
  };
  fixed.forEach((p, k) => {
    const pts = p.line ? samplePath(p.line, counts[k], p.closed) : evenPick(p.dots, counts[k]);
    for (const q of pts) put(q[0], q[1], q[2], p.part ?? 0);
  });
  fills.forEach((p, k) => {
    for (const q of fillPolygon(p.fill, fillCounts[k])) put(q[0], q[1], 0, p.part ?? 0);
  });
  return park(f, i, n);
}

// ---- the formations ----

/** Lying on a barge on the water, 3 m apart: where drones start. */
export function pad(n) {
  const f = make(n);
  const cols = Math.ceil(Math.sqrt(n * 2));
  const rows = Math.ceil(n / cols);
  for (let i = 0; i < n; i++) {
    f.pos[3 * i] = ((i % cols) - (cols - 1) / 2) * 3;
    f.pos[3 * i + 1] = (Math.floor(i / cols) - (rows - 1) / 2) * 3;
    f.pos[3 * i + 2] = 2;
    f.on[i] = 1;
  }
  return f;
}

/** LIVERPOOL in bold capitals. */
export function word(n, text = WORD) {
  const bold = n >= 4 * textPixels(text).length; // enough drones for bold letters
  const dots = textBlock([text], { w: 160, h: 60, dense: bold ? 2 : 1 });
  return compose(n, [{ dots, part: 0, keep: true }]);
}

// The Liver Bird: a cormorant standing in profile, facing left, wings raised,
// a sprig of seaweed in its beak. Parts: 0 body, 1 near wing, 2 far wing,
// 3 seaweed, 4 body fill, 5 a ring round it (finale only).
const BIRD = {
  body: [
    [-38, 25], [-28, 31], [-23, 35], [-17, 35], [-13, 30], [-12, 18], [-8, 6], [-2, -6], [4, -18], [12, -30],
    [18, -42], [11, -42], [4, -34], [1, -36], [1, -44], [6, -48], [-14, -48], [-8, -45], [-6, -36], [-12, -30],
    [-18, -18], [-20, -4], [-19, 8], [-19, 20], [-25, 25],
  ],
  nearWing: [
    [-11, 16], [-8, 28], [0, 40], [10, 48], [22, 53], [20, 45], [28, 43], [22, 36], [30, 33], [22, 27], [28, 21],
    [18, 17], [20, 9], [8, 4], [-2, -4],
  ],
  farWing: [
    [-12, 27], [-12, 38], [-16, 47], [-23, 53], [-31, 56], [-29, 51], [-37, 50], [-32, 46], [-40, 44], [-33, 41],
    [-38, 37], [-27, 37], [-18, 33],
  ],
  nearPivot: [-6, 8],
  farPivot: [-12, 26],
  seaweed: [
    [[-38, 25], [-42, 17], [-39, 9], [-43, 1], [-40, -6]],
    [[-42, 17], [-48, 19]],
    [[-39, 9], [-33, 6]],
    [[-43, 1], [-49, 3]],
  ],
};
// centre the bird in the picture (its drawing runs from x -49 to 30, y -48 to 56)
const BIRD_SHIFT = [9, -4];
const shiftPath = (path, [dx, dy], k = 1) => path.map(([x, y]) => [(x + dx) * k, (y + dy) * k]);

function birdPieces(k = 1) {
  const s = (p) => shiftPath(p, BIRD_SHIFT, k);
  return [
    { line: s(BIRD.body), closed: true, part: 0 },
    { line: s(BIRD.nearWing), closed: true, part: 1 },
    { line: s(BIRD.farWing), closed: true, part: 2 },
    ...BIRD.seaweed.map((p) => ({ line: s(p), closed: false, part: 3 })),
    { fill: s(BIRD.body), part: 4, max: 0.3 },
  ];
}

export function liverbird(n) {
  return compose(n, birdPieces(0.95));
}

/** The finale: the Liver Bird again, in a ring. */
export function finale(n) {
  const ring = circle(0, 0, 49, 72);
  return compose(n, [...birdPieces(0.78), { line: ring, closed: true, part: 5 }]);
}

/** Wing angle for the Liver Bird's flap at time t (s): a slow, gentle beat. */
export const flapAngle = (t) => 0.14 * Math.sin((2 * Math.PI * t) / 3.2);

// The Three Graces from the river: the Royal Liver Building (left, north),
// the Cunard Building and the Port of Liverpool Building. Parts: 0 stone,
// 1 clock faces, 2 Liver Birds on the towers, 3 domes, 4 the river.
function libertyTower(cx) {
  // body, clock stage, columned stage, dome; the bird stands on the dome
  return [
    [cx - 6, -2], [cx - 6, 16], [cx - 7, 16], [cx - 7, 20], [cx - 5, 20], [cx - 5, 27], [cx - 6, 27], [cx - 6, 29],
    ...arc(cx, 29, 6, 180, 0, 10),
    [cx + 6, 27], [cx + 5, 27], [cx + 5, 20], [cx + 7, 20], [cx + 7, 16], [cx + 6, 16], [cx + 6, -2],
  ];
}

export function graces(n) {
  const ground = -42;
  const liver = [
    [-80, ground], [-80, -6], [-77, -6], [-77, -2], ...libertyTower(-63), [-56, -2], [-48, -2], ...libertyTower(-41),
    [-34, -2], [-28, -2], [-28, -6], [-25, -6], [-25, ground],
  ];
  const cunard = [[-16, ground], [-16, -15], [-17, -15], [-17, -12], [21, -12], [21, -15], [20, -15], [20, ground]];
  const port = [
    [28, ground], [28, -14], ...arc(31, -14, 3, 180, 0, 4), [34, -14], [44, -14], [44, -8],
    ...arc(54, -8, 10, 180, 0, 14), [64, -8], [64, -14], [74, -14], ...arc(77, -14, 3, 180, 0, 4), [80, -14], [80, ground],
  ];
  const lantern = [[52, 2], [52, 6], [54, 9], [56, 6], [56, 2]];
  const bird = (cx) => [[cx - 3, 37], [cx, 41], [cx + 3, 37], [cx, 45]];
  const clocks = [...circle(-63, 11, 3.2, 10), ...circle(-41, 11, 3.2, 10)];
  const river = [];
  for (let x = -80; x <= 80; x += 2) river.push([x, ground - 4 + 1.2 * Math.sin(x / 4)]);
  const windows = [];
  for (let y = -34; y <= -10; y += 6) for (let x = -76; x <= -28; x += 6) if (x < -69 || x > -35 || (x > -57 && x < -47)) windows.push([x, y]);
  for (let y = -34; y <= -18; y += 6) for (let x = -12; x <= 16; x += 5) windows.push([x, y]);
  for (let y = -34; y <= -20; y += 6) for (let x = 32; x <= 76; x += 5) windows.push([x, y]);
  return compose(n, [
    { line: liver, closed: false, part: 0 },
    { line: cunard, closed: false, part: 0 },
    { line: port, closed: false, part: 3 },
    { line: lantern, closed: false, part: 3 },
    { dots: clocks, part: 1 },
    { line: bird(-63), closed: false, part: 2 },
    { line: bird(-41), closed: false, part: 2 },
    { line: river, closed: false, part: 4 },
    { dots: windows, part: 5 },
  ]);
}

// The University of Liverpool's Victoria Building (1892), the red-brick
// building with the clock tower that gave "red brick universities" their
// name. Parts: 0 brick walls, 1 roofs and spire, 2 clock face, 3 windows.
export function victoria(n) {
  const g = -48;
  const walls = [
    [-78, g], [-78, -12], [-70, -2], [-62, -12], [-56, -12], [-56, -6], [-49, 4], [-42, -6], [-42, -12], [-30, -12],
    [-30, -4], [-24, 6], [-18, -4], [-18, -12], [-12, -12], [-12, 12], [-14, 12], [-14, 16], [14, 16], [14, 12],
    [12, 12], [12, -12], [18, -12], [18, -4], [24, 6], [30, -4], [30, -12], [42, -12], [42, -6], [49, 4], [56, -6],
    [56, -12], [62, -12], [70, -2], [78, -12], [78, g],
  ];
  const roof = [
    [-11, 16], [-11, 24], [-13, 24], [-13, 30], [-9, 30], [0, 46], [9, 30], [13, 30], [13, 24], [11, 24], [11, 16],
  ];
  const spire = [[0, 46], [0, 50]];
  const pinnacles = [[[-13, 30], [-13, 35]], [[13, 30], [13, 35]]];
  const clock = circle(0, 4, 6, 16);
  const hands = [[0, 4], [0, 8.5], [0, 4], [3, 4]];
  const door = [[-5, g], [-5, -36], ...arc(0, -36, 5, 180, 0, 6), [5, g]];
  const windows = [];
  for (const y of [-38, -28, -20]) {
    for (let x = -72; x <= 72; x += 6) if (Math.abs(x) > 16 && !(y === -20 && Math.abs(x) > 66)) windows.push([x, y]);
  }
  for (const x of [-49, -24, 24, 49]) windows.push([x, -4]);
  for (const y of [-26, -16]) for (const x of [-6, 6]) windows.push([x, y]);
  return compose(n, [
    { line: walls, closed: false, part: 0 },
    { line: [[-78, g], [78, g]], closed: false, part: 0 },
    { line: roof, closed: false, part: 1 },
    { line: spire, closed: false, part: 1 },
    ...pinnacles.map((p) => ({ line: p, closed: false, part: 1 })),
    { line: clock, closed: true, part: 2 },
    { line: hands, closed: false, part: 2 },
    { line: door, closed: false, part: 0 },
    { dots: windows, part: 3 },
  ]);
}

/** UNIVERSITY OF LIVERPOOL on two lines. Parts: 0 UNIVERSITY, 1 OF LIVERPOOL. */
export function university(n) {
  const top = textBlock(['UNIVERSITY', 'OF LIVERPOOL'], { w: 160, h: 84 });
  const k = textPixels('UNIVERSITY').length;
  return compose(n, [
    { dots: top.slice(0, k), part: 0, keep: true },
    { dots: top.slice(k), part: 1, keep: true },
  ]);
}

// The Virtual Engineering Centre: a turning wireframe cube (a digital model
// of a part) beside bold VEC lettering. Parts: 0 cube, 1 letters.
export const CUBE = { cx: -50, cy: 0, half: 21, yaw: 0.6, tilt: 0.42 };

/** A point of the cube frame turned by `yaw` about the upright axis, then tipped towards the audience. */
export function cubePoint(x, y, w, yaw, tilt = CUBE.tilt) {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const x1 = x * c - w * s, w1 = x * s + w * c;
  const ct = Math.cos(tilt), st = Math.sin(tilt);
  return [x1, y * ct - w1 * st, y * st + w1 * ct];
}

function cubeEdges() {
  const h = CUBE.half;
  const v = [];
  for (const x of [-h, h]) for (const y of [-h, h]) for (const w of [-h, h]) v.push([x, y, w]);
  const edges = [];
  for (let a = 0; a < 8; a++) for (let b = a + 1; b < 8; b++) if (v[a].filter((q, k) => q !== v[b][k]).length === 1) edges.push([v[a], v[b]]);
  return edges; // 12
}

export function vec(n) {
  const bold = n >= 4 * textPixels('VEC').length + 160; // bold letters and a cube of at least 160 drones
  const letters = bold ? textBlock(['VEC'], { cx: 36, cy: 0, w: 82, h: 60, dense: 2 }) : textBlock(['VEC'], { cx: 30, cy: 0, w: 64, h: 44 });
  // cube points along its edges, in the cube's own frame, turned to the starting pose
  const edges = cubeEdges();
  const perEdge = Math.max(3, Math.round((2 * CUBE.half) / GAP));
  const cube = [];
  for (const [a, b] of edges) {
    for (let k = 0; k < perEdge; k++) {
      const t = k / perEdge;
      const p = cubePoint(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, CUBE.yaw);
      cube.push([CUBE.cx + p[0], CUBE.cy + p[1], p[2]]);
    }
  }
  return compose(n, [
    { dots: cube, part: 0 },
    { dots: letters, part: 1, keep: true },
  ]);
}

/** VIRTUAL ENGINEERING CENTRE on three lines. */
export function vectext(n) {
  const lines = ['VIRTUAL', 'ENGINEERING', 'CENTRE'];
  const all = textBlock(lines, { w: 150, h: 96, lineGap: 3 });
  const k1 = textPixels(lines[0]).length, k2 = k1 + textPixels(lines[1]).length;
  return compose(n, [
    { dots: all.slice(0, k1), part: 0, keep: true },
    { dots: all.slice(k1, k2), part: 1, keep: true },
    { dots: all.slice(k2), part: 0, keep: true },
  ]);
}

// A Mersey ferry crossing, bow to the left. Parts: 0 hull and decks,
// 1 funnel, 2 funnel top, 3 windows, 4 waves.
export function ferry(n) {
  const hull = [[-74, -14], [-62, -32], [60, -32], [70, -18], [70, -14], [-74, -14]];
  const decks = [[-48, -14], [-48, -2], [-36, -2], [-36, 8], [-18, 8], [-18, -2], [48, -2], [48, -14]];
  const upper = [[-10, -2], [-10, 6], [40, 6], [40, -2]];
  const mast = [[-27, 8], [-27, 28]];
  const funnel = [[8, 6], [10, 26], [22, 26], [24, 6]];
  const top = [[10, 26], [10.5, 31], [21.5, 31], [22, 26]];
  const windows = [];
  for (let x = -66; x <= 64; x += 5) windows.push([x, -21]);
  for (let x = -44; x <= 44; x += 5) if (x < -38 || x > -16) windows.push([x, -8]);
  for (let x = -6; x <= 36; x += 5) if (x < 6 || x > 26) windows.push([x, 2]);
  const wave = (y, a, ph) => {
    const out = [];
    for (let x = -80; x <= 80; x += 2) out.push([x, y + a * Math.sin(x / 6 + ph)]);
    return out;
  };
  return compose(n, [
    { line: hull, closed: false, part: 0 },
    { line: decks, closed: false, part: 0 },
    { line: upper, closed: false, part: 0 },
    { line: mast, closed: false, part: 0 },
    { line: funnel, closed: false, part: 1 },
    { line: top, closed: false, part: 2 },
    { dots: windows, part: 3 },
    { line: wave(-38, 2.2, 0), closed: false, part: 4 },
    { line: wave(-46, 2.2, 1.6), closed: false, part: 4 },
  ]);
}

export const FORMATIONS = { pad, word, graces, liverbird, ferry, victoria, university, vec, vectext, finale };
/** The show's running order. It starts on the pad, then loops from 'word'. */
export const SEQUENCE = ['pad', 'word', 'graces', 'liverbird', 'ferry', 'victoria', 'university', 'vec', 'vectext', 'finale'];

/** Drones a picture needs at least: lettering that can't be shown with fewer. */
export const NEEDS = {
  word: textPixels(WORD).length, // 129
  university: textPixels('UNIVERSITY OF LIVERPOOL').length, // 298
  vectext: textPixels('VIRTUAL ENGINEERING CENTRE').length, // 373
};

/** The running order for n drones: pictures with more lettering than drones are left out. */
export const sequenceFor = (n) => SEQUENCE.filter((name) => !(NEEDS[name] > n));

// ---- movement while holding ----

/**
 * Shapes that keep moving while they hold: write the positions at show time t
 * (seconds into the hold) into `out`, in formation order. `f` is the formation.
 */
export const ANIMATIONS = {
  liverbird: (f, t, out) => flap(f, t, out, 0.95),
  finale: (f, t, out) => flap(f, t, out, 0.78),
  vec: (f, t, out) => spinCube(f, t, out),
};

/** Turn the wings about their shoulders: they rise and fall together. */
function flap(f, t, out, k) {
  out.set(f.pos);
  const a = flapAngle(t);
  const zc = SHOW.base + SHOW.height / 2;
  const pivots = { 1: [BIRD.nearPivot, -a], 2: [BIRD.farPivot, a] };
  for (let i = 0; i < f.on.length; i++) {
    const p = pivots[f.part[i]];
    if (!f.on[i] || !p) continue;
    const [[px0, py0], ang] = p;
    const px = (px0 + BIRD_SHIFT[0]) * k * UNIT, pz = zc + (py0 + BIRD_SHIFT[1]) * k * UNIT;
    const x = f.pos[3 * i] - px, z = f.pos[3 * i + 2] - pz;
    const c = Math.cos(ang), s = Math.sin(ang);
    out[3 * i] = px + x * c - z * s;
    out[3 * i + 2] = pz + x * s + z * c;
  }
}

/** Turn the VEC cube slowly about its upright axis (a turn in about 25 s). */
function spinCube(f, t, out) {
  out.set(f.pos);
  const zc = SHOW.base + SHOW.height / 2;
  const yaw = t * 0.25;
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const ct = Math.cos(CUBE.tilt), st = Math.sin(CUBE.tilt);
  for (let i = 0; i < f.on.length; i++) {
    if (!f.on[i] || f.part[i] !== 0) continue;
    // back into the cube's own frame (untip), turn, tip again
    const x = f.pos[3 * i] / UNIT - CUBE.cx, y = (f.pos[3 * i + 2] - zc) / UNIT - CUBE.cy, w = f.pos[3 * i + 1] / UNIT;
    const y0 = y * ct + w * st, w0 = -y * st + w * ct;
    const x1 = x * c - w0 * s, w1 = x * s + w0 * c;
    out[3 * i] = (CUBE.cx + x1) * UNIT;
    out[3 * i + 1] = (y0 * st + w1 * ct) * UNIT;
    out[3 * i + 2] = zc + (CUBE.cy + y0 * ct - w1 * st) * UNIT;
  }
}

/**
 * Which point of `to` each drone at `from` flies to: a permutation, as
 * Int32Array where result[i] is the target index for drone i. Greedy: the
 * drones farthest from the middle choose first, each taking the nearest free
 * point. Not optimal, but short paths and quick (n² for a few hundred drones).
 */
export function assign(from, to) {
  const n = from.length / 3;
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n; i++) (cx += from[3 * i]), (cy += from[3 * i + 1]), (cz += from[3 * i + 2]);
  (cx /= n), (cy /= n), (cz /= n);
  const order = Array.from({ length: n }, (_, i) => i);
  const r2 = (i) => (from[3 * i] - cx) ** 2 + (from[3 * i + 1] - cy) ** 2 + (from[3 * i + 2] - cz) ** 2;
  order.sort((a, b) => r2(b) - r2(a));
  const taken = new Uint8Array(n);
  const out = new Int32Array(n);
  for (const i of order) {
    let best = -1, bd = Infinity;
    const x = from[3 * i], y = from[3 * i + 1], z = from[3 * i + 2];
    for (let j = 0; j < n; j++) {
      if (taken[j]) continue;
      const d = (to[3 * j] - x) ** 2 + (to[3 * j + 1] - y) ** 2 + (to[3 * j + 2] - z) ** 2;
      if (d < bd) (bd = d), (best = j);
    }
    taken[best] = 1;
    out[i] = best;
  }
  return out;
}
