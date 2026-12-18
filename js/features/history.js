// Liverpool through time: lost landmarks on a year slider. Pick a year and the
// buildings and docks that stood then appear as simple blocks where they were,
// each with a short note and its sources. Click one (or its row in the list)
// for the note.
//
//   history/model.js   which landmarks stood when, and their block shapes (pure)
//   data/history.json  the landmarks: dates, notes, positions and sources,
//                      hand-checked; see its header
//
// The shapes are deliberately simple: a few boxes and cylinders, sized from
// the sources where they give a size and otherwise only illustrative. The
// section and every card say so.
//
// Cost: nothing while off. On: up to ten small static primitives and a label
// each, rebuilt only when the year changes; nothing runs per frame.
//
// For scripts and tests: ctx.history.setYear(y), .show(id), .shown() (ids drawn).

import { fetchJson } from '../core/geo.js';
import { GEOID_N } from '../core/terrain.js';
import { MIN_YEAR, MAX_YEAR, standing, standsIn, yearsLabel, yearFor, placed, topOf } from './history/model.js';

const ID = 'history';
const STONE = '#e3cfa3';
const WATER = '#3d86d6';

const CSS = `
.history-list { display: flex; flex-direction: column; gap: 3px; width: 100%; }
.history-item { display: grid; grid-template-columns: 1fr auto; gap: 1px 8px; padding: 4px 7px; border: 0; border-radius: 6px; background: var(--bg-2); color: var(--muted); font: inherit; text-align: left; cursor: pointer; }
.history-item:hover { color: var(--text); }
.history-item.history-on { color: var(--text); }
.history-item .history-years { font-size: 11px; font-variant-numeric: tabular-nums; }
.history-bar { grid-column: 1 / 3; position: relative; height: 4px; border-radius: 2px; background: var(--bg-3); }
.history-bar i { position: absolute; top: 0; bottom: 0; border-radius: 2px; background: var(--muted); }
.history-item.history-on .history-bar i { background: var(--accent); }
.history-bar b { position: absolute; top: -2px; bottom: -2px; width: 2px; background: var(--text); }
.history-card p { margin: 5px 0; }
.history-card .history-caveat { color: var(--warning, #f0b429); }
.history-card ul { margin: 4px 0 0; padding-left: 18px; }
`;

export default {
  id: ID,
  title: 'Liverpool through time',
  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, commands } = ctx;
    const { el, escape } = ui;
    document.head.append(el('style', { 'data-feature': ID, text: CSS }));

    settings.define('history.enabled', false);
    settings.define('history.year', 1850);

    let data = null; // { landmarks }
    let loading = null;
    let ground = null; // (lon, lat) -> ellipsoid height of the ground
    let solids = null, water = null, labels = null;
    let drawn = []; // ids on the map
    let cardBody = null; // our info card, while it is showing

    // ---- section ----
    const sec = ui.section(ID, 'Liverpool through time', { icon: '🕰️', order: 13, group: 'explore' });
    sec.toggle('Show lost landmarks', 'history.enabled', { cost: 'low', hint: 'Buildings and docks that have gone, as simple blocks where they stood' });
    sec.slider('Year', 'history.year', { min: MIN_YEAR, max: MAX_YEAR, step: 1, format: (v) => String(Math.round(v)) });
    const status = el('div', { class: 'note' });
    const list = el('div', { class: 'history-list' });
    sec.body.append(el('div', { class: 'row' }, el('div', { style: 'display:flex;flex-direction:column;gap:6px;width:100%' }, status, list)));
    sec.note(
      'The shapes are simplified blocks, not models of the real buildings: sizes come from the sources where they give one, otherwise they are guesses. Positions are approximate. Every date and note was checked against the sources listed on each landmark (Wikipedia, December 2026).',
    );

    // The landmark list (13 KB) and the city surface model (about 5 MB, for
    // ground heights) load separately: the list may fill the section while the
    // layer is off, the surface only loads when something is drawn.
    let listing = null;
    function loadList() {
      listing ??= fetchJson('data/history.json').catch((err) => {
        listing = null;
        throw err;
      });
      return listing;
    }

    async function load() {
      if (data && ground) return data;
      loading ??= (async () => {
        const [d, t] = await Promise.all([loadList(), ctx.terrain.load().catch(() => null)]);
        ground = (lon, lat) => {
          const h = t?.ground(lon, lat);
          return Number.isFinite(h) ? h : GEOID_N + 5; // outside the city model: about 5 m above sea level
        };
        data = d;
        return d;
      })();
      return loading.catch((err) => {
        loading = null;
        throw err;
      });
    }

    // ---- the list ----
    const span = MAX_YEAR - MIN_YEAR;
    const pct = (y) => `${((Math.min(MAX_YEAR, Math.max(MIN_YEAR, y)) - MIN_YEAR) / span) * 100}%`;
    function renderList() {
      if (!data) return;
      const year = Math.round(settings.get('history.year'));
      const items = data.landmarks.slice().sort((a, b) => a.from - b.from);
      list.replaceChildren(
        ...items.map((l) =>
          el(
            'button',
            { class: `history-item${standsIn(l, year) ? ' history-on' : ''}`, title: `${l.fromText}. ${l.toText}.`, onclick: () => choose(l) },
            el('span', { text: l.name }),
            el('span', { class: 'history-years', text: yearsLabel(l) }),
            el('span', { class: 'history-bar' }, el('i', { style: `left:${pct(l.from)};width:calc(${pct(l.to)} - ${pct(l.from)})` }), el('b', { style: `left:${pct(year)}` })),
          ),
        ),
      );
      const n = standing(data.landmarks, year).length;
      status.textContent = n
        ? `${n} of these stood in ${year}. Click one for its story.`
        : `None of these stood in ${year}. Move the slider or pick one below.`;
    }

    // ---- drawing ----
    const { Cartesian3, Matrix4, Transforms, GeometryInstance, ColorGeometryInstanceAttribute, Color } = Cesium;
    const stone = Color.fromCssColorString(STONE);
    const waterColour = Color.fromCssColorString(WATER).withAlpha(0.75);

    function instancesFor(l) {
      const base = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(l.lon, l.lat, ground(l.lon, l.lat)));
      return placed(l.shape).map((p, i) => {
        // local x along the part's long side: turn from east to the compass bearing
        const turn = Matrix4.fromRotationTranslation(
          Cesium.Matrix3.fromRotationZ(Cesium.Math.toRadians(90 - p.heading)),
          new Cartesian3(p.east, p.north, p.z + p.h / 2),
        );
        const geometry =
          p.type === 'cyl'
            ? new Cesium.CylinderGeometry({ length: p.h, topRadius: p.r, bottomRadius: p.r, slices: 24, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT })
            : Cesium.BoxGeometry.fromDimensions({ dimensions: new Cartesian3(p.w, p.d, p.h), vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT });
        return {
          water: !!p.water,
          instance: new GeometryInstance({
            id: { feature: ID, landmark: l.id, part: i },
            geometry,
            modelMatrix: Matrix4.multiply(base, turn, new Matrix4()),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(p.water ? waterColour : stone) },
          }),
        };
      });
    }

    function clear() {
      for (const p of [solids, water]) if (p) scene.primitives.remove(p); // remove() destroys it
      if (labels) scene.primitives.remove(labels);
      solids = water = labels = null;
      drawn = [];
    }

    function draw() {
      clear();
      if (!settings.get('history.enabled') || !data || !ground) return render.request();
      const year = Math.round(settings.get('history.year'));
      const now = standing(data.landmarks, year);
      const all = now.flatMap(instancesFor);
      const solid = all.filter((x) => !x.water).map((x) => x.instance);
      const wet = all.filter((x) => x.water).map((x) => x.instance);
      if (solid.length) {
        solids = scene.primitives.add(
          new Cesium.Primitive({ geometryInstances: solid, appearance: new Cesium.PerInstanceColorAppearance({ translucent: false, closed: true }), asynchronous: false }),
        );
      }
      if (wet.length) {
        water = scene.primitives.add(
          new Cesium.Primitive({ geometryInstances: wet, appearance: new Cesium.PerInstanceColorAppearance({ translucent: true, closed: true, flat: true }), asynchronous: false }),
        );
      }
      labels = scene.primitives.add(new Cesium.LabelCollection());
      for (const l of now) {
        // several landmarks share a site in different years, never in the same one
        labels.add({
          position: Cartesian3.fromDegrees(l.lon, l.lat, ground(l.lon, l.lat) + topOf(l.shape) + 6),
          text: `${l.name}\n${yearsLabel(l)}`,
          font: '600 13px system-ui, sans-serif',
          fillColor: Color.WHITE,
          outlineColor: Color.fromBytes(20, 20, 20, 255),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
          disableDepthTestDistance: Number.POSITIVE_INFINITY, // the blocks sit among today's buildings
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 6000),
          id: { feature: ID, landmark: l.id },
        });
      }
      drawn = now.map((l) => l.id);
      render.request();
    }

    let timer = null;
    function redraw() {
      clearTimeout(timer);
      timer = setTimeout(draw, 40); // the slider fires on every step
    }

    // ---- the card ----
    // only http(s) addresses become links: anything else from the data shows as plain text
    const link = (s) => (/^https?:\/\//i.test(s.url || '') ? el('a', { href: s.url, target: '_blank', rel: 'noopener', text: s.title }) : el('span', { text: s.title }));
    function card(l) {
      const body = (cardBody = ui.showInfo({ title: l.name }));
      body.replaceChildren(
        el(
          'div',
          { class: 'history-card' },
          el('p', {}, el('strong', { text: `${l.fromText}. ${l.toText}.` })),
          el('p', { text: l.note }),
          l.caveat ? el('p', { class: 'history-caveat', text: `Sources differ: ${l.caveat}` }) : '',
          el('p', { text: `Today: ${l.now}.` }),
          el('p', { class: 'note', text: `Shape: simplified. ${l.shape.sizeNote}` }),
          el('p', { class: 'note', text: `Position: ${l.where.source}${l.where.approx ? ', approximate' : ''}.` }),
          el('div', { class: 'note' }, 'Sources (checked December 2026):', el('ul', {}, ...l.sources.map((s) => el('li', {}, link(s))))),
        ),
      );
    }

    function flyTo(l) {
      const h = ground(l.lon, l.lat) + topOf(l.shape) / 2;
      scene.camera.flyToBoundingSphere(new Cesium.BoundingSphere(Cartesian3.fromDegrees(l.lon, l.lat, h), Math.max(40, l.shape.w * 0.6)), {
        offset: new Cesium.HeadingPitchRange(scene.camera.heading, Cesium.Math.toRadians(-35), Math.max(260, l.shape.w * 2.2)),
        duration: 1.6,
      });
    }

    async function choose(l) {
      try {
        await load();
      } catch (err) {
        console.warn('[history] could not load data/history.json', err);
        ui.toast('Could not load the lost landmarks. Check the connection and try again.', { kind: 'warn' });
        return;
      }
      const year = Math.round(settings.get('history.year'));
      if (!standsIn(l, year)) settings.set('history.year', yearFor(l, year));
      if (!settings.get('history.enabled')) settings.set('history.enabled', true);
      card(l);
      flyTo(l);
    }

    events.on('pick', (picked) => {
      const id = picked?.id;
      if (id?.feature !== ID || !data) return;
      const l = data.landmarks.find((x) => x.id === id.landmark);
      if (l) card(l);
    });

    async function apply(on) {
      if (!on) {
        clearTimeout(timer);
        clear();
        if (cardBody?.isConnected) ui.hideInfo(); // only if the card is still ours
        render.request();
        return;
      }
      try {
        await load();
      } catch (err) {
        console.error('[history] could not load data/history.json', err);
        ui.toast('Could not load the lost landmarks.', { kind: 'error' });
        return;
      }
      renderList();
      if (settings.get('history.enabled')) draw();
    }
    settings.onChange('history.enabled', apply);
    settings.onChange('history.year', () => {
      renderList();
      if (settings.get('history.enabled')) redraw();
    });

    // fill the list once the section is open, even while the layer is off: only the small
    // list, never the surface model (the section can open without the user asking for this
    // layer, e.g. restored open or opened by the panel filter)
    sec.root.addEventListener('toggle', () => {
      if (!sec.root.open || data) return;
      loadList()
        .then((d) => {
          data ??= d;
          renderList();
        })
        .catch(() => {});
    });

    commands.add({
      id: 'history.toggle',
      title: 'Liverpool through time',
      icon: '🕰️',
      hint: 'Lost landmarks on a year slider',
      keywords: 'history historic lost landmarks old castle dock timeline year past',
      run: () => {
        settings.set('history.enabled', !settings.get('history.enabled'));
        if (settings.get('history.enabled')) sec.reveal();
      },
    });

    ctx.history = {
      load,
      data: () => data,
      setYear: (y) => settings.set('history.year', Math.round(y)),
      async show(id) {
        await load();
        const l = data.landmarks.find((x) => x.id === id);
        if (!l) return false;
        await choose(l);
        return true;
      },
      shown: () => drawn.slice(),
    };

    if (settings.get('history.enabled')) apply(true);
  },
};
