// Central settings store.
//
// Every user-facing option is a setting with a key such as "water.enabled".
// Features declare their settings with define(), giving a default and,
// optionally, the value each quality preset ("low" | "medium" | "high") should
// apply. Values persist in localStorage so a user's choices survive reloads.
//
//   settings.define('birds.enabled', false, { presets: { low: false, medium: true, high: true } });
//   settings.get('birds.enabled');
//   settings.set('birds.enabled', true);
//   settings.onChange('birds.enabled', (value) => ...);   // returns an unsubscribe fn

const STORAGE_KEY = 'cesiumLiverpool.settings.v1';

export const PRESETS = ['low', 'medium', 'high'];

const defs = new Map();      // key -> { defaultValue, presets }
const values = new Map();    // key -> current value
const listeners = new Map(); // key -> Set<fn>
const anyListeners = new Set();

let stored = {};
try {
  stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
} catch {
  stored = {};
}

// URL overrides, handy for sharing a view and for automated smoke tests:
//   ?preset=low                      start from a quality preset
//   ?set=water.enabled:true,birds.count:200
// They win over stored values for this page load.
try {
  const params = new URLSearchParams(location.search);
  const preset = params.get('preset');
  if (preset) {
    // A URL preset replaces stored choices for settings that have preset values.
    stored = { 'quality.preset': preset };
  }
  const set = params.get('set');
  if (set) {
    for (const pair of set.split(',')) {
      const i = pair.indexOf(':');
      if (i < 1) continue;
      const k = pair.slice(0, i).trim();
      const raw = pair.slice(i + 1).trim();
      let v = raw;
      if (raw === 'true') v = true;
      else if (raw === 'false') v = false;
      else if (raw !== '' && !Number.isNaN(Number(raw))) v = Number(raw);
      stored[k] = v;
    }
  }
} catch {
  /* ignore malformed URLs */
}

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const out = {};
    for (const [k, v] of values) out[k] = v;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
    } catch {
      /* storage full or disabled: settings just won't persist */
    }
  }, 250);
}

function emit(key, value) {
  const set = listeners.get(key);
  if (set) for (const fn of [...set]) safeCall(fn, value, key);
  for (const fn of [...anyListeners]) safeCall(fn, value, key);
}

function safeCall(fn, value, key) {
  try {
    fn(value, key);
  } catch (err) {
    console.error(`Settings listener for "${key}" failed:`, err);
  }
}

export const settings = {
  /**
   * Declare a setting. Safe to call more than once for the same key (the first
   * definition wins). If no stored value exists the initial value is the
   * current preset's value, else the default.
   */
  define(key, defaultValue, { presets } = {}) {
    if (defs.has(key)) return values.get(key);
    defs.set(key, { defaultValue, presets: presets || null });
    let initial = defaultValue;
    if (Object.prototype.hasOwnProperty.call(stored, key)) {
      initial = stored[key];
    } else if (presets && key !== 'quality.preset') {
      const preset = values.get('quality.preset') ?? stored['quality.preset'] ?? 'medium';
      if (Object.prototype.hasOwnProperty.call(presets, preset)) initial = presets[preset];
    }
    values.set(key, initial);
    return initial;
  },

  get(key) {
    if (!defs.has(key)) console.warn(`settings.get("${key}") before define()`);
    return values.get(key);
  },

  set(key, value) {
    if (!defs.has(key)) {
      console.warn(`settings.set("${key}") before define(); defining it now`);
      defs.set(key, { defaultValue: value, presets: null });
    }
    if (values.get(key) === value) return;
    values.set(key, value);
    persist();
    emit(key, value);
  },

  /** Subscribe to one key. Returns an unsubscribe function. */
  onChange(key, fn) {
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key).add(fn);
    return () => listeners.get(key).delete(fn);
  },

  /** Subscribe to every change: fn(value, key). */
  onAnyChange(fn) {
    anyListeners.add(fn);
    return () => anyListeners.delete(fn);
  },

  /** Apply a quality preset to every setting that declares preset values. */
  applyPreset(preset) {
    if (!PRESETS.includes(preset)) throw new Error(`Unknown preset ${preset}`);
    for (const [key, def] of defs) {
      if (def.presets && Object.prototype.hasOwnProperty.call(def.presets, preset)) {
        this.set(key, def.presets[preset]);
      }
    }
    this.set('quality.preset', preset);
  },

  /** Forget every stored value and go back to defaults (reloads the page). */
  reset() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
    location.reload();
  },

  keys() {
    return [...defs.keys()];
  },
};

/** True when the user (or URL) has already chosen a preset; main.js auto-detects otherwise. */
export const hasStoredPreset = Object.prototype.hasOwnProperty.call(stored, 'quality.preset');

settings.define('quality.preset', 'medium');
