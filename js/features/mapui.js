// Map furniture: compass, scale bar, coordinates and an overview map.
//
// Each is a separate switch in the "Map display" section, all off at first.
// While any of them is on, one postRender listener compares the camera with the
// last frame (a few subtractions); when it has moved, the compass turns at once
// and the point at the screen centre is picked at most five times a second for
// the scale bar and the overview map. Nothing here asks for a render, so an
// idle scene stays idle, and with every switch off there are no listeners.
//
// The pieces sit inside #app-ui (hidden during web-slinging and presentations)
// and are laid out along the bottom right around whatever else is on screen:
// see mapui/layout.js.
//
// Commands: "Face north" and "Top-down view" (both work with everything off).

import { GEOID_N } from '../core/terrain.js';
import { createCamera } from './mapui/camera.js';
import { placeBoxes } from './mapui/layout.js';
import { createMinimap } from './mapui/minimap.js';
import { toGrid, gridRef } from './mapui/osgrid.js';
import { metricBar, imperialBar, metresPerPixel, compassPoint, fmtHeight, fmtLonLat } from './mapui/units.js';

const PICK_MS = 200; // least time between picks at the screen centre
const REFRESH_MS = 1000; // with a still camera: tiles may still be loading in under it
const MOUSE_MS = 80; // least time between picks under the mouse
const SCALE_PX = 130; // longest scale bar

const CSS = `
.mapui-box {
  position: absolute; z-index: 998; box-sizing: border-box; background: rgba(37, 35, 45, 0.88); color: var(--text);
  border-radius: var(--radius); font-size: 11px; line-height: 1.35; font-variant-numeric: tabular-nums; user-select: none;
}
.mapui-compass { width: 84px; padding: 6px 4px 5px; text-align: center; }
.mapui-dial {
  display: block; width: 60px; height: 60px; margin: 0 auto 3px; padding: 0; border: 0; border-radius: 50%;
  background: none; cursor: grab; touch-action: none;
}
.mapui-dial:active { cursor: grabbing; }
.mapui-dial:focus-visible { outline: 2px solid var(--accent); }
.mapui-dial svg { display: block; width: 100%; height: 100%; pointer-events: none; }
.mapui-compass .mapui-dim { display: block; }
.mapui-dim { color: var(--muted); }
.mapui-scale { width: ${SCALE_PX + 20}px; height: 50px; padding: 5px 10px; pointer-events: none; }
.mapui-bar { position: relative; display: flex; align-items: flex-end; height: 20px; }
.mapui-bar i { display: block; box-sizing: border-box; height: 6px; border: 1.5px solid var(--text); border-top: 0; }
.mapui-bar span { position: absolute; left: 5px; bottom: 5px; white-space: nowrap; }
.mapui-bar + .mapui-bar { align-items: flex-start; }
.mapui-bar + .mapui-bar i { border-top: 0; border-bottom: 0; height: 5px; }
.mapui-bar + .mapui-bar span { top: 3px; bottom: auto; color: var(--muted); }
.mapui-scale.mapui-none .mapui-bar { display: none; }
.mapui-scale.mapui-none::after { content: 'No scale: the centre of the view is sky'; color: var(--muted); }
.mapui-coords { width: 326px; height: 50px; padding: 8px 12px; pointer-events: none; }
.mapui-coords > div { display: flex; justify-content: space-between; gap: 12px; white-space: nowrap; }
.mapui-coords b { font-weight: 600; }
.mapui-mini { overflow: hidden; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35); }
.mapui-mini canvas { display: block; width: 100%; height: 100%; cursor: crosshair; touch-action: none; }
.mapui-mini-msg {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 10px;
  text-align: center; color: var(--muted); background: var(--bg-2);
}
.mapui-mini-zoom { position: absolute; right: 5px; bottom: 5px; display: flex; flex-direction: column; gap: 3px; }
.mapui-mini-zoom button {
  width: 22px; height: 22px; padding: 0; border: 0; border-radius: 5px; background: rgba(37, 35, 45, 0.9); color: var(--text);
  font: 600 14px/1 var(--font); cursor: pointer;
}
.mapui-mini-zoom button:hover { background: var(--primary); }
.mapui-mini-grip {
  position: absolute; left: 0; top: 0; width: 20px; height: 20px; cursor: nwse-resize; touch-action: none;
  background: linear-gradient(135deg, transparent 0 3px, rgba(255, 255, 255, 0.6) 3px 4.5px, transparent 4.5px 7px, rgba(255, 255, 255, 0.6) 7px 8.5px, transparent 8.5px);
}
`;

const ticks = Array.from({ length: 24 }, (_, i) => `<path d="M0 -28V${i % 6 ? -25.5 : -24}" stroke="#8b87a0" transform="rotate(${i * 15})"/>`).join('');
const DIAL = `<svg viewBox="-30 -30 60 60" aria-hidden="true">
  <circle r="28.5" fill="rgba(0,0,0,.25)" stroke="#57536b"/>
  <g class="mapui-needle">
    ${ticks}
    <path d="M0 -13.5L4.5 0H-4.5Z" fill="#ff5a5f"/><path d="M0 13.5L4.5 0H-4.5Z" fill="#d8d5e6"/>
    <g fill="#f4f3ff" font-family="Segoe UI, sans-serif" font-size="8.5" font-weight="700" text-anchor="middle">
      <text y="-15.5" fill="#ff8a8e">N</text><text y="21.5">S</text><text x="18.5" y="3">E</text><text x="-18.5" y="3">W</text>
    </g>
  </g></svg>`;

export default {
  id: 'mapui',
  title: 'Map display',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, render } = ctx;
    const { el } = ui;
    const { Cartesian2, Cartesian3 } = Cesium;
    const camera = viewer.camera;
    const canvas = scene.canvas;
    const DEG = Cesium.Math.DEGREES_PER_RADIAN;
    const app = document.getElementById('app-ui');

    document.head.append(el('style', { 'data-feature': 'mapui', text: CSS }));

    settings.define('mapui.compass', false);
    settings.define('mapui.scale', false);
    settings.define('mapui.coords', false);
    settings.define('mapui.minimap', false);
    settings.define('mapui.miniWidth', 220);
    settings.define('mapui.miniHeight', 170);
    settings.define('mapui.miniZoom', 2); // 1 = the whole city

    const sec = ui.section('mapui', 'Map display', { group: 'system', icon: '🧭', order: 85 });
    sec.toggle('Compass', 'mapui.compass', { hint: 'Which way you are facing and how far the view is tilted down. Click for north, drag to turn.' });
    sec.toggle('Scale bar', 'mapui.scale', { hint: 'Real distance across the middle of the view, in metres and feet' });
    sec.toggle('Coordinates', 'mapui.coords', {
      hint: 'Latitude and longitude, OS grid reference and height under the mouse, and the height of the camera',
    });
    sec.toggle('Overview map', 'mapui.minimap', {
      cost: 'low',
      hint: 'A small map of the city showing where you are and where you are looking. Click or drag to move there.',
    });
    sec.note(
      'These appear at the bottom right and move aside for legends and windows. The scale is right at the centre of the view; in a tilted view, nearer things look bigger. ' +
        'Grid references are good to about 5 m. Heights are above sea level (Ordnance Datum), worked out from the 3D model, so treat them as estimates.',
    );

    const cam = createCamera(ctx);
    const parts = {}; // id -> { root, frame?(), centre?(), destroy?() }
    let pivot = null; // what is at the centre of the screen: { lon, lat, height, depth }, or null for sky

    // ---- compass ----
    function makeCompass() {
      const dial = el('button', {
        type: 'button',
        class: 'mapui-dial',
        title: 'Click for north, drag to turn',
        'aria-label': 'Compass. Press Enter to face north, left and right arrows to turn.',
        html: DIAL,
      });
      const needle = dial.querySelector('.mapui-needle');
      const text = el('b');
      const tilt = el('span', { class: 'mapui-dim' });
      const root = el('div', { class: 'mapui-box mapui-compass' }, dial, text, tilt);

      const angle = (e) => {
        const r = dial.getBoundingClientRect();
        return Math.atan2(e.clientY - r.top - r.height / 2, e.clientX - r.left - r.width / 2);
      };
      let dragged = false;
      dial.addEventListener('pointerdown', (e) => {
        if (e.button) return;
        try {
          dial.setPointerCapture(e.pointerId);
        } catch {
          /* synthetic or already-released pointer */
        }
        dragged = false;
        let turn = null;
        let last = angle(e);
        let sum = 0;
        const move = (m) => {
          if (!dragged && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 4) return;
          dragged = true;
          turn ??= cam.grab();
          const a = angle(m);
          sum += Cesium.Math.negativePiToPi(a - last);
          last = a;
          turn(-sum); // the dial follows the pointer, so the view turns the other way
        };
        const end = () => {
          dial.removeEventListener('pointermove', move);
          dial.removeEventListener('pointerup', end);
          dial.removeEventListener('pointercancel', end);
        };
        dial.addEventListener('pointermove', move);
        dial.addEventListener('pointerup', end);
        dial.addEventListener('pointercancel', end);
      });
      dial.addEventListener('click', () => {
        if (!dragged) cam.north();
        dragged = false;
      });
      dial.addEventListener('keydown', (e) => {
        const step = { ArrowLeft: -15, ArrowRight: 15 }[e.key];
        if (!step) return;
        e.preventDefault();
        e.stopPropagation();
        cam.swing(step / DEG);
      });
      return {
        root,
        frame() {
          const h = camera.heading * DEG;
          needle.setAttribute('transform', `rotate(${(-h).toFixed(1)})`);
          text.textContent = `${compassPoint(h)} ${Math.round(h) % 360}°`;
          const p = Math.round(camera.pitch * DEG);
          tilt.textContent = p < 0 ? `${-p}° down` : p > 0 ? `${p}° up` : 'level';
        },
      };
    }

    // ---- scale bar ----
    function makeScale() {
      const bars = [0, 1].map(() => {
        const bar = el('i');
        const label = el('span');
        return { bar, label, row: el('div', { class: 'mapui-bar' }, bar, label) };
      });
      const root = el('div', { class: 'mapui-box mapui-scale' }, bars.map((b) => b.row));
      return {
        root,
        centre() {
          const { fovy } = camera.frustum;
          const k = pivot && fovy ? metresPerPixel(pivot.depth, fovy, canvas.clientHeight) : 0;
          root.classList.toggle('mapui-none', !k);
          if (!k) return;
          [metricBar(k, SCALE_PX), imperialBar(k, SCALE_PX)].forEach((b, i) => {
            bars[i].bar.style.width = `${b.px.toFixed(1)}px`;
            bars[i].label.textContent = b.label;
          });
        },
      };
    }

    // ---- coordinates ----
    function makeCoords() {
      const pos = el('b');
      const grid = el('span');
      const ground = el('span', { class: 'mapui-dim' });
      const alt = el('span', { class: 'mapui-dim' });
      const root = el('div', { class: 'mapui-box mapui-coords' }, el('div', {}, pos, grid), el('div', {}, ground, alt));
      let mouse = null; // last position over the map, or null: describe the centre of the view instead
      let timer = 0;

      function show(p) {
        if (!p) {
          pos.textContent = mouse ? 'Nothing under the mouse' : 'The centre of the view is sky';
          grid.textContent = ground.textContent = '';
          return;
        }
        pos.textContent = fmtLonLat(p.lon, p.lat);
        grid.textContent = gridRef(...toGrid(p.lon, p.lat), 10) ?? '';
        // Away from the 3D city the bare globe is drawn at ellipsoid height 0: that isn't a height.
        ground.textContent = Math.abs(p.height) < 2 ? 'No height data here' : `${mouse ? 'Here' : 'View centre'} ${fmtHeight(p.height - GEOID_N)} above sea level`;
      }
      function readMouse() {
        timer = 0;
        if (!mouse || ctx.webswing?.active) return;
        const p = ctx.sketch.pickAt(mouse);
        show(p && ctx.sketch.toPoint(p));
      }
      const readSoon = () => (timer ||= setTimeout(readMouse, MOUSE_MS));
      const onMove = (e) => {
        if (e.pointerType === 'touch') return;
        const r = canvas.getBoundingClientRect();
        mouse = new Cartesian2(e.clientX - r.left, e.clientY - r.top);
        readSoon();
      };
      const onLeave = () => {
        mouse = null;
        show(pivot);
      };
      canvas.addEventListener('pointermove', onMove);
      canvas.addEventListener('pointerleave', onLeave);
      return {
        root,
        frame() {
          alt.textContent = `Camera ${fmtHeight(camera.positionCartographic.height - GEOID_N)}`;
        },
        centre() {
          if (mouse) readSoon();
          else show(pivot);
        },
        destroy() {
          clearTimeout(timer);
          canvas.removeEventListener('pointermove', onMove);
          canvas.removeEventListener('pointerleave', onLeave);
        },
      };
    }

    // ---- overview map ----

    /** Move the camera so that what is now at the screen centre becomes (lon, lat). */
    function moveTo(lon, lat, fly) {
      cam.stopOrbit();
      camera.cancelFlight();
      const c = camera.positionCartographic;
      const here = { lon: c.longitude * DEG, lat: c.latitude * DEG };
      const from = pivot && Math.abs(pivot.lon - here.lon) < 0.2 && Math.abs(pivot.lat - here.lat) < 0.2 ? pivot : here;
      const view = {
        destination: Cartesian3.fromDegrees(here.lon + lon - from.lon, here.lat + lat - from.lat, c.height),
        orientation: { heading: camera.heading, pitch: camera.pitch, roll: 0 },
      };
      if (fly) {
        camera.flyTo({ ...view, duration: 1, maximumHeight: c.height });
        return;
      }
      camera.setView(view);
      // Until the next pick, assume the ground is level: that keeps a fast drag on target.
      if (from === pivot) pivot = { ...pivot, lon, lat };
      render.request();
    }

    function makeMinimap() {
      const map = createMinimap({
        el,
        w: settings.get('mapui.miniWidth'),
        h: settings.get('mapui.miniHeight'),
        zoom: settings.get('mapui.miniZoom'),
        onMove: moveTo,
        onZoom: (z) => settings.set('mapui.miniZoom', Math.round(z * 100) / 100),
        onResize(w, h) {
          settings.set('mapui.miniWidth', w);
          settings.set('mapui.miniHeight', h);
          layoutSoon();
        },
      });
      const update = () => {
        const c = camera.positionCartographic;
        map.setCamera({
          lon: c.longitude * DEG,
          lat: c.latitude * DEG,
          heading: camera.heading,
          fov: 2 * Math.atan(Math.tan((camera.frustum.fovy || 1) / 2) * (canvas.clientWidth / canvas.clientHeight)),
          target: pivot && [pivot.lon, pivot.lat],
        });
      };
      return { root: map.root, map, frame: update, centre: update, destroy: map.destroy };
    }

    const makers = { minimap: makeMinimap, compass: makeCompass, scale: makeScale, coords: makeCoords };
    const each = (fn) => {
      for (const p of Object.values(parts)) p[fn]?.();
    };

    // ---- following the camera ----
    const last = { pos: new Cartesian3(), dir: new Cartesian3(), up: new Cartesian3(), fov: 0, height: 0 };
    let pickTimer = 0;
    let pickedAt = 0;

    function pickCentre() {
      pickTimer = 0;
      pickedAt = performance.now();
      if (ctx.webswing?.active) return;
      const p = cam.centre();
      pivot = null;
      if (p) {
        const { lon, lat, height } = ctx.sketch.toPoint(p);
        const d = Cartesian3.subtract(p, camera.positionWC, new Cartesian3());
        pivot = { lon, lat, height, depth: Cartesian3.dot(d, camera.directionWC) };
      }
      each('centre');
    }
    const pickSoon = () => (pickTimer ||= setTimeout(pickCentre, Math.max(0, pickedAt + PICK_MS - performance.now())));

    function onFrame() {
      if (ctx.webswing?.active) return;
      const still =
        Cartesian3.equalsEpsilon(camera.positionWC, last.pos, 0, 0.01) &&
        Cartesian3.equalsEpsilon(camera.directionWC, last.dir, 0, 1e-5) &&
        Cartesian3.equalsEpsilon(camera.upWC, last.up, 0, 1e-5) &&
        camera.frustum.fov === last.fov &&
        canvas.clientHeight === last.height;
      if (still) {
        if (performance.now() - pickedAt > REFRESH_MS) pickSoon();
        return;
      }
      Cartesian3.clone(camera.positionWC, last.pos);
      Cartesian3.clone(camera.directionWC, last.dir);
      Cartesian3.clone(camera.upWC, last.up);
      last.fov = camera.frustum.fov;
      last.height = canvas.clientHeight;
      each('frame');
      pickSoon();
    }

    // ---- layout ----
    let layoutTimer = 0;
    const layoutSoon = () => (layoutTimer ||= setTimeout(layout, 120));
    // The stats overlay changes width twice a second with its text. Allow for the
    // widest it has been, or the furniture would shuffle back and forth beside it.
    const widest = new WeakMap();

    const IGNORED = ['mapui-box', 'panel', 'panel-collapse', 'toasts'];
    const isContainer = (node) => node?.parentElement === app && (node.classList.contains('legends') || node.classList.contains('windows'));
    /** The boxes the furniture keeps clear of: #app-ui's children, and those of its legend and window holders. */
    function isObstacle(node) {
      const parent = node?.parentElement;
      if (parent === app) return !isContainer(node) && !IGNORED.some((k) => node.classList.contains(k));
      return isContainer(parent);
    }

    function obstacles() {
      const out = [];
      const add = (node, soft) => {
        watchSize(node);
        const r = node.getBoundingClientRect();
        if (r.width && r.height) out.push({ x: r.left, y: r.top, w: r.width, h: r.height, soft });
      };
      for (const node of app.children) {
        const c = node.classList;
        if (IGNORED.some((k) => c.contains(k))) continue;
        if (c.contains('legends')) [...node.children].forEach((n) => add(n));
        else if (c.contains('windows')) [...node.children].forEach((n) => add(n, true));
        else {
          watchSize(node);
          // Anything else floating there (stats, drawing hints, another feature's bar), but not full-screen layers.
          const r = node.getBoundingClientRect();
          if (r.width * r.height > innerWidth * innerHeight * 0.5) continue;
          if (c.contains('hud')) {
            const w = Math.max(r.width, widest.get(node) ?? 0);
            widest.set(node, w);
            out.push({ x: r.left, y: r.top, w, h: r.height });
          } else add(node, c.contains('info'));
        }
      }
      return out;
    }

    function layout() {
      clearTimeout(layoutTimer);
      layoutTimer = 0;
      const ids = Object.keys(makers).filter((id) => parts[id]);
      if (!ids.length || getComputedStyle(app).display === 'none') return;
      const panel = app.querySelector('.panel');
      const left = app.classList.contains('collapsed') ? 34 : panel.offsetLeft + panel.offsetWidth + 32;
      const area = { x0: left, y0: 52, x1: innerWidth - 10, y1: innerHeight - 34 }; // toolbar above, Cesium's credits below
      const boxes = ids.map((id) => ({ id, w: parts[id].root.offsetWidth, h: parts[id].root.offsetHeight }));
      forgetGone();
      const spots = placeBoxes(boxes, obstacles(), area);
      for (const { id, w } of boxes) {
        const spot = spots[id] ?? { x: area.x1 - w, y: area.y0 };
        const { style } = parts[id].root;
        const x = `${Math.round(spot.x)}px`;
        const y = `${Math.round(spot.y)}px`;
        if (style.left !== x) style.left = x;
        if (style.top !== y) style.top = y;
      }
    }

    // Anything appearing, moving or closing in the UI can mean a new layout. Only
    // the boxes themselves count (added, removed, shown, hidden, moved): what
    // happens inside them, such as the drive HUD rewriting its speed several
    // times a second, is ignored, so it causes no forced re-measuring. A box
    // that changes size with its content is caught by the ResizeObserver below,
    // which fires only when the size really changes.
    const watcher = new MutationObserver((list) => {
      for (const m of list) {
        const t = m.target;
        const structural = m.type === 'childList' ? t === app || isContainer(t) : t === app || isObstacle(t);
        if (structural) {
          layoutSoon();
          return;
        }
      }
    });
    const sized = new Set(); // boxes watched for size changes
    const sizer = typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          for (const { target, borderBoxSize, contentRect } of entries) {
            // a HUD is laid out at the widest it has been, so only growth matters
            const w = borderBoxSize?.[0]?.inlineSize ?? contentRect.width;
            if (target.classList.contains('hud') && w <= (widest.get(target) ?? 0) + 0.5) continue;
            layoutSoon();
            return;
          }
        })
      : null;
    function watchSize(node) {
      if (!sizer || sized.has(node)) return;
      sized.add(node);
      sizer.observe(node);
    }
    function forgetGone() {
      for (const node of sized) {
        if (node.isConnected && isObstacle(node)) continue;
        sizer.unobserve(node);
        sized.delete(node);
      }
    }

    // ---- switching ----
    let offFrame = null;
    function apply() {
      for (const id of Object.keys(makers)) {
        const on = !!settings.get(`mapui.${id}`);
        if (on && !parts[id]) {
          parts[id] = makers[id]();
          app.append(parts[id].root);
          parts[id].frame?.();
          parts[id].centre?.();
        } else if (!on && parts[id]) {
          parts[id].destroy?.();
          parts[id].root.remove();
          delete parts[id];
        }
      }
      const any = Object.keys(parts).length > 0;
      if (any && !offFrame) {
        offFrame = scene.postRender.addEventListener(onFrame);
        watcher.observe(app, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
        window.addEventListener('resize', layoutSoon);
      } else if (!any && offFrame) {
        offFrame();
        offFrame = null;
        watcher.disconnect();
        sizer?.disconnect();
        sized.clear();
        window.removeEventListener('resize', layoutSoon);
        clearTimeout(pickTimer);
        clearTimeout(layoutTimer);
        pickTimer = layoutTimer = 0;
        pivot = null;
      }
      if (any) {
        pickSoon();
        layout();
      }
    }
    for (const id of Object.keys(makers)) settings.onChange(`mapui.${id}`, apply);
    apply();

    // ---- commands ----
    ctx.commands.add({
      id: 'mapui.north',
      title: 'Face north',
      icon: '🧭',
      hint: 'Turn the view so that north is up',
      keywords: 'reset north compass rotate heading',
      run: cam.north,
    });
    ctx.commands.add({
      id: 'mapui.topdown',
      title: 'Top-down view',
      icon: '🗺️',
      hint: 'Look straight down, like a map; run it again to tilt back',
      keywords: 'plan bird eye 2d vertical tilt',
      run: cam.topDown,
    });

    ctx.mapui = {
      camera: cam,
      layout,
      moveTo,
      parts,
      get pivot() {
        return pivot;
      },
      get active() {
        return !!offFrame;
      },
    };
  },
};
