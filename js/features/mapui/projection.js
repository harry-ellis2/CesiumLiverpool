// The overview map's projection: plain equirectangular, squeezed by
// cos(latitude) so the city has the right shape. No Cesium, so it can be tested.

export const EXTENT = { west: -3.2, south: 53.3, east: -2.8, north: 53.5 };
const K = Math.cos(((EXTENT.south + EXTENT.north) / 2) * (Math.PI / 180));
/** Width / height of the mapped area. */
export const ASPECT = ((EXTENT.east - EXTENT.west) * K) / (EXTENT.north - EXTENT.south);

/**
 * A w x h pixel view of the map. zoom 1 shows everything; centre is [lon, lat]
 * and is pulled in so the view doesn't run off the map.
 */
export function makeView({ w, h, zoom = 1, centre }) {
  const latSpan = EXTENT.north - EXTENT.south;
  const perLat = zoom * Math.min(h / latSpan, w / (latSpan * ASPECT)); // pixels per degree of latitude
  const perLon = perLat * K;
  const pull = (c, lo, hi, half) => (hi - lo <= 2 * half ? (lo + hi) / 2 : Math.max(lo + half, Math.min(hi - half, c)));
  const cx = pull(centre?.[0] ?? -3, EXTENT.west, EXTENT.east, w / 2 / perLon);
  const cy = pull(centre?.[1] ?? 53.4, EXTENT.south, EXTENT.north, h / 2 / perLat);
  return {
    centre: [cx, cy],
    toPx: (lon, lat) => [w / 2 + (lon - cx) * perLon, h / 2 - (lat - cy) * perLat],
    toLonLat: (x, y) => [cx + (x - w / 2) / perLon, cy - (y - h / 2) / perLat],
  };
}
