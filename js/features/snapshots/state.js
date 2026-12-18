// What a saved view remembers about the viewer, and putting it back. No Cesium
// and no DOM in here, so it can be tested.
//
// A view keeps the features that were on together with their options, and
// (separately) the time of day and weather. Graphics quality is never saved:
// that depends on the machine, not the view. Opening a view switches off every
// feature that isn't in it.

import { PRESETS } from '../../core/settings.js';

/** Settings groups that aren't part of a view: quality, input preferences and this feature's own. */
const NOT_IN_VIEWS = new Set(['quality', 'perf', 'render', 'webswing', 'palette', 'snapshots', 'nav', 'measure', 'photo', 'tours', 'lighting', 'weather']);
/** The user's own data rather than a look: which imported layers are showing. */
const PRIVATE = new Set(['mydata.layersOn']);
/** Time and weather. */
export const ENV_KEYS = ['lighting.mode', 'lighting.hour', 'lighting.day', 'lighting.timelapse', 'weather.mode'];
/** Switches that only change how some other feature looks. (With an "x.enabled" switch beside them this is worked out.) */
const OPTIONS = new Set(['transit.freight', 'transit.labels', 'osm.cluster', 'data.meta.heatmap', 'water.withoutTiles', 'analysis.trees', 'routing.ferry', 'routing.through']);
/** Features switched by a list with an "off" entry rather than a switch. */
const SELECTS = [{ key: 'water.quality', label: 'Water', off: 'off' }];

const group = (key) => key.slice(0, key.indexOf('.'));
const simple = (v) => typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 200);

/**
 * Keys that quality presets set. The store doesn't list them, but applyPreset()
 * writes through `this.set`, so running it against a stand-in that only takes
 * notes tells us without changing anything.
 */
export function presetKeys(settings) {
  const keys = new Set();
  try {
    for (const p of PRESETS) settings.applyPreset.call({ set: (k) => keys.add(k) }, p);
  } catch (err) {
    console.warn('[snapshots] could not tell quality settings apart', err);
  }
  return keys;
}

/**
 * Every switch that turns a feature or layer on: [{ key, label, section, off }].
 * Quality switches (set by presets) and options of other switches are left out,
 * and so are the 3D city areas: they are the map itself.
 */
export function featureSwitches(settings, sections, quality = presetKeys(settings)) {
  const toggles = sections.flatMap((s) => s.toggles.map((t) => ({ ...t, section: s.title })));
  const mains = toggles.filter((t) => t.key.endsWith('.enabled')).map((t) => t.key.slice(0, -'enabled'.length));
  const known = new Set(settings.keys());
  const out = [];
  for (const t of toggles) {
    if (t.disabled || quality.has(t.key) || OPTIONS.has(t.key) || NOT_IN_VIEWS.has(group(t.key)) || group(t.key) === 'tiles') continue;
    if (!t.key.endsWith('.enabled') && mains.some((m) => t.key.startsWith(m))) continue;
    if (!out.some((o) => o.key === t.key)) out.push({ key: t.key, label: t.label, section: t.section, off: false });
  }
  for (const s of SELECTS) if (known.has(s.key)) out.push({ ...s, section: s.label });
  return out;
}

const tileKeys = (settings, quality) => settings.keys().filter((k) => group(k) === 'tiles' && !quality.has(k) && typeof settings.get(k) === 'boolean');

/** { key: value } of every feature that is on, the options of those, and the city areas. */
export function captureFeatures(settings, sections) {
  const quality = presetKeys(settings);
  const switches = featureSwitches(settings, sections, quality);
  const isSwitch = new Set(switches.map((s) => s.key));
  const out = {};
  for (const k of tileKeys(settings, quality)) out[k] = settings.get(k);
  const on = switches.filter((s) => settings.get(s.key) !== s.off);
  for (const s of on) out[s.key] = settings.get(s.key);
  const groups = new Set(on.map((s) => group(s.key)));
  for (const k of settings.keys()) {
    if (groups.has(group(k)) && !isSwitch.has(k) && !quality.has(k) && !PRIVATE.has(k) && simple(settings.get(k))) out[k] = settings.get(k);
  }
  return out;
}

export function captureEnv(settings) {
  const known = new Set(settings.keys());
  const out = {};
  for (const k of ENV_KEYS) if (known.has(k)) out[k] = settings.get(k);
  if (out['lighting.mode'] === 'live') {
    // the slider's resting position means nothing while the clock is live
    delete out['lighting.hour'];
    delete out['lighting.day'];
  }
  if (!out['lighting.timelapse']) delete out['lighting.timelapse'];
  return out;
}

/** Set the features as saved: options first, then what goes off, then what comes on. Unknown keys are ignored. */
export function applyFeatures(settings, sections, features) {
  const quality = presetKeys(settings);
  const switches = featureSwitches(settings, sections, quality);
  const isSwitch = new Map(switches.map((s) => [s.key, s]));
  const known = new Set(settings.keys());
  const usable = (k) => known.has(k) && !NOT_IN_VIEWS.has(group(k)) && !PRIVATE.has(k) && !(quality.has(k) && !isSwitch.has(k)) && typeof features[k] === typeof settings.get(k);
  for (const k of Object.keys(features)) if (!isSwitch.has(k) && usable(k)) settings.set(k, features[k]);
  const on = (s) => Object.hasOwn(features, s.key) && usable(s.key) && features[s.key] !== s.off;
  for (const s of switches) if (!on(s)) settings.set(s.key, s.off);
  for (const s of switches) {
    // A list like "simple / animated / ocean" is also a quality level: if it is on already, leave the level alone.
    if (on(s) && (s.off === false || settings.get(s.key) === s.off)) settings.set(s.key, features[s.key]);
  }
}

export function applyEnv(settings, env) {
  const known = new Set(settings.keys());
  const full = { 'lighting.timelapse': false, ...env };
  if (full['lighting.mode'] === 'custom') full['lighting.day'] ??= 0;
  for (const k of ENV_KEYS) if (known.has(k) && Object.hasOwn(full, k) && typeof full[k] === typeof settings.get(k)) settings.set(k, full[k]);
}

/** Switch everything off. Returns what was on: [{ key, label, section, value }]. */
export function turnAllOff(settings, sections) {
  const was = [];
  for (const s of featureSwitches(settings, sections)) {
    const value = settings.get(s.key);
    if (value === s.off) continue;
    was.push({ ...s, value });
    settings.set(s.key, s.off);
  }
  if (settings.keys().includes('lighting.timelapse') && settings.get('lighting.timelapse')) {
    was.push({ key: 'lighting.timelapse', label: 'Time-lapse', section: 'Time & Lighting', value: true });
    settings.set('lighting.timelapse', false);
  }
  return was;
}

// ---- links ----

const round = (v, dp) => String(+v.toFixed(dp));
export const camParam = (c) => [round(c.lon, 5), round(c.lat, 5), Math.round(c.height), round(c.heading, 1), round(c.pitch, 1)].join(',');

/**
 * A link that opens a view on someone else's machine, through the existing
 * ?set=key:value,... and #cam=... parameters. Only what matters goes in: the
 * features that are on, their options, city areas that differ from a first
 * visit, and the time and weather.
 */
export function shareLink(base, view) {
  const all = { ...view.features, ...view.env };
  if (all['tiles.ne'] === true) delete all['tiles.ne']; // on for everyone unless switched off
  for (const k of ['tiles.se', 'tiles.nw', 'tiles.sw']) if (all[k] === false) delete all[k];
  const pairs = [];
  for (const [k, v] of Object.entries(all)) {
    // The parser splits on commas and turns "2021" into a number, so text like that can't travel in a link.
    if (typeof v === 'string' && (v === '' || v.includes(',') || v !== v.trim() || v === 'true' || v === 'false' || !Number.isNaN(Number(v)))) continue;
    pairs.push(`${k}:${encodeURIComponent(v)}`);
  }
  return `${base}${pairs.length ? `?set=${pairs.join(',')}` : ''}#cam=${camParam(view.camera)}`;
}
