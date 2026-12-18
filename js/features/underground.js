// Underground: an x-ray view of the city. The 3D tiles fade to a pale ghost
// and the tunnels below show through: the two Mersey road tunnels, the
// Merseyrail tunnels with their underground stations, and the old freight
// tunnels from Edge Hill to the docks. Click a tunnel or station for a short
// sourced note.
//
//   underground/geom.js       lines, depth profiles, nearest point (pure)
//   data/underground.json     plan lines (OpenStreetMap) and notes; built by
//                             tools/build-underground.mjs
//
// Depths: OpenStreetMap has where each tunnel runs but not how deep. Most
// depths are not published, so each tunnel is drawn at an approximate depth
// below the ground (deeper under the river), rising to the surface at its
// portals. The section says so, and each card gives the published figure where
// there is one.
//
// The fade: each tileset's style gets a translucent colour, and a
// ctx.tileShader part turns the tiles a cool grey. Switching off puts back
// whatever style each tileset had and removes the shader part.
//
// Cost: nothing while off. On: the tiles draw as translucent (some GPU cost),
// plus one static line primitive and a few labels; nothing runs per frame.
//
// For scripts and tests: ctx.underground.state() and .show(id).

import { fetchJson } from '../core/geo.js';
import { GEOID_N, KIND } from '../core/terrain.js';
import { densify, distances, depthProfile, nearest, lerpAt } from './underground/geom.js';

const ID = 'underground';
const COLORS = {
  road: '#ffb02e',
  closed: '#b08d57',
  wirral: '#19c26b',
  northern: '#3b9cff',
  freight: '#d08cff',
};
const GRADE = 0.06; // how steeply the drawn line climbs to a portal (m per m); display only

const XRAY_GLSL = `
      float ugGrey = dot(material.diffuse, vec3(0.299, 0.587, 0.114));
      material.diffuse = mix(material.diffuse, vec3(ugGrey) * vec3(0.8, 0.9, 1.05), u_ugXray);
`;

const CSS = `
.underground-card p { margin: 5px 0; }
.underground-card ul { margin: 4px 0 0; padding-left: 18px; }
.underground-depth { padding: 5px 7px; border-radius: 6px; background: var(--bg-2); }
`;

export default {
  id: ID,
  title: 'Underground',
  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, commands } = ctx;
    const { el } = ui;
    document.head.append(el('style', { 'data-feature': ID, text: CSS }));

    settings.define('underground.enabled', false);
    settings.define('underground.fade', 0.3); // how much of the city still shows
    settings.define('underground.roads', true);
    settings.define('underground.rail', true);
    settings.define('underground.freight', true);

    // ---- section ----
    const sec = ui.section(ID, 'Underground', { icon: '🚇', order: 12, group: 'explore' });
    sec.toggle('X-ray view', 'underground.enabled', { cost: 'medium', hint: 'Fade the city and show the tunnels beneath it' });
    sec.slider('City opacity', 'underground.fade', { min: 0.1, max: 0.8, step: 0.05, format: (v) => `${Math.round(v * 100)}%` });
    sec.toggle('Mersey road tunnels', 'underground.roads');
    sec.toggle('Merseyrail tunnels and stations', 'underground.rail');
    sec.toggle('Old freight tunnels', 'underground.freight');
    sec.note(
      'Where the tunnels run comes from OpenStreetMap. How deep they are mostly is not published, so they are drawn at approximate depths, deeper under the river; each card gives the published figure where there is one. Notes from the sources listed on each card (Wikipedia, December 2026).',
    );

    let data = null;
    let loading = null;
    let terrain = null;
    let lines = null; // the drawn primitive
    let shafts = null;
    let points = null;
    let labels = null;
    let cardBody = null; // our info card, while it is showing
    const saved = new Map(); // tileset -> the style it had before the x-ray
    let xray = false;
    let gen = 0;

    async function load() {
      if (data) return data;
      loading ??= (async () => {
        const [d, t] = await Promise.all([fetchJson('data/underground.json'), ctx.terrain.load().catch(() => null)]);
        terrain = t;
        data = d;
        prepare();
        return d;
      })();
      return loading.catch((err) => {
        loading = null;
        throw err;
      });
    }

    // ---- heights (once) ----
    const groundAt = (lon, lat) => {
      const h = terrain?.ground(lon, lat);
      return Number.isFinite(h) ? h : GEOID_N + 5; // outside the city model: about 5 m above sea level
    };
    const isWater = (lon, lat) => terrain?.kind(lon, lat) === KIND.WATER;

    function prepare() {
      for (const t of data.tunnels) {
        t.drawn = t.lines.map((l) => {
          const c = densify(l.c, 25);
          const dist = distances(c);
          const target = c.map(([lon, lat]) => (t.depth.river && isWater(lon, lat) ? t.depth.river : t.depth.land));
          const depth = depthProfile(dist, target, { portals: [!!l.p[0], !!l.p[1]], grade: GRADE, smooth: 150 });
          const h = c.map(([lon, lat], i) => groundAt(lon, lat) - depth[i]);
          return { c, h, depth, length: dist[dist.length - 1] };
        });
        t.deepest = Math.max(...t.drawn.flatMap((d) => [...d.depth]));
      }
      // stations: the platform is where the nearest Merseyrail tunnel passes
      const rail = data.tunnels.filter((t) => t.kind === 'rail').flatMap((t) => t.drawn);
      for (const s of data.stations) {
        const hit = nearest(
          rail.map((d) => d.c),
          [s.lon, s.lat],
        );
        s.ground = groundAt(s.lon, s.lat);
        s.platform = hit && hit.dist < 250 ? lerpAt(rail[hit.line].h, hit) : s.ground - 20;
      }
    }

    // ---- x-ray: fade the tiles ----
    function styleFor() {
      return new Cesium.Cesium3DTileStyle({ color: `color('#ffffff', ${settings.get('underground.fade').toFixed(2)})` });
    }
    function fadeTileset(ts) {
      if (!saved.has(ts)) saved.set(ts, ts.style);
      ts.style = styleFor();
    }
    function setXray(on) {
      if (on === xray) return;
      xray = on;
      if (on) {
        for (const ts of ctx.tilesets) fadeTileset(ts);
        ctx.tileShader.set(ID, { uniforms: { u_ugXray: { type: Cesium.UniformType.FLOAT, value: 0.85 } }, glsl: XRAY_GLSL });
      } else {
        for (const [ts, style] of saved) if (!ts.isDestroyed?.()) ts.style = style;
        saved.clear();
        ctx.tileShader.remove(ID);
      }
      render.request();
    }
    events.on('tileset:added', (ts) => xray && fadeTileset(ts));
    events.on('tileset:removed', (ts) => saved.delete(ts));
    settings.onChange('underground.fade', () => {
      if (!xray) return;
      for (const ts of saved.keys()) ts.style = styleFor();
      render.request();
    });

    // ---- drawing ----
    const { Cartesian3, Color } = Cesium;
    const colour = (t) => (t.kind === 'road' ? (t.closed ? COLORS.closed : COLORS.road) : t.kind === 'freight' ? COLORS.freight : COLORS[t.line] || COLORS.wirral);
    const shown = (t) => settings.get(t.kind === 'road' ? 'underground.roads' : t.kind === 'rail' ? 'underground.rail' : 'underground.freight');
    // drawn in the translucent pass with no depth test, so they show through the faded
    // tiles, the river surface and anything else in front: that is the point of an x-ray
    const appearance = () => new Cesium.PolylineColorAppearance({ translucent: true, renderState: { depthTest: { enabled: false }, depthMask: false } });

    function clear() {
      for (const p of [lines, shafts, points, labels]) if (p) scene.primitives.remove(p);
      lines = shafts = points = labels = null;
    }

    function draw() {
      clear();
      if (!settings.get('underground.enabled') || !data) return;
      const instances = [];
      labels = scene.primitives.add(new Cesium.LabelCollection());
      const label = (text, position, id, size = 13) =>
        labels.add({
          position,
          text,
          id,
          font: `600 ${size}px system-ui, sans-serif`,
          fillColor: Color.WHITE,
          outlineColor: Color.fromBytes(10, 14, 24, 255),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          pixelOffset: new Cesium.Cartesian2(0, -6),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 9000),
        });
      for (const t of data.tunnels) {
        if (!shown(t)) continue;
        const color = Color.fromCssColorString(colour(t)).withAlpha(0.95);
        for (const d of t.drawn) {
          instances.push(
            new Cesium.GeometryInstance({
              id: { feature: ID, tunnel: t.id },
              geometry: new Cesium.PolylineGeometry({
                positions: d.c.map(([lon, lat], i) => Cartesian3.fromDegrees(lon, lat, d.h[i])),
                width: t.kind === 'road' ? 6 : 4,
                arcType: Cesium.ArcType.NONE,
                vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT,
              }),
              attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(color) },
            }),
          );
        }
        // one name per tunnel, halfway along its longest line
        const long = t.drawn.reduce((a, b) => (b.length > a.length ? b : a));
        const mid = Math.floor(long.c.length / 2);
        label(t.name, Cartesian3.fromDegrees(long.c[mid][0], long.c[mid][1], long.h[mid]), { feature: ID, tunnel: t.id }, 12);
      }
      if (instances.length) lines = scene.primitives.add(new Cesium.Primitive({ geometryInstances: instances, appearance: appearance(), asynchronous: false }));

      if (settings.get('underground.rail')) {
        const shaftInstances = [];
        points = scene.primitives.add(new Cesium.PointPrimitiveCollection());
        for (const s of data.stations) {
          const top = Cartesian3.fromDegrees(s.lon, s.lat, s.ground);
          const bottom = Cartesian3.fromDegrees(s.lon, s.lat, s.platform);
          shaftInstances.push(
            new Cesium.GeometryInstance({
              id: { feature: ID, station: s.name },
              geometry: new Cesium.PolylineGeometry({ positions: [top, bottom], width: 2, arcType: Cesium.ArcType.NONE, vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT }),
              attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(Color.WHITE.withAlpha(0.8)) },
            }),
          );
          points.add({
            position: bottom,
            pixelSize: 11,
            color: Color.WHITE,
            outlineColor: Color.fromCssColorString(COLORS[s.line] || COLORS.wirral),
            outlineWidth: 3,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            id: { feature: ID, station: s.name },
          });
          label(s.name, bottom, { feature: ID, station: s.name }, 13);
        }
        shafts = scene.primitives.add(new Cesium.Primitive({ geometryInstances: shaftInstances, appearance: appearance(), asynchronous: false }));
      }
      render.request();
    }

    function legend() {
      const items = [];
      if (settings.get('underground.roads')) items.push({ color: COLORS.road, label: 'Road tunnel' });
      if (settings.get('underground.rail')) items.push({ color: COLORS.wirral, label: 'Merseyrail: Wirral line' }, { color: COLORS.northern, label: 'Merseyrail: Northern line' });
      if (settings.get('underground.freight')) items.push({ color: COLORS.freight, label: 'Old freight tunnel (closed)' });
      ui.legend(ID, { title: 'Underground (depths approximate)', items });
    }

    // ---- cards ----
    // only http(s) addresses become links: anything else from the data shows as plain text
    const link = (s) => (/^https?:\/\//i.test(s.url || '') ? el('a', { href: s.url, target: '_blank', rel: 'noopener', text: s.title }) : el('span', { text: s.title }));
    const sourcesList = (list) => el('div', { class: 'note' }, 'Sources (checked December 2026):', el('ul', {}, ...list.map((s) => el('li', {}, link(s)))));
    function tunnelCard(t) {
      const body = (cardBody = ui.showInfo({ title: t.name }));
      const km = t.drawn.reduce((a, b) => Math.max(a, b.length), 0);
      body.replaceChildren(
        el(
          'div',
          { class: 'underground-card' },
          el('p', {}, el('strong', { text: t.years })),
          ...t.facts.map((f) => el('p', { text: f })),
          el('p', { class: 'underground-depth', text: `${t.depthNote} Drawn here down to about ${Math.round(t.deepest / 5) * 5} m below the surface.` }),
          el('p', { class: 'note', text: `Line from OpenStreetMap: about ${(km / 1000).toFixed(1)} km for the longest part.` }),
          sourcesList(t.sources),
        ),
      );
    }
    function stationCard(s) {
      const body = (cardBody = ui.showInfo({ title: `${s.name} (underground station)` }));
      body.replaceChildren(
        el(
          'div',
          { class: 'underground-card' },
          ...s.facts.map((f) => el('p', { text: f })),
          el('p', { class: 'underground-depth', text: `${s.depthNote} The platform marker sits on the drawn tunnel, so its depth is approximate too.` }),
          sourcesList(s.sources),
        ),
      );
    }

    events.on('pick', (picked) => {
      const id = picked?.id;
      if (id?.feature !== ID || !data) return;
      if (id.tunnel) {
        const t = data.tunnels.find((x) => x.id === id.tunnel);
        if (t) tunnelCard(t);
      } else if (id.station) {
        const s = data.stations.find((x) => x.name === id.station);
        if (s) stationCard(s);
      }
    });

    // ---- on / off ----
    async function apply(on) {
      const my = ++gen;
      if (!on) {
        clear();
        setXray(false);
        ui.removeLegend(ID);
        if (cardBody?.isConnected) ui.hideInfo(); // only if the card is still ours
        render.request();
        return;
      }
      try {
        await load();
      } catch (err) {
        console.error('[underground] could not load data/underground.json', err);
        ui.toast('Could not load the tunnels.', { kind: 'error' });
        return;
      }
      if (my !== gen || !settings.get('underground.enabled')) return;
      setXray(true);
      draw();
      legend();
    }
    settings.onChange('underground.enabled', apply);
    for (const k of ['underground.roads', 'underground.rail', 'underground.freight']) {
      settings.onChange(k, () => {
        if (!settings.get('underground.enabled') || !data) return;
        draw();
        legend();
      });
    }

    commands.add({
      id: 'underground.toggle',
      title: 'Underground x-ray',
      icon: '🚇',
      hint: 'Fade the city and see the tunnels beneath it',
      keywords: 'underground tunnel x-ray xray merseyrail loop link queensway kingsway mersey railway wapping subway metro',
      run: () => {
        settings.set('underground.enabled', !settings.get('underground.enabled'));
        if (settings.get('underground.enabled')) sec.reveal();
      },
    });

    ctx.underground = {
      load,
      data: () => data,
      /** What is in place now: for tests that check switching off puts everything back. */
      state: () => ({
        xray,
        shaderPart: ctx.tileShader.parts.has(ID),
        styled: ctx.tilesets.filter((ts) => ts.style !== undefined).length,
        saved: saved.size,
        primitives: [lines, shafts, points, labels].filter(Boolean).length,
      }),
      async show(id) {
        await load();
        const t = data.tunnels.find((x) => x.id === id);
        const s = data.stations.find((x) => x.name === id);
        if (!t && !s) return false;
        if (!settings.get('underground.enabled')) settings.set('underground.enabled', true);
        if (t) tunnelCard(t);
        else stationCard(s);
        const [lon, lat] = t ? t.drawn[0].c[Math.floor(t.drawn[0].c.length / 2)] : [s.lon, s.lat];
        scene.camera.flyToBoundingSphere(new Cesium.BoundingSphere(Cartesian3.fromDegrees(lon, lat, groundAt(lon, lat) - 20), 200), {
          offset: new Cesium.HeadingPitchRange(scene.camera.heading, Cesium.Math.toRadians(-35), 1400),
          duration: 1.6,
        });
        return true;
      },
    };

    if (settings.get('underground.enabled')) apply(true);
  },
};
