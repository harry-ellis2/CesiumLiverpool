import test from 'node:test';
import assert from 'node:assert/strict';
import {
  articlesUrl, photosUrl, photoInfoUrl, extractUrl, summaryUrl, safeUrl, licenceUrl, htmlToText, parseArticles, parseExtract, parseSummary, parsePhotos, parseSpots, articleUrl, distance,
  radiusFor, radiusFrom, searchFor, fmtDistance, clampResults, photoAsk, covers, stepIndex, DEFAULT_RESULTS, MAX_RADIUS, MAX_RESULTS, RESULT_STEPS,
} from '../js/features/nearby/model.js';
import { visibleRect, groundHit, screenCells, boxOf, snapBox, snapStep, boxArea, toLocal, toLonLat, inPolygon, roundRobin, declutter } from '../js/features/nearby/geo.js';

test('request URLs are anonymous cross-origin queries with the right parameters', () => {
  const a = new URL(articlesUrl({ lat: 53.4058, lon: -2.9958, radius: 1000.4 }));
  assert.equal(a.origin, 'https://en.wikipedia.org');
  assert.equal(a.searchParams.get('origin'), '*');
  assert.equal(a.searchParams.get('generator'), 'geosearch');
  assert.equal(a.searchParams.get('ggscoord'), '53.40580|-2.99580');
  assert.equal(a.searchParams.get('ggsradius'), '1000');
  const p = new URL(photosUrl({ lat: 53.4, lon: -3, radius: 500 }));
  assert.equal(p.origin, 'https://commons.wikimedia.org');
  assert.equal(p.searchParams.get('list'), 'geosearch');
  assert.equal(p.searchParams.get('gsnamespace'), '6');
  assert.equal(p.searchParams.get('gscoord'), '53.40000|-3.00000');
  const i = new URL(photoInfoUrl(Array.from({ length: 80 }, (_, n) => n + 1)));
  assert.equal(i.searchParams.get('pageids').split('|').length, 50); // Commons' limit for picture details
  assert.match(i.searchParams.get('iiextmetadatafilter'), /Artist/);
  assert.match(i.searchParams.get('iiextmetadatafilter'), /LicenseShortName/);
  assert.equal(i.searchParams.get('origin'), '*');
  assert.equal(new URL(extractUrl(730993)).searchParams.get('pageids'), '730993');
  // default and explicit result limits
  assert.equal(a.searchParams.get('ggslimit'), String(DEFAULT_RESULTS));
  assert.equal(p.searchParams.get('gslimit'), String(DEFAULT_RESULTS));
  assert.equal(new URL(articlesUrl({ lat: 53.4, lon: -3, radius: 500, limit: 30 })).searchParams.get('ggslimit'), '30');
  // up to 500, coordinates for every one of them
  const big = new URL(articlesUrl({ lat: 53.4, lon: -3, radius: 500, limit: 900 }));
  assert.equal(big.searchParams.get('ggslimit'), '500');
  assert.equal(big.searchParams.get('colimit'), '500');
  // a box (top|left|bottom|right) instead of a circle
  const box = new URL(articlesUrl({ box: { west: -2.99, south: 53.4, east: -2.975, north: 53.41 }, limit: 40 }));
  assert.equal(box.searchParams.get('ggsbbox'), '53.41000|-2.99000|53.40000|-2.97500');
  assert.equal(box.searchParams.get('ggscoord'), null);
  assert.equal(new URL(photosUrl({ box: { west: -3, south: 53.4, east: -2.9, north: 53.5 } })).searchParams.get('gsbbox'), '53.50000|-3.00000|53.40000|-2.90000');
  // the summary asks for the lead picture as well, with its file name for the credit
  const s = new URL(summaryUrl(730993));
  assert.equal(s.searchParams.get('prop'), 'extracts|pageimages');
  assert.equal(s.searchParams.get('piprop'), 'thumbnail|name');
  assert.equal(s.searchParams.get('origin'), '*');
  // nothing about the user or the app in any of them
  for (const u of [a, p, i, box]) for (const k of u.searchParams.keys()) assert.ok(!/user|agent|referr|email/i.test(k));
});

test('safeUrl allows only https Wikimedia hosts', () => {
  assert.equal(safeUrl('https://upload.wikimedia.org/a.jpg'), 'https://upload.wikimedia.org/a.jpg');
  assert.equal(safeUrl('//thumb.wikimedia.org/a.jpg'), 'https://thumb.wikimedia.org/a.jpg');
  assert.equal(safeUrl('http://upload.wikimedia.org/a.jpg'), '');
  assert.equal(safeUrl('https://evilwikimedia.org/a.jpg'), '');
  assert.equal(safeUrl('https://upload.wikimedia.org.evil.com/a.jpg'), '');
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('https://commons.wikimedia.org/wiki/File:X.jpg', ['commons.wikimedia.org']), 'https://commons.wikimedia.org/wiki/File:X.jpg');
  assert.equal(safeUrl('https://en.wikipedia.org/x', ['commons.wikimedia.org']), '');
  assert.equal(licenceUrl('https://creativecommons.org/licenses/by/2.0'), 'https://creativecommons.org/licenses/by/2.0');
  assert.equal(licenceUrl('javascript:alert(1)'), '');
  assert.equal(licenceUrl('data:text/html,x'), '');
});

test('htmlToText turns Commons credits into plain text', () => {
  assert.equal(
    htmlToText('<a rel="nofollow" class="external text" href="https://www.flickr.com/people/x">Tony Hisgett</a> from Birmingham, UK'),
    'Tony Hisgett from Birmingham, UK',
  );
  assert.equal(htmlToText('Smith &amp; Sons &#169; &#x2014; caf&eacute;'), 'Smith & Sons © — caf&eacute;');
  assert.equal(htmlToText('<script>alert(1)</script>Safe'), 'Safe');
  assert.equal(htmlToText('&lt;img src=x onerror=alert(1)&gt;'), '<img src=x onerror=alert(1)>'); // text, set with textContent
  assert.equal(htmlToText('<p>One</p><p>Two</p>'), 'One Two');
  assert.equal(htmlToText(null), '');
});

const ARTICLES = {
  query: {
    pages: [
      { pageid: 18081, ns: 0, title: 'Liverpool', coordinates: [{ lat: 53.4072, lon: -2.9917, dist: 313.2 }], description: 'City in Merseyside, England' },
      { pageid: 730993, ns: 0, title: 'Royal Liver Building', coordinates: [{ lat: 53.4058, lon: -2.9958, dist: 0 }], description: 'Commercial offices' },
      { pageid: 5, ns: 0, title: 'No coordinates' },
    ],
  },
};

test('parseArticles keeps articles with coordinates, nearest first', () => {
  const a = parseArticles(ARTICLES);
  assert.deepEqual(a.map((x) => x.title), ['Royal Liver Building', 'Liverpool']);
  assert.deepEqual(a[1], { id: 18081, title: 'Liverpool', lat: 53.4072, lon: -2.9917, dist: 313.2, description: 'City in Merseyside, England' });
  assert.deepEqual(parseArticles({}), []);
  assert.equal(parseExtract({ query: { pages: [{ extract: ' The Royal Liver Building is… ' }] } }), 'The Royal Liver Building is…');
  assert.equal(parseExtract({ query: { pages: [{ missing: true }] } }), '');
});

test('parseSummary gives the text and the article picture with a link to its credits', () => {
  const s = parseSummary({
    query: {
      pages: [
        {
          pageid: 730993,
          extract: 'The Royal Liver Building is a Grade I listed building.',
          thumbnail: { source: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Royal_Liver_Building.jpg/480px-Royal_Liver_Building.jpg', width: 480, height: 640 },
          pageimage: 'Royal_Liver_Building.jpg',
        },
      ],
    },
  });
  assert.equal(s.text, 'The Royal Liver Building is a Grade I listed building.');
  assert.equal(s.image.width, 480);
  assert.equal(s.image.file, 'Royal Liver Building.jpg');
  assert.equal(s.image.page, 'https://en.wikipedia.org/wiki/File:Royal_Liver_Building.jpg');
  assert.match(s.image.src, /^https:\/\/upload\.wikimedia\.org\//);
  // no picture, or one from somewhere else: no image
  assert.equal(parseSummary({ query: { pages: [{ extract: 'x' }] } }).image, null);
  assert.equal(parseSummary({ query: { pages: [{ thumbnail: { source: 'https://evil.example/x.jpg' } }] } }).image, null);
  assert.deepEqual(parseSummary({}), { text: '', image: null });
});

const photo = (over = {}, meta = {}) => ({
  pageid: 27387391,
  ns: 6,
  title: 'File:Liver Building (6735710633).jpg',
  coordinates: [{ lat: 53.405911, lon: -2.995517, dist: 22.5 }],
  imageinfo: [
    {
      thumburl: 'https://thumb.wikimedia.org/x/330px-Liver.jpg?utm_source=commons.wikimedia.org',
      thumbwidth: 320,
      thumbheight: 465,
      descriptionurl: 'https://commons.wikimedia.org/wiki/File:Liver_Building_(6735710633).jpg',
      mime: 'image/jpeg',
      extmetadata: {
        Artist: { value: '<a href="https://www.flickr.com/people/x">Tony Hisgett</a> from Birmingham, UK' },
        LicenseShortName: { value: 'CC BY 2.0' },
        LicenseUrl: { value: 'https://creativecommons.org/licenses/by/2.0' },
        DateTimeOriginal: { value: '2012-01-19 14:06' },
        ImageDescription: { value: 'Liver <b>Building</b>' },
        ...meta,
      },
    },
  ],
  ...over,
});

test('parsePhotos keeps credited still images with their author and licence', () => {
  const [p] = parsePhotos({ query: { pages: [photo()] } });
  assert.equal(p.author, 'Tony Hisgett from Birmingham, UK');
  assert.equal(p.licence, 'CC BY 2.0');
  assert.equal(p.licenceUrl, 'https://creativecommons.org/licenses/by/2.0');
  assert.equal(p.date, '2012-01-19');
  assert.equal(p.description, 'Liver Building');
  assert.equal(p.name, 'Liver Building (6735710633)');
  assert.equal(p.page, 'https://commons.wikimedia.org/wiki/File:Liver_Building_(6735710633).jpg');
  assert.equal(p.dist, 22.5);
});

test('parsePhotos drops photos that cannot be credited or shown safely', () => {
  const pages = [
    photo({ pageid: 1 }, { Artist: undefined }),
    photo({ pageid: 2 }, { LicenseShortName: { value: '' } }),
    photo({ pageid: 3, imageinfo: [{ ...photo().imageinfo[0], mime: 'image/svg+xml' }] }),
    photo({ pageid: 4, imageinfo: [{ ...photo().imageinfo[0], thumburl: 'https://example.com/x.jpg' }] }),
    photo({ pageid: 5 }, { LicenseUrl: { value: 'javascript:alert(1)' } }),
    photo({ pageid: 6, coordinates: undefined }),
  ];
  const out = parsePhotos({ query: { pages } });
  assert.deepEqual(out.map((p) => p.id), [5]);
  assert.equal(out[0].licenceUrl, ''); // shown as text without a link
});

test('parseSpots keeps still images with a place; parsePhotos takes the place from them', () => {
  const spots = parseSpots({
    query: {
      geosearch: [
        { pageid: 1, title: 'File:A.jpg', lat: 53.4, lon: -2.98, dist: 5 },
        { pageid: 2, title: 'File:Map.svg', lat: 53.4, lon: -2.98 },
        { pageid: 3, title: 'File:Talk.webm', lat: 53.4, lon: -2.98 },
        { pageid: 4, title: 'File:B.JPEG', lat: 'x', lon: -2.98 },
        { pageid: 5, title: 'File:C.png', lat: 53.41, lon: -2.99 },
      ],
    },
  });
  assert.deepEqual(spots.map((s) => s.id), [1, 5]);
  const where = new Map(spots.map((s) => [s.id, s]));
  const [p] = parsePhotos({ query: { pages: [photo({ pageid: 5, coordinates: undefined })] } }, where);
  assert.equal(p.id, 5);
  assert.equal(p.lat, 53.41);
  assert.equal(p.lon, -2.99);
});

test('articleUrl builds the Wikipedia link', () => {
  assert.equal(articleUrl('Royal Liver Building'), 'https://en.wikipedia.org/wiki/Royal_Liver_Building');
  assert.equal(articleUrl("St George's Hall, Liverpool"), "https://en.wikipedia.org/wiki/St_George's_Hall%2C_Liverpool");
  assert.equal(articleUrl('AC/DC?'), 'https://en.wikipedia.org/wiki/AC/DC%3F');
});

test('distance and radius for the view', () => {
  // one minute of latitude is about 1853 m
  assert.ok(Math.abs(distance(53, -3, 53 + 1 / 60, -3) - 1853) < 3);
  assert.equal(radiusFor({ south: 53.4, north: 53.405, west: -3, east: -2.995 }), 500); // ~660 m diagonal
  assert.equal(radiusFor({ south: 53.3, north: 53.5, west: -3.2, east: -2.8 }), 10000);
  assert.equal(radiusFor({ south: 53.4, north: 53.4001, west: -3, east: -3 }), 250);
});

test('searchFor snaps small moves to the same search', () => {
  const a = searchFor(53.4058, -2.9958, 1000);
  const b = searchFor(53.4059, -2.9957, 1000); // ~13 m away
  const c = searchFor(53.4158, -2.9958, 1000); // ~1.1 km away
  assert.equal(a.radius, 1000);
  assert.equal(a.key, b.key);
  assert.notEqual(a.key, c.key);
  assert.notEqual(a.key, searchFor(53.4058, -2.9958, 1250).key); // another radius is another search
  assert.ok(distance(53.4058, -2.9958, a.lat, a.lon) < 125 * Math.SQRT2);
  assert.equal(searchFor(53.4, -3, 50000).radius, 10000); // geosearch's limit
  assert.equal(searchFor(53.4, -3, 2).radius, 10); // and its minimum
  // a 10 km search snaps to a grid no wider than the step it is given, so it stays on the middle of the view
  const far = searchFor(53.4048, -2.9822, 10000, 50);
  assert.ok(distance(53.4048, -2.9822, far.lat, far.lon) <= 50 * Math.SQRT2 / 2 + 1);
  assert.notEqual(far.key, searchFor(53.4048, -2.9822, 10000).key);
  const old = searchFor(53.4048, -2.9822, 10000); // without a step: an eighth of the radius, 1.25 km
  assert.ok(distance(53.4048, -2.9822, old.lat, old.lon) > 100); // which is how the pins ended up on Bold Street
});

test('radiusFrom: a set range, or one that fits the view', () => {
  const box = { south: 53.4, north: 53.405, west: -3, east: -2.995 };
  assert.equal(radiusFrom(0, box), 500);
  assert.equal(radiusFrom(1750, box), 1750);
  assert.equal(radiusFrom(20000, box), MAX_RADIUS);
  assert.equal(radiusFrom(undefined, box), 500);
});

test('result limits: clamped 5-500, photos ask for spares, the cache answers smaller asks', () => {
  assert.equal(clampResults(12), 12);
  assert.equal(clampResults(2), 5);
  assert.equal(clampResults(500), 500);
  assert.equal(clampResults(5000), MAX_RESULTS);
  assert.equal(clampResults('x'), DEFAULT_RESULTS);
  assert.equal(photoAsk(12), 18);
  assert.equal(photoAsk(50), 75);
  assert.equal(photoAsk(500), 500);
  // the slider's steps
  assert.equal(RESULT_STEPS[0], 5);
  assert.equal(RESULT_STEPS.at(-1), 500);
  assert.ok(RESULT_STEPS.every((v, i) => i === 0 || v > RESULT_STEPS[i - 1]));
  assert.equal(RESULT_STEPS[stepIndex(DEFAULT_RESULTS)], DEFAULT_RESULTS);
  assert.equal(RESULT_STEPS[stepIndex(48)], 50);
  assert.equal(RESULT_STEPS[stepIndex(10000)], 500);
  assert.ok(covers({ asked: 30, got: 30, items: [] }, 12));
  assert.ok(!covers({ asked: 12, got: 12, items: [] }, 30));
  assert.ok(covers({ asked: 12, got: 4, items: [] }, 30)); // fewer than asked: there are no more
  assert.ok(!covers(undefined, 5));
});

test('fmtDistance', () => {
  assert.equal(fmtDistance(123), '120 m');
  assert.equal(fmtDistance(1449), '1.4 km');
  assert.equal(fmtDistance(12500), '13 km');
  assert.equal(fmtDistance(null), '');
});

// ---- geometry: the visible part of the canvas, the middle of the view, the screen cells ----

/** A pinhole camera in local metres (x east, y north, z up), like Cesium's: heading from north, pitch down negative. */
function camera({ x, y, z, heading, pitch, fovy = Math.PI / 3, width = 1400, height = 900 }) {
  const ch = Math.cos(heading), sh = Math.sin(heading), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const fwd = [sh * cp, ch * cp, sp];
  const right = [ch, -sh, 0];
  const up = [-sh * sp, -ch * sp, cp];
  const t = Math.tan(fovy / 2);
  const ray = (sx, sy) => {
    const u = ((2 * sx) / width - 1) * t * (width / height), v = (1 - (2 * sy) / height) * t;
    return { x: fwd[0] + u * right[0] + v * up[0], y: fwd[1] + u * right[1] + v * up[1], z: fwd[2] + u * right[2] + v * up[2] };
  };
  return { pos: { x, y, z }, ray, width, height };
}

test('visibleRect leaves out the side panel, unless it would leave too little', () => {
  const full = visibleRect({ width: 1400, height: 900 }, null);
  assert.deepEqual([full.x0, full.cx, full.cy], [0, 700, 450]);
  // the panel: 10 px in, 300 px wide, top to bottom
  const r = visibleRect({ width: 1400, height: 900 }, { left: 10, right: 310, top: 10, bottom: 890 });
  assert.equal(r.x0, 310);
  assert.equal(r.cx, 855); // the middle of what is seen, not of the canvas
  // collapsed (slid off to the left), or a narrow screen it would almost fill
  assert.equal(visibleRect({ width: 1400, height: 900 }, { left: -310, right: -10, top: 10, bottom: 890 }).x0, 0);
  assert.equal(visibleRect({ width: 400, height: 800 }, { left: 10, right: 310, top: 10, bottom: 790 }).x0, 0);
  // a short box (not the panel's full height) is not the panel
  assert.equal(visibleRect({ width: 1400, height: 900 }, { left: 10, right: 310, top: 10, bottom: 200 }).x0, 0);
});

test('local metres and lon/lat round trip', () => {
  const { x, y } = toLocal(-2.98, 53.405, -2.97, 53.41);
  assert.ok(Math.abs(x - 664) < 3 && Math.abs(y - 553) < 2);
  const [lon, lat] = toLonLat(-2.98, 53.405, x, y);
  assert.ok(Math.abs(lon + 2.97) < 1e-9 && Math.abs(lat - 53.41) < 1e-9);
  assert.ok(Math.abs(Math.hypot(x, y) - distance(53.405, -2.98, 53.41, -2.97)) < 3);
});

test('groundHit: the middle of a tilted view lands where the camera looks', () => {
  // camera 700 m south-west of the middle and 700 m up, looking north-east 45 degrees down (like the bug report)
  const cam = camera({ x: -495, y: -495, z: 700, heading: Math.PI / 4, pitch: -Math.PI / 4 });
  const mid = groundHit(cam.pos, cam.ray(700, 450), 8000);
  assert.ok(Math.hypot(mid.x, mid.y) < 1, `middle at ${mid.x}, ${mid.y}`);
  assert.equal(mid.sky, false);
  // the top of the screen is further away than the bottom, and both are north-east of the camera's foot
  const top = groundHit(cam.pos, cam.ray(700, 0), 8000), bottom = groundHit(cam.pos, cam.ray(700, 899), 8000);
  assert.ok(Math.hypot(top.x - cam.pos.x, top.y - cam.pos.y) > 2 * Math.hypot(bottom.x - cam.pos.x, bottom.y - cam.pos.y));
  // a ray above the horizon goes on along the ground and is pulled in to the reach
  const sky = groundHit(cam.pos, { x: 1, y: 1, z: 0.2 }, 8000);
  assert.ok(sky.sky && sky.clipped);
  assert.ok(Math.abs(Math.hypot(sky.x, sky.y) - 8000) < 1e-6);
  assert.ok(sky.x > 0 && sky.y > 0);
  assert.equal(groundHit(cam.pos, { x: 0, y: 0, z: 1 }, 8000), null);
});

test('screenCells: the grid covers the view, each cell its own patch of ground, the middle inside', () => {
  const cam = camera({ x: -495, y: -495, z: 700, heading: Math.PI / 4, pitch: -Math.PI / 4 });
  const rect = visibleRect({ width: 1400, height: 900 }, { left: 10, right: 310, top: 10, bottom: 890 });
  const hitAt = (sx, sy) => groundHit(cam.pos, cam.ray(sx, sy), 8000);
  const cells = screenCells(rect, 3, 2, hitAt);
  assert.equal(cells.length, 6);
  // the point under the middle of the visible part is on the boundary of the middle column's cells
  const m = hitAt(rect.cx, rect.cy);
  const inAny = cells.some((c) => inPolygon(m.x, m.y, c.quad)) || cells.some((c) => inPolygon(m.x + 1, m.y + 1, c.quad));
  assert.ok(inAny);
  // the far (top) row covers more ground than the near one
  const area = (q) => Math.abs(q.reduce((s, [x, y], i) => s + x * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * y, 0) / 2);
  const top = cells.filter((c) => c.row === 0).reduce((s, c) => s + area(c.quad), 0);
  const bottom = cells.filter((c) => c.row === 1).reduce((s, c) => s + area(c.quad), 0);
  assert.ok(top > bottom);
  // every box is small enough for geosearch's bbox (it refuses ones much over 400 km²)
  for (const c of cells) assert.ok(boxArea(snapBox(boxOf(-2.98, 53.405, c.quad), 100)) < 300e6);
  // a view of only sky gives no cells
  const up = camera({ x: 0, y: 0, z: 100, heading: 0, pitch: 0.6 });
  assert.equal(screenCells(visibleRect({ width: 1400, height: 900 }, null), 3, 2, (sx, sy) => groundHit(up.pos, up.ray(sx, sy), 8000)).length, 0);
});

test('snapBox grows a box to a grid, so small moves keep the same box', () => {
  const a = snapBox({ west: -2.9901, south: 53.4001, east: -2.9751, north: 53.4099 }, 100);
  const b = snapBox({ west: -2.99005, south: 53.40012, east: -2.97505, north: 53.40985 }, 100);
  assert.equal(a.key, b.key);
  assert.ok(a.west <= -2.9901 && a.east >= -2.9751 && a.south <= 53.4001 && a.north >= 53.4099);
  assert.notEqual(a.key, snapBox({ west: -2.98, south: 53.4001, east: -2.9751, north: 53.4099 }, 100).key);
  assert.equal(snapStep(1000), 50);
  assert.equal(snapStep(10), 10);
  assert.equal(snapStep(1e6), 1000);
});

test('roundRobin spreads picks over the cells; declutter spaces the names', () => {
  const pools = [[{ id: 1 }, { id: 2 }, { id: 3 }], [{ id: 4 }], [], [{ id: 1 }, { id: 5 }]];
  assert.deepEqual(roundRobin(pools, 4).map((i) => i.id), [1, 4, 5, 2]);
  assert.deepEqual(roundRobin(pools, 10).map((i) => i.id), [1, 4, 5, 2, 3]);
  const items = [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 100, y: 0 }, { x: 104, y: 3 }, { x: 300, y: 0 }];
  const named = declutter(items, 2, 50);
  assert.deepEqual([...named], [items[0], items[2]]);
  assert.equal(declutter(items, 10, 50).size, 3);
});
