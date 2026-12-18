// Click-on-the-map input for features: pick a point, draw a line, polygon or
// circle on the 3D city. It claims ctx.tool (so only one tool has the mouse),
// shows a hint bar, draws a live preview and cleans everything up afterwards.
//
//   const pts = await ctx.sketch.draw('routing', { type: 'line', hint: 'Click the start, then the end', max: 2 });
//   if (!pts) return;            // cancelled (Esc, right-click with too few points, or another tool)
//   pts[0]                       // { lon, lat, height, position: Cartesian3 }  (height: ellipsoid, m)
//
// type     'point' | 'line' | 'polygon' | 'circle' (circle: [centre, edge] and .radius in metres)
// max      finish by itself after this many clicks (point 1, circle 2, others unlimited)
// min      fewest points for a valid result (line 2, polygon 3)
// color    CSS colour of the preview
// onPoint  (points) after every click;  onMove(point | null, points) as the mouse moves
//
// Lines and polygons finish on double-click, right-click or Enter; Backspace
// removes the last point. ctx.sketch.pickAt(windowPosition) is the picking on
// its own. Nothing runs while no sketch is active.

import { events } from './events.js';
import { isTyping } from './commands.js';

const HINTS = {
  point: 'Click a point',
  line: 'Click points along the line; double-click to finish',
  polygon: 'Click the corners; double-click to finish',
  circle: 'Click the centre, then the edge',
};

export function createSketch(ctx) {
  const { Cesium, viewer, scene, render, ui } = ctx;
  const { Cartesian3, Cartographic } = Cesium;
  const canvas = scene.canvas;
  const DEG = Cesium.Math.DEGREES_PER_RADIAN;
  let active = null;

  const sane = (p) => p && Number.isFinite(p.x) && Cartesian3.magnitude(p) > 6.3e6 && Cartesian3.distance(p, viewer.camera.positionWC) < 150000;

  /** Cartesian3 on the 3D city (or the globe) under a window position, or undefined. */
  function pickAt(win) {
    if (!win || win.x < 0 || win.y < 0 || win.x >= canvas.clientWidth || win.y >= canvas.clientHeight) return undefined;
    if (scene.pickPositionSupported) {
      try {
        const p = scene.pickPosition(win);
        if (sane(p)) return Cartesian3.clone(p);
      } catch {
        /* no depth this frame */
      }
    }
    const ray = viewer.camera.getPickRay(win);
    const g = ray && scene.globe?.pick(ray, scene);
    if (sane(g)) return g;
    const e = viewer.camera.pickEllipsoid(win);
    return sane(e) ? e : undefined;
  }

  function toPoint(position) {
    const c = Cartographic.fromCartesian(position);
    return { lon: c.longitude * DEG, lat: c.latitude * DEG, height: c.height, position };
  }

  /** Points of a circle of `radius` m around `centre` (a Cartesian3), at its height. */
  function circlePositions(centre, radius, n = 72) {
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(centre);
    return Array.from({ length: n + 1 }, (_, i) => {
      const a = (i / n) * Math.PI * 2;
      return Cesium.Matrix4.multiplyByPoint(enu, new Cartesian3(Math.cos(a) * radius, Math.sin(a) * radius, 0), new Cartesian3());
    });
  }

  function draw(id, opts = {}) {
    const type = opts.type || 'point';
    const max = opts.max ?? { point: 1, circle: 2 }[type] ?? Infinity;
    const min = opts.min ?? { point: 1, line: 2, polygon: 3, circle: 2 }[type];
    const css = Cesium.Color.fromCssColorString(opts.color || '#0fe580');
    active?.finish(null); // an earlier sketch is still waiting for clicks

    return new Promise((resolve) => {
      const points = [];
      let hover = null;
      let lastClick = null;
      let raf = 0;
      let move = null;

      const root = scene.primitives.add(new Cesium.PrimitiveCollection());
      const lines = root.add(new Cesium.PolylineCollection());
      const dots = root.add(new Cesium.PointPrimitiveCollection({ blendOption: Cesium.BlendOption.TRANSLUCENT }));
      const shape = lines.add({ show: false, width: 3, material: Cesium.Material.fromType('Color', { color: css.withAlpha(0.95) }) });

      const bar = ui.el(
        'div',
        { class: 'sketch-hint' },
        ui.el('span', { text: opts.hint || HINTS[type] }),
        ui.el('button', { class: 'btn small', text: 'Cancel', onclick: () => session.finish(null) }),
      );
      document.getElementById('app-ui').append(bar);
      const cursor = canvas.style.cursor;
      canvas.style.cursor = 'crosshair';

      function redraw() {
        const live = hover && points.length < max ? [...points, hover] : points;
        let pos = live.map((p) => p.position);
        if (type === 'circle') pos = pos.length > 1 ? circlePositions(pos[0], Cartesian3.distance(pos[0], pos[1])) : [];
        else if (type === 'polygon' && pos.length > 2) pos = [...pos, pos[0]];
        shape.show = pos.length > 1 && type !== 'point';
        if (shape.show) shape.positions = pos;
        dots.removeAll();
        for (const p of live) {
          dots.add({
            position: p.position,
            pixelSize: 9,
            color: css.withAlpha(0.95),
            outlineColor: Cesium.Color.WHITE.withAlpha(0.95),
            outlineWidth: 1.5,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          });
        }
        render.request();
      }

      const onKey = (e) => {
        if (isTyping(e)) return;
        if (e.key === 'Escape') session.finish(null);
        else if (e.key === 'Enter') complete();
        else if (e.key === 'Backspace' && points.length) {
          points.pop();
          opts.onPoint?.(points);
          redraw();
        } else return;
        e.preventDefault();
        e.stopPropagation();
      };

      const handler = new Cesium.ScreenSpaceEventHandler(canvas);
      const session = {
        id,
        finish(result) {
          if (active !== session) return;
          active = null;
          handler.destroy();
          window.removeEventListener('keydown', onKey, true);
          cancelAnimationFrame(raf);
          bar.remove();
          canvas.style.cursor = cursor;
          scene.primitives.remove(root);
          render.request();
          ctx.tool.release(id);
          if (result && type === 'circle') result.radius = Cartesian3.distance(result[0].position, result[1].position);
          resolve(result);
        },
      };
      const complete = () => session.finish(points.length >= min ? points : null);

      const T = Cesium.ScreenSpaceEventType;
      handler.setInputAction(({ position }) => {
        // the second click of a double-click lands on the same pixel: that ends the shape
        if (lastClick && Math.hypot(position.x - lastClick.x, position.y - lastClick.y) < 4 && performance.now() - lastClick.t < 400) return;
        lastClick = { x: position.x, y: position.y, t: performance.now() };
        const p = pickAt(position);
        if (!p) {
          ui.toast('Nothing there to click on. Aim at the city or the ground.', { kind: 'warn' });
          return;
        }
        points.push(toPoint(p));
        hover = null;
        opts.onPoint?.(points);
        if (active !== session) return;
        redraw();
        if (points.length >= max) complete();
      }, T.LEFT_CLICK);
      handler.setInputAction(() => max === Infinity && complete(), T.LEFT_DOUBLE_CLICK);
      handler.setInputAction(() => (max === Infinity ? complete() : session.finish(null)), T.RIGHT_CLICK);
      handler.setInputAction(({ endPosition }) => {
        move = Cesium.Cartesian2.clone(endPosition);
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (active !== session) return;
          const p = pickAt(move);
          hover = p ? toPoint(p) : null;
          opts.onMove?.(hover, points);
          redraw();
        });
      }, T.MOUSE_MOVE);
      window.addEventListener('keydown', onKey, true);

      active = session;
      ctx.tool.claim(id, () => session.finish(null));
      events.emit('sketch:start', id);
    });
  }

  return {
    draw,
    pickAt,
    toPoint,
    circlePositions,
    /** Cancel a running sketch (only `id`'s, if given). */
    cancel(id) {
      if (active && (id === undefined || active.id === id)) active.finish(null);
    },
    get active() {
      return active?.id ?? null;
    },
  };
}
