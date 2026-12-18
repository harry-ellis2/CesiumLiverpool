// The tour file (data/tours.json): reading, checking and the camera pose of a
// stop. Pure, so the tests can check every stop against the city model.
//
// A stop says what it looks at and from where, rather than giving a camera
// position, so the landmark is always in the middle of the picture:
//   {
//     "title": "Royal Liver Building",
//     "text": ["Short fact.", "Another."],
//     "target": { "lon": -2.9958, "lat": 53.4058, "height": 100 },   // ellipsoid metres
//     "view": { "heading": 75, "pitch": -8, "range": 320 },          // degrees, metres
//     "hour": 19, "weather": "cloudy",                               // optional
//     "sources": ["https://..."]
//   }

import { poseLookingAt, distance } from './path.js';

export const TILE_IDS = { ne: 'North Liverpool', se: 'South Liverpool', nw: 'North Wirral', sw: 'South Wirral' };
const WEATHER = ['sunny', 'cloudy', 'rain', 'snow', 'fog', 'storm'];

export const stopPose = (stop) => poseLookingAt(stop.target, stop.view);
export const stopText = (stop) => stop.text.join(' ');

/** Problems with the tour file, as readable strings (empty when it is fine). */
export function checkTours(data) {
  const bad = [];
  const ids = new Set();
  if (!Array.isArray(data?.tours) || !data.tours.length) return ['no tours'];
  for (const t of data.tours) {
    const at = `tour "${t.id ?? t.title}"`;
    if (!/^[a-z0-9-]+$/.test(t.id || '')) bad.push(`${at}: bad id`);
    if (ids.has(t.id)) bad.push(`${at}: id used twice`);
    ids.add(t.id);
    for (const k of ['title', 'blurb', 'icon']) if (!t[k]) bad.push(`${at}: no ${k}`);
    if (!t.tiles?.length || t.tiles.some((id) => !TILE_IDS[id])) bad.push(`${at}: bad tiles`);
    if (!(t.hour >= 0 && t.hour < 24)) bad.push(`${at}: bad hour`);
    if (!WEATHER.includes(t.weather)) bad.push(`${at}: bad weather`);
    if (!Array.isArray(t.stops) || t.stops.length < 6 || t.stops.length > 10) bad.push(`${at}: should have 6 to 10 stops`);
    (t.stops || []).forEach((s, i) => {
      const here = `${at}, stop ${i + 1} (${s.title})`;
      if (!s.title) bad.push(`${here}: no title`);
      if (!Array.isArray(s.text) || s.text.length < 2 || s.text.length > 3) bad.push(`${here}: should have 2 or 3 sentences`);
      else if (s.text.some((x) => !/[.!?]$/.test(x) || x.length > 220)) bad.push(`${here}: sentence too long, or not finished`);
      if (!s.sources?.length || s.sources.some((u) => !/^https:\/\//.test(u))) bad.push(`${here}: no sources`);
      const g = s.target, v = s.view;
      if (![g?.lon, g?.lat, g?.height, v?.heading, v?.pitch, v?.range].every(Number.isFinite)) return bad.push(`${here}: target or view is incomplete`);
      if (v.pitch > 10 || v.pitch < -89) bad.push(`${here}: odd pitch`);
      if (v.range < 30 || v.range > 3000) bad.push(`${here}: odd range`);
      if (s.hour !== undefined && !(s.hour >= 0 && s.hour < 24)) bad.push(`${here}: bad hour`);
      if (s.weather !== undefined && !WEATHER.includes(s.weather)) bad.push(`${here}: bad weather`);
      return undefined;
    });
  }
  return bad;
}

/** Rough length of a tour on foot, as the crow flies between its stops (m). */
export function tourMetres(tour) {
  let m = 0;
  for (let i = 1; i < tour.stops.length; i++) m += distance({ ...tour.stops[i - 1].target, height: 0 }, { ...tour.stops[i].target, height: 0 });
  return m;
}

/**
 * How much room a camera pose has: the least height (m) of the camera above the
 * roofs and trees within `radius`, and the share of the line from the camera
 * to the target that is free of them.
 */
export function poseClearance(terrain, pose, target, { radius = 12 } = {}) {
  const [x, y] = terrain.frame.toLocal(pose.lon, pose.lat);
  let above = Infinity;
  for (let dx = -radius; dx <= radius; dx += 4) {
    for (let dy = -radius; dy <= radius; dy += 4) {
      const s = terrain.surfaceXY(x + dx, y + dy);
      if (Number.isFinite(s)) above = Math.min(above, pose.height - s);
    }
  }
  const [tx, ty] = terrain.frame.toLocal(target.lon, target.lat);
  const steps = Math.max(10, Math.ceil(Math.hypot(tx - x, ty - y) / 4));
  let free = 1;
  for (let i = 1; i < steps; i++) {
    const s = i / steps;
    const h = pose.height + (target.height - pose.height) * s;
    const top = terrain.surfaceXY(x + (tx - x) * s, y + (ty - y) * s);
    if (Number.isFinite(top) && top > h + 1) {
      free = s;
      break;
    }
  }
  return { above, free, metresShort: (1 - free) * Math.hypot(tx - x, ty - y) };
}
