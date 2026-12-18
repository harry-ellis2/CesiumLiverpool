// A picture of a landmark for the hunt, with its credit (tests/quiz.test.mjs).
//
//   1. Wikipedia: the lead picture (page image) of the place's own article,
//      matched by the Wikipedia links in its sources; else a title search,
//      kept only if its title names the place and it is within 1.5 km of it.
//   2. Wikimedia Commons: photos taken within 200 m of the place (one whose
//      title has the place's name first, else the nearest); else a file
//      search by name, kept only if the photo is near the place.
//   3. Nothing: the round goes on without a picture.
//
// Anonymous requests (origin=*, no cookies, no referrer). Only https links on
// the Wikimedia hosts are used for pictures and their pages; licence links
// may be any http(s) address. Credits are turned from HTML into plain text.

const WIKI = 'https://en.wikipedia.org/w/api.php';
const COMMONS = 'https://commons.wikimedia.org/w/api.php';
export const THUMB = 640; // px wide
const NEAR_ARTICLE = 1500; // m: a searched article this close to the place is about it
const NEAR_PHOTO = 200; // m: photos taken this close to the place
const NEAR_FOUND = 600; // m: a photo found by name must be this close (if it has a position)
const PHOTO = /\.(jpe?g|png|webp)$/i; // no SVG maps or coats of arms, no PDFs or video

const query = (base, params) => `${base}?${Object.entries({ action: 'query', format: 'json', formatversion: 2, origin: '*', ...params }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
const credits = { iiprop: 'url|extmetadata|mime', iiurlwidth: THUMB, iiextmetadatafilter: 'Artist|LicenseShortName|LicenseUrl|Credit', iiextmetadatalanguage: 'en' };

/** https URL on a Wikimedia host (wikipedia.org, wikimedia.org), or '' ('//x' counts as https). */
export function wikiUrl(url, hosts = ['wikipedia.org', 'wikimedia.org']) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const p = new URL(url.startsWith('//') ? `https:${url}` : url);
    return p.protocol === 'https:' && hosts.some((h) => p.hostname === h || p.hostname.endsWith(`.${h}`)) ? p.href : '';
  } catch {
    return '';
  }
}
/** Any http(s) link (for licences), or ''. */
function anyLink(url) {
  try {
    const p = new URL(String(url).startsWith('//') ? `https:${url}` : String(url));
    return p.protocol === 'https:' || p.protocol === 'http:' ? p.href : '';
  } catch {
    return '';
  }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Commons credits are HTML: plain text (shown with textContent, never as HTML). */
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

/** Link to an English Wikipedia page by title. */
export const articleUrl = (title) => `https://en.wikipedia.org/wiki/${encodeURIComponent(String(title).replace(/ /g, '_')).replace(/%2F/g, '/').replace(/%3A/g, ':')}`;

// Words that say nothing about which place it is.
const PLAIN = new Set(['the', 'of', 'and', 'a', 'in', 'on', 'at', 'st', 'liverpool', 'merseyside', 'england', 'uk', 'building', 'street', 'road', 'church']);
const words = (s) => new Set(String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !PLAIN.has(w)));

/** How well a title fits a place's names, 0-1: the best share of words the two have in common (both ways). */
export function titleScore(title, names) {
  const t = words(title);
  let best = 0;
  for (const n of names || []) {
    const w = words(n);
    if (!w.size || !t.size) continue;
    const common = [...w].filter((x) => t.has(x)).length;
    best = Math.max(best, Math.min(common / w.size, common / t.size));
  }
  return best;
}

/** The article title of an en.wikipedia.org/wiki/... link, or null. */
export function wikiTitle(url) {
  const u = wikiUrl(url, ['en.wikipedia.org']);
  const m = u && /^https:\/\/en\.wikipedia\.org\/wiki\/([^?#]+)/.exec(u);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]).replace(/_/g, ' ');
  } catch {
    return null;
  }
}

/** Wikipedia articles among a place's sources that are about the place itself, best first. */
export function linkedTitles(item) {
  return (item.sources || [])
    .map(wikiTitle)
    .filter(Boolean)
    .map((t) => ({ t, s: titleScore(t, item.names || [item.name]) }))
    .filter((x) => x.s >= 0.5)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.t);
}

const dist = (a, b) => {
  const r = Math.PI / 180;
  const s = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(s)));
};
const searchText = (name) => (/liverpool|birkenhead|wallasey|bootle/i.test(name) ? name : `${name} Liverpool`);

// ---- requests ----
const pageProps = { prop: 'pageimages|coordinates', piprop: 'thumbnail|name', pithumbsize: THUMB, redirects: 1 };
/** Lead pictures (and positions) of some articles by title. */
export const articlesUrl = (titles) => query(WIKI, { ...pageProps, titles: titles.join('|') });
/** Lead pictures (and positions) of the first articles a title search finds. */
export const searchUrl = (name) => query(WIKI, { ...pageProps, generator: 'search', gsrsearch: searchText(name), gsrlimit: 5, gsrnamespace: 0 });
/** Author and licence of one file (Commons files are served through Wikipedia too). */
export const fileUrl = (file) => query(WIKI, { ...credits, prop: 'imageinfo', titles: `File:${file}` });
/** Photos taken near a point, with their credits. */
export const nearUrl = ({ lon, lat }, radius = NEAR_PHOTO) =>
  query(COMMONS, { ...credits, generator: 'geosearch', ggsnamespace: 6, ggscoord: `${lat.toFixed(5)}|${lon.toFixed(5)}`, ggsradius: radius, ggslimit: 30, prop: 'imageinfo|coordinates', codistancefrompoint: `${lat.toFixed(5)}|${lon.toFixed(5)}` });
/** Photos found by name, with their credits. */
export const filesUrl = (name) => query(COMMONS, { ...credits, generator: 'search', gsrsearch: `${searchText(name)} filetype:bitmap`, gsrnamespace: 6, gsrlimit: 10, prop: 'imageinfo|coordinates' });

// ---- reading the answers ----
/**
 * An articles or search answer -> the article whose picture to use, or null:
 * { title, file, src, width, height }. In the order given (titles: as asked;
 * search: by rank), the first with a photo (not an SVG) that passes `ok(page)`.
 */
export function pickArticle(json, ok = () => true) {
  const pages = [...(json?.query?.pages || [])].filter((p) => p && !p.missing && (p.ns ?? 0) === 0);
  const order = new Map((json?.query?.redirects || []).map((r, i) => [r.to, i]));
  pages.sort((a, b) => (a.index ?? order.get(a.title) ?? 0) - (b.index ?? order.get(b.title) ?? 0));
  for (const p of pages) {
    const src = wikiUrl(p.thumbnail?.source);
    const file = typeof p.pageimage === 'string' ? p.pageimage : '';
    if (!src || !file || !PHOTO.test(file) || !ok(p)) continue;
    return { title: String(p.title), file, src, width: +p.thumbnail.width || 0, height: +p.thumbnail.height || 0 };
  }
  return null;
}

const meta = (ii, k) => htmlToText(ii?.extmetadata?.[k]?.value);
/** One imageinfo -> { src, width, height, page, author, licence, licenceUrl } or null (no picture, or no way to credit it). */
export function readFile(ii) {
  if (!ii || (ii.mime && !/^image\/(jpeg|png|webp)$/.test(ii.mime))) return null;
  const src = wikiUrl(ii.thumburl || ii.url);
  const page = wikiUrl(ii.descriptionurl);
  const licence = meta(ii, 'LicenseShortName');
  const author = cut(meta(ii, 'Artist') || meta(ii, 'Credit'), 100);
  if (!src || !page || !licence) return null;
  return { src, width: +ii.thumbwidth || +ii.width || 0, height: +ii.thumbheight || +ii.height || 0, page, author, licence, licenceUrl: anyLink(meta(ii, 'LicenseUrl')) };
}

/** A file answer (fileUrl) -> readFile of its one file, or null. */
export const parseFile = (json) => readFile(json?.query?.pages?.[0]?.imageinfo?.[0]);

/**
 * A Commons answer -> the photo to use, or null. Photos whose title has the
 * place's name come first, then the nearest (or by search rank); a photo
 * with a position further than `maxDist` from the place is left out, and so
 * is one with no position whose title doesn't name the place.
 */
export function pickPhoto(json, item, maxDist = Infinity) {
  const out = [];
  for (const p of json?.query?.pages || []) {
    const f = readFile(p.imageinfo?.[0]);
    if (!f || !PHOTO.test(String(p.title || ''))) continue;
    const c = p.coordinates?.[0];
    const d = c && Number.isFinite(+c.lat) && Number.isFinite(+c.lon) ? dist(item, { lat: +c.lat, lon: +c.lon }) : null;
    if (d != null && d > maxDist) continue;
    const name = String(p.title).replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, '');
    const named = titleScore(name, item.names || [item.name]) >= 0.5;
    if (d == null && !named) continue; // no position and not named: could be anywhere
    out.push({ ...f, file: String(p.title).replace(/^File:/, ''), name, named, d, rank: p.index ?? 0 });
  }
  out.sort((a, b) => b.named - a.named || (a.d ?? Infinity) - (b.d ?? Infinity) || a.rank - b.rank);
  return out[0] || null;
}

/**
 * Find a picture for a place. get(url) -> parsed JSON (throws on failure).
 * -> null, or { src, width, height, page, author, licence, licenceUrl,
 *    from: 'wikipedia' | 'commons', article?: { title, url } }
 */
export async function findPicture(item, get) {
  const names = item.names || [item.name];
  const soft = (p) => p.catch(() => null);
  const fromArticle = async (a) => {
    if (!a) return null;
    const f = await soft(get(fileUrl(a.file)).then(parseFile));
    // The thumbnail the article uses, credited from the file's page.
    if (f) return { ...f, src: a.src, width: a.width, height: a.height, from: 'wikipedia', article: { title: a.title, url: articleUrl(a.title) } };
    return null;
  };

  const linked = linkedTitles(item).slice(0, 5);
  if (linked.length) {
    const hit = await fromArticle(await soft(get(articlesUrl(linked)).then((j) => pickArticle(j))));
    if (hit) return hit;
  }
  // A searched article is about the place if its title names it and it isn't somewhere else
  // (the park a building stands in, say, is near but not it: Commons does better then).
  const near = (p) => {
    if (titleScore(p.title, names) < 0.5) return false;
    const c = p.coordinates?.[0];
    return !(c && Number.isFinite(+c.lat)) || dist(item, { lat: +c.lat, lon: +c.lon }) <= NEAR_ARTICLE;
  };
  const found = await fromArticle(await soft(get(searchUrl(item.name)).then((j) => pickArticle(j, near))));
  if (found) return found;

  for (const [url, max] of [[nearUrl(item), Infinity], [filesUrl(item.name), NEAR_FOUND]]) {
    const p = await soft(get(url).then((j) => pickPhoto(j, item, max)));
    if (p) return { src: p.src, width: p.width, height: p.height, page: p.page, author: p.author, licence: p.licence, licenceUrl: p.licenceUrl, from: 'commons', file: p.file };
  }
  return null;
}
