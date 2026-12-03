// Shared geographic constants and helpers.

/** Liverpool city centre (Pier Head area). */
export const LIVERPOOL = { lon: -2.9916, lat: 53.4084 };

/**
 * Rough bounding box of the Liverpool + Wirral 3D tiles (degrees).
 * Use it to keep effects (birds, traffic, water...) inside the modelled area.
 */
export const BOUNDS = { west: -3.2, south: 53.3, east: -2.8, north: 53.5 };

/** Unreal/MetaLiverpool world origin (from city-data-framework conversions.py). */
export const UNREAL_ORIGIN = { lon: -3.007835, lat: 53.40871, height: 216.42 };

/** Load a JSON/GeoJSON file, with a readable error. */
export async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}
