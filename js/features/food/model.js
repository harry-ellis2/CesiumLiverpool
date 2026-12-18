// Food hygiene ratings: turning FSA API records into what the feature shows.
// No Cesium, so the tests use it too.
//
// FHRS (England): a rating from 0 (urgent improvement necessary) to 5 (very
// good), or a status that is not a rating at all: awaiting inspection, awaiting
// publication, exempt. Those are shown as themselves, never as a low score.
// The three scores behind a rating are penalty points: lower is better.

/** Rating keys in the order the filter shows them. */
export const RATINGS = ['5', '4', '3', '2', '1', '0', 'awaiting', 'exempt'];

const RATING_WORDS = {
  5: 'Very good',
  4: 'Good',
  3: 'Generally satisfactory',
  2: 'Improvement necessary',
  1: 'Major improvement necessary',
  0: 'Urgent improvement necessary',
};

/** API RatingValue -> one of RATINGS, or 'other'. */
export function ratingKey(value) {
  const v = String(value ?? '').replace(/\s+/g, '').toLowerCase();
  if (/^[0-5]$/.test(v)) return v;
  if (v === 'awaitinginspection' || v === 'awaitingpublication') return 'awaiting';
  if (v === 'exempt') return 'exempt';
  return 'other';
}

/** Short and long words for a rating key; `publication` for the "awaiting publication" case. */
export function ratingLabel(key, { publication = false } = {}) {
  if (/^[0-5]$/.test(key)) return { short: key, long: `${key}: ${RATING_WORDS[key]}` };
  if (key === 'awaiting') return publication ? { short: 'Awaiting publication', long: 'Inspected; the rating is awaiting publication' } : { short: 'Awaiting inspection', long: 'Awaiting inspection: not yet rated' };
  if (key === 'exempt') return { short: 'Exempt', long: 'Exempt: low risk to food safety, so not rated' };
  return { short: 'Other', long: 'Not rated under this scheme' };
}

/**
 * Rating key -> 0..1 for charts.diverging (0 = best, blue; 1 = worst, orange); null for statuses.
 * The grey middle of the scale is skipped, so 3 (light blue) and 2 (light orange) stay apart.
 */
const T = { 5: 0, 4: 0.15, 3: 0.3, 2: 0.7, 1: 0.85, 0: 1 };
export const ratingT = (key) => (/^[0-5]$/.test(key) ? T[key] : null);

/** Score words: the same as the FSA's own ScoreDescriptors (checked 2026-12-17). */
const SCORE_WORDS = {
  0: 'Very good',
  5: 'Good',
  10: 'Generally satisfactory',
  15: 'Improvement necessary',
  20: 'Major improvement necessary',
  25: 'Urgent improvement necessary',
};
const CONFIDENCE_WORDS = { 0: 'Very good', 5: 'Good', 10: 'Generally satisfactory', 20: 'Major improvement necessary', 30: 'Urgent improvement necessary' };

/** The three scores behind a rating, as [{ label, points, max, words }]; empty if not inspected. */
export function scores(s) {
  if (!s) return [];
  const out = [];
  const add = (label, v, max, words) => {
    if (v == null || v === '') return;
    out.push({ label, points: +v, max, words: words[+v] || '' });
  };
  add('Hygienic food handling', s.Hygiene, 25, SCORE_WORDS);
  add('Cleanliness and condition of the building', s.Structural, 25, SCORE_WORDS);
  add('Management of food safety', s.ConfidenceInManagement, 30, CONFIDENCE_WORDS);
  return out;
}

/** '2023-02-13T00:00:00' -> '13 February 2023'; the API's 1901 placeholder -> ''. */
export function inspectionDate(iso) {
  const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(iso || '');
  if (!m || +m[1] < 1950) return '';
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${+m[3]} ${months[+m[2] - 1]} ${m[1]}`;
}

/** One API establishment -> a compact place. lon/lat NaN when the FSA publishes no location. */
export function normalise(e) {
  const lon = parseFloat(e.geocode?.longitude);
  const lat = parseFloat(e.geocode?.latitude);
  const address = [e.AddressLine1, e.AddressLine2, e.AddressLine3, e.AddressLine4].map((s) => (s || '').trim()).filter(Boolean);
  return {
    id: e.FHRSID,
    name: (e.BusinessName || '').trim() || 'Unnamed business',
    type: e.BusinessType || 'Other',
    rating: ratingKey(e.RatingValue),
    publication: /publication/i.test(e.RatingValue || ''),
    date: inspectionDate(e.RatingDate),
    pending: !!e.NewRatingPending,
    address: address.join(', '),
    postcode: (e.PostCode || '').trim(),
    authority: e.LocalAuthorityName || '',
    scores: scores(e.scores),
    rightToReply: (e.RightToReply || '').trim(),
    lon: Number.isFinite(lon) ? lon : NaN,
    lat: Number.isFinite(lat) ? lat : NaN,
  };
}

/**
 * Places that pass the filters. ratings: Set of rating keys; type: 'all' or a business type.
 * Any other status (none in Liverpool or Wirral in 2026-12) goes with 'awaiting': not rated.
 */
export function filter(places, { ratings, type = 'all' }) {
  return places.filter((p) => (ratings ? ratings.has(p.rating) || (p.rating === 'other' && ratings.has('awaiting')) : true) && (type === 'all' || p.type === type));
}

/** Name search: every word must start a word of the name (or postcode); best matches first. */
export function search(places, query, max = 30) {
  const words = String(query || '').toLowerCase().match(/[\p{L}\p{N}']+/gu);
  if (!words) return [];
  const out = [];
  for (const p of places) {
    const hay = ` ${p.name.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, ' ')} ${p.postcode.toLowerCase()}`;
    if (!words.every((w) => hay.includes(` ${w}`))) continue;
    const exact = p.name.toLowerCase() === words.join(' ');
    const starts = hay.startsWith(` ${words[0]}`);
    out.push({ p, rank: (exact ? 0 : starts ? 1 : 2) + (Number.isFinite(p.lon) ? 0 : 0.5) });
  }
  out.sort((a, b) => a.rank - b.rank || a.p.name.localeCompare(b.p.name));
  return out.slice(0, max).map((x) => x.p);
}

/** Counts per rating key. */
export function countByRating(places) {
  const c = Object.fromEntries(RATINGS.map((k) => [k, 0]));
  for (const p of places) c[p.rating === 'other' ? 'awaiting' : p.rating]++;
  return c;
}
