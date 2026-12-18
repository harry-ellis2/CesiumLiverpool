// Heritage and land: parsing planning.data.gov.uk records and the words the
// feature shows. No Cesium, so tools/build-heritage.mjs and the tests use it too.

/** Listed building grades, most important first. Words from Historic England. */
export const GRADES = [
  { grade: 'I', label: 'Grade I', about: 'Of exceptional interest' },
  { grade: 'II*', label: 'Grade II*', about: 'Particularly important, of more than special interest' },
  { grade: 'II', label: 'Grade II', about: 'Of special interest' },
];
export const gradeInfo = (g) => GRADES.find((x) => x.grade === normaliseGrade(g)) || null;

/** 'II*' | '2*' | 'Grade II*' | 'IIstar' -> 'II*'; unknown -> ''. */
export function normaliseGrade(g) {
  const s = String(g ?? '').toUpperCase().replace(/GRADE/g, '').replace(/STAR/g, '*').replace(/\s+/g, '');
  if (s === 'I' || s === '1') return 'I';
  if (s === 'II*' || s === '2*') return 'II*';
  if (s === 'II' || s === '2') return 'II';
  return '';
}

/** Brownfield register planning permission status codes -> words. */
const PERMISSION = {
  permissioned: 'Has planning permission',
  'not-permissioned': 'No planning permission',
  'pending-decision': 'Planning decision pending',
};
export const permissionLabel = (s) => PERMISSION[s] || (s ? sentence(s) : 'Not recorded');

const OWNERSHIP = {
  'owned-by-a-public-authority': 'A public authority',
  'not-owned-by-a-public-authority': 'Not a public authority',
  'mixed-ownership': 'Mixed',
  'unknown-ownership': 'Not known',
  unknown: 'Not known',
};
export const ownershipLabel = (s) => OWNERSHIP[s] || (s ? sentence(s) : 'Not recorded');

const PERMISSION_TYPE = {
  'full-planning-permission': 'Full planning permission',
  'outline-planning-permission': 'Outline planning permission',
  'reserved-matters-approval': 'Reserved matters approval',
  'permission-in-principle': 'Permission in principle',
  'technical-details-consent': 'Technical details consent',
  'planning-permission-granted-under-an-order': 'Granted under an order',
  other: 'Other',
};
export const permissionTypeLabel = (s) => PERMISSION_TYPE[s] || (s ? sentence(s) : '');

/** 'some-code' -> 'Some code' */
export function sentence(code) {
  const s = String(code).replace(/[-_]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Listed building names come in capitals ('7, UNION STREET'): make them readable. */
export function tidyName(name) {
  const s = String(name ?? '').trim();
  if (!s || /[a-z]/.test(s)) return s; // already mixed case
  const small = new Set(['and', 'of', 'the', 'to', 'at', 'on', 'in', 'with', 'for', 'by', 'a', 'an']);
  return s
    .toLowerCase()
    .replace(/[a-z][a-z']*/g, (w, i) => (i > 0 && small.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .replace(/\b(Ii|Iii|Iv|Vi|Vii|Viii|Ix|Xi|Xii)\b/g, (w) => w.toUpperCase())
    .replace(/\b([A-Z])'([a-z])/g, (m, a, b) => `${a}'${b.toUpperCase()}`); // O'connell -> O'Connell
}

/** Brownfield homes, as published. Some records give a maximum below the minimum; then say only the minimum. */
export function homesLabel(min, max) {
  const lo = min === '' || min == null ? NaN : +min;
  const hi = max === '' || max == null ? NaN : +max;
  if (Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo) return lo === hi ? `${lo}` : `${lo} to ${hi}`;
  if (Number.isFinite(lo) && lo > 0) return `At least ${lo}`;
  if (Number.isFinite(hi) && hi > 0) return `Up to ${hi}`;
  return 'Not recorded';
}

// ---- WKT (the API's geometry format) ----

/** 'POINT (-2.99 53.40)' -> [lon, lat], or null. */
export function parsePoint(wkt) {
  const m = /^\s*POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)\s*$/i.exec(wkt || '');
  return m ? [+m[1], +m[2]] : null;
}

/**
 * 'POLYGON ((...), (...))' or 'MULTIPOLYGON (((...)), ((...)))' -> polygons:
 * [[outer ring, ...holes]], each ring [[lon, lat], ...] without the repeated last point.
 */
export function parsePolygons(wkt) {
  const s = String(wkt || '').trim();
  const multi = /^MULTIPOLYGON/i.test(s);
  if (!multi && !/^POLYGON/i.test(s)) return [];
  const body = s.slice(s.indexOf('('));
  const polys = [];
  let depth = 0, start = -1, poly = null;
  const target = multi ? 3 : 2; // depth at which a ring's numbers sit
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '(') {
      depth++;
      if (depth === target - 1) poly = [];
      if (depth === target) start = i + 1;
    } else if (c === ')') {
      if (depth === target) {
        const ring = body
          .slice(start, i)
          .split(',')
          .map((p) => p.trim().split(/\s+/).map(Number))
          .filter((p) => p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
          .map((p) => [p[0], p[1]]);
        const [a, b] = [ring[0], ring[ring.length - 1]];
        if (ring.length > 1 && a[0] === b[0] && a[1] === b[1]) ring.pop();
        if (ring.length >= 3) poly.push(ring);
      }
      if (depth === target - 1 && poly?.length) polys.push(poly);
      depth--;
    }
  }
  return polys;
}

/** Douglas-Peucker on a closed ring in degrees; tol in metres (at Liverpool's latitude). */
export function simplifyRing(ring, tol = 1) {
  if (ring.length <= 8) return ring;
  const kx = 111320 * Math.cos((53.4 * Math.PI) / 180), ky = 110574;
  const pts = ring.map(([x, y]) => [x * kx, y * ky]);
  const keep = new Uint8Array(ring.length);
  keep[0] = 1;
  // split the ring at its farthest point from the first, so both halves are open lines
  let far = 0, best = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2;
    if (d > best) (best = d), (far = i);
  }
  keep[far] = 1;
  const stack = [[0, far], [far, pts.length]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const pa = pts[a], pb = pts[b % pts.length];
    let idx = -1, max = tol;
    for (let i = a + 1; i < b; i++) {
      const d = segDist(pts[i], pa, pb);
      if (d > max) (max = d), (idx = i);
    }
    if (idx >= 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out = ring.filter((_, i) => keep[i]);
  return out.length >= 3 ? out : ring;
}
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

/** Official record links. */
export const links = {
  listed: (ref) => `https://historicengland.org.uk/listing/the-list/list-entry/${encodeURIComponent(ref)}`,
  entity: (entity) => `https://www.planning.data.gov.uk/entity/${encodeURIComponent(entity)}`,
};
