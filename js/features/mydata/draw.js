// Draws imported layers and notes on the city.
//
// Cost: points are one PointPrimitiveCollection per layer (20,000 is fine);
// lines and areas are draped in batches of up to 1,000 shapes per primitive,
// built in Cesium's workers. Nothing runs per frame. Colour, opacity and filter
// changes are written into the existing batches; only a change of shape (line
// width, outlines, height) builds new ones, and the old ones stay until those
// are ready so the map doesn't blink. Labels are re-chosen when the camera stops.

import { splitGeometry } from './base.js';
import { classify, display, filterRows } from './style.js';
import { centreOf, noteGeometry } from './notes.js';

const BATCH = 1000;
const MAX_LABELS = 250;
const PICKED = '#ffffff';
const FONT = '600 13px "Segoe UI", system-ui, sans-serif';

/** A spot to label or fly to: the point itself, the middle of a line, the centroid of the biggest area. */
export function anchorOf(g) {
  const { points, lines, polygons } = splitGeometry(g);
  if (points.length) return points[0];
  if (lines.length) {
    const l = lines.reduce((a, b) => (b.length > a.length ? b : a));
    const a = l[Math.floor((l.length - 1) / 2)], b = l[Math.ceil((l.length - 1) / 2)];
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  }
  let best = null;
  for (const [r] of polygons) {
    let a = 0, x = 0, y = 0;
    for (let i = 1; i < r.length; i++) {
      // relative to the first corner, or the differences drown in rounding
      const px = r[i - 1][0] - r[0][0], py = r[i - 1][1] - r[0][1], qx = r[i][0] - r[0][0], qy = r[i][1] - r[0][1];
      const c = px * qy - qx * py;
      (a += c), (x += (px + qx) * c), (y += (py + qy) * c);
    }
    if (!best || Math.abs(a) > best.a) best = { a: Math.abs(a), at: a ? [r[0][0] + x / (3 * a), r[0][1] + y / (3 * a)] : r[0] };
  }
  return best.at;
}

/** Shared by layers and notes: builds draped batches and swaps them in when ready. */
function createBatches(ctx, root) {
  const { Cesium, render } = ctx;
  let live = [], pending = null, timer = 0;

  const cartesians = (line) => {
    const out = [];
    for (const c of line) {
      const p = Cesium.Cartesian3.fromDegrees(c[0], c[1]);
      if (!out.length || Cesium.Cartesian3.distanceSquared(p, out[out.length - 1]) > 1e-4) out.push(p); // repeated points break the geometry
    }
    return out;
  };
  const hierarchy = (rings) => new Cesium.PolygonHierarchy(cartesians(rings[0]), rings.slice(1).map((r) => new Cesium.PolygonHierarchy(cartesians(r))));
  const attributes = (css, alpha, show = true) => ({
    color: Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.fromCssColorString(css).withAlpha(alpha)),
    show: new Cesium.ShowGeometryInstanceAttribute(show),
  });

  const make = {
    fill: (list) =>
      new Cesium.GroundPrimitive({
        geometryInstances: list,
        appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }),
        classificationType: Cesium.ClassificationType.BOTH,
      }),
    line: (list) =>
      new Cesium.GroundPolylinePrimitive({ geometryInstances: list, appearance: new Cesium.PolylineColorAppearance(), classificationType: Cesium.ClassificationType.BOTH }),
    block: (list) => new Cesium.Primitive({ geometryInstances: list, appearance: new Cesium.PerInstanceColorAppearance({ translucent: true, closed: true }) }),
  };

  const drop = (prims) => prims.forEach((p) => root.remove(p));

  // Cesium 1.134 reports geometry that failed in its worker by throwing from the
  // primitive's next update (a render error), and `ready` may then never come:
  // stop asking for frames after a minute and keep what was there before.
  const GIVE_UP = 500; // ticks of 120 ms
  function pump() {
    clearInterval(timer);
    let ticks = 0;
    timer = setInterval(() => {
      render.request();
      if (!pending.prims.every((p) => p.ready)) {
        if (++ticks < GIVE_UP) return;
        clearInterval(timer);
        timer = 0;
        console.warn('[mydata] shapes did not finish building; leaving the previous ones');
        drop(pending.prims);
        pending = null;
        return;
      }
      clearInterval(timer);
      timer = 0;
      const { prims, onReady } = pending;
      pending = null;
      drop(live);
      live = prims;
      onReady?.();
      render.request();
    }, 120);
  }

  return {
    /** items: [{ kind: 'fill' | 'line' | 'block', id, color, alpha, show, rings | line, loop, width, base, top }] */
    build(items, onReady) {
      if (pending) drop(pending.prims);
      const lists = { fill: [], line: [], block: [] };
      for (const it of items) {
        let geometry;
        if (it.kind === 'line') {
          const positions = cartesians(it.line);
          if (it.loop && positions.length > 2 && Cesium.Cartesian3.distanceSquared(positions[0], positions[positions.length - 1]) < 1e-4) positions.pop();
          if (positions.length < 2) continue;
          geometry = new Cesium.GroundPolylineGeometry({ positions, width: it.width, loop: !!it.loop && positions.length > 2 });
        } else if (it.kind === 'fill') geometry = new Cesium.PolygonGeometry({ polygonHierarchy: hierarchy(it.rings) });
        else geometry = new Cesium.PolygonGeometry({ polygonHierarchy: hierarchy(it.rings), height: it.base, extrudedHeight: it.top, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT });
        lists[it.kind].push(new Cesium.GeometryInstance({ geometry, id: it.id, attributes: attributes(it.color, it.alpha, it.show) }));
      }
      const prims = [];
      for (const kind of ['block', 'fill', 'line']) {
        const l = lists[kind];
        for (let i = 0; i < l.length; i += BATCH) {
          const p = make[kind](l.slice(i, i + BATCH));
          p.mydataIds = l.slice(i, i + BATCH).map((x) => x.id);
          prims.push(root.add(p));
        }
      }
      pending = { prims, onReady };
      pump();
    },
    /** look(id) -> { color, alpha, show } for every shape already on screen. */
    restyle(look) {
      for (const p of live) {
        for (const id of p.mydataIds) {
          const a = p.getGeometryInstanceAttributes(id);
          if (!a) continue; // a shape with no area was dropped when the geometry was made
          const { color, alpha, show } = look(id);
          a.color = Cesium.ColorGeometryInstanceAttribute.toValue(Cesium.Color.fromCssColorString(color).withAlpha(alpha));
          a.show = Cesium.ShowGeometryInstanceAttribute.toValue(show);
        }
      }
      render.request();
    },
    get busy() {
      return !!pending;
    },
    destroy() {
      clearInterval(timer);
      pending = null;
    },
  };
}

function labelOptions(Cesium, position, text, size) {
  return {
    position,
    text,
    font: FONT,
    fillColor: Cesium.Color.WHITE,
    outlineColor: Cesium.Color.fromCssColorString('#17151d'),
    outlineWidth: 4,
    style: Cesium.LabelStyle.FILL_AND_OUTLINE, // no background: that would write depth and get in the way of clicks
    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
    horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
    pixelOffset: new Cesium.Cartesian2(0, -size / 2 - 4),
    disableDepthTestDistance: Number.POSITIVE_INFINITY,
  };
}

/**
 * layer: { columns, rows, geoms }; heightAt(lon, lat) -> ellipsoid metres of the
 * roof or ground. update(style) draws or restyles; select(row) highlights one.
 */
export function createLayerView(ctx, layer, heightAt, groundAt) {
  const { Cesium, scene, viewer, render, charts } = ctx;
  const root = scene.primitives.add(new Cesium.PrimitiveCollection());
  const batches = createBatches(ctx, root);
  const parts = layer.geoms.map((g) => splitGeometry(g));
  const anchors = layer.geoms.map(anchorOf);
  const hasShapes = parts.some((p) => p.lines.length || p.polygons.length);
  let dots = null, labels = null, offMove = null;
  let style = null, shade = null, keep = null, shapeKey = '', selected = -1;

  const at = (c) => Cesium.Cartesian3.fromDegrees(c[0], c[1], heightAt(c[0], c[1]) + 1);
  const id = (i, role) => ({ mydata: layer, i, role });

  const look = ({ i, role }) => {
    const on = i === selected;
    const color = on ? PICKED : shade.palette[shade.cls[i]];
    const alpha = role === 'edge' ? Math.min(1, style.opacity + 0.3) : role === 'line' ? Math.min(1, style.opacity + 0.15) : on ? Math.max(0.6, style.opacity) : style.opacity;
    return { color, alpha, show: keep[i] === 1 };
  };

  function drawPoints() {
    if (!parts.some((p) => p.points.length)) return;
    const first = !dots;
    if (first) dots = root.add(new Cesium.PointPrimitiveCollection({ blendOption: Cesium.BlendOption.TRANSLUCENT }));
    const colors = shade.palette.map((c) => Cesium.Color.fromCssColorString(c).withAlpha(Math.min(1, style.opacity + 0.15)));
    const edge = Cesium.Color.fromCssColorString('#17151d').withAlpha(Math.min(0.8, style.opacity));
    const picked = Cesium.Color.fromCssColorString(PICKED);
    const depth = style.through ? Number.POSITIVE_INFINITY : 0;
    let k = 0;
    parts.forEach((p, i) => {
      for (const c of p.points) {
        const d = first ? dots.add({ position: at(c), id: id(i, 'point'), outlineWidth: 1, scaleByDistance: new Cesium.NearFarScalar(800, 1.2, 15000, 0.55) }) : dots.get(k);
        k++;
        d.color = i === selected ? picked : colors[shade.cls[i]];
        d.pixelSize = i === selected ? style.size + 6 : style.size;
        d.outlineColor = edge;
        d.outlineWidth = style.size > 4 ? 1 : 0;
        d.show = keep[i] === 1;
        d.disableDepthTestDistance = i === selected ? Number.POSITIVE_INFINITY : depth;
      }
    });
  }

  /** Metres above the ground for each area, the largest value reaching style.extrudeMax. */
  function heights() {
    const c = layer.columns.findIndex((x) => x.name === style.extrudeBy && x.type === 'number');
    if (c < 0) return null;
    const top = layer.rows.reduce((m, r) => Math.max(m, r[c] || 0), 0) || 1;
    return layer.rows.map((r) => Math.max(0, ((r[c] || 0) / top) * style.extrudeMax));
  }

  function drawShapes() {
    if (!hasShapes) return;
    const key = [style.width, style.outline, style.extrudeBy, style.extrudeBy && style.extrudeMax].join('|');
    if (key === shapeKey) {
      if (!batches.busy) batches.restyle(look); // a build in progress picks the new look up when it finishes
      return;
    }
    shapeKey = key;
    const tall = heights();
    const items = [];
    const add = (i, role, kind, more) => {
      const tag = id(i, role);
      items.push({ kind, id: tag, ...look(tag), ...more });
    };
    parts.forEach((p, i) => {
      for (const line of p.lines) add(i, 'line', 'line', { line, width: style.width });
      for (const rings of p.polygons) {
        if (tall) {
          // sit on the lowest corner, a little sunk, so slopes leave no gap underneath
          const step = Math.max(1, Math.floor(rings[0].length / 40));
          let base = Infinity;
          for (let k = 0; k < rings[0].length; k += step) base = Math.min(base, groundAt(...rings[0][k]));
          add(i, 'fill', 'block', { rings, base: base - 3, top: base + 2 + tall[i] });
        } else {
          add(i, 'fill', 'fill', { rings });
          if (style.outline) for (const line of rings) add(i, 'edge', 'line', { line, loop: true, width: Math.min(style.width, 3) });
        }
      }
    });
    batches.build(items, () => batches.restyle(look));
  }

  /** Label what is nearest the camera, skipping any label that would cover an earlier one. */
  function drawLabels() {
    const c = layer.columns.findIndex((x) => x.name === style.labelBy);
    if (c < 0) {
      offMove?.();
      offMove = null;
      if (labels) root.remove(labels);
      labels = null;
      return;
    }
    labels ??= root.add(new Cesium.LabelCollection());
    offMove ??= viewer.camera.moveEnd.addEventListener(() => drawLabels());
    labels.removeAll();
    const eye = viewer.camera.positionCartographic;
    const lon = Cesium.Math.toDegrees(eye.longitude), lat = Cesium.Math.toDegrees(eye.latitude), kx = Math.cos(eye.latitude);
    const W = scene.canvas.clientWidth, H = scene.canvas.clientHeight;
    const order = [];
    anchors.forEach((a, i) => {
      if (keep[i] && display(layer.rows[i][c])) order.push([((a[0] - lon) * kx) ** 2 + (a[1] - lat) ** 2, i]);
    });
    order.sort((a, b) => a[0] - b[0]);
    const boxes = [];
    for (const [, i] of order) {
      const pos = at(anchors[i]);
      const w = Cesium.SceneTransforms.worldToWindowCoordinates(scene, pos);
      if (!w || w.x < 0 || w.y < 0 || w.x > W || w.y > H) continue;
      const raw = display(layer.rows[i][c]).replace(/\s+/g, ' ');
      const text = raw.length > 40 ? `${raw.slice(0, 39)}…` : raw;
      const half = text.length * 3.8 + 4;
      if (boxes.some((b) => Math.abs(b.x - w.x) < b.half + half && Math.abs(b.y - w.y) < 18)) continue;
      boxes.push({ x: w.x, y: w.y, half });
      labels.add({ ...labelOptions(Cesium, pos, text, parts[i].points.length ? style.size : 0), id: id(i, 'label') });
      if (boxes.length >= MAX_LABELS) break;
    }
    render.request();
  }

  return {
    anchors,
    hasPoints: parts.some((p) => p.points.length),
    hasLines: parts.some((p) => p.lines.length),
    hasAreas: parts.some((p) => p.polygons.length),
    get legend() {
      return shade?.legend || [];
    },
    get keep() {
      return keep;
    },
    get busy() {
      return batches.busy;
    },
    update(next) {
      style = next;
      shade = classify(layer, style, charts);
      keep = filterRows(layer, style.filter);
      drawPoints();
      drawShapes();
      drawLabels();
      render.request();
    },
    select(i) {
      if (i === selected) return;
      selected = i;
      drawPoints();
      if (hasShapes && !batches.busy) batches.restyle(look);
      render.request();
    },
    colorOf: (i) => shade.palette[shade.cls[i]],
    destroy() {
      offMove?.();
      batches.destroy();
      scene.primitives.remove(root);
      render.request();
    },
  };
}

/** Notes: pins, draped lines and areas, with their titles. set(list, selectedId) redraws them all. */
export function createNotesView(ctx, heightAt) {
  const { Cesium, scene, render } = ctx;
  const root = scene.primitives.add(new Cesium.PrimitiveCollection());
  const batches = createBatches(ctx, root);
  const dots = root.add(new Cesium.PointPrimitiveCollection({ blendOption: Cesium.BlendOption.TRANSLUCENT }));
  const labels = root.add(new Cesium.LabelCollection());
  let before = '';

  return {
    positionOf(n) {
      // a line's label belongs on the line, not in the middle of its box
      const [lon, lat] = n.type === 'line' || n.type === 'sketch' ? anchorOf(noteGeometry(n)) : centreOf(n);
      return Cesium.Cartesian3.fromDegrees(lon, lat, n.height ?? heightAt(lon, lat));
    },
    set(list, selected) {
      dots.removeAll();
      labels.removeAll();
      const items = [];
      for (const n of list) {
        const id = { mydataNote: n.id };
        const big = n.id === selected;
        const at = this.positionOf(n);
        if (n.type === 'pin') {
          dots.add({
            position: at,
            id,
            pixelSize: big ? 17 : 13,
            color: Cesium.Color.fromCssColorString(n.color),
            outlineColor: big ? Cesium.Color.WHITE : Cesium.Color.fromCssColorString('#17151d'),
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          });
        } else {
          const { lines, polygons } = splitGeometry(noteGeometry(n));
          for (const line of lines) items.push({ kind: 'line', id, color: n.color, alpha: 0.95, line, width: big ? 7 : 5 });
          for (const rings of polygons) {
            items.push({ kind: 'fill', id, color: n.color, alpha: big ? 0.45 : 0.3, rings });
            items.push({ kind: 'line', id, color: n.color, alpha: 0.95, line: rings[0], loop: true, width: big ? 5 : 3 });
          }
        }
        const title = n.title.replace(/\s+/g, ' ').trim();
        if (title) labels.add({ ...labelOptions(Cesium, at, title.length > 50 ? `${title.slice(0, 49)}…` : title, n.type === 'pin' ? 14 : 0), id });
      }
      // Retyping a title must not rebuild the draped shapes
      const key = JSON.stringify(items.map((i) => [i.id.mydataNote, i.kind, i.color, i.width, i.alpha, i.line || i.rings]));
      if (key !== before) batches.build(items);
      before = key;
      render.request();
    },
    get busy() {
      return batches.busy;
    },
    destroy() {
      batches.destroy();
      scene.primitives.remove(root);
      render.request();
    },
  };
}
