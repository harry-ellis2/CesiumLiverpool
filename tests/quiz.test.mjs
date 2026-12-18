// Landmark hunt: distances, points, the hint circle, the start view, the place pool and the best score
// (js/features/quiz/game.js), and finding a picture (js/features/quiz/picture.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  distance, sayDistance, guessPoints, hintCircle, areaBox, buildPool, pickRounds, seeded, readBest, saveBest, forgetOldBest, BEST_KEY, OLD_BEST_KEY, EXCLUDE, ROUNDS, safeLink,
} from '../js/features/quiz/game.js';
import {
  findPicture, linkedTitles, titleScore, wikiTitle, wikiUrl, pickArticle, pickPhoto, readFile, htmlToText, articlesUrl, searchUrl, nearUrl, filesUrl, fileUrl,
} from '../js/features/quiz/picture.js';

const json = (f) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
const places = json('data/places.json');
const tours = json('data/tours.json');

test('distance: one degree of latitude is 111.2 km; one of longitude at 60° is half that', () => {
  assert.ok(Math.abs(distance({ lon: 0, lat: 0 }, { lon: 0, lat: 1 }) - 111195) < 1);
  assert.ok(Math.abs(distance({ lon: 0, lat: 60 }, { lon: 1, lat: 60 }) - 55597) < 30);
  assert.equal(distance({ lon: -2.99, lat: 53.4 }, { lon: -2.99, lat: 53.4 }), 0);
});

test('sayDistance rounds sensibly', () => {
  assert.deepEqual([34, 999, 1234, 9940, 15400].map(sayDistance), ['30 m', '1000 m', '1.2 km', '9.9 km', '15 km']);
});

test('guess points: 1000 within 50 m, e^-1 of that 700 m further, none beyond 5 km; the hint halves', () => {
  assert.equal(guessPoints(0), 1000);
  assert.equal(guessPoints(50), 1000);
  assert.equal(guessPoints(750), Math.round(1000 / Math.E)); // 368
  assert.equal(guessPoints(2050), Math.round(1000 * Math.exp(-2000 / 700))); // 57
  assert.equal(guessPoints(5000), 0);
  assert.equal(guessPoints(NaN), 0);
  assert.equal(guessPoints(-1), 0);
  assert.equal(guessPoints(20, 1), 500);
  assert.equal(guessPoints(750, 1), Math.round(500 / Math.E));
  for (let d = 0; d < 5000; d += 37) assert.ok(guessPoints(d) >= guessPoints(d + 37), 'never more points for a worse guess');
});

test('hint circle: always has the place in it, not centred on it, the same for the same seed', () => {
  const item = { lon: -2.99, lat: 53.4 };
  const rand = seeded(3);
  let off = 0;
  for (let i = 0; i < 500; i++) {
    const c = hintCircle(item, rand, 800);
    assert.equal(c.radius, 800);
    const d = distance(c, item);
    assert.ok(d <= 0.6 * 800 + 0.5, `${d} m from the centre`);
    off += d;
  }
  assert.ok(off / 500 > 200, 'on average well off the place');
  assert.deepEqual(hintCircle(item, seeded(9)), hintCircle(item, seeded(9)));
});

test('areaBox: the boxes of the areas that are on, joined and padded; null when there are none', () => {
  const b = areaBox([{ west: -3, south: 53.38, east: -2.95, north: 53.42 }, { west: -2.96, south: 53.36, east: -2.9, north: 53.4 }, null, { west: NaN }], 0);
  assert.deepEqual(b, { west: -3, south: 53.36, east: -2.9, north: 53.42 });
  const p = areaBox([{ west: 0, south: 0, east: 1, north: 2 }], 0.1);
  assert.ok(Math.abs(p.west + 0.1) < 1e-12 && Math.abs(p.east - 1.1) < 1e-12 && Math.abs(p.south + 0.2) < 1e-12 && Math.abs(p.north - 2.2) < 1e-12);
  assert.equal(areaBox([]), null);
});

test('the pool: both files merged by name, St Luke\'s included, every place with a view and a fact', () => {
  const pool = buildPool(places, tours);
  const stops = tours.tours.flatMap((t) => t.stops);
  assert.ok(pool.length >= 60 && pool.length < stops.length + places.places.length);
  assert.ok(!pool.some((p) => EXCLUDE.has(p.id)));
  assert.ok(pool.some((p) => /st luke/i.test(p.name)));
  const ids = new Set(pool.map((p) => p.id));
  assert.equal(ids.size, pool.length);
  const liver = pool.filter((p) => /liver building/i.test(p.name));
  assert.equal(liver.length, 1, 'the Liver Building once, not twice');
  assert.equal(liver[0].from, 'tours');
  assert.equal(liver[0].facts.length, 2, 'facts from both files');
  assert.equal(pool.filter((p) => p.name === 'Royal Albert Dock').length, 1, 'two tours stop there');
  for (const p of pool) {
    assert.ok(Number.isFinite(p.lon) && Number.isFinite(p.lat), p.name);
    assert.ok(p.facts.length && p.facts.every((f) => typeof f === 'string' && f.length > 20), p.name);
    assert.ok(Number.isFinite(p.view.range) || Number.isFinite(p.view.height), p.name);
  }
});

test('every fact in the pool is word for word from the data files', () => {
  const texts = new Set([...tours.tours.flatMap((t) => t.stops.map((s) => s.text.join(' '))), ...places.places.map((p) => p.info)]);
  for (const p of buildPool(places, tours)) for (const f of p.facts) assert.ok(texts.has(f), f);
});

test('pickRounds: n different places, the same for the same seed', () => {
  const pool = buildPool(places, tours);
  const a = pickRounds(pool, 5, seeded(7));
  assert.equal(new Set(a.map((p) => p.id)).size, 5);
  assert.deepEqual(a.map((p) => p.id), pickRounds(pool, 5, seeded(7)).map((p) => p.id));
  assert.notDeepEqual(a.map((p) => p.id), pickRounds(pool, 5, seeded(8)).map((p) => p.id));
  assert.equal(pickRounds(pool.slice(0, 3), 5).length, 3);
  assert.equal(pickRounds(pool, ROUNDS).length, ROUNDS);
});

test('the best score is one number, kept only when beaten, and survives bad storage; the old two-game key is removed', () => {
  const store = new Map([[OLD_BEST_KEY, JSON.stringify({ where: 2400, hunt: 900 })]]);
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  forgetOldBest(storage);
  assert.ok(!store.has(OLD_BEST_KEY));
  assert.equal(readBest(storage), 0);
  assert.deepEqual(saveBest(storage, 2400), { best: 2400, isNew: true });
  assert.deepEqual(saveBest(storage, 1800), { best: 2400, isNew: false });
  assert.equal(store.get(BEST_KEY), '2400');
  assert.equal(readBest(storage), 2400);
  store.set(BEST_KEY, 'oops');
  assert.equal(readBest(storage), 0);
  const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('full'); }, removeItem: () => { throw new Error('denied'); } };
  assert.deepEqual(saveBest(broken, 10), { best: 10, isNew: true });
  assert.doesNotThrow(() => forgetOldBest(broken));
  assert.equal(readBest(null), 0);
  assert.doesNotThrow(() => forgetOldBest(null));
});

test('source links: only http(s) survive, from safeLink and from buildPool', () => {
  assert.equal(safeLink('https://en.wikipedia.org/wiki/Liver_Building'), 'https://en.wikipedia.org/wiki/Liver_Building');
  assert.equal(safeLink(' http://example.org/a '), 'http://example.org/a');
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:x', '/relative/path', 'not a url', '', null, 42]) {
    assert.equal(safeLink(bad), null, String(bad));
  }
  const pool = buildPool({ places: [] }, {
    tours: [{ id: 't', tiles: ['ne'], stops: [{ title: 'Somewhere', target: { lon: -2.99, lat: 53.4, height: 10 }, view: { heading: 0, pitch: -30, range: 300 }, text: ['A fact.'], sources: ['https://example.org/ok', 'javascript:alert(1)'] }] }],
  });
  assert.deepEqual(pool[0].sources, ['https://example.org/ok']);
});

// ---- pictures ----
const pierHead = {
  id: 'pier-head', name: 'Pier Head', names: ['Pier Head'], lon: -2.9957, lat: 53.4051,
  sources: ['https://en.wikipedia.org/wiki/Mersey_Ferry', 'https://en.wikipedia.org/wiki/Canning_Dock', 'https://en.wikipedia.org/wiki/Pier_Head', 'javascript:alert(1)'],
};
const info = (o = {}) => ({
  mime: 'image/jpeg', thumburl: 'https://upload.wikimedia.org/a/640px-x.jpg', thumbwidth: 640, thumbheight: 400, descriptionurl: 'https://commons.wikimedia.org/wiki/File:X.jpg',
  extmetadata: { Artist: { value: '<a href="//commons.wikimedia.org/wiki/User:Someone">Some&nbsp;One</a>' }, LicenseShortName: { value: 'CC BY-SA 4.0' }, LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0' } },
  ...o,
});

test('pictures: wiki links and titles, matched to the place by name', () => {
  assert.equal(wikiTitle('https://en.wikipedia.org/wiki/St_George%27s_Hall,_Liverpool'), "St George's Hall, Liverpool");
  assert.equal(wikiTitle('https://example.org/wiki/Pier_Head'), null);
  assert.equal(wikiTitle('http://en.wikipedia.org/wiki/Pier_Head'), null, 'https only');
  assert.deepEqual(linkedTitles(pierHead), ['Pier Head']);
  assert.ok(titleScore("St George's Hall, Liverpool", ["St George's Hall"]) === 1);
  assert.ok(titleScore('Mersey Ferry', ['Pier Head']) === 0);
  assert.ok(titleScore('Royal Albert Dock, Liverpool', ['Royal Albert Dock']) === 1);
  assert.equal(wikiUrl('//upload.wikimedia.org/x.jpg'), 'https://upload.wikimedia.org/x.jpg');
  assert.equal(wikiUrl('https://evil.example/x.jpg'), '');
  assert.equal(wikiUrl('javascript:alert(1)'), '');
  assert.equal(htmlToText('<b>A</b> &amp; B<script>x()</script>'), 'A & B');
  for (const u of [articlesUrl(['Pier Head']), searchUrl('Pier Head'), fileUrl('X.jpg'), nearUrl(pierHead), filesUrl('Pier Head')]) {
    assert.match(u, /^https:\/\/(en\.wikipedia|commons\.wikimedia)\.org\/w\/api\.php\?action=query&format=json&formatversion=2&origin=\*/);
  }
  assert.match(searchUrl('Pier Head'), /gsrsearch=Pier%20Head%20Liverpool/);
  assert.match(searchUrl('Liverpool Cathedral'), /gsrsearch=Liverpool%20Cathedral&/);
});

test('pictures: reading the answers (no SVGs, nothing uncredited, nothing far away)', () => {
  const art = { query: { pages: [
    { title: 'B', index: 2, ns: 0, pageimage: 'B.jpg', thumbnail: { source: 'https://upload.wikimedia.org/b.jpg', width: 640, height: 480 } },
    { title: 'A', index: 1, ns: 0, pageimage: 'Map.svg', thumbnail: { source: 'https://upload.wikimedia.org/a.png', width: 640, height: 480 } },
    { title: 'C', index: 3, ns: 0, pageimage: 'C.jpg', thumbnail: { source: 'https://evil.example/c.jpg' } },
  ] } };
  assert.equal(pickArticle(art).title, 'B');
  assert.equal(pickArticle(art, (p) => p.title !== 'B'), null);
  assert.equal(readFile(info({ extmetadata: {} })), null, 'no licence: not used');
  assert.equal(readFile(info({ mime: 'image/svg+xml' })), null);
  assert.equal(readFile(info()).author, 'Some One');
  const near = { query: { pages: [
    { title: 'File:Far.jpg', coordinates: [{ lat: 53.45, lon: -2.99 }], imageinfo: [info()] },
    { title: 'File:Something nearby.jpg', coordinates: [{ lat: 53.4052, lon: -2.9957 }], imageinfo: [info()] },
    { title: 'File:Pier Head at dusk.jpg', coordinates: [{ lat: 53.4058, lon: -2.9957 }], imageinfo: [info()] },
    { title: 'File:Unplaced.jpg', imageinfo: [info()] },
  ] } };
  assert.equal(pickPhoto(near, pierHead, 1000).file, 'Pier Head at dusk.jpg', 'named first');
  assert.equal(pickPhoto({ query: { pages: near.query.pages.slice(0, 2) } }, pierHead, 1000).file, 'Something nearby.jpg', 'else the nearest');
  assert.equal(pickPhoto({ query: { pages: [near.query.pages[0], near.query.pages[3]] } }, pierHead, 1000), null, 'too far, or no position and not named');
});

test('findPicture: Wikipedia by link, else search near the place, else Commons, else nothing', async () => {
  const thumb = (title, file) => ({ title, ns: 0, index: 1, pageimage: file, thumbnail: { source: `https://upload.wikimedia.org/${file}`, width: 640, height: 400 } });
  const fileAnswer = { query: { pages: [{ imageinfo: [info()] }] } };
  const asked = [];
  const fake = (answers) => async (url) => {
    asked.push(url);
    for (const [re, a] of answers) if (re.test(url)) return typeof a === 'function' ? a() : a;
    throw new Error(`unexpected ${url}`);
  };
  // 1. by the place's own article
  let pic = await findPicture(pierHead, fake([[/titles=Pier%20Head/, { query: { pages: [thumb('Pier Head', 'PH.jpg')] } }], [/titles=File%3APH\.jpg/, fileAnswer]]));
  assert.equal(pic.from, 'wikipedia');
  assert.deepEqual(pic.article, { title: 'Pier Head', url: 'https://en.wikipedia.org/wiki/Pier_Head' });
  assert.equal(pic.src, 'https://upload.wikimedia.org/PH.jpg');
  assert.equal(pic.licence, 'CC BY-SA 4.0');
  // 2. no link: a title search, but an article 3 km away is not this place
  const lone = { ...pierHead, sources: [] };
  asked.length = 0;
  pic = await findPicture(lone, fake([
    [/generator=search&gsrsearch=Pier%20Head%20Liverpool&gsrlimit/, { query: { pages: [{ ...thumb('Elsewhere', 'E.jpg'), coordinates: [{ lat: 53.43, lon: -2.99 }] }, { ...thumb('Pier Head', 'PH2.jpg'), index: 2, coordinates: [{ lat: 53.405, lon: -2.996 }] }] } }],
    [/titles=File%3APH2\.jpg/, fileAnswer],
  ]));
  assert.equal(pic.article.title, 'Pier Head');
  // ... and an article next door with another name (the park it stands in) is not it either
  pic = await findPicture(lone, fake([
    [/en\.wikipedia\.org.*generator=search/, { query: { pages: [{ ...thumb('Canning Dock', 'CD.jpg'), coordinates: [{ lat: 53.4052, lon: -2.9957 }] }] } }],
    [/generator=geosearch|generator=search&gsrsearch=Pier%20Head%20Liverpool%20filetype/, { query: { pages: [] } }],
  ]));
  assert.equal(pic, null);
  // 3. Wikipedia has nothing usable: Commons photos near the place
  pic = await findPicture(lone, fake([
    [/en\.wikipedia\.org.*generator=search/, { query: { pages: [] } }],
    [/generator=geosearch/, { query: { pages: [{ title: 'File:Near.jpg', coordinates: [{ lat: 53.4052, lon: -2.9957 }], imageinfo: [info()] }] } }],
  ]));
  assert.equal(pic.from, 'commons');
  assert.equal(pic.file, 'Near.jpg');
  // 4. everything fails or is empty: null, never a throw
  pic = await findPicture(pierHead, async () => {
    throw new Error('offline');
  });
  assert.equal(pic, null);
  pic = await findPicture(lone, async () => ({ query: { pages: [] } }));
  assert.equal(pic, null);
});
