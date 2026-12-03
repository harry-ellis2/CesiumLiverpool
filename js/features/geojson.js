// The original OpenStreetMap GeoJSON layers in resources/ (points of interest,
// roads, railways, waterways, ward boundaries...). Ported from the old
// index.html, with: point clustering, cheap point markers instead of pin
// billboards, an info panel for clicked features, working Select/Deselect
// buttons, and a cost warning on the very large roads layer.

const LAYERS = [
  { id: 'education', name: 'Education facilities', url: 'resources/Education_Facilities_(Points).geojson', color: '#4dabf7' },
  { id: 'financial', name: 'Financial services', url: 'resources/Financial_Services_(Points).geojson', color: '#ffd43b' },
  { id: 'health', name: 'Health facilities', url: 'resources/Health_Facilities_(Points).geojson', color: '#ff6b6b' },
  { id: 'poi', name: 'Points of interest', url: 'resources/Points_of_Interest.geojson', color: '#b197fc', cost: 'medium' },
  { id: 'ports', name: 'Sea ports', url: 'resources/Sea_Ports_(Points).geojson', color: '#3bc9db' },
  { id: 'railways', name: 'Railways', url: 'resources/Railways_(Lines).geojson', color: '#f783ac', cost: 'medium' },
  { id: 'roads', name: 'Roads (43 MB, slow)', url: 'resources/Roads_(Lines).geojson', color: '#ffa94d', cost: 'high' },
  { id: 'waterPoly', name: 'Waterways (areas)', url: 'resources/Waterways(Polygons).geojson', color: '#228be6', cost: 'medium' },
  { id: 'waterLines', name: 'Waterways (lines)', url: 'resources/Waterways_(Lines).geojson', color: '#339af0', cost: 'medium' },
  { id: 'wardsLiv', name: 'Wards – Liverpool', url: 'resources/Westminster_Wards_Liverpool.json', color: '#0fe580' },
  { id: 'wardsWir', name: 'Wards – Wirral', url: 'resources/Westminster_Wards_Wirral.json', color: '#63e6be' },
];

export default {
  id: 'geojson',
  title: 'OSM layers',

  async init(ctx) {
    const { Cesium, viewer, settings, ui, events, render } = ctx;

    for (const l of LAYERS) settings.define(`osm.${l.id}`, false);
    settings.define('osm.cluster', true, { presets: { low: true, medium: true, high: false } });

    const sec = ui.section('osm', 'Map Layers (OpenStreetMap)', { icon: '🗺️', order: 60 });
    const loaded = new Map(); // id -> dataSource
    const loading = new Set();

    function styleDataSource(ds, layer) {
      const color = Cesium.Color.fromCssColorString(layer.color);
      for (const e of ds.entities.values) {
        if (e.billboard) {
          // Pins are large textured billboards; a point is far cheaper to draw.
          e.billboard = undefined;
          e.point = new Cesium.PointGraphics({
            pixelSize: 8,
            color,
            outlineColor: Cesium.Color.BLACK.withAlpha(0.6),
            outlineWidth: 1,
            heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
            disableDepthTestDistance: 2000,
            scaleByDistance: new Cesium.NearFarScalar(500, 1.3, 20000, 0.6),
          });
        }
        if (e.polyline) {
          e.polyline.material = color;
          e.polyline.width = 2;
        }
        if (e.polygon) {
          e.polygon.material = color.withAlpha(0.35);
          e.polygon.outline = false;
        }
        e.__layerColor = color;
        e.__layerName = layer.name;
      }
    }

    function applyClustering(ds) {
      const c = ds.clustering;
      c.enabled = settings.get('osm.cluster');
      c.pixelRange = 40;
      c.minimumClusterSize = 3;
    }
    settings.onChange('osm.cluster', () => {
      for (const ds of loaded.values()) applyClustering(ds);
      render.request();
    });

    async function setLayer(layer, on, spinner, input) {
      if (on && !loaded.has(layer.id) && !loading.has(layer.id)) {
        loading.add(layer.id);
        spinner.style.display = 'inline-block';
        input.disabled = true;
        ui.status(`Loading ${layer.name}…`);
        try {
          const ds = await Cesium.GeoJsonDataSource.load(layer.url, { clampToGround: true });
          if (!settings.get(`osm.${layer.id}`)) return;
          styleDataSource(ds, layer);
          applyClustering(ds);
          await viewer.dataSources.add(ds);
          loaded.set(layer.id, ds);
          ui.status(`Loaded ${layer.name} (${ds.entities.values.length} features)`);
        } catch (err) {
          console.error('Error loading GeoJSON', layer.url, err);
          ui.status(`Failed to load ${layer.name}`);
          ui.toast(`Could not load ${layer.name}`, { kind: 'error' });
          settings.set(`osm.${layer.id}`, false);
        } finally {
          loading.delete(layer.id);
          spinner.style.display = 'none';
          input.disabled = false;
        }
      } else if (!on && loaded.has(layer.id)) {
        viewer.dataSources.remove(loaded.get(layer.id), true);
        loaded.delete(layer.id);
        ui.status(`Unloaded ${layer.name}`);
      }
      render.request();
    }

    for (const layer of LAYERS) {
      const { row, input } = sec.toggle(layer.name, `osm.${layer.id}`, { cost: layer.cost });
      row.prepend(ui.el('span', { class: 'swatch', style: `width:10px;height:10px;border-radius:2px;flex:none;background:${layer.color}` }));
      const spinner = ui.el('span', { class: 'spinner', style: 'display:none' });
      row.append(spinner);
      settings.onChange(`osm.${layer.id}`, (v) => setLayer(layer, v, spinner, input));
      if (settings.get(`osm.${layer.id}`)) setLayer(layer, true, spinner, input);
    }
    sec.buttons([
      { label: 'Select all', hint: 'Skips the slow roads layer', onClick: () => LAYERS.filter((l) => l.cost !== 'high').forEach((l) => settings.set(`osm.${l.id}`, true)) },
      { label: 'Deselect all', onClick: () => LAYERS.forEach((l) => settings.set(`osm.${l.id}`, false)) },
    ]);
    sec.toggle('Cluster nearby points', 'osm.cluster', { hint: 'Groups dense points into one marker. Much faster with many points.' });

    // ---- selection highlight + info panel ----
    const HIGHLIGHT = Cesium.Color.ORANGE;
    let selected = null;
    function restore() {
      if (!selected) return;
      const e = selected;
      if (e.point) e.point.color = e.__layerColor;
      if (e.polyline) e.polyline.material = e.__layerColor;
      if (e.polygon) e.polygon.material = e.__layerColor.withAlpha(0.35);
      selected = null;
    }
    events.on('pick', (picked) => {
      const entity = picked?.id instanceof Cesium.Entity ? picked.id : null;
      if (!entity || !entity.__layerColor) {
        restore();
        return;
      }
      restore();
      selected = entity;
      if (entity.point) entity.point.color = HIGHLIGHT;
      if (entity.polyline) entity.polyline.material = HIGHLIGHT;
      if (entity.polygon) entity.polygon.material = HIGHLIGHT.withAlpha(0.7);

      const props = {};
      const bag = entity.properties;
      if (bag) for (const name of bag.propertyNames) props[name] = bag[name]?.getValue(viewer.clock.currentTime);
      const title = props.name || props['name:en'] || props.WD13NM || props.amenity || entity.__layerName;
      ui.showInfo({ title, html: `<p class="muted">${ui.escape(entity.__layerName)}</p>${ui.propertiesTable(props)}` });
      render.request();
    });
  },
};
