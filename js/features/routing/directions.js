// Turn-by-turn directions and everything else written out as text: steps,
// distances, durations, GPX. Pure functions, so tests/routing.test.mjs can
// check them without a map.

export function formatDistance(m) {
  if (m < 97.5) return `${Math.max(5, Math.round(m / 5) * 5)} m`;
  if (m < 995) return `${Math.round(m / 10) * 10} m`;
  return `${(m / 1000).toFixed(m < 9950 ? 1 : 0)} km`;
}

export function formatTime(s) {
  const min = Math.max(1, Math.round(s / 60));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
export const compass = (bearing) => COMPASS[Math.round((((bearing % 360) + 360) % 360) / 45) % 8];

/** Change of direction in degrees, -180..180, positive to the right. */
export const turnAngle = (from, to) => ((((to - from) % 360) + 540) % 360) - 180;

export function turnWord(angle) {
  const a = Math.abs(angle), side = angle > 0 ? 'right' : 'left';
  if (a < 20) return null; // straight on
  if (a < 50) return `Bear ${side}`;
  if (a < 130) return `Turn ${side}`;
  if (a < 168) return `Turn sharp ${side}`;
  return 'Turn back';
}

const ORDINAL = ['', '1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th'];
const ICONS = [[20, '↑', '↑'], [50, '↗', '↖'], [130, '→', '←'], [168, '↘', '↙'], [181, '↓', '↓']];
const turnIcon = (angle) => ICONS.find(([max]) => Math.abs(angle) < max)[angle >= 0 ? 1 : 2];

const UNNAMED = {
  footway: 'the footpath', pedestrian: 'the footpath', corridor: 'the indoor walkway', path: 'the path', bridleway: 'the bridleway',
  cycleway: 'the cycle path', steps: 'the steps', track: 'the track', service: 'the access road',
};
/** What to call a street in a sentence. */
export const streetName = (p) => p.name || UNNAMED[p.cls] || (/_link$/.test(p.cls) ? 'the slip road' : 'the road');

const keyOf = (p) =>
  [p.ferry && 'ferry', p.tunnel && !p.footTunnel && 'tunnel', p.push && 'push', p.cls === 'steps' && 'steps', streetName(p)].filter(Boolean).join(':');

/**
 * Pieces of a route, in order, to steps.
 * piece: { name, cls, len, time, in, out, choice, lon, lat, roundabout, exits, tunnel, toll, timed, ferry, push }
 *   in / out   bearings at its start and end
 *   choice     whether another street could have been taken at its start
 *   exits      (roundabout pieces) 1 if a road leaves the roundabout at its far end
 * @returns {[{ type, text, icon, note, len, time, at, lon, lat }]}
 */
export function makeSteps(pieces, { mode = 'walk', from = '', to = '' } = {}) {
  // 1. runs of the same street
  const runs = [];
  for (const p of pieces) {
    const last = runs[runs.length - 1];
    const key = p.roundabout && mode !== 'walk' ? 'roundabout' : keyOf(p);
    if (last && last.key === key && (key === 'roundabout' || !p.choice || Math.abs(turnAngle(last.out, p.in)) < 45)) {
      last.len += p.len;
      last.time += p.time;
      last.out = p.out;
      last.exits += p.exits || 0;
      last.toll ||= p.toll;
      last.timed ||= p.timed;
      continue;
    }
    runs.push({ ...p, key, exits: p.exits || 0 });
  }

  // 2. fold away the crumbs: a few metres of kerb or crossing isn't a step
    const list = [];
  runs.forEach((r, i) => {
    const last = list[list.length - 1];
    const small = r.len < (r.name || mode === 'drive' ? 12 : 28) && r.key !== 'roundabout' && !r.ferry && r.cls !== 'steps';
    if (small && last && i < runs.length - 1) {
      last.len += r.len; // the next turn is measured from the street before it
      last.time += r.time;
      last.crumbs = true;
    } else if (last?.crumbs && last.key === r.key && Math.abs(turnAngle(last.out, r.in)) < 45) {
      last.len += r.len; // back on the same street, still heading the same way
      last.time += r.time;
      last.out = r.out;
      last.crumbs = false;
    } else list.push({ ...r });
  });

  // 3. words
  const steps = [];
  let at = 0;
  const add = (r, step) => {
    const notes = [];
    if (r.toll && !r.ferry) notes.push(r.tunnel ? 'toll tunnel' : 'toll');
    if (r.timed && !r.ferry) notes.push('not open at all hours');
    if (r.ferry) notes.push('about hourly; timetable and fares at merseyferries.co.uk');
    steps.push({ ...step, note: notes.join(', '), len: r.len, time: r.time, at, lon: r.lon, lat: r.lat });
    at += r.len;
  };
  for (let i = 0; i < list.length; i++) {
    const r = list[i], prev = list[i - 1];
    const name = streetName(r);
    if (r.key === 'roundabout') {
      const next = list[i + 1];
      if (!next) {
        add(r, { type: 'roundabout', icon: '↻', text: 'Join the roundabout' });
        continue;
      }
      const exit = ORDINAL[r.exits] ? `take the ${ORDINAL[r.exits]} exit` : 'leave';
      add({ ...next, lon: r.lon, lat: r.lat, len: r.len + next.len, time: r.time + next.time }, { type: 'roundabout', icon: '↻', text: `At the roundabout, ${exit} onto ${streetName(next)}` });
      i++; // the exit road belongs to this step
      continue;
    }
    if (r.ferry) {
      add(r, { type: 'ferry', icon: '⛴', text: `Take the ${r.name || 'ferry'} across the river` });
      continue;
    }
    if (!prev) {
      const head = `${r.push ? 'push your bike' : 'head'} ${compass(r.in)} along ${name}`;
      add(r, { type: 'depart', icon: '●', text: from ? `From ${from}, ${head}` : head[0].toUpperCase() + head.slice(1) });
      continue;
    }
    const angle = turnAngle(prev.out, r.in);
    const word = turnWord(angle);
    let text;
    if (r.cls === 'steps') text = `${word ? `${word} and take` : 'Take'} the steps`;
    else if (r.tunnel && r.toll && !prev.tunnel) text = `${word ? `${word} into` : 'Enter'} the ${name.replace(/\s*\(.*\)/, '')} tunnel`;
    else if (r.push && !prev.push) text = `${word ? `${word} and push` : 'Push'} your bike along ${name}`;
    else if (prev.name && prev.name === r.name) text = word ? `${word} to stay on ${name}` : `Continue along ${name}`;
    else text = `${word || 'Continue'} onto ${name}`;
    add(r, { type: 'turn', icon: r.cls === 'steps' ? '▤' : turnIcon(angle), text });
  }
  steps.push({ type: 'arrive', icon: '◆', text: `Arrive${to ? ` at ${to}` : ''}`, note: '', len: 0, time: 0, at });
  return steps;
}

/** The steps as plain text, for the clipboard. */
export function stepsAsText(route, { title = 'Route', mode = 'walk' } = {}) {
  const how = { walk: 'on foot', cycle: 'by bike', drive: 'by car' }[mode];
  const climb = route.covered > 0 ? `, ${Math.round(route.up)} m up, ${Math.round(route.down)} m down` : '';
  return [
    `${title} (${how})`,
    `${formatDistance(route.distance)}, about ${formatTime(route.time)}${climb}`,
    '',
    ...route.steps.map((s, i) => `${i + 1}. ${s.text}${s.note ? ` (${s.note})` : ''}${s.len >= 1 ? ` - ${formatDistance(s.len)}` : ''}`),
    '',
    'Times are estimates without live traffic. Map data: OpenStreetMap contributors.',
  ].join('\n');
}

const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

/**
 * GPX 1.1 with one track, and the stops as waypoints.
 * points: [[lon, lat, elevation?]], stops: [{ lon, lat, label }]
 */
export function toGPX({ name, points, stops = [] }) {
  const pos = (lon, lat) => `lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="MetaLiverpool route planner" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${xml(name)}</name><copyright author="OpenStreetMap contributors"><license>https://www.openstreetmap.org/copyright</license></copyright></metadata>`,
    ...stops.map((s) => `  <wpt ${pos(s.lon, s.lat)}><name>${xml(s.label)}</name></wpt>`),
    `  <trk><name>${xml(name)}</name><trkseg>`,
    ...points.map(([lon, lat, h]) => `    <trkpt ${pos(lon, lat)}>${Number.isFinite(h) ? `<ele>${h.toFixed(1)}</ele>` : ''}</trkpt>`),
    '  </trkseg></trk>',
    '</gpx>',
    '',
  ].join('\n');
}
