// The pure part of the history feature: which landmarks stood in a given year,
// how their years read, and the simplified block shapes they are drawn with.
// No Cesium here, so tests can run it in Node.
//
// A shape is described in data/history.json in metres:
//   { kind, w, d, h, rot, offset?, tower?, front? }
// w runs along the long side, which points at compass bearing `rot`; d runs
// across it. parts() turns it into boxes and cylinders in a local frame
// (x along, y across, z up from the ground), and placed() rotates those to
// metres east / north of the landmark's point.

export const MIN_YEAR = 1230;
export const MAX_YEAR = 2026;

/** Did it stand in `year`? Built in `from`, gone in `to` (so not shown in `to`). */
export const standsIn = (l, year) => l.from <= year && year < l.to;

/** Landmarks standing in `year`, oldest first. */
export function standing(landmarks, year) {
  return landmarks.filter((l) => standsIn(l, year)).sort((a, b) => a.from - b.from || a.name.localeCompare(b.name));
}

/** '1715–1826' */
export const yearsLabel = (l) => `${l.from}–${l.to}`;

/** The year to jump to when a landmark is chosen: the chosen year if it stood then, else just after it was built. */
export function yearFor(l, year) {
  if (standsIn(l, year)) return year;
  return Math.min(l.to - 1, l.from + Math.min(10, Math.floor((l.to - l.from) / 2)));
}

/**
 * Simplified parts of a shape, in the local frame.
 * Each: { type: 'box', x, y, z, w, d, h } (centre x/y, base z) or
 *       { type: 'cyl', x, y, z, r, h }, plus water: true for dock basins.
 */
export function parts(shape) {
  const { kind, w, d, h = 0 } = shape;
  const box = (x, y, bw, bd, bh, z = 0) => ({ type: 'box', x, y, z, w: bw, d: bd, h: bh });
  switch (kind) {
    case 'block':
      return [box(0, 0, w, d, h)];
    case 'church': {
      // nave, with a square tower at the end that faces back along `rot`
      const t = shape.tower;
      return [box(t.size / 2, 0, w - t.size, d, h), box(-w / 2 + t.size / 2, 0, t.size, t.size, t.h)];
    }
    case 'castle': {
      // four curtain walls round a courtyard, a round tower at each corner
      const wall = 3;
      const t = shape.tower;
      return [
        box(0, d / 2 - wall / 2, w, wall, h),
        box(0, -d / 2 + wall / 2, w, wall, h),
        box(w / 2 - wall / 2, 0, wall, d - 2 * wall, h),
        box(-w / 2 + wall / 2, 0, wall, d - 2 * wall, h),
        ...[
          [1, 1],
          [1, -1],
          [-1, 1],
          [-1, -1],
        ].map(([sx, sy]) => ({ type: 'cyl', x: (sx * w) / 2, y: (sy * d) / 2, z: 0, r: t.r, h: t.h })),
      ];
    }
    case 'h': {
      // two end wings the full depth, joined by a middle range a third as deep
      const wing = w / 4;
      return [box(-w / 2 + wing / 2, 0, wing, d, h), box(w / 2 - wing / 2, 0, wing, d, h), box(0, 0, w - 2 * wing, d / 3, h)];
    }
    case 'shed': {
      // train shed, with the station building across its front end
      const f = shape.front;
      return [box(f.d / 2, 0, w - f.d, d, h), box(-w / 2 + f.d / 2, 0, f.d, d, f.h)];
    }
    case 'dock':
      // a thin sheet of water just above today's ground
      return [{ type: 'box', x: 0, y: 0, z: 0.2, w, d, h: 1, water: true }];
    default:
      return [];
  }
}

/**
 * Local x (along) / y (across, to the right) -> metres east / north, for a
 * long side pointing at compass bearing `rot` degrees.
 */
export function toEastNorth(x, y, rot) {
  const a = (rot * Math.PI) / 180;
  const along = [Math.sin(a), Math.cos(a)];
  const right = [Math.cos(a), -Math.sin(a)];
  return [x * along[0] + y * right[0], x * along[1] + y * right[1]];
}

/**
 * Parts placed round the landmark's point: { ...part, east, north, heading }
 * where heading is the clockwise angle (degrees from north) of the part's
 * local x axis. `offset` ([east, north] m) moves the whole shape.
 */
export function placed(shape) {
  const [oe, on] = shape.offset || [0, 0];
  return parts(shape).map((p) => {
    const [e, n] = toEastNorth(p.x, p.y, shape.rot || 0);
    return { ...p, east: e + oe, north: n + on, heading: shape.rot || 0 };
  });
}

/** Top of the tallest part, m above the ground (for placing the label). */
export const topOf = (shape) => Math.max(1, ...parts(shape).map((p) => p.z + p.h));

/** Footprint area of a dock or block, m² (sanity checks on sourced areas). */
export const footprint = (shape) => shape.w * shape.d;

/** Check a landmarks file; returns a list of problems (empty if all is well). */
export function validate(data) {
  const out = [];
  const ids = new Set();
  for (const l of data.landmarks || []) {
    const who = l.id || l.name || '?';
    if (!l.id || ids.has(l.id)) out.push(`${who}: missing or repeated id`);
    ids.add(l.id);
    if (!l.name) out.push(`${who}: no name`);
    if (!(Number.isInteger(l.from) && Number.isInteger(l.to) && l.from < l.to)) out.push(`${who}: bad years`);
    if (l.from < MIN_YEAR || l.to > MAX_YEAR) out.push(`${who}: years outside the slider`);
    if (!(l.lon > -3.1 && l.lon < -2.85 && l.lat > 53.35 && l.lat < 53.47)) out.push(`${who}: not in Liverpool`);
    if (!l.sources?.length || l.sources.some((s) => !/^https:\/\//.test(s.url) || !s.title)) out.push(`${who}: needs sources with titles and https links`);
    if (!l.note || !l.fromText || !l.toText) out.push(`${who}: needs a note and the text for both dates`);
    if (!l.where?.source) out.push(`${who}: say where the position comes from`);
    if (!l.shape || !parts(l.shape).length) out.push(`${who}: unknown shape`);
    else if (!['source', 'illustrative'].includes(l.shape.sized) || !l.shape.sizeNote) out.push(`${who}: say whether the size is sourced`);
  }
  return out;
}
