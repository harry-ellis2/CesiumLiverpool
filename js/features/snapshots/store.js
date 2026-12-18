// The list of saved views: checking, storing, importing and exporting. Pure
// functions over a localStorage-like object, so it can be tested.
//
// A view: { id, name, created, camera: { lon, lat, height, heading, pitch, roll },
//           features: { key: value } | null, env: { key: value } | null, thumb: data URL | null }
// null features / env = not saved with the view: opening it leaves those alone.

export const STORE_KEY = 'cesiumLiverpool.snapshots.v1';
/** Browsers allow about 5 million characters for the whole site; leave room for the other features. */
export const MAX_CHARS = 3_000_000;
const MAX_THUMB = 120_000;
const MAX_VIEWS = 500;

export const newId = () => `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function cleanValues(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  for (const [k, v] of Object.entries(obj).slice(0, 500)) {
    const ok = typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 200);
    if (ok && /^[a-z][\w-]*(\.[\w-]+)+$/i.test(k)) out[k] = v;
  }
  return out;
}

/** A safe copy of something that claims to be a saved view, or null. Anything unknown is dropped. */
export function cleanView(raw) {
  const c = raw?.camera;
  if (!c || typeof c !== 'object') return null;
  const camera = {};
  for (const k of ['lon', 'lat', 'height', 'heading', 'pitch', 'roll']) camera[k] = k === 'roll' ? c[k] ?? 0 : c[k];
  if (!Object.values(camera).every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  if (Math.abs(camera.lon) > 180 || Math.abs(camera.lat) > 90 || camera.height < -500 || camera.height > 1e8 || Math.abs(camera.pitch) > 90) return null;
  const name = typeof raw.name === 'string' ? raw.name.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  return {
    id: typeof raw.id === 'string' && /^[\w-]{1,40}$/.test(raw.id) ? raw.id : newId(),
    name: name || 'Untitled view',
    created: Number.isFinite(raw.created) ? raw.created : Date.now(),
    camera,
    features: cleanValues(raw.features),
    env: cleanValues(raw.env),
    thumb: typeof raw.thumb === 'string' && raw.thumb.length <= MAX_THUMB && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(raw.thumb) ? raw.thumb : null,
  };
}

export function load(storage) {
  try {
    const list = JSON.parse(storage.getItem(STORE_KEY) || '[]');
    return Array.isArray(list) ? list.map(cleanView).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * Store the list. If it doesn't fit, pictures are given up before views: first
 * that of the view just saved (`latest`), then the oldest ones. Changes `list`
 * to match. Returns { ok, dropped: number of pictures given up }.
 */
export function save(storage, list, latest) {
  let dropped = 0;
  const victims = [...list].sort((a, b) => (b.id === latest) - (a.id === latest) || a.created - b.created).filter((v) => v.thumb);
  for (;;) {
    const text = JSON.stringify(list);
    if (text.length <= MAX_CHARS) {
      try {
        storage.setItem(STORE_KEY, text);
        return { ok: true, dropped };
      } catch {
        /* full: the other features' data counts too */
      }
    }
    const v = victims.shift();
    if (!v) return { ok: false, dropped };
    v.thumb = null;
    dropped++;
  }
}

export const toFile = (list) => JSON.stringify({ app: 'MetaLiverpool', kind: 'saved-views', version: 1, views: list }, null, 1);

/**
 * Read an exported file. Returns { views, skipped }; throws with a message for
 * the user if it isn't one. Views get new ids if `taken` already has theirs.
 */
export function fromFile(text, taken = new Set()) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("That file isn't valid JSON.");
  }
  const raw = Array.isArray(data) ? data : data?.views;
  if (!Array.isArray(raw)) throw new Error('That file has no saved views in it.');
  if (data.version > 1) throw new Error('That file comes from a newer version of the viewer.');
  const views = raw.slice(0, MAX_VIEWS).map(cleanView).filter(Boolean);
  if (!views.length) throw new Error('None of the views in that file could be read.');
  const seen = new Set(taken);
  for (const v of views) {
    if (seen.has(v.id)) v.id = newId();
    seen.add(v.id);
  }
  return { views, skipped: raw.length - views.length };
}

/** Move a view `by` places along the list (changes it in place). */
export function move(list, id, by) {
  const i = list.findIndex((v) => v.id === id);
  const to = Math.max(0, Math.min(list.length - 1, i + by));
  if (i >= 0 && to !== i) list.splice(to, 0, ...list.splice(i, 1));
  return list;
}

/** "Pier Head", "Pier Head 2", ... */
export function freeName(base, list) {
  const names = new Set(list.map((v) => v.name));
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

/** Name of the landmark nearest to a point, if one is within `max` metres. */
export function nearestPlace(places, lon, lat, max = 600) {
  let best = null;
  let d = max;
  for (const p of places) {
    const m = Math.hypot((p.lon - lon) * 66500, (p.lat - lat) * 111300); // metres per degree at Liverpool
    if (m <= d) [best, d] = [p, m];
  }
  return best ? best.short || best.name : null;
}
