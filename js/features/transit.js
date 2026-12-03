// Public transport network: rail lines, railway stations, bus routes and bus
// stations, drawn under the live vehicles (the dashboard's Travel page draws
// /standalone_rail_lines/geometry/ and /standalone_bus_route_patterns/geometry/
// the same way).
//
// Data
//   data/transit_rail.geojson   OSM rail lines (category, tunnel flag, services) + stations
//   data/transit_bus.geojson    OSM bus-route network (each street segment once, with the
//                               routes using it), route table, route stops, bus stations
//   Both are built offline by tools/build-transit.mjs. When the server's transport
//   proxy is configured (/config.json), rail lines come from the MetaLiverpool API
//     GET /proxy/transport/standalone_rail_lines/geometry/?dataset_category=standalone&geometry_type=LineString
//   and fall back to the offline file. The API's bus-route patterns are keyed by an
//   internal route_id with no route number, name or operator, so bus routes always
//   come from the offline file.
//
// Rendering (nothing animates: the feature never forces continuous rendering)
//   rail lines   ONE GroundPolylinePrimitive (per-instance colour, draped on tiles + globe)
//   tunnels      one dashed 3D polyline Primitive per line colour (at most six), at baked
//                surface heights, with a depth-fail appearance so they read as "seen
//                through the ground" (a draped line would vanish under the opaque Mersey)
//   bus routes   ONE GroundPolylinePrimitive, rebuilt only when the route/operator filter changes
//   markers      PointPrimitiveCollections; names in ONE LabelCollection with a display distance
// Highlighting a clicked line or route edits per-instance colour/width attributes
// in place (no rebuild). Every layer is destroyed when switched off.

const DATA = { rail: 'data/transit_rail.geojson', bus: 'data/transit_bus.geojson' };
const API_RAIL = 'proxy/transport/standalone_rail_lines/geometry/?dataset_category=standalone&geometry_type=LineString';

// Line colours. Merseyrail Northern / Wirral and the City Line use the `colour`
// tags of their OSM route relations (Merseytravel map colours); other rail is grey.
const CATS = {
  northern: { label: 'Merseyrail Northern Line', color: '#036ebc', width: 4 },
  wirral: { label: 'Merseyrail Wirral Line', color: '#00a654', width: 4 },
  city: { label: 'City Line', color: '#ed1c24', width: 3.5 },
  borderlands: { label: 'Borderlands Line', color: '#a463c8', width: 3 },
  mainline: { label: 'Other passenger rail', color: '#b7bdc7', width: 3 },
  freight: { label: 'Freight / non-passenger', color: '#707683', width: 2 },
};
const CAT_ORDER = Object.keys(CATS);
// Bus operators (brand-ish colours, chosen to stay clear of the rail colours).
const OPERATORS = {
  Arriva: '#2ec4b6',
  Stagecoach: '#f58220',
  'Huyton Travel': '#e84393',
  'A2B Travel': '#a66cff',
  'Hattons Travel': '#f6c445',
  'Aintree Coachline': '#9ccc65',
};
const OTHER_OPERATOR = '#c0c6cf';
const BUS_STATION_COLOR = '#2ec4b6';
const TUNNEL_SWATCH = 'repeating-linear-gradient(90deg,#c9ced6 0 5px,transparent 5px 8px)';

const MARKER_LIFT = 4; // m above the baked ground for point markers
const TUNNEL_LIFT = 1.5; // m above the baked surface for tunnel lines
const FALLBACK_H = 60; // m, lines when GroundPolylinePrimitive is unsupported; API tunnels with no match
const LABEL_FAR = 7000; // m, labels hide beyond this camera distance
const MAJOR_STATION_SERVICES = 8;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const opColor = (op) => OPERATORS[op] || OTHER_OPERATOR;
/** Readable text colour on a CSS colour. */
function inkOn(css, Cesium) {
  const c = Cesium.Color.fromCssColorString(css) || Cesium.Color.GRAY;
  return 0.299 * c.red + 0.587 * c.green + 0.114 * c.blue > 0.6 ? '#111' : '#fff';
}
/** LineString / MultiLineString coordinates as arrays of [lon, lat, h?] with consecutive duplicates removed. */
function lineParts(geometry) {
  const g = geometry || {};
  const parts = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
  const out = [];
  for (const raw of parts) {
    if (!Array.isArray(raw)) continue;
    const pts = [];
    for (const c of raw) {
      if (!Array.isArray(c) || !finite(c[0]) || !finite(c[1])) continue;
      const last = pts[pts.length - 1];
      if (last && last[0] === c[0] && last[1] === c[1]) continue;
      pts.push(c);
    }
    if (pts.length >= 2) out.push(pts);
  }
  return out;
}
/** Rail category from a line name (API data has no service relations). */
function nameCategory(name) {
  const n = String(name || '');
  if (/Merseyrail Northern|^Northern Line|Hunts Cross East Junction to Southport/i.test(n)) return 'northern';
  if (/Wirral Line|Mersey Railway|Birkenhead and New Brighton|West Kirby/i.test(n)) return 'wirral';
  if (/Wrexham Central and Bidston|Borderlands/i.test(n)) return 'borderlands';
  if (/^City Line/i.test(n)) return 'city';
  return 'mainline';
}

export default {
  id: 'transit',
  title: 'Public transport network',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, events, render } = ctx;
    const { Cartesian3, Color, GeometryInstance, ColorGeometryInstanceAttribute } = Cesium;

    // ---- settings ----
    // Overlays are off until asked for. The Low preset switches every layer off;
    // Medium / High leave the user's choice alone (no preset value for them).
    settings.define('transit.rail', false, { presets: { low: false } });
    settings.define('transit.stations', false, { presets: { low: false } });
    settings.define('transit.labels', true, { presets: { low: false, medium: true, high: true } });
    settings.define('transit.tunnels', 'dashed'); // 'dashed' | 'hidden'
    settings.define('transit.freight', true);
    settings.define('transit.bus', false, { presets: { low: false } });
    settings.define('transit.busRoute', 'all'); // 'all' | '<ref>|<operator>'
    settings.define('transit.busOperator', 'all');
    settings.define('transit.busStations', false, { presets: { low: false } });
    const on = (k) => !!settings.get(k);

    // ---- styles (prefixed with the feature id) ----
    if (!document.getElementById('transit-style')) {
      document.head.append(
        ui.el('style', {
          id: 'transit-style',
          text: `
.transit-search { width: 100%; box-sizing: border-box; background: var(--bg-2); color: var(--text); border: 1px solid var(--bg-3); border-radius: 6px; padding: 4px 8px; font: inherit; font-size: 12px; }
.transit-status { color: var(--muted); font-size: 11px; line-height: 1.4; }
.transit-status .transit-err { color: var(--warn); }
.transit-chip { display: inline-block; padding: 1px 7px; border-radius: 10px; font-size: 11px; font-weight: 600; margin: 0 4px 4px 0; }
.transit-badge { display: inline-block; min-width: 22px; text-align: center; padding: 1px 5px; border-radius: 4px; font-weight: 700; font-size: 11px; flex: none; }
.transit-routes { display: flex; flex-direction: column; gap: 3px; max-height: 240px; overflow: auto; margin-top: 6px; }
.transit-route { display: flex; gap: 6px; align-items: center; text-align: left; background: var(--bg-3); color: var(--text); border: 0; border-radius: 6px; padding: 4px 6px; cursor: pointer; font: inherit; font-size: 12px; }
.transit-route:hover { background: var(--primary); }
.transit-route .transit-op { color: var(--muted); margin-left: auto; white-space: nowrap; font-size: 11px; }
.transit-actions { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 8px; }
.transit-actions .btn { width: auto; flex: 1 1 auto; }
.transit-muted { color: var(--muted); }`,
        }),
      );
    }

    // ---- data (loaded on first use, kept afterwards) ----
    let configPromise = null;
    function transportConfigured() {
      configPromise ??= fetch('config.json', { cache: 'no-store', signal: AbortSignal.timeout(4000) })
        .then((r) => (r.ok ? r.json() : {}))
        .then((j) => !!j?.proxies?.transport)
        .catch(() => false);
      return configPromise;
    }
    async function getJson(url, timeout = 15000) {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return res.json();
    }

    const myIds = new WeakSet();
    const pid = (o) => (myIds.add(o), o);

    let railPromise = null;
    let rail = null; // { lines, stations, services, source }
    function loadRail() {
      railPromise ??= (async () => {
        const json = await getJson(DATA.rail);
        const services = Array.isArray(json.services) ? json.services : [];
        const lines = [];
        const stations = [];
        for (const f of json.features || []) {
          const p = f.properties || {};
          if (p.kind === 'station') {
            const c = f.geometry?.coordinates;
            if (!Array.isArray(c) || !finite(c[0])) continue;
            stations.push({ name: p.name, op: p.op, c: (p.c || []).filter((k) => CATS[k]), s: p.s || [], lon: c[0], lat: c[1], h: finite(c[2]) ? c[2] : null });
          } else {
            for (const pts of lineParts(f.geometry)) lines.push({ pts, c: CATS[p.c] ? p.c : 'mainline', t: !!p.t, n: p.n || null, s: p.s || [] });
          }
        }
        const data = { lines, stations, services, source: 'OpenStreetMap (offline)' };
        if (await transportConfigured()) {
          try {
            const apiLines = apiRailLines(await getJson(API_RAIL, 10000), lines);
            if (apiLines.length) Object.assign(data, { lines: apiLines, source: 'MetaLiverpool API' });
          } catch (err) {
            console.warn('[transit] rail lines from the API failed, using offline data:', err.message);
            data.apiError = err.message;
          }
        }
        rail = data;
        delete errors.rail;
        return data;
      })();
      railPromise.catch(() => (railPromise = null)); // allow a retry
      return railPromise;
    }
    /** API rail lines -> our line records. Tunnel heights come from the nearest offline tunnel vertex. */
    function apiRailLines(body, offline) {
      const grid = new Map();
      const cell = (lon, lat) => `${Math.round(lon * 500)},${Math.round(lat * 800)}`; // ~140 m cells
      for (const l of offline) if (l.t) for (const p of l.pts) if (finite(p[2])) grid.set(cell(p[0], p[1]), p[2]);
      const heightNear = (lon, lat) => {
        for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
          const h = grid.get(`${Math.round(lon * 500) + dx},${Math.round(lat * 800) + dy}`);
          if (h !== undefined) return h;
        }
        return FALLBACK_H;
      };
      const out = [];
      for (const f of Array.isArray(body?.results) ? body.results : []) {
        const p = f?.properties || {};
        if (p.service_track === true) continue;
        const tunnel = p.tunnel === true;
        for (const pts of lineParts(f.geometry)) {
          out.push({ pts: tunnel ? pts.map(([lon, lat]) => [lon, lat, heightNear(lon, lat)]) : pts, c: nameCategory(p.name), t: tunnel, n: p.name || null, s: [] });
        }
      }
      return out;
    }

    let busPromise = null;
    let bus = null; // { routes, stops, lines, stations, byKey }
    function loadBus() {
      busPromise ??= (async () => {
        const json = await getJson(DATA.bus);
        const routes = (json.routes || []).map((r, i) => ({ ...r, i, key: `${r.ref}|${r.op}${r.k ? '~' + r.k : ''}`, color: r.colour && Color.fromCssColorString(r.colour) ? r.colour : opColor(r.op), lines: [] }));
        const stops = (json.stops || []).map((s, i) => ({ i, lon: s[0], lat: s[1], h: finite(s[2]) ? s[2] : null, name: s[3] || null, routes: [] }));
        for (const r of routes) for (const si of r.st || []) stops[si]?.routes.push(r.i);
        const lines = [];
        const stations = [];
        for (const f of json.features || []) {
          const p = f.properties || {};
          if (p.kind === 'bus_station') {
            const c = f.geometry?.coordinates;
            if (Array.isArray(c) && finite(c[0])) stations.push({ name: p.name || null, op: p.op || null, lon: c[0], lat: c[1], h: finite(c[2]) ? c[2] : null });
            continue;
          }
          const r = (p.r || []).filter((i) => routes[i]);
          for (const pts of lineParts(f.geometry)) {
            const li = lines.length;
            lines.push({ pts, r });
            for (const i of r) routes[i].lines.push(li);
          }
        }
        // Routes serving each bus station: any of their stops within 250 m.
        const M_LON = 111320 * Math.cos((53.4 * Math.PI) / 180);
        for (const st of stations) {
          const set = new Set();
          for (const s of stops) if (Math.hypot((s.lon - st.lon) * M_LON, (s.lat - st.lat) * 111320) < 250) s.routes.forEach((i) => set.add(i));
          st.routes = [...set].sort((a, b) => a - b);
        }
        const byKey = new Map(routes.map((r) => [r.key, r]));
        bus = { routes, stops, lines, stations, byKey };
        delete errors.bus;
        populateRouteControls();
        return bus;
      })();
      busPromise.catch(() => (busPromise = null));
      return busPromise;
    }

    // ---- scene objects ----
    const layer = {
      railSolid: null, // GroundPolylinePrimitive
      railIds: [],
      tunnels: [], // Primitive per category
      stationPoints: null,
      bus: null, // GroundPolylinePrimitive
      busIds: [],
      stopPoints: null,
      busStationPoints: null,
      labels: null,
    };
    const remove = (p) => {
      if (p && !p.isDestroyed?.()) scene.primitives.remove(p); // the collection destroys it
      return null;
    };

    // Async primitives finish building between frames: request renders until they are ready.
    let kickTimer = null;
    function kick() {
      clearInterval(kickTimer);
      const until = Date.now() + 20000;
      kickTimer = setInterval(() => {
        render.request();
        const pending = [layer.railSolid, layer.bus, ...layer.tunnels].filter((p) => p && !p.isDestroyed() && !p.ready);
        if (!pending.length) applyHighlight();
        if (!pending.length || Date.now() > until) {
          clearInterval(kickTimer);
          kickTimer = null;
          render.request();
        }
      }, 150);
    }

    const groundOk = () => Cesium.GroundPolylinePrimitive.isSupported(scene);
    /** One batched line primitive. items: [{ pts, color: Color, width, id }] */
    function lineBatch(items) {
      const ground = groundOk();
      const instances = items.map(
        (l) =>
          new GeometryInstance({
            geometry: ground
              ? new Cesium.GroundPolylineGeometry({ positions: Cartesian3.fromDegreesArray(l.pts.flatMap((p) => [p[0], p[1]])), width: l.width })
              : new Cesium.PolylineGeometry({
                  positions: Cartesian3.fromDegreesArrayHeights(l.pts.flatMap((p) => [p[0], p[1], FALLBACK_H])),
                  width: l.width,
                  vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT,
                }),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(l.color) },
            id: l.id,
          }),
      );
      return scene.primitives.add(
        ground
          ? new Cesium.GroundPolylinePrimitive({ geometryInstances: instances, appearance: new Cesium.PolylineColorAppearance(), classificationType: Cesium.ClassificationType.BOTH })
          : new Cesium.Primitive({ geometryInstances: instances, appearance: new Cesium.PolylineColorAppearance() }),
      );
    }

    // ---- rail ----
    function clearRail() {
      layer.railSolid = remove(layer.railSolid);
      layer.tunnels.forEach(remove);
      layer.tunnels = [];
      layer.railIds = [];
      if (highlight?.layer === 'rail') highlight = null;
    }
    async function drawRail() {
      clearRail();
      if (!on('transit.rail')) return updateUi();
      let data;
      try {
        data = await loadRail();
      } catch (err) {
        setError('rail', err);
        return;
      }
      clearRail(); // another toggle may have drawn meanwhile
      if (!on('transit.rail')) return updateUi();
      const freight = on('transit.freight');
      const tunnelStyle = settings.get('transit.tunnels');
      const solid = [];
      const tunnels = new Map(); // category -> lines
      // Draw order: grey first so coloured lines win where they overlap.
      const lines = data.lines.filter((l) => freight || l.c !== 'freight').sort((a, b) => CAT_ORDER.indexOf(b.c) - CAT_ORDER.indexOf(a.c));
      for (const l of lines) {
        if (l.t) {
          if (tunnelStyle === 'hidden') continue;
          if (!tunnels.has(l.c)) tunnels.set(l.c, []);
          tunnels.get(l.c).push(l);
          continue;
        }
        const cat = CATS[l.c];
        const color = Color.fromCssColorString(cat.color).withAlpha(l.c === 'freight' ? 0.8 : 0.95);
        const id = pid({ transit: 'rail', line: l, color, width: cat.width });
        solid.push({ pts: l.pts, color, width: cat.width, id });
        layer.railIds.push(id);
      }
      if (solid.length) layer.railSolid = lineBatch(solid);
      for (const [c, list] of tunnels) {
        const color = Color.fromCssColorString(CATS[c].color);
        const dash = (alpha) => Cesium.Material.fromType('PolylineDash', { color: color.withAlpha(alpha), gapColor: Color.TRANSPARENT, dashLength: 12 });
        const instances = list.map(
          (l) =>
            new GeometryInstance({
              geometry: new Cesium.PolylineGeometry({
                positions: Cartesian3.fromDegreesArrayHeights(l.pts.flatMap((p) => [p[0], p[1], (finite(p[2]) ? p[2] : 0) + TUNNEL_LIFT])),
                width: Math.max(2, CATS[c].width - 1),
                arcType: Cesium.ArcType.NONE,
                vertexFormat: Cesium.PolylineMaterialAppearance.VERTEX_FORMAT,
              }),
              id: pid({ transit: 'rail', line: l, tunnel: true }),
            }),
        );
        layer.tunnels.push(
          scene.primitives.add(
            new Cesium.Primitive({
              geometryInstances: instances,
              appearance: new Cesium.PolylineMaterialAppearance({ material: dash(0.95), translucent: true }),
              // Underground: drawn fainter where the ground (or the river) is in front.
              depthFailAppearance: new Cesium.PolylineMaterialAppearance({ material: dash(0.6), translucent: true }),
            }),
          ),
        );
      }
      kick();
      updateUi();
    }

    // ---- markers (rail stations, bus stations, route stops) + their labels ----
    const markerPos = (m) => Cartesian3.fromDegrees(m.lon, m.lat, (m.h ?? 0) + MARKER_LIFT);
    async function drawStations() {
      layer.stationPoints = remove(layer.stationPoints);
      if (on('transit.stations')) {
        try {
          await loadRail();
        } catch (err) {
          setError('rail', err);
        }
        layer.stationPoints = remove(layer.stationPoints);
        if (rail && on('transit.stations')) {
          const pts = (layer.stationPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection()));
          for (const st of rail.stations) {
            const major = st.s.length >= MAJOR_STATION_SERVICES;
            pts.add({
              position: markerPos(st),
              pixelSize: major ? 11 : 8,
              color: Color.WHITE,
              outlineColor: Color.fromCssColorString(CATS[st.c[0]]?.color || CATS.mainline.color),
              outlineWidth: 3,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
              distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, major ? 80000 : 30000),
              id: pid({ transit: 'station', station: st }),
            });
          }
        }
      }
      drawLabels();
      updateUi();
    }
    async function drawBusStations() {
      layer.busStationPoints = remove(layer.busStationPoints);
      if (on('transit.busStations')) {
        try {
          await loadBus();
        } catch (err) {
          setError('bus', err);
        }
        layer.busStationPoints = remove(layer.busStationPoints);
        if (bus && on('transit.busStations')) {
          const pts = (layer.busStationPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection()));
          for (const st of bus.stations) {
            pts.add({
              position: markerPos(st),
              pixelSize: 10,
              color: Color.fromCssColorString('#1d2b33'),
              outlineColor: Color.fromCssColorString(BUS_STATION_COLOR),
              outlineWidth: 3,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
              distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 30000),
              id: pid({ transit: 'busStation', station: st }),
            });
          }
        }
      }
      drawLabels();
      updateUi();
    }
    function drawLabels() {
      layer.labels = remove(layer.labels);
      if (!on('transit.labels')) return render.request();
      const items = [];
      if (layer.stationPoints && rail) for (const st of rail.stations) items.push({ m: st, text: st.name, id: { transit: 'station', station: st } });
      if (layer.busStationPoints && bus) for (const st of bus.stations) if (st.name) items.push({ m: st, text: st.name, id: { transit: 'busStation', station: st } });
      if (items.length) {
        const labels = (layer.labels = scene.primitives.add(new Cesium.LabelCollection({ scene })));
        const ddc = new Cesium.DistanceDisplayCondition(0, LABEL_FAR);
        const scale = new Cesium.NearFarScalar(800, 1, LABEL_FAR, 0.8);
        const bg = Color.fromCssColorString('#1b1a22').withAlpha(0.78);
        const pad = new Cesium.Cartesian2(5, 2);
        const offset = new Cesium.Cartesian2(0, -10);
        for (const it of items) {
          labels.add({
            position: markerPos(it.m),
            text: it.text,
            font: '600 11px Inter, "Segoe UI", sans-serif',
            fillColor: Color.WHITE,
            showBackground: true,
            backgroundColor: bg,
            backgroundPadding: pad,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            pixelOffset: offset,
            scaleByDistance: scale,
            distanceDisplayCondition: ddc,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            id: pid(it.id),
          });
        }
      }
      render.request();
    }

    // ---- bus routes ----
    function currentRoute() {
      const key = settings.get('transit.busRoute');
      return key && key !== 'all' && bus ? bus.byKey.get(key) || null : null;
    }
    function clearBus() {
      layer.bus = remove(layer.bus);
      layer.stopPoints = remove(layer.stopPoints);
      layer.busIds = [];
      if (highlight?.layer === 'bus') highlight = null;
    }
    async function drawBus() {
      clearBus();
      if (!on('transit.bus')) return updateUi();
      try {
        await loadBus();
      } catch (err) {
        setError('bus', err);
        return;
      }
      clearBus();
      if (!on('transit.bus')) return updateUi();
      const route = currentRoute();
      const opFilter = settings.get('transit.busOperator');
      const items = [];
      if (route) {
        const color = Color.fromCssColorString(route.color).withAlpha(0.95);
        for (const li of route.lines) {
          const id = pid({ transit: 'bus', line: bus.lines[li], routes: [route.i], color, width: 5 });
          items.push({ pts: bus.lines[li].pts, color, width: 5, id });
        }
        if (route.st?.length) {
          const pts = (layer.stopPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection()));
          const outline = Color.fromCssColorString(route.color);
          for (const si of route.st) {
            const s = bus.stops[si];
            if (!s) continue;
            pts.add({
              position: markerPos(s),
              pixelSize: 6,
              color: Color.WHITE,
              outlineColor: outline,
              outlineWidth: 2,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
              distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 12000),
              id: pid({ transit: 'stop', stop: s }),
            });
          }
        }
      } else {
        for (const l of bus.lines) {
          const rs = opFilter === 'all' ? l.r : l.r.filter((i) => bus.routes[i].op === opFilter);
          if (!rs.length) continue;
          // Colour: the operator running most of the routes on this street. Width: how many routes.
          const count = new Map();
          for (const i of rs) count.set(bus.routes[i].op, (count.get(bus.routes[i].op) || 0) + 1);
          const op = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
          const color = Color.fromCssColorString(opColor(op)).withAlpha(0.85);
          const width = Math.min(6, 1.5 + 1.1 * Math.log2(rs.length + 1));
          const id = pid({ transit: 'bus', line: l, routes: rs, color, width });
          items.push({ pts: l.pts, color, width, id });
        }
      }
      layer.busIds = items.map((it) => it.id);
      if (items.length) layer.bus = lineBatch(items);
      kick();
      updateUi();
    }

    // ---- highlight (per-instance attributes, no rebuild) ----
    let highlight = null; // { layer: 'rail' | 'bus', match(id) -> bool }
    let highlighted = null; // the layer whose attributes are currently modified
    const attrCache = new WeakMap(); // id -> instance attributes
    function attrsOf(prim, id) {
      let a = attrCache.get(id);
      if (!a) {
        a = prim.getGeometryInstanceAttributes(id);
        if (a) attrCache.set(id, a);
      }
      return a;
    }
    function paint(prim, ids, match) {
      if (!prim || prim.isDestroyed() || !prim.ready) return false;
      const scratch = new Color();
      for (const id of ids) {
        const a = attrsOf(prim, id);
        if (!a) continue;
        const hit = match ? match(id) : null;
        const c = match === null ? id.color : hit ? Color.clone(id.color, scratch).withAlpha(1, scratch) : Color.clone(id.color, scratch).withAlpha(0.18, scratch);
        a.color = ColorGeometryInstanceAttribute.toValue(c, a.color);
        if (a.width) a.width = [match !== null && hit ? id.width + 3 : id.width];
      }
      return true;
    }
    function applyHighlight() {
      if (highlighted && highlighted !== highlight?.layer) {
        if (highlighted === 'rail') paint(layer.railSolid, layer.railIds, null);
        if (highlighted === 'bus') paint(layer.bus, layer.busIds, null);
        highlighted = null;
      }
      if (highlight) {
        const ok = highlight.layer === 'rail' ? paint(layer.railSolid, layer.railIds, highlight.match) : paint(layer.bus, layer.busIds, highlight.match);
        if (ok) highlighted = highlight.layer;
      }
      render.request();
    }
    function setHighlight(h) {
      highlight = h;
      applyHighlight();
    }

    // ---- info cards ----
    const esc = ui.escape;
    const chip = (css, text) => `<span class="transit-chip" style="background:${css};color:${inkOn(css, Cesium)}">${esc(text)}</span>`;
    const badge = (r) => `<span class="transit-badge" style="background:${r.color};color:${inkOn(r.color, Cesium)}">${esc(r.ref)}</span>`;
    const routeButton = (r) => `<button class="transit-route" data-route="${esc(r.key)}">${badge(r)}<span>${esc(r.name || [r.from, r.to].filter(Boolean).join(' → ') || 'Bus ' + r.ref)}</span><span class="transit-op">${esc(r.op)}</span></button>`;
    function serviceList(indices) {
      const names = [...new Set(indices.map((i) => rail.services[i]?.name).filter(Boolean))];
      if (!names.length) return '';
      const shown = names.slice(0, 10).map((n) => `<div>${esc(n)}</div>`).join('');
      return `${shown}${names.length > 10 ? `<div class="transit-muted">+ ${names.length - 10} more</div>` : ''}`;
    }
    function wireRouteButtons(body) {
      body.querySelectorAll('[data-route]').forEach((b) =>
        b.addEventListener('click', () => {
          const r = bus?.byKey.get(b.dataset.route);
          if (r) showRoute(r, true);
        }),
      );
    }
    function routesTable(indices) {
      const list = [...new Set(indices)].map((i) => bus.routes[i]).filter(Boolean);
      return list.length ? `<div class="transit-routes">${list.map(routeButton).join('')}</div>` : '<p class="transit-muted">No mapped routes.</p>';
    }

    function showRailLine(id) {
      const l = id.line;
      const cat = CATS[l.c];
      setHighlight(id.tunnel ? null : { layer: 'rail', match: (x) => x.line.c === l.c });
      const rows = { Track: l.n && l.n !== cat.label ? l.n : null, Section: l.t ? 'In tunnel' : 'Surface' };
      const services = rail?.services && l.s.length ? serviceList(l.s) : '';
      ui.showInfo({
        title: cat.label,
        html: `${chip(cat.color, cat.label)}${ui.propertiesTable(rows)}${services ? `<div class="subheading">Services on this track</div>${services}` : ''}<p class="transit-muted">Source: ${esc(rail?.source || '')}</p>`,
      });
    }
    function showStation(st) {
      const chips = st.c.map((c) => chip(CATS[c].color, CATS[c].label)).join('');
      const services = rail?.services ? serviceList(st.s) : '';
      ui.showInfo({
        title: st.name,
        html: `${chips || ''}${ui.propertiesTable({ Operator: st.op })}${services ? `<div class="subheading">Services calling here</div>${services}` : ''}`,
      });
    }
    function showRoute(r, highlightIt) {
      const filtered = currentRoute() === r;
      if (highlightIt && !filtered) setHighlight({ layer: 'bus', match: (x) => x.routes.includes(r.i) });
      const rows = {
        Route: r.name,
        Operator: r.op,
        From: r.from,
        To: r.to,
        Variants: r.v > 1 ? `${r.v} directions / variants merged` : null,
        'Stops mapped': r.st?.length || null,
      };
      const body = ui.showInfo({
        title: `Bus ${r.ref}`,
        html: `${badge(r)} <span class="transit-muted">${esc(r.op)}</span>${ui.propertiesTable(rows)}<div class="transit-actions">${
          filtered ? '<button class="btn small" data-act="all">Show all routes</button>' : '<button class="btn small" data-act="only">Show only this route</button>'
        }<button class="btn small" data-act="zoom">Zoom to route</button></div>`,
      });
      body.querySelector('[data-act="only"]')?.addEventListener('click', () => chooseRoute(r.key));
      body.querySelector('[data-act="all"]')?.addEventListener('click', () => chooseRoute('all'));
      body.querySelector('[data-act="zoom"]')?.addEventListener('click', () => zoomToRoute(r));
    }
    function showBusLine(id) {
      if (id.routes.length === 1 || currentRoute()) return showRoute(bus.routes[id.routes[0]], true);
      setHighlight({ layer: 'bus', match: (x) => x === id });
      const body = ui.showInfo({
        title: `Bus corridor · ${id.routes.length} routes`,
        html: `<p class="transit-muted">Routes using this street. Pick one to highlight it.</p>${routesTable(id.routes)}`,
      });
      wireRouteButtons(body);
    }
    function showStop(s) {
      const body = ui.showInfo({ title: s.name || 'Bus stop', html: `<div class="subheading">Routes</div>${routesTable(s.routes)}` });
      wireRouteButtons(body);
    }
    function showBusStation(st) {
      const body = ui.showInfo({
        title: st.name || 'Bus station',
        html: `${ui.propertiesTable({ Operator: st.op })}<div class="subheading">Routes calling nearby</div>${routesTable(st.routes || [])}`,
      });
      wireRouteButtons(body);
    }

    events.on('pick', (picked) => {
      const id = picked?.id;
      if (!id || !myIds.has(id)) {
        if (highlight) setHighlight(null);
        return;
      }
      if (id.transit === 'rail') showRailLine(id);
      else if (id.transit === 'station') (setHighlight(null), showStation(id.station));
      else if (id.transit === 'bus') showBusLine(id);
      else if (id.transit === 'stop') showStop(id.stop);
      else if (id.transit === 'busStation') (setHighlight(null), showBusStation(id.station));
    });

    function zoomToRoute(r) {
      const pts = r.lines.flatMap((li) => bus.lines[li].pts).map((p) => Cartesian3.fromDegrees(p[0], p[1], 60));
      if (!pts.length) return;
      const sphere = Cesium.BoundingSphere.fromPoints(pts);
      viewer.camera.flyToBoundingSphere(sphere, { offset: new Cesium.HeadingPitchRange(viewer.camera.heading, Cesium.Math.toRadians(-55), Math.max(1500, sphere.radius * 2.4)), duration: 1.5 });
    }
    /** Route chosen from the UI (search, card): make sure bus routes are visible. */
    function chooseRoute(key) {
      settings.set('transit.busRoute', key);
      if (key !== 'all') settings.set('transit.bus', true);
      const r = key !== 'all' ? bus?.byKey.get(key) : null;
      if (r) showRoute(r, false);
      else ui.hideInfo();
    }

    // ---- UI ----
    const sec = ui.section('transit', 'Public Transport Network', { icon: '🚆', order: 59 });
    sec.note('Rail lines, stations and bus routes (OpenStreetMap, or the MetaLiverpool API when configured). Click a line, route or station for details.');
    sec.heading('Rail');
    sec.toggle('Rail lines', 'transit.rail', { cost: 'low', hint: 'Merseyrail Northern and Wirral lines, the City Line and other rail, draped on the city' });
    sec.select('Tunnels', 'transit.tunnels', [
      { value: 'dashed', label: 'Dashed' },
      { value: 'hidden', label: 'Hidden' },
    ], { hint: 'The Mersey Railway, the Liverpool loop and link, and other tunnels: dashed lines seen through the ground, or hidden' });
    sec.toggle('Freight & non-passenger lines', 'transit.freight', { hint: 'Docks branches, goods lines and other track with no passenger service' });
    sec.toggle('Rail stations', 'transit.stations', { cost: 'low', hint: 'Station markers; click one for the lines and services calling there' });
    sec.toggle('Station labels', 'transit.labels', { cost: 'low', hint: 'Names of rail and bus stations (hidden from far away)' });
    sec.heading('Bus');
    sec.toggle('Bus routes', 'transit.bus', { cost: 'medium', hint: 'Every mapped bus route; line width shows how many routes use a street, colour the main operator' });
    const searchRow = ui.el('div', { class: 'row' });
    const datalist = ui.el('datalist', { id: 'transit-route-list' });
    const search = ui.el('input', { type: 'search', class: 'transit-search', list: 'transit-route-list', placeholder: 'Find a route number, e.g. 10A', 'aria-label': 'Find a bus route' });
    searchRow.append(search, datalist);
    sec.body.append(searchRow);
    const routeSel = sec.select('Route', 'transit.busRoute', [{ value: 'all', label: 'All routes' }], { hint: 'Show one bus route with its stops' });
    const opSel = sec.select('Operator', 'transit.busOperator', [{ value: 'all', label: 'All operators' }], { hint: 'Only routes run by this operator' });
    sec.toggle('Bus stations', 'transit.busStations', { cost: 'low' });
    const statusNote = sec.note('');
    const statusEl = statusNote.firstChild;
    statusEl.className = 'transit-status';

    let searchLabels = new Map(); // datalist label -> route
    // The route lists need the bus data: load it when the controls are first used.
    for (const el of [search, routeSel.select, opSel.select]) el.addEventListener('focus', () => loadBus().catch((err) => setError('bus', err)), { once: true });
    function populateRouteControls() {
      if (!bus) return;
      const label = (r) => `${r.ref} · ${r.name || [r.from, r.to].filter(Boolean).join(' → ')} (${r.op})`;
      routeSel.select.replaceChildren(ui.el('option', { value: 'all', text: 'All routes' }), ...bus.routes.map((r) => ui.el('option', { value: r.key, text: label(r) })));
      datalist.replaceChildren(...bus.routes.map((r) => ui.el('option', { value: label(r) })));
      searchLabels = new Map(bus.routes.map((r) => [label(r), r]));
      const ops = [...new Set(bus.routes.map((r) => r.op))].sort((a, b) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
      opSel.select.replaceChildren(ui.el('option', { value: 'all', text: 'All operators' }), ...ops.map((o) => ui.el('option', { value: o, text: o })));
      const key = settings.get('transit.busRoute');
      if (key !== 'all' && !bus.byKey.has(key)) settings.set('transit.busRoute', 'all');
      if (settings.get('transit.busOperator') !== 'all' && !ops.includes(settings.get('transit.busOperator'))) settings.set('transit.busOperator', 'all');
      routeSel.select.value = settings.get('transit.busRoute');
      opSel.select.value = settings.get('transit.busOperator');
    }
    // Choosing a route from the list (a real user action) also switches bus routes on.
    routeSel.select.addEventListener('change', () => {
      if (routeSel.select.value !== 'all') settings.set('transit.bus', true);
    });
    search.addEventListener('change', async () => {
      const text = search.value.trim();
      if (!text) return;
      await loadBus().catch(() => null);
      if (!bus) return;
      let r = searchLabels.get(text);
      if (!r) {
        const matches = bus.routes.filter((x) => x.ref.toLowerCase() === text.toLowerCase());
        r = matches[0];
        if (matches.length > 1) ui.toast(`${matches.length} routes are numbered ${matches[0].ref}; showing the ${r.op} one. Pick another from the list.`);
      }
      if (!r) return ui.toast(`No bus route "${text}" in the data`, { kind: 'warn' });
      search.value = '';
      chooseRoute(r.key);
      zoomToRoute(r);
    });

    const errors = {};
    function setError(which, err) {
      console.error(`[transit] ${which} data failed`, err);
      errors[which] = `${which === 'rail' ? 'Rail' : 'Bus'} data failed to load: ${err.message}`;
      updateUi();
    }
    function updateUi() {
      // Status line
      const parts = [];
      if (rail && (on('transit.rail') || on('transit.stations'))) {
        const n = rail.lines.filter((l) => on('transit.freight') || l.c !== 'freight').length;
        parts.push(`Rail: ${on('transit.rail') ? `${n} line sections` : ''}${on('transit.rail') && on('transit.stations') ? ', ' : ''}${on('transit.stations') ? `${rail.stations.length} stations` : ''} · ${rail.source}`);
      }
      if (bus && on('transit.bus')) {
        const r = currentRoute();
        parts.push(r ? `Bus ${r.ref} (${r.op}): ${r.st?.length || 0} stops` : `Bus: ${bus.routes.length} routes, ${layer.busIds.length} street sections · OpenStreetMap`);
      }
      statusEl.replaceChildren();
      statusEl.append(parts.join('\n') || 'No transit layer is shown.');
      statusEl.style.whiteSpace = 'pre-line';
      for (const e of Object.values(errors)) statusEl.append(ui.el('div', { class: 'transit-err', text: e }));

      // Legend while anything is visible
      const items = [];
      if (on('transit.rail') && rail) {
        const cats = new Set(rail.lines.map((l) => l.c));
        for (const c of CAT_ORDER) if (cats.has(c) && (c !== 'freight' || on('transit.freight'))) items.push({ color: CATS[c].color, label: CATS[c].label });
        if (settings.get('transit.tunnels') !== 'hidden' && rail.lines.some((l) => l.t)) items.push({ color: TUNNEL_SWATCH, label: 'In tunnel' });
      }
      if (on('transit.stations') && rail) items.push({ color: '#ffffff', label: 'Rail station' });
      if (on('transit.bus') && bus) {
        const r = currentRoute();
        if (r) items.push({ color: r.color, label: `Bus ${r.ref} · ${r.op}` });
        else {
          const op = settings.get('transit.busOperator');
          const ops = op === 'all' ? [...new Set(bus.routes.map((x) => x.op))] : [op];
          const named = ops.filter((o) => OPERATORS[o]);
          for (const o of named) items.push({ color: OPERATORS[o], label: `Bus · ${o}` });
          if (ops.length > named.length) items.push({ color: OTHER_OPERATOR, label: 'Bus · other operators' });
        }
      }
      if (on('transit.busStations') && bus) items.push({ color: BUS_STATION_COLOR, label: 'Bus station' });
      if (items.length) ui.legend('transit', { title: 'Public transport', items });
      else ui.removeLegend('transit');
      render.request();
    }

    settings.onChange('transit.rail', drawRail);
    settings.onChange('transit.tunnels', drawRail);
    settings.onChange('transit.freight', drawRail);
    settings.onChange('transit.stations', drawStations);
    settings.onChange('transit.labels', () => {
      drawLabels();
      updateUi();
    });
    settings.onChange('transit.bus', drawBus);
    settings.onChange('transit.busRoute', () => {
      if (on('transit.bus')) drawBus();
      else updateUi();
    });
    settings.onChange('transit.busOperator', () => {
      if (on('transit.bus') && !currentRoute()) drawBus();
      else updateUi();
    });
    settings.onChange('transit.busStations', drawBusStations);

    // Initial state (all off by default: nothing is loaded or drawn).
    if (on('transit.rail')) drawRail();
    if (on('transit.stations')) drawStations();
    if (on('transit.bus')) drawBus();
    if (on('transit.busStations')) drawBusStations();
    updateUi();
  },
};
