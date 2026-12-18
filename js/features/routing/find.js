// Turning what someone types into a place: landmarks (data/places.json),
// postcodes (api.postcodes.io, free and keyless), coordinates and, through the
// worker, street names. The parsing and ranking is pure; createFinder() adds the fetching.

const FULL = /^([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})$/i;
const PARTIAL = /^[A-Z]{1,2}\d[A-Z\d]?(\s*\d?[A-Z]{0,2})?$/i;

/** 'l31hu' -> 'L3 1HU'; null if it isn't a whole postcode. */
export function postcode(q) {
  const m = FULL.exec(q.trim());
  return m ? `${m[1]} ${m[2]}`.toUpperCase() : null;
}
export const looksLikePostcode = (q) => PARTIAL.test(q.trim());

/** '53.4045, -2.9916' (or the other way round) -> { lon, lat }, else null. */
export function coordinates(q) {
  const m = /^\s*(-?\d{1,3}\.\d+)\s*[, ]\s*(-?\d{1,3}\.\d+)\s*$/.exec(q);
  if (!m) return null;
  const [a, b] = [+m[1], +m[2]];
  const near = (lat, lon) => lat > 49 && lat < 61 && lon > -9 && lon < 3;
  return near(a, b) ? { lat: a, lon: b } : near(b, a) ? { lat: b, lon: a } : null;
}

/** How well `name` matches: 0 exact, 1 starts with it, 2 a word starts with it, 3 contains it, -1 no. */
export function matchRank(name, q) {
  const n = name.toLowerCase(), s = q.trim().toLowerCase();
  if (!s) return -1;
  if (n === s) return 0;
  const i = n.indexOf(s);
  if (i < 0) return -1;
  return i === 0 ? 1 : /[\s\-('&/]/.test(n[i - 1]) ? 2 : 3;
}

/**
 * Streets whose name matches, best first. The same name in different parts of
 * the city gives several answers. `near` is where the user is looking.
 * @returns {[{ label, lon, lat, away }]} away in metres from `near`
 */
export function findStreets(G, q, near, limit = 6, { edgePoints, distance }) {
  const rank = new Map();
  G.header.names.forEach((n, i) => {
    const r = i ? matchRank(n, q) : -1;
    if (r >= 0 && r < 3) rank.set(i, r);
  });
  if (!rank.size) return [];
  const found = [];
  for (let e = 0; e < G.a.length; e++) {
    const r = rank.get(G.name[e]);
    if (r === undefined) continue;
    const p = edgePoints(G, e), k = (p.length >> 2) * 2;
    const lon = p[k], lat = p[k + 1];
    const away = distance(lon, lat, near.lon, near.lat);
    const same = found.find((f) => f.name === G.name[e] && distance(lon, lat, f.lon, f.lat) < 1500);
    if (!same) found.push({ name: G.name[e], label: G.header.names[G.name[e]], rank: r, lon, lat, away });
    else if (away < same.away) Object.assign(same, { lon, lat, away });
  }
  return found
    .sort((a, b) => a.rank - b.rank || a.away - b.away)
    .slice(0, limit)
    .map(({ label, lon, lat, away }) => ({ label, lon, lat, away }));
}

const API = 'https://api.postcodes.io/postcodes';

/** askStreets(q) -> promise of [{ label, lon, lat, away }] */
export function createFinder({ askStreets }) {
  let places = null;
  let abort = null;
  const cache = new Map();

  async function landmarks(q) {
    places ??= fetch('data/places.json')
      .then((r) => (r.ok ? r.json() : { places: [] }))
      .then((j) => j.places || [])
      .catch(() => []);
    return (await places)
      .map((p) => ({ p, r: Math.min(...[p.name, p.short || '', p.tags || ''].map((n) => matchRank(n, q)).map((r) => (r < 0 ? 9 : r))) }))
      .filter((x) => x.r < 9)
      .sort((a, b) => a.r - b.r)
      .slice(0, 6)
      .map(({ p }) => ({ label: p.name, kind: 'Landmark', lon: p.lon, lat: p.lat, loose: ![p.name, p.short || ''].some((n) => matchRank(n, q) >= 0) }));
  }

  async function postcodes(q, signal) {
    const full = postcode(q);
    const url = full ? `${API}/${encodeURIComponent(full)}` : `${API}?q=${encodeURIComponent(q.trim())}&limit=5`;
    if (!cache.has(url)) {
      const res = await fetch(url, { signal });
      if (res.status === 404) return [];
      if (res.status === 429) throw new Error('The postcode service is busy. Try again in a minute.');
      if (!res.ok) throw new Error(`The postcode service answered ${res.status}.`);
      const { result } = await res.json();
      cache.set(url, (Array.isArray(result) ? result : [result]).filter((r) => r && Number.isFinite(r.longitude)));
    }
    return cache.get(url).map((r) => ({ label: r.postcode, kind: r.admin_ward || 'Postcode', lon: r.longitude, lat: r.latitude }));
  }

  return {
    /** Everything that matches, plus a message if a source failed. A newer call cancels the older one's request. */
    async search(q) {
      abort?.abort();
      const me = (abort = new AbortController());
      const point = coordinates(q);
      if (point) return { items: [{ label: `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}`, kind: 'Coordinates', ...point }] };
      if (q.trim().length < 2) return { items: [] };
      let message = '';
      const [codes, marks, streets] = await Promise.all([
        looksLikePostcode(q)
          ? postcodes(q, me.signal).catch((err) => {
              if (err.name !== 'AbortError') message = err instanceof TypeError ? 'Postcodes need an internet connection.' : err.message;
              return [];
            })
          : [],
        landmarks(q),
        postcode(q) ? [] : askStreets(q).catch(() => []),
      ]);
      if (me.signal.aborted) return null; // a newer search has taken over
      // a landmark that only mentions the words (in its tags) comes after the streets named so
      const [named, loose] = [marks.filter((m) => !m.loose), marks.filter((m) => m.loose)];
      return { items: [...codes, ...named, ...streets, ...loose].slice(0, 12), message };
    },
  };
}
