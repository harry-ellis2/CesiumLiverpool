// Fetching from open data services for the city data features (crime, food,
// counts, heritage), with messages a person can act on. No Cesium.
//
// Nothing identifying goes with a request: no cookies (credentials: 'omit'),
// no referrer, and only the headers the caller passes.

/** An error whose message is fit to show in the panel. */
export class NetError extends Error {
  constructor(message, { status = 0, cause } = {}) {
    super(message);
    this.status = status;
    this.cause = cause;
  }
}

/** Short words for what went wrong, from an HTTP status (0 = no response). */
export function describeStatus(status, service = 'The service') {
  if (status === 0) return typeof navigator !== 'undefined' && navigator.onLine === false ? 'You seem to be offline.' : `${service} did not answer. Try again later.`;
  if (status === 429) return `${service} is busy (too many requests). Wait a minute and try again.`;
  if (status === 404) return `${service} has no data for that.`;
  if (status >= 500) return `${service} is having problems (error ${status}). Try again later.`;
  return `${service} refused the request (error ${status}).`;
}

/**
 * GET JSON. options: { signal, headers, timeout (ms per try, default 45 s), service (name for
 * messages), retries (extra tries after "busy", server errors or no answer; default 0) }.
 * Rejects with a NetError, or an AbortError when `signal` aborts.
 */
export async function getJson(url, { signal, headers, timeout = 45000, service, retries = 0 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await once(url, { signal, headers, timeout, service });
    } catch (err) {
      const again = err instanceof NetError && (err.status === 0 || err.status === 429 || err.status >= 500);
      if (!again || attempt >= retries || signal?.aborted) throw err;
      // wait longer each time: 2 s, 6 s, ... (or as long as the service asks)
      await wait(err.retryAfter ? Math.min(30000, err.retryAfter * 1000) : 2000 * (2 * attempt + 1), signal);
    }
  }
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason ?? new DOMException('aborted', 'AbortError'))), { once: true });
  });
}

async function once(url, { signal, headers, timeout, service }) {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort(signal?.reason);
  signal?.addEventListener('abort', stop, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => ((timedOut = true), ctrl.abort()), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers, credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!res.ok) {
      const e = new NetError(describeStatus(res.status, service), { status: res.status });
      e.retryAfter = +res.headers?.get?.('retry-after') || 0;
      throw e;
    }
    return await res.json();
  } catch (err) {
    if (signal?.aborted) throw err; // the caller cancelled: not a failure
    if (err instanceof NetError) throw err;
    if (timedOut) throw new NetError(`${service || 'The service'} took too long to answer. Try again later.`, { cause: err });
    throw new NetError(describeStatus(0, service), { cause: err });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** Run async jobs with at most `limit` at once; results in input order. Stops starting new ones once `signal` aborts. */
export async function pool(items, limit, fn, signal) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal?.aborted) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** A small cache that forgets the least recently used entry beyond `max`. */
export function lru(max) {
  const m = new Map();
  return {
    get(k) {
      if (!m.has(k)) return undefined;
      const v = m.get(k);
      m.delete(k);
      m.set(k, v);
      return v;
    },
    set(k, v) {
      m.delete(k);
      m.set(k, v);
      while (m.size > max) m.delete(m.keys().next().value);
    },
    has: (k) => m.has(k),
    get size() {
      return m.size;
    },
  };
}
