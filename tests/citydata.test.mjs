// node --test tests/citydata.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { getJson, NetError, describeStatus, pool, lru } from '../js/features/citydata/net.js';
import { markerSize } from '../js/features/citydata/scale.js';
import { dayLabel, webUrl } from '../js/features/citydata/panel.js';

test('marker size grows with the square root of the value', () => {
  assert.equal(markerSize(0, 100), 5);
  assert.equal(markerSize(NaN, 100), 5);
  assert.equal(markerSize(100, 100, { min: 5, top: 25 }), 25);
  assert.equal(markerSize(25, 100, { min: 5, top: 25 }), 15); // a quarter of the value -> half the size range
  assert.equal(markerSize(400, 100, { min: 5, top: 25 }), 25); // clamped
  assert.equal(markerSize(10, 0), 5);
});

test('least recently used cache', () => {
  const c = lru(2);
  c.set('a', 1);
  c.set('b', 2);
  assert.equal(c.get('a'), 1); // a is now the most recent
  c.set('c', 3);
  assert.equal(c.has('b'), false);
  assert.equal(c.get('a'), 1);
  assert.equal(c.get('c'), 3);
  assert.equal(c.size, 2);
  assert.equal(c.get('zz'), undefined);
});

test('pool keeps the order and the limit', async () => {
  let running = 0, peak = 0;
  const out = await pool([30, 10, 20, 5, 15], 2, async (ms, i) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, ms));
    running--;
    return i * 10;
  });
  assert.deepEqual(out, [0, 10, 20, 30, 40]);
  assert.equal(peak, 2);
  const ctrl = new AbortController();
  ctrl.abort();
  const none = await pool([1, 2], 2, async () => 1, ctrl.signal);
  assert.equal(none.length, 2);
  assert.equal(none.filter((x) => x !== undefined).length, 0); // nothing was started
});

test('status messages', () => {
  assert.match(describeStatus(429, 'X'), /^X is busy/);
  assert.match(describeStatus(503, 'X'), /error 503/);
  assert.match(describeStatus(404, 'X'), /no data/);
  assert.match(describeStatus(0, 'X'), /did not answer|offline/);
  assert.equal(dayLabel('2004-04-22'), '22 April 2004');
  assert.equal(dayLabel(''), '');
});

test('getJson: headers, errors and cancelling', async (t) => {
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  let seen;
  globalThis.fetch = async (url, opts) => {
    seen = opts;
    if (url.endsWith('/busy')) return new Response('', { status: 429 });
    if (url.endsWith('/down')) throw new TypeError('Failed to fetch');
    if (url.endsWith('/slow')) return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    return new Response('{"ok":1}', { status: 200 });
  };
  assert.deepEqual(await getJson('https://x/ok', { headers: { 'x-api-version': '2' } }), { ok: 1 });
  assert.equal(seen.headers['x-api-version'], '2');
  assert.equal(seen.credentials, 'omit');
  assert.equal(seen.referrerPolicy, 'no-referrer');
  await assert.rejects(getJson('https://x/busy', { service: 'FSA' }), (e) => e instanceof NetError && e.status === 429 && /FSA is busy/.test(e.message));
  await assert.rejects(getJson('https://x/down', { service: 'FSA' }), (e) => e instanceof NetError && e.status === 0);
  await assert.rejects(getJson('https://x/slow', { timeout: 20, service: 'FSA' }), (e) => e instanceof NetError && /too long/.test(e.message));
  const ctrl = new AbortController();
  const p = getJson('https://x/slow', { signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(p, (e) => !(e instanceof NetError)); // the caller's cancel is passed through, not shown as a failure
});

test('getJson tries again after "busy", but not after a refusal', async (t) => {
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    if (url.endsWith('/flaky') && calls === 1) return new Response('', { status: 429, headers: { 'retry-after': '0' } });
    if (url.endsWith('/refused')) return new Response('', { status: 403 });
    return new Response('[1]', { status: 200 });
  };
  assert.deepEqual(await getJson('https://x/flaky', { retries: 1 }), [1]);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(getJson('https://x/refused', { retries: 3 }), (e) => e.status === 403);
  assert.equal(calls, 1);
});

test('webUrl keeps only absolute http(s) links from the data', () => {
  assert.equal(webUrl('https://example.org/a?b=1'), 'https://example.org/a?b=1');
  assert.equal(webUrl('HTTP://Example.org'), 'http://example.org/');
  assert.equal(webUrl('javascript:alert(1)'), null);
  assert.equal(webUrl(' javascript:alert(1)'), null);
  assert.equal(webUrl('data:text/html,hi'), null);
  assert.equal(webUrl('/relative/page'), null);
  assert.equal(webUrl(''), null);
  assert.equal(webUrl(undefined), null);
});
