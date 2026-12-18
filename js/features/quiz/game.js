// The landmark hunt's rules, with no Cesium in them (tests/quiz.test.mjs):
// the pool of places, distances, points, the hint circle, the start view and
// the best score kept in this browser.
//
// Every place and fact comes from data/places.json (the landmark list) and
// data/tours.json (tour stops, each with the sources its facts were checked
// against). Nothing is made up here. Pictures: quiz/picture.js.

/** Places left out of the quiz by id (none at present; St Luke's position was corrected in places.json). */
export const EXCLUDE = new Set();

/** Landmarks in a game. */
export const ROUNDS = 5;

/** A source link from a data file, or null unless it is an absolute http(s) URL (no javascript:, data: and so on). */
export function safeLink(u) {
  if (typeof u !== 'string') return null;
  try {
    const { protocol } = new URL(u.trim());
    return protocol === 'https:' || protocol === 'http:' ? u.trim() : null;
  } catch {
    return null;
  }
}
const R = 6371008.8; // mean Earth radius, m
const RAD = Math.PI / 180;

/** Great-circle distance between { lon, lat } points, in metres. */
export function distance(a, b) {
  const dLat = (b.lat - a.lat) * RAD, dLon = (b.lon - a.lon) * RAD;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** '80 m', '1.2 km', '15 km' */
export function sayDistance(m) {
  if (m < 1000) return `${Math.round(m / 10) * 10} m`;
  return m < 10000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000)} km`;
}

/**
 * Points for a guess: 1000 within 50 m of the place, then falling away
 * (about 370 at 750 m, 60 at 2 km), 0 beyond 5 km. The hint halves them.
 */
export function guessPoints(metres, hints = 0) {
  if (!(metres >= 0)) return 0;
  const base = metres <= 50 ? 1000 : metres >= 5000 ? 0 : 1000 * Math.exp(-(metres - 50) / 700);
  return Math.round(base / 2 ** (hints > 0 ? 1 : 0));
}

/** The hint: a circle of `radius` m that has the place in it, its centre up to 60 % of the radius away (rand() in [0, 1)). -> { lon, lat, radius } */
export function hintCircle(item, rand = Math.random, radius = 800) {
  const r = 0.6 * radius * Math.sqrt(rand()), a = 2 * Math.PI * rand();
  const dLat = (r * Math.cos(a)) / R / RAD;
  const dLon = (r * Math.sin(a)) / (R * Math.cos(item.lat * RAD)) / RAD;
  return { lon: item.lon + dLon, lat: item.lat + dLat, radius };
}

/** One box (degrees, padded by a share of its size) around the boxes of the 3D areas that are on: the view a round starts from. -> { west, south, east, north } or null */
export function areaBox(boxes, pad = 0.04) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const b of boxes) {
    if (![b?.west, b?.south, b?.east, b?.north].every(Number.isFinite)) continue;
    (w = Math.min(w, b.west)), (s = Math.min(s, b.south)), (e = Math.max(e, b.east)), (n = Math.max(n, b.north));
  }
  if (!(e > w && n > s)) return null;
  const px = (e - w) * pad, py = (n - s) * pad;
  return { west: w - px, south: s - py, east: e + px, north: n + py };
}

/** Lower case, letters and digits only: for matching the same place in both files. */
export const norm = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * One list of places from both files. A place in both (same name) keeps the
 * tour's view, which was checked against the 3D city, and the facts of both.
 * Each: { id, name, lon, lat, height, view, facts: [string], sources: [url], tiles, from }
 *   tiles: the 3D areas its tour needs (['ne', 'se'], ...), or null (landmark list)
 *   view: { lon, lat, height, heading, pitch } (a camera) or { heading, pitch, range } (looking at lon/lat/height)
 */
export function buildPool(places, tours) {
  const out = [];
  const byName = new Map();
  const add = (item, names) => {
    const keys = names.filter(Boolean).map(norm);
    const same = keys.map((k) => byName.get(k)).find(Boolean);
    if (same) {
      if (item.from === 'tours' && same.from !== 'tours') Object.assign(same, { lon: item.lon, lat: item.lat, height: item.height, view: item.view, tiles: item.tiles, from: 'tours' });
      for (const f of item.facts) if (!same.facts.includes(f)) same.facts.push(f);
      for (const s of item.sources) if (!same.sources.includes(s)) same.sources.push(s);
      for (const n of item.names) if (!same.names.includes(n)) same.names.push(n);
      for (const k of keys) byName.set(k, same);
      return;
    }
    out.push(item);
    for (const k of keys) byName.set(k, item);
  };
  for (const t of tours?.tours || []) {
    for (const s of t.stops || []) {
      if (![s.target?.lon, s.target?.lat, s.view?.range].every(Number.isFinite) || !s.text?.length) continue;
      add(
        {
          id: `${t.id}-${norm(s.title).replace(/ /g, '-')}`,
          name: s.title,
          names: [s.title],
          lon: s.target.lon,
          lat: s.target.lat,
          height: s.target.height,
          view: { heading: s.view.heading, pitch: s.view.pitch, range: s.view.range },
          facts: [s.text.join(' ')],
          sources: (s.sources || []).map(safeLink).filter(Boolean),
          tiles: t.tiles || null,
          from: 'tours',
        },
        [s.title],
      );
    }
  }
  for (const p of places?.places || []) {
    if (EXCLUDE.has(p.id) || ![p.lon, p.lat].every(Number.isFinite) || !p.camera) continue;
    add(
      {
        id: p.id,
        name: p.name,
        names: [p.name, p.short].filter(Boolean),
        lon: p.lon,
        lat: p.lat,
        height: p.markerHeight,
        view: { ...p.camera },
        facts: p.info ? [p.info] : [],
        sources: [],
        tiles: null,
        from: 'places',
      },
      [p.name, p.short],
    );
  }
  return out;
}

/** n different items, chosen at random (rand() in [0, 1), e.g. Math.random). */
export function pickRounds(pool, n, rand = Math.random) {
  const a = [...pool];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n);
}

/** A small seeded random generator (mulberry32), for tests and repeatable games. */
export function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- best score, kept in this browser ----
export const BEST_KEY = 'cesiumLiverpool.quiz.huntBest';
/** Where an older version kept the best of two games ({ where, hunt }): no longer used, removed on load. */
export const OLD_BEST_KEY = 'cesiumLiverpool.quiz.best';

/** The best total so far (0 when none), from a Storage-like object. */
export function readBest(storage) {
  try {
    const v = Number(storage?.getItem(BEST_KEY));
    return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  } catch {
    return 0;
  }
}

/** Forget the best scores an older version kept. */
export function forgetOldBest(storage) {
  try {
    storage?.removeItem(OLD_BEST_KEY);
  } catch {
    /* nothing to do */
  }
}

/** Record a finished game's total. -> { best, isNew } */
export function saveBest(storage, total) {
  const best = readBest(storage);
  const isNew = total > best;
  if (isNew) {
    try {
      storage?.setItem(BEST_KEY, String(total));
    } catch {
      /* private browsing or full: the score just isn't kept */
    }
  }
  return { best: isNew ? total : best, isNew };
}
