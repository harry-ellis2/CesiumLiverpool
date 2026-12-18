// Pure logic for the nearby feature: the Wikipedia and Wikimedia Commons
// requests, reading their answers, turning Commons' HTML credits into plain
// text, checking links before they are used, and deciding when the view has
// moved far enough to ask again. No Cesium and no DOM, so it can be tested.

const WIKI = 'https://en.wikipedia.org/w/api.php';
const COMMONS = 'https://commons.wikimedia.org/w/api.php';
export const MAX_RADIUS = 10000; // m, the most geosearch allows (gsradius 10-10000)
export const MIN_RADIUS = 250; // the smallest radius the slider offers (0 there means: fit the view)
const RADII = [250, 500, 1000, 2000, 4000, 7000, MAX_RADIUS];
export const MIN_RESULTS = 5;
export const MAX_RESULTS = 500; // the most geosearch (and coordinates) gives an anonymous client
export const DEFAULT_RESULTS = 12;
/** What the "Most results" slider offers: fine steps at first, coarser towards 500. */
export const RESULT_STEPS = [5, 8, 12, 16, 20, 25, 30, 40, 50, 75, 100, 150, 200, 300, 400, 500];
/** The slider position for a number of results (the nearest step). */
export const stepIndex = (n) => {
  const v = clampResults(n);
  let best = 0;
  RESULT_STEPS.forEach((s, i) => Math.abs(s - v) < Math.abs(RESULT_STEPS[best] - v) && (best = i));
  return best;
};
export const INFO_BATCH = 50; // Commons gives picture details for at most 50 files a request

const query = (base, params) => `${base}?${Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
// origin=* makes it an anonymous cross-origin request (no cookies, no login).
const common = { action: 'query', format: 'json', formatversion: 2, origin: '*' };

/** The search part of a geosearch: around a point ({ lat, lon, radius }) or in a box ({ box: { west, south, east, north } }). */
function where({ lat, lon, radius, box }, prefix) {
  if (box) return { [`${prefix}bbox`]: [box.north, box.west, box.south, box.east].map((v) => (+v).toFixed(5)).join('|') };
  return { [`${prefix}coord`]: `${lat.toFixed(5)}|${lon.toFixed(5)}`, [`${prefix}radius`]: Math.round(radius) };
}
const lim = (n) => Math.min(MAX_RESULTS, Math.max(1, Math.round(+n) || DEFAULT_RESULTS));

/** Articles with coordinates near a point or in a box, with their short descriptions. */
export function articlesUrl({ lat, lon, radius, box, limit = DEFAULT_RESULTS }) {
  const n = lim(limit);
  return query(WIKI, {
    ...common,
    generator: 'geosearch',
    ...where({ lat, lon, radius, box }, 'ggs'),
    ggslimit: n,
    prop: 'coordinates|description',
    colimit: n,
  });
}

/** The first few sentences of one article as plain text, and its lead picture (page image), fetched when it is opened. */
export const summaryUrl = (pageid, thumb = 480) =>
  query(WIKI, { ...common, prop: 'extracts|pageimages', exintro: 1, explaintext: 1, exsentences: 4, piprop: 'thumbnail|name', pithumbsize: thumb, pageids: pageid });
export const extractUrl = summaryUrl;

/** Photo spots (File: pages with a place) near a point or in a box: names and places only, which is cheap for 500. */
export function photosUrl({ lat, lon, radius, box, limit = DEFAULT_RESULTS }) {
  return query(COMMONS, { ...common, list: 'geosearch', gsnamespace: 6, ...where({ lat, lon, radius, box }, 'gs'), gslimit: lim(limit) });
}

/** Picture, credits and type for up to INFO_BATCH Commons files, by page id. */
export function photoInfoUrl(ids) {
  return query(COMMONS, {
    ...common,
    prop: 'imageinfo',
    pageids: ids.slice(0, INFO_BATCH).join('|'),
    iiprop: 'url|extmetadata|mime',
    iiurlwidth: 320,
    iiextmetadatafilter: 'Artist|LicenseShortName|LicenseUrl|ImageDescription|ObjectName|DateTimeOriginal',
    iiextmetadatalanguage: 'en',
  });
}

/** https URL on one of the Wikimedia hosts, or '' (protocol-relative '//x' counts as https). */
export function safeUrl(url, hosts = ['wikipedia.org', 'wikimedia.org']) {
  if (typeof url !== 'string' || !url) return '';
  const u = url.startsWith('//') ? `https:${url}` : url;
  let p;
  try {
    p = new URL(u);
  } catch {
    return '';
  }
  if (p.protocol !== 'https:') return '';
  const ok = hosts.some((h) => p.hostname === h || p.hostname.endsWith(`.${h}`));
  return ok ? p.href : '';
}

/** A licence link: any https or http address, never javascript: or data:. */
export function licenceUrl(url) {
  if (typeof url !== 'string') return '';
  try {
    const p = new URL(url.startsWith('//') ? `https:${url}` : url);
    return p.protocol === 'https:' || p.protocol === 'http:' ? p.href : '';
  } catch {
    return '';
  }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
/** Commons credits are HTML: strip the tags and decode entities, giving plain text (shown with textContent). */
export function htmlToText(html) {
  if (html == null) return '';
  return String(html)
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li)>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** Wikipedia geosearch answer -> [{ id, title, lat, lon, dist, description }] nearest first. */
export function parseArticles(json) {
  const out = [];
  for (const p of json?.query?.pages || []) {
    const c = p.coordinates?.[0];
    if (!c || !Number.isFinite(+c.lat) || !Number.isFinite(+c.lon) || p.ns !== 0) continue;
    out.push({ id: +p.pageid, title: String(p.title || ''), lat: +c.lat, lon: +c.lon, dist: Number.isFinite(+c.dist) ? +c.dist : null, description: p.description ? cut(String(p.description), 140) : '' });
  }
  return out.sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity));
}

/** The extract from an extracts answer, or ''. */
export const parseExtract = (json) => String(json?.query?.pages?.[0]?.extract || '').trim();

/**
 * A summary answer -> { text, image } where image is null or
 * { src, width, height, file, page }: the article's lead picture and the
 * Wikipedia file page that credits it (author and licence are there).
 */
export function parseSummary(json) {
  const p = json?.query?.pages?.[0];
  const t = p?.thumbnail;
  const src = safeUrl(t?.source);
  const file = typeof p?.pageimage === 'string' ? p.pageimage : '';
  const image = src ? { src, width: +t.width || 0, height: +t.height || 0, file: file.replace(/_/g, ' '), page: file ? articleUrl(`File:${file}`) : '' } : null;
  return { text: parseExtract(json), image };
}

const meta = (ii, k) => ii?.extmetadata?.[k]?.value;

const STILL = /\.(jpe?g|png|webp)$/i;
/** Commons list=geosearch answer -> still-image spots [{ id, title, lat, lon }] (no maps, PDFs or video). */
export function parseSpots(json) {
  const out = [];
  for (const g of json?.query?.geosearch || []) {
    if (!Number.isFinite(+g.lat) || !Number.isFinite(+g.lon) || !STILL.test(String(g.title || ''))) continue;
    out.push({ id: +g.pageid, title: String(g.title), lat: +g.lat, lon: +g.lon });
  }
  return out;
}

/**
 * Commons imageinfo answer -> photos with their credits, nearest first:
 * [{ id, title, name, lat, lon, dist, thumb, width, height, page, author, licence, licenceUrl, date, description }].
 * Photos with no author or no licence are left out: they can't be credited.
 * Only still images (JPEG, PNG, WebP; no SVG maps, PDFs or video).
 * The place comes from the answer's coordinates or else from `spots` (a Map
 * of page id -> { lat, lon } from parseSpots).
 */
export function parsePhotos(json, spots) {
  const out = [];
  for (const p of json?.query?.pages || []) {
    const c = p.coordinates?.[0] || spots?.get(+p.pageid);
    const ii = p.imageinfo?.[0];
    if (!c || !ii || !/^image\/(jpeg|png|webp)$/.test(ii.mime || '')) continue;
    const thumb = safeUrl(ii.thumburl);
    const page = safeUrl(ii.descriptionurl, ['commons.wikimedia.org']);
    const author = cut(htmlToText(meta(ii, 'Artist')), 120);
    const licence = htmlToText(meta(ii, 'LicenseShortName'));
    if (!thumb || !page || !author || !licence) continue;
    const name = String(p.title || '').replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, '');
    out.push({
      id: +p.pageid,
      title: String(p.title || ''),
      name: cut(htmlToText(meta(ii, 'ObjectName')) || name, 100),
      lat: +c.lat,
      lon: +c.lon,
      dist: Number.isFinite(+c.dist) ? +c.dist : null,
      thumb,
      width: +ii.thumbwidth || 0,
      height: +ii.thumbheight || 0,
      page,
      author,
      licence,
      licenceUrl: licenceUrl(htmlToText(meta(ii, 'LicenseUrl'))),
      date: htmlToText(meta(ii, 'DateTimeOriginal')).slice(0, 10).replace(/^(\d{4}):(\d\d):(\d\d)$/, '$1-$2-$3'),
      description: cut(htmlToText(meta(ii, 'ImageDescription')), 300),
    });
  }
  return out.sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity));
}

/** Link to a Wikipedia article by title. */
export const articleUrl = (title) => `https://en.wikipedia.org/wiki/${encodeURIComponent(String(title).replace(/ /g, '_')).replace(/%2F/g, '/').replace(/%3A/g, ':')}`;

/** Great-circle distance in metres. */
export function distance(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** The search radius for a view: half the box's diagonal, rounded up to a step, 250 m to 10 km. */
export function radiusFor(box) {
  const half = distance(box.south, box.west, box.north, box.east) / 2;
  return RADII.find((r) => r >= half) ?? MAX_RADIUS;
}

/** The radius to search: the setting in metres (10 m to 10 km), or 0 for one that fits the view. */
export function radiusFrom(setting, box) {
  const v = +setting;
  return v > 0 ? Math.min(MAX_RADIUS, Math.max(10, Math.round(v))) : radiusFor(box);
}

/** How many results to show, 5 to 500 (12 if the setting is not a number). */
export const clampResults = (n) => (Number.isFinite(+n) && +n > 0 ? Math.min(MAX_RESULTS, Math.max(MIN_RESULTS, Math.round(+n))) : DEFAULT_RESULTS);

/** How many photos to ask Commons for: a few spare, as photos that can't be credited are dropped. */
export const photoAsk = (limit) => Math.min(MAX_RESULTS, Math.ceil(clampResults(limit) * 1.5));

/**
 * A cached search answers a request for `limit` results if it asked for at
 * least that many, or if it got fewer than it asked for (there are no more).
 * entry: { asked, got, items }
 */
export const covers = (entry, limit) => !!entry && (entry.asked >= limit || entry.got < entry.asked);

/**
 * Where and how far to search, snapped to a grid so small camera moves give
 * the same search (and hit the cache). The grid is `step` metres wide (at most
 * an eighth of the radius): keep it small next to the view, or the search
 * drifts off the middle of the screen (a 10 km search used to snap to 1.25 km).
 * radius: metres, clamped to what geosearch allows (10 m to 10 km).
 * -> { key, lat, lon, radius }
 */
export function searchFor(lat, lon, radius, step) {
  const r = Math.min(MAX_RADIUS, Math.max(10, Math.round(+radius || MAX_RADIUS)));
  const g = Math.max(1, Math.min(r / 8, +step || r / 8));
  // the longitude grid is fixed per whole degree of latitude, so keys stay stable
  const dLat = g / 110574, dLon = g / (111320 * Math.cos((Math.round(lat) * Math.PI) / 180));
  const sLat = Math.round(lat / dLat) * dLat, sLon = Math.round(lon / dLon) * dLon;
  return { key: `${r}:${Math.round(g)}:${Math.round(lat / dLat)}:${Math.round(lon / dLon)}`, lat: +sLat.toFixed(5), lon: +sLon.toFixed(5), radius: r };
}

/** '120 m', '1.4 km' */
export const fmtDistance = (m) => (!Number.isFinite(m) ? '' : m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`);
