// Drag handles for the selected planner objects: move, turn, resize, raise, plus
// storeys and corners for a building. They are billboards a fixed size on screen,
// found by distance in pixels rather than by GPU picking.
//
// A press on a handle is caught before it reaches the canvas, so neither the
// camera nor the app's click handling sees the drag. Listeners, outlines and
// icons exist only while something is selected; nothing runs per frame.
//
//   const h = createHandles(ctx, { terrain: () => t, onLift, onDrag, onDrop, onCancel });
//   h.show(objects);  h.hide();

import { ASSETS } from './assets.js';
import { asRectangle, buildingHeight, deltaEN, fromEN, rayPlaneZ, rayVertical, toEN, wrapDeg } from './shapes.js';
import { centreOf, LIMITS, moveObjects, raiseObjects, rotateObjects, scaleObjects, withRing } from './state.js';

const ICONS = { move: ['✥', '#0fe580'], rotate: ['⟳', '#a9a3ff'], scale: ['⤢', '#ffb020'], raise: ['⇕', '#6aabf1'], height: ['▲', '#ff8d5c'], corner: ['', '#ffffff'] };
const TIPS = {
  move: 'Drag to move. Shift: whole metres',
  rotate: 'Drag to turn. Shift: steps of 15°',
  scale: 'Drag to resize',
  raise: 'Drag to raise or lower',
  height: 'Drag to change the number of storeys',
  corner: 'Drag to move this corner. Shift: let a rectangle lose its right angles',
};
const DEG = Math.PI / 180;

export function createHandles(ctx, { terrain, onLift, onDrag, onDrop, onCancel }) {
  const { Cesium, scene, render, viewer, ui } = ctx;
  const { Cartesian3, Matrix4 } = Cesium;
  const canvas = scene.canvas;
  const catcher = canvas.parentElement;
  let root = null;
  let outline = null;
  let selected = [];
  let handles = []; // [{ id, kind, index, world }]
  let frame = null; // { centre, h, enu, inv }
  let drag = null;
  let hovered = null;
  const icons = new Map();

  const tip = ui.el('div', { class: 'planner-readout' });
  tip.hidden = true;

  function icon(kind) {
    if (!icons.has(kind)) {
      const [glyph, colour] = ICONS[kind];
      const c = document.createElement('canvas');
      const s = (c.width = c.height = kind === 'corner' ? 28 : 56);
      const g = c.getContext('2d');
      g.beginPath();
      g.arc(s / 2, s / 2, s / 2 - 4, 0, 7);
      g.fillStyle = kind === 'corner' ? '#635bff' : 'rgba(37, 35, 45, 0.92)';
      g.fill();
      g.lineWidth = 4;
      g.strokeStyle = colour;
      g.stroke();
      g.fillStyle = colour;
      g.font = '600 30px "Segoe UI Symbol", "Segoe UI", sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(glyph, s / 2, s / 2 + 2);
      icons.set(kind, c);
    }
    return icons.get(kind);
  }

  const world = (x, y, z) => Matrix4.multiplyByPoint(frame.enu, new Cartesian3(x, y, z), new Cartesian3());
  /** Corners of an object's outline around the selection's centre: { base: [[x, y, z]], top } */
  function outlineOf(o) {
    const [e, n] = deltaEN(frame.centre, [o.lon, o.lat]);
    const z = o.h + o.raise - frame.h;
    const a = ASSETS[o.asset];
    const ring = o.ring || [[a.box[0], a.box[1]], [a.box[3], a.box[1]], [a.box[3], a.box[4]], [a.box[0], a.box[4]]].map((p) => p.map((v) => v * o.scale));
    const top = o.type === 'building' ? o.storeys * o.floorH : o.type === 'site' ? 0 : (a.box[5] - (a.sink || 0)) * o.scale;
    const base = ring.map((p) => {
      const [x, y] = toEN(p, o.rot);
      return [e + x, n + y, z];
    });
    return { base, top, z };
  }

  function setFrame(objs) {
    const centre = centreOf(objs);
    const h = objs.reduce((s, o) => s + o.h + o.raise, 0) / objs.length;
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(...centre, h));
    frame = { centre, h, enu, inv: Matrix4.inverseTransformation(enu, new Matrix4()) };
  }

  function clear() {
    if (root) scene.primitives.remove(root);
    root = outline = null;
    handles = [];
  }

  function drawOutline(objs, radius) {
    const lines = [];
    const many = objs.length > 40;
    for (const o of objs) {
      const { base, top } = outlineOf(o);
      const up = (p, dz) => world(p[0], p[1], p[2] + dz);
      const loop = (dz) => [...base, base[0]].map((p) => up(p, dz));
      lines.push(loop(0.15));
      if (top > 0 && !many) {
        lines.push(loop(top));
        if (base.length < 24) for (const p of base) lines.push([up(p, 0.15), up(p, top)]);
      }
    }
    if (radius) lines.push(Array.from({ length: 65 }, (_, i) => world(radius * Math.cos((i * Math.PI) / 32), radius * Math.sin((i * Math.PI) / 32), 0.2)));
    const colour = (css, a) => Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.fromCssColorString(css).withAlpha(a));
    const look = () => new Cesium.PolylineColorAppearance({ translucent: true });
    const next = new Cesium.Primitive({
      geometryInstances: lines.map((positions, i) => {
        const ring = radius && i === lines.length - 1;
        return new Cesium.GeometryInstance({
          geometry: new Cesium.PolylineGeometry({ positions, width: ring ? 1.5 : 2.5, vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT, arcType: Cesium.ArcType.NONE }),
          attributes: { color: colour(ring ? '#a9a3ff' : '#0fe580', ring ? 0.8 : 1), depthFailColor: colour(ring ? '#a9a3ff' : '#0fe580', 0.35) },
        });
      }),
      appearance: look(),
      depthFailAppearance: look(),
      asynchronous: false,
      allowPicking: false,
      shadows: Cesium.ShadowMode.DISABLED,
    });
    if (outline) root.remove(outline);
    outline = root.add(next);
  }

  function rebuild() {
    clear();
    if (!selected.length) return render.request();
    setFrame(selected);
    root = scene.primitives.add(new Cesium.PrimitiveCollection());
    const one = selected.length === 1 ? selected[0] : null;
    let reach = 0, top = 0;
    for (const o of selected) {
      const b = outlineOf(o);
      for (const p of b.base) reach = Math.max(reach, Math.hypot(p[0], p[1]));
      top = Math.max(top, b.z + b.top);
    }
    if (one?.type === 'building') top = buildingHeight(one);
    const dist = Cartesian3.distance(scene.camera.positionWC, world(0, 0, 0));
    const mpp = (2 * dist * Math.tan((scene.camera.frustum.fovy || 1) / 2)) / Math.max(1, canvas.clientHeight); // metres per pixel
    const r = Math.max(reach * 1.12 + 0.4, 52 * mpp);
    const bearing = one ? one.rot : 90;
    const at = (deg) => world(...toEN([r, 0], deg), 0.2);
    const add = (kind, w, index) => handles.push({ kind, index, world: w, id: index === undefined ? kind : `${kind}:${index}` });
    if (one?.ring && one.ring.length <= 40) outlineOf(one).base.forEach((p, i) => add('corner', world(p[0], p[1], p[2] + 0.15), i));
    add('move', world(0, 0, 0.2));
    add('rotate', at(bearing));
    add('scale', at(bearing + 90));
    if (one?.type === 'building') add('height', world(0, 0, top));
    add('raise', world(0, 0, top + 44 * mpp));
    const icns = root.add(new Cesium.BillboardCollection({ scene }));
    for (const h of handles) {
      icns.add({ position: h.world, image: icon(h.kind), imageId: `planner-${h.kind}`, scale: 0.5, disableDepthTestDistance: Number.POSITIVE_INFINITY });
    }
    drawOutline(selected, r);
    render.request();
  }

  // ---- pointer ----

  const local = (e) => {
    const b = canvas.getBoundingClientRect();
    return new Cesium.Cartesian2(e.clientX - b.left, e.clientY - b.top);
  };
  function handleAt(win) {
    let best = null, bd = Infinity;
    for (const h of handles) {
      const p = Cesium.SceneTransforms.worldToWindowCoordinates(scene, h.world);
      if (!p) continue;
      const d = Math.hypot(p.x - win.x, p.y - win.y);
      if (d < (h.kind === 'corner' ? 11 : 17) && d < bd) (bd = d), (best = h);
    }
    return best;
  }
  /** Mouse ray in the frame of the selection. */
  function rayAt(win) {
    const r = scene.camera.getPickRay(win);
    const o = Matrix4.multiplyByPoint(frame.inv, r.origin, new Cartesian3()), d = Matrix4.multiplyByPointAsVector(frame.inv, r.direction, new Cartesian3());
    return { o: [o.x, o.y, o.z], d: [d.x, d.y, d.z] };
  }

  /** The selection after dragging handle `d` to the mouse ray: { list, rigid, text } or null. */
  function solve(d, ray, shift) {
    const { kind, start, objs } = d;
    const one = objs[0];
    const t = { centre: frame.centre, h: frame.h };
    const ground = terrain();
    if (kind === 'raise' || kind === 'height') {
      const z = rayVertical(ray);
      if (z === null) return null;
      const dz = z - start;
      if (kind === 'height') {
        const storeys = Math.min(LIMITS.storeys, Math.max(1, Math.round((one.storeys * one.floorH + dz) / one.floorH)));
        return { list: [{ ...one, storeys }], rigid: t, text: `${storeys} storey${storeys === 1 ? '' : 's'}, ${(storeys * one.floorH).toFixed(1)} m` };
      }
      let u = Math.round(dz * 10) / 10;
      if (Math.abs(one.raise + u) < 0.35) u = -one.raise; // settle back on the ground
      const list = raiseObjects(objs, u);
      return { list, rigid: { ...t, u: list[0].raise - one.raise }, text: `${list[0].raise.toFixed(1)} m above ground` };
    }
    const p = rayPlaneZ(ray, 0, 15000);
    if (!p) return null;
    if (kind === 'move') {
      let e = p[0] - start[0], n = p[1] - start[1];
      if (shift) (e = Math.round(e)), (n = Math.round(n));
      const list = moveObjects(objs, e, n, ground);
      const u = list.reduce((s, o, i) => s + o.h - objs[i].h, 0) / list.length;
      return { list, rigid: { ...t, e, n, u }, text: `${Math.abs(e).toFixed(1)} m ${e < 0 ? 'west' : 'east'}, ${Math.abs(n).toFixed(1)} m ${n < 0 ? 'south' : 'north'}` };
    }
    if (kind === 'rotate') {
      let deg = -(Math.atan2(p[1], p[0]) - Math.atan2(start[1], start[0])) / DEG;
      if (shift) deg = objs.length === 1 ? Math.round((one.rot + deg) / 15) * 15 - one.rot : Math.round(deg / 15) * 15;
      const turn = ((deg % 360) + 540) % 360 - 180;
      return { list: rotateObjects(objs, deg, frame.centre, ground), rigid: { ...t, deg }, text: objs.length === 1 ? `Bearing ${Math.round(wrapDeg(one.rot + deg)) % 360}°` : `${Math.round(turn)}°` };
    }
    if (kind === 'scale') {
      const k = Math.min(20, Math.max(0.05, Math.hypot(p[0], p[1]) / Math.hypot(start[0], start[1])));
      const list = scaleObjects(objs, k, frame.centre, ground);
      return { list, rigid: { ...t, k: list[0].ring ? k : list[0].scale / one.scale }, text: `${Math.round(k * 100)}%` };
    }
    // a corner: rectangles stay rectangles unless Shift is held
    const q = fromEN([p[0], p[1]], one.rot);
    let ring = one.ring.map((c, i) => (i === d.index ? q : c));
    if (!shift && asRectangle(one.ring)) {
      const far = one.ring[(d.index + 2) % 4], c = one.ring[d.index];
      ring = one.ring.map((v) => [Math.abs(v[0] - c[0]) < Math.abs(v[0] - far[0]) ? q[0] : v[0], Math.abs(v[1] - c[1]) < Math.abs(v[1] - far[1]) ? q[1] : v[1]]);
    }
    const next = withRing(one, ring, ground);
    if (!next) return null; // the sides would cross: stay where it was
    const r = asRectangle(next.ring);
    return { list: [next], rigid: t, text: r ? `${r.width.toFixed(1)} × ${r.depth.toFixed(1)} m` : `${Math.hypot(q[0], q[1]).toFixed(1)} m from the middle` };
  }

  function onDown(e) {
    if (e.button !== 0 || e.target !== canvas || ctx.tool.active || drag) return;
    const win = local(e);
    const h = handleAt(win);
    if (!h) return;
    const ray = rayAt(win);
    const start = h.kind === 'raise' || h.kind === 'height' ? rayVertical(ray) : rayPlaneZ(ray, 0, 15000);
    e.preventDefault();
    e.stopPropagation(); // the camera and the click handlers never see this press
    if (start === null) return ui.toast('Tilt the view a little to drag this handle.', { kind: 'warn' });
    drag = { kind: h.kind, index: h.index, start, objs: selected, last: null, raf: 0, ev: null, lifted: false };
    canvas.setPointerCapture?.(e.pointerId);
    window.addEventListener('pointermove', onDragMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('keydown', onKey, true);
    canvas.style.cursor = 'grabbing';
  }
  function onDragMove(e) {
    e.stopPropagation();
    drag.ev = { win: local(e), shift: e.shiftKey, x: e.clientX, y: e.clientY };
    drag.raf ||= requestAnimationFrame(step);
  }
  function step() {
    if (!drag) return;
    drag.raf = 0;
    const { win, shift, x, y } = drag.ev;
    const s = solve(drag, rayAt(win), shift);
    if (!s) return;
    if (!drag.lifted) {
      drag.lifted = true;
      if (root) for (let i = 0; i < root.length; i++) if (root.get(i) instanceof Cesium.BillboardCollection) root.get(i).show = false;
      onLift(drag.objs);
    }
    drag.last = s;
    tip.textContent = s.text;
    tip.hidden = false;
    tip.style.transform = `translate(${x + 16}px, ${y + 14}px)`;
    onDrag(s.list, s.rigid);
    drawOutline(s.list, 0);
    render.request();
  }
  function end() {
    const d = drag;
    drag = null;
    cancelAnimationFrame(d.raf);
    window.removeEventListener('pointermove', onDragMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', cancel, true);
    window.removeEventListener('keydown', onKey, true);
    canvas.style.cursor = '';
    tip.hidden = true;
    return d;
  }
  function onUp(e) {
    e.stopPropagation();
    if (drag.raf) cancelAnimationFrame(drag.raf), step(); // the last move may still be waiting for its frame
    const d = end();
    if (d.last) onDrop(d.last.list, d.kind);
    else rebuild();
  }
  function cancel() {
    if (!drag) return;
    const d = end();
    if (d.lifted) onCancel();
    rebuild();
  }
  function onKey(e) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    cancel();
  }
  function onHover(e) {
    if (drag || e.target !== canvas || e.buttons || ctx.tool.active) return;
    const h = handleAt(local(e));
    if (h?.id === hovered) return;
    hovered = h?.id ?? null;
    canvas.style.cursor = h ? 'grab' : '';
    canvas.title = h ? TIPS[h.kind] : '';
  }

  let listening = null;
  function listen(on) {
    if (!!listening === on) return;
    if (on) {
      catcher.addEventListener('pointerdown', onDown, true);
      catcher.addEventListener('pointermove', onHover, true);
      listening = viewer.camera.moveEnd.addEventListener(() => !drag && rebuild()); // keep the handles clear of each other
      document.getElementById('app-ui').append(tip);
    } else {
      catcher.removeEventListener('pointerdown', onDown, true);
      catcher.removeEventListener('pointermove', onHover, true);
      listening();
      listening = null;
      tip.remove();
      if (hovered) canvas.style.cursor = canvas.title = '';
      hovered = null;
    }
  }

  return {
    show(objs) {
      if (drag) cancel();
      selected = objs;
      listen(objs.length > 0);
      rebuild();
    },
    hide() {
      if (drag) cancel();
      selected = [];
      listen(false);
      clear();
      render.request();
    },
    get dragging() {
      return !!drag;
    },
    /** Window positions of the handles, for tests. */
    positions: () => Object.fromEntries(handles.map((h) => [h.id, Cesium.SceneTransforms.worldToWindowCoordinates(scene, h.world)])),
  };
}
