// Street-level crime: the grid of areas asked for, and grouping and counting
// what data.police.uk returns. No Cesium, so the tests use it too.
//
// The police publish each crime at one of a set of anonymous map points (the
// middle of a street, a park, a station...), never at the address, so many
// crimes share a point. A point here is one of those places, with its crimes.

/** The categories data.police.uk uses (from /api/crime-categories, 2026-10). */
export const CATEGORIES = [
  { id: 'anti-social-behaviour', name: 'Anti-social behaviour' },
  { id: 'bicycle-theft', name: 'Bicycle theft' },
  { id: 'burglary', name: 'Burglary' },
  { id: 'criminal-damage-arson', name: 'Criminal damage and arson' },
  { id: 'drugs', name: 'Drugs' },
  { id: 'other-theft', name: 'Other theft' },
  { id: 'possession-of-weapons', name: 'Possession of weapons' },
  { id: 'public-order', name: 'Public order' },
  { id: 'robbery', name: 'Robbery' },
  { id: 'shoplifting', name: 'Shoplifting' },
  { id: 'theft-from-the-person', name: 'Theft from the person' },
  { id: 'vehicle-crime', name: 'Vehicle crime' },
  { id: 'violent-crime', name: 'Violence and sexual offences' },
  { id: 'other-crime', name: 'Other crime' },
];
export const categoryName = (id) => CATEGORIES.find((c) => c.id === id)?.name || (id ? id.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()) : 'Unknown');

// About 2 km by 2 km at Liverpool. The busiest square in the city centre had
// about 800 crimes in 1.3 km² in a month, well under the API's 10,000 a request.
export const TILE = { lon: 0.03, lat: 0.018 };

/** Grid tiles covering a box { west, south, east, north }, nearest the centre first. */
export function tilesFor(box, tile = TILE) {
  const x0 = Math.floor(box.west / tile.lon), x1 = Math.floor(box.east / tile.lon);
  const y0 = Math.floor(box.south / tile.lat), y1 = Math.floor(box.north / tile.lat);
  const cx = (box.west + box.east) / 2, cy = (box.south + box.north) / 2;
  const out = [];
  for (let x = x0; x <= x1; x++)
    for (let y = y0; y <= y1; y++) {
      const t = { key: `${x}:${y}`, west: x * tile.lon, south: y * tile.lat, east: (x + 1) * tile.lon, north: (y + 1) * tile.lat };
      t.d = Math.hypot((t.west + t.east) / 2 - cx, ((t.south + t.north) / 2 - cy) * 1.67);
      out.push(t);
    }
  return out.sort((a, b) => a.d - b.d);
}

/** The API's poly parameter for a tile: 'lat,lng:lat,lng:...' (5 decimals). */
export function polyParam(t) {
  const f = (v) => (+v.toFixed(5)).toString();
  return [[t.south, t.west], [t.south, t.east], [t.north, t.east], [t.north, t.west]].map(([la, lo]) => `${f(la)},${f(lo)}`).join(':');
}

/** API crime -> { id, cat, lon, lat, street, outcome, outcomeDate, month } */
export function normalise(c) {
  return {
    id: c.id ?? c.persistent_id,
    cat: c.category || 'other-crime',
    lon: +c.location?.longitude,
    lat: +c.location?.latitude,
    street: (c.location?.street?.name || '').trim(),
    outcome: c.outcome_status?.category || '',
    outcomeDate: c.outcome_status?.date || '',
    month: c.month || '',
  };
}

/** Crimes from several tiles -> one list without repeats (a crime on a tile edge can come back twice). */
export function merge(lists) {
  const seen = new Map();
  for (const list of lists) for (const c of list) if (Number.isFinite(c.lon) && Number.isFinite(c.lat)) seen.set(c.id ?? `${c.lat},${c.lon},${c.cat}`, c);
  return [...seen.values()];
}

/** Crimes -> map points: [{ lon, lat, street, crimes }], biggest first. */
export function groupByPlace(crimes) {
  const by = new Map();
  for (const c of crimes) {
    const k = `${c.lat},${c.lon}`;
    let p = by.get(k);
    if (!p) by.set(k, (p = { lon: c.lon, lat: c.lat, street: c.street, crimes: [] }));
    p.crimes.push(c);
  }
  return [...by.values()].sort((a, b) => b.crimes.length - a.crimes.length);
}

/** Counts per category, largest first: [{ id, name, count }]. */
export function countByCategory(crimes) {
  const c = new Map();
  for (const x of crimes) c.set(x.cat, (c.get(x.cat) || 0) + 1);
  return [...c].map(([id, count]) => ({ id, name: categoryName(id), count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export const inBox = (box, lon, lat) => lon >= box.west && lon <= box.east && lat >= box.south && lat <= box.north;

/** '2026-10' -> 'October 2026' */
export function monthLabel(ym) {
  const m = /^(\d{4})-(\d\d)$/.exec(ym || '');
  if (!m) return ym || '';
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${months[+m[2] - 1]} ${m[1]}`;
}

/** 'On or near Parking Area' -> 'Parking Area'; keeps other names as they are. */
export const placeName = (street) => String(street || '').replace(/^on or near\s+/i, '').trim() || 'an unnamed place';
