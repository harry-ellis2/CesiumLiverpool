// Fuzzy matching and ranking for the command palette. Pure functions, tested in
// tests/palette.test.mjs.
//
// Every word typed must be found somewhere in an item. Best to worst: the whole
// title, its start, a complete word, the start of a word, initials ("lb" = Liver Building), the
// middle of a word, and letters in order with gaps ("wthr" = Weather). Words
// found only in the description, section name or keywords count for less.

const isWord = (c) => /[\p{L}\p{N}]/u.test(c);

/**
 * Lower case without accents or apostrophes ("St George's" -> "st georges"),
 * remembering where each character came from so matches can be highlighted.
 */
export function fold(text) {
  let out = '';
  const at = [];
  const starts = []; // positions in `out` where a word begins
  let inWord = false;
  [...String(text ?? '')].reduce((i, ch) => {
    if (!/['’`]/.test(ch)) {
      const c = ch.normalize('NFD')[0].toLowerCase();
      if (isWord(c) && !inWord) starts.push(out.length);
      inWord = isWord(c);
      for (const unit of c) {
        out += unit;
        at.push(i);
      }
    }
    return i + ch.length;
  }, 0);
  return { text: out, at, starts };
}

const span = (from, n) => Array.from({ length: n }, (_, i) => from + i);

/** Letters in order, each either following the last match or starting a word if possible. */
function subsequence(q, f) {
  let best = null;
  for (const s of f.starts) {
    if (f.text[s] !== q[0]) continue;
    const hit = [s];
    let gaps = 0;
    for (let i = 1; i < q.length; i++) {
      const prev = hit[i - 1];
      let k = f.text.indexOf(q[i], prev + 1);
      if (k < 0) break;
      if (k !== prev + 1) {
        const word = f.starts.find((x) => x > prev && f.text[x] === q[i]);
        if (word !== undefined && word - prev < 16) k = word;
        gaps += k - prev - 1;
      }
      hit.push(k);
    }
    if (hit.length === q.length && gaps <= q.length * 2 + 2 && (!best || gaps < best.gaps)) best = { hit, gaps };
  }
  return best;
}

/**
 * How well `q` (already folded) matches the folded text `f`.
 * Returns { score: 0-100, hit: [positions in f.text] } or null.
 */
export function matchWord(q, f) {
  if (!q) return null;
  if (f.text === q) return { score: 100, hit: span(0, q.length) };
  // A complete word beats the start of a longer one: "liver" means the Liver Building before Liverpool.
  const whole = (s) => (isWord(f.text[s + q.length] ?? ' ') ? 0 : 9);
  if (f.text.startsWith(q)) return { score: 84 + whole(0), hit: span(0, q.length) };
  const begins = f.starts.filter((s) => f.text.startsWith(q, s));
  if (begins.length) {
    const start = begins.find(whole) ?? begins[0];
    return { score: 78 + whole(start) - Math.min(8, f.starts.indexOf(start)), hit: span(start, q.length) };
  }
  if (q.length >= 2) {
    const initials = f.starts.map((s) => f.text[s]).join('');
    const i = initials.indexOf(q);
    if (i >= 0) return { score: 68 - Math.min(10, i * 3), hit: f.starts.slice(i, i + q.length) };
    const mid = f.text.indexOf(q);
    if (mid >= 0) return { score: 50 - Math.min(8, mid / 4), hit: span(mid, q.length) };
  }
  if (q.length >= 3) {
    const s = subsequence(q, f);
    if (s) return { score: 38 - Math.min(20, s.gaps * 2), hit: s.hit };
  }
  return null;
}

const cache = new WeakMap(); // item -> folded fields
function fields(item) {
  let f = cache.get(item);
  if (!f) cache.set(item, (f = { title: fold(item.title), more: fold([item.sub, item.hint, item.keywords].filter(Boolean).join(' ')) }));
  return f;
}

/** Score one item: { score, hit: [character positions in item.title] } or null. */
export function matchItem(query, item) {
  const q = fold(query).text.trim().replace(/\s+/g, ' ');
  if (!q) return null;
  const { title, more } = fields(item);
  const words = q.split(' ');
  const whole = matchWord(q, title);
  let score = 0;
  let hit = [];
  for (const w of words) {
    const t = matchWord(w, title);
    // in the description only whole word starts (or a good chunk of a word) mean anything
    const m = t && t.score >= 45 ? null : matchWord(w, more);
    const moreScore = m && (m.score >= 70 || (m.score > 40 && w.length >= 4)) ? m.score * 0.5 : 0;
    if (t && t.score >= moreScore) {
      score += t.score;
      hit.push(...t.hit);
    } else if (moreScore) score += moreScore;
    else {
      score = -1;
      break;
    }
  }
  if (score >= 0) score /= words.length;
  if (whole && words.length > 1 && whole.score >= 45) {
    // the words side by side, in order: better than the same words scattered about
    score = Math.max(score, whole.score) + 8;
    hit = whole.hit;
  } else if (whole && whole.score > score) {
    score = whole.score;
    hit = whole.hit;
  }
  if (score < 0) return null;
  score -= Math.min(6, title.text.length / 12); // of two equal matches the shorter title is the closer one
  return { score, hit: [...new Set(hit.map((i) => title.at[i]))].sort((a, b) => a - b) };
}

const HOUR = 3600e3;
/** Up to 14 points for something used just now, fading over a couple of weeks. */
export function recencyBonus(usedAt, now) {
  if (!usedAt) return 0;
  return 14 / (1 + Math.max(0, now - usedAt) / (24 * HOUR));
}

/**
 * Items matching the query, best first: [{ item, score, hit }].
 * recent: Map of item id -> time last used. item.weight nudges a whole kind up or down.
 */
export function rank(items, query, { recent = new Map(), now = Date.now(), limit = 50 } = {}) {
  const out = [];
  items.forEach((item, order) => {
    const m = matchItem(query, item);
    if (m) out.push({ item, hit: m.hit, order, score: m.score + (item.weight ?? 0) + recencyBonus(recent.get(item.id), now) });
  });
  out.sort((a, b) => b.score - a.score || a.order - b.order);
  return out.slice(0, limit);
}

/** Split a title into [{ text, hit }] runs for highlighting. */
export function segments(title, hit) {
  const on = new Set(hit);
  const out = [];
  for (let i = 0; i < title.length; i++) {
    const last = out[out.length - 1];
    if (last && last.hit === on.has(i)) last.text += title[i];
    else out.push({ text: title[i], hit: on.has(i) });
  }
  return out;
}
