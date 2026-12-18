// Feature modules, loaded in this order by main.js. Order matters only for
// the default order of things that don't set their own section `order`.
// Each path is relative to js/main.js.
//
// `sections` lists the panel sections each feature creates, copied from its
// ui.section(id, title, { icon, group, order }) calls, so the panel can show
// them greyed out before the modules load. tests/loading.test.mjs checks them
// against the feature files: change both together. A section that two features
// add rows to (performance) is listed under the one that loads first. Features
// with no section (palette, webswing) give a `title` for the loading bar.
const s = (id, title, icon, group, order) => ({ id, title, icon, group, order });

/** The name to show for a feature while it loads. */
export const featureLabel = (f) => f.title ?? f.sections?.[0]?.title ?? f.id;

export const FEATURES = [
  // quality presets, FPS, resolution
  {
    id: 'performance',
    path: './features/performance.js',
    sections: [
      s('quality', 'Quality', '🎚️', 'explore', 5),
      s('performance', 'Performance & Quality', '⚙️', 'system', 90),
    ],
  },
  // Liverpool 3D tiles + terrain
  { id: 'tilesets', path: './features/tilesets.js', sections: [s('city', '3D City', '🏙️', 'explore', 10)] },
  // time of day, sun, shadows, sky, post FX
  { id: 'lighting', path: './features/lighting.js', sections: [s('lighting', 'Time & Lighting', '☀️', 'environment', 30)] },
  // live / preset weather, rain, snow, fog, clouds
  { id: 'weather', path: './features/weather.js', sections: [s('weather', 'Weather', '🌦️', 'environment', 35)] },
  // animated Mersey + docks water
  { id: 'water', path: './features/water.js', sections: [s('water', 'Water', '🌊', 'environment', 40)] },
  // flood / sea-level-rise / tide surge scenarios
  { id: 'flood', path: './features/flood.js', sections: [s('flood', 'Flood scenarios', '🚨', 'environment', 42)] },
  // model trees replacing the scanned ones
  { id: 'trees', path: './features/trees.js', sections: [s('trees', 'Trees', '🌳', 'environment', 47)] },
  // seagull flocks
  { id: 'birds', path: './features/birds.js', sections: [s('wildlife', 'Wildlife', '🕊️', 'environment', 45)] },
  // simulated vehicles on major roads
  { id: 'traffic', path: './features/traffic.js', sections: [s('traffic', 'Traffic', '🚗', 'life', 50)] },
  // boats, street lamps and other ambient models
  { id: 'streetlife', path: './features/streetlife.js', sections: [s('streetlife', 'Street life', '🚢', 'life', 52)] },
  // landmarks, search, camera modes, help
  {
    id: 'navigation',
    path: './features/navigation.js',
    sections: [
      s('places', 'Places & Navigation', '📍', 'explore', 20),
      s('help', 'Help', '❓', 'system', 95),
    ],
  },
  // distance / area / height / point measurement
  { id: 'measure', path: './features/measure.js', sections: [s('measure', 'Measure', '📏', 'tools', 25)] },
  // LSOA deprivation, air quality, city-data API
  { id: 'datasets', path: './features/datasets.js', sections: [s('data', 'City Data', '📊', 'data', 55)] },
  // rooftop solar analysis (ported from the dashboard)
  { id: 'solar', path: './features/solar.js', sections: [s('solar', 'Solar Rooftops', '🔆', 'data', 56)] },
  // live buses / trains / aircraft / vessels (needs API)
  { id: 'live', path: './features/live.js', sections: [s('live', 'Live Transport', '🛰️', 'travel', 58)] },
  // bus routes + rail lines/stations overlays
  { id: 'transit', path: './features/transit.js', sections: [s('transit', 'Public Transport Network', '🚆', 'travel', 59)] },
  // original OSM layers
  { id: 'geojson', path: './features/geojson.js', sections: [s('osm', 'Map Layers (OpenStreetMap)', '🗺️', 'data', 60)] },
  // saved views and settings
  { id: 'snapshots', path: './features/snapshots.js', sections: [s('snapshots', 'Saved views', '🔖', 'explore', 21)] },
  // guided tours, camera path editor, video recording
  { id: 'tours', path: './features/tours.js', sections: [s('tours', 'Tours', '🎬', 'explore', 22)] },
  // photo mode: high-resolution stills, framing guides, filters
  { id: 'photo', path: './features/photo.js', sections: [s('photo', 'Photo mode', '📷', 'explore', 23)] },
  // elevation profile, line of sight, viewshed, sun hours
  { id: 'analysis', path: './features/analysis.js', sections: [s('analysis', 'Site analysis', '🔭', 'tools', 26)] },
  // place buildings, trees and street furniture; save and compare schemes
  { id: 'planner', path: './features/planner.js', sections: [s('planner', 'Planner', '🏗️', 'tools', 27)] },
  // import GeoJSON / KML / GPX / CSV, draw annotations, export
  { id: 'mydata', path: './features/mydata.js', sections: [s('mydata', 'My data & notes', '📥', 'tools', 28)] },
  // walking, cycling and driving routes; travel-time areas
  { id: 'routing', path: './features/routing.js', sections: [s('routing', 'Route planner', '🧭', 'travel', 61)] },
  // Census 2021 maps and neighbourhood profiles
  { id: 'census', path: './features/census.js', sections: [s('census', 'Census & neighbourhoods', '👥', 'data', 54)] },
  // command palette (Ctrl+K) and keyboard shortcuts
  { id: 'palette', path: './features/palette.js', title: 'Command palette', sections: [] },
  // minimap, compass, scale bar and coordinates
  { id: 'mapui', path: './features/mapui.js', sections: [s('mapui', 'Map display', '🧭', 'system', 85)] },
  // building explorer: heights, ages, uses, tallest list
  { id: 'buildings', path: './features/buildings.js', sections: [s('buildings', 'Building explorer', '🏢', 'data', 53)] },
  // street-level crime (data.police.uk)
  { id: 'crime', path: './features/crime.js', sections: [s('crime', 'Street crime', '🚨', 'data', 62)] },
  // listed buildings, conservation areas, brownfield land
  { id: 'heritage', path: './features/heritage.js', sections: [s('heritage', 'Heritage and land', '🏛️', 'data', 57)] },
  // traffic count points and their history (DfT)
  { id: 'counts', path: './features/counts.js', sections: [s('counts', 'Traffic counts', '🚦', 'travel', 64)] },
  // food hygiene ratings (FSA)
  { id: 'food', path: './features/food.js', sections: [s('food', 'Food hygiene', '🍽️', 'data', 63)] },
  // tide, river and rain gauges, flood warnings (Environment Agency)
  { id: 'tides', path: './features/tides.js', sections: [s('tides', 'Tides and rivers', '🌊', 'environment', 43)] },
  // Wikipedia articles and photos near the view
  { id: 'nearby', path: './features/nearby.js', sections: [s('nearby', 'Nearby on Wikipedia', '📖', 'explore', 24)] },
  // Liverpool through time: lost landmarks on a timeline
  { id: 'history', path: './features/history.js', sections: [s('history', 'Liverpool through time', '🕰️', 'explore', 13)] },
  // x-ray view of the tunnels and underground railway
  { id: 'underground', path: './features/underground.js', sections: [s('underground', 'Underground', '🚇', 'explore', 12)] },
  // landmark hunt (click where it is)
  { id: 'quiz', path: './features/quiz.js', sections: [s('quiz', 'Landmark hunt', '🔎', 'play', 71)] },
  // drive a car through the city
  { id: 'drive', path: './features/drive.js', sections: [s('drive', 'Drive', '🚗', 'play', 70)] },
  // ambient sound that follows the view, time and weather
  { id: 'sound', path: './features/sound.js', sections: [s('sound', 'Sound', '🔊', 'environment', 48)] },
  // wind streamlines flowing around the buildings
  { id: 'windflow', path: './features/windflow.js', sections: [s('windflow', 'Wind flow', '🌬️', 'environment', 37)] },
  // fireworks and a drone show at the Pier Head
  { id: 'skyshow', path: './features/skyshow.js', sections: [s('skyshow', 'Sky show', '🎆', 'play', 72)] },
  // Konami code: first-person web-slinging
  { id: 'webswing', path: './features/webswing.js', title: 'Web-slinging', sections: [] },
  // detailed 3D building models in place of the scan (Royal Liver Building)
  { id: 'models', path: './features/models.js', sections: [s('models', 'Building models', '🏤', 'explore', 11)] },
];
