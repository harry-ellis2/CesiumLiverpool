// Small pure helpers shared by the city data features. No Cesium.

/** Marker size in pixels: the area grows with the value, so the size is sqrt-scaled. */
export function markerSize(value, max, { min = 5, top = 22 } = {}) {
  if (!Number.isFinite(value) || value <= 0 || !(max > 0)) return min;
  return min + (top - min) * Math.sqrt(Math.min(1, value / max));
}
