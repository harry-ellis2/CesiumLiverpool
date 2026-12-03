// Feature modules, loaded in this order by main.js. Order matters only for
// the default order of things that don't set their own section `order`.
// Each path is relative to js/main.js.
export const FEATURES = [
  { id: 'performance', path: './features/performance.js' }, // quality presets, FPS, resolution
  { id: 'tilesets', path: './features/tilesets.js' }, // Liverpool 3D tiles + terrain
  { id: 'lighting', path: './features/lighting.js' }, // time of day, sun, shadows, sky, post FX
  { id: 'weather', path: './features/weather.js' }, // live / preset weather, rain, snow, fog, clouds
  { id: 'water', path: './features/water.js' }, // animated Mersey + docks water
  { id: 'birds', path: './features/birds.js' }, // seagull flocks
  { id: 'traffic', path: './features/traffic.js' }, // simulated vehicles on major roads
  { id: 'navigation', path: './features/navigation.js' }, // landmarks, search, camera modes, help
  { id: 'datasets', path: './features/datasets.js' }, // LSOA deprivation, air quality, city-data API
  { id: 'live', path: './features/live.js' }, // live buses / trains / aircraft / vessels (needs API)
  { id: 'geojson', path: './features/geojson.js' }, // original OSM layers
];
