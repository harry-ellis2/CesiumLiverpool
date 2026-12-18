// Drawing for the city data features (crime, food, counts, heritage): points
// with optional count labels, draped areas with outlines, the part of the city
// in view, and flying to a place. Shared so the four look and behave alike.
//
// Cost: one PointPrimitiveCollection (plus a LabelCollection if asked for) and,
// for areas, one GroundPrimitive and one GroundPolylinePrimitive. Nothing runs
// per frame. Each layer is created on first use and destroyed by destroy().

import { visibleRect, groundHit, footprint, boxOf } from './view.js';

const FALLBACK_GROUND = 60; // ellipsoid metres: about street level where the surface model has nothing
const LIFT = 3; // m above the ground or roof, so points don't sink into the mesh

/**
 * Resolves to (lon, lat, mode) -> ellipsoid height for a marker, from the city
 * surface model. mode 'ground' (streets) or 'surface' (roof tops). If the model
 * can't load, every marker gets a fixed street-level height instead.
 */
export async function heightFn(ctx) {
  let t = null;
  try {
    t = await ctx.terrain.load();
  } catch (err) {
    console.warn('[citydata] surface model not loaded; markers use a fixed height', err);
  }
  return (lon, lat, mode = 'ground') => {
    if (!t) return FALLBACK_GROUND + LIFT;
    let h = mode === 'surface' ? t.surface(lon, lat) : t.ground(lon, lat);
    if (!Number.isFinite(h)) h = t.ground(lon, lat);
    return (Number.isFinite(h) ? h : FALLBACK_GROUND) + LIFT;
  };
}

/** The pick id a layer gives its markers; `owner` tells the features apart. */
export const pickedData = (picked, owner) => (picked?.id?.citydata === owner ? picked.id.data : undefined);

/**
 * A point layer. set(items) replaces everything:
 *   items: [{ lon, lat, h, color (css), size (px), data, label?, outline? (css) }]
 * Picking returns { citydata: owner, data }; read it with pickedData().
 */
export function createPoints(ctx, owner) {
  const { Cesium, scene, render } = ctx;
  const colors = new Map();
  const color = (css) => {
    if (!colors.has(css)) colors.set(css, Cesium.Color.fromCssColorString(css));
    return colors.get(css);
  };
  const scale = new Cesium.NearFarScalar(300, 1.2, 20000, 0.55);
  let points = null, labels = null, selected = null;
  const byData = new Map();
  const DARK = Cesium.Color.fromCssColorString('rgba(10, 8, 20, 0.75)');

  function ensure(withLabels) {
    if (!points) points = scene.primitives.add(new Cesium.PointPrimitiveCollection({ blendOption: Cesium.BlendOption.OPAQUE_AND_TRANSLUCENT }));
    if (withLabels && !labels) labels = scene.primitives.add(new Cesium.LabelCollection());
  }

  return {
    set(items) {
      ensure(items.some((i) => i.label));
      points.removeAll();
      labels?.removeAll();
      byData.clear();
      selected = null;
      for (const it of items) {
        const position = Cesium.Cartesian3.fromDegrees(it.lon, it.lat, it.h);
        const outline = it.outline ? color(it.outline) : DARK;
        const p = points.add({
          position,
          pixelSize: it.size,
          color: color(it.color),
          outlineColor: outline,
          outlineWidth: 1.5,
          scaleByDistance: scale,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          id: { citydata: owner, data: it.data },
        });
        p._cdOutline = outline; // the setter copies into the point's own colour, so keep the original
        byData.set(it.data, p);
        if (it.label && labels)
          labels.add({
            position,
            text: it.label,
            font: '600 12px Inter, "Segoe UI", sans-serif',
            fillColor: Cesium.Color.WHITE,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 3,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            // Above the point, not on it: both skip the depth test, so whichever is drawn
            // first hides the other where they overlap.
            horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            pixelOffset: new Cesium.Cartesian2(0, -(it.size / 2 + 2)),
            pixelOffsetScaleByDistance: scale,
            scaleByDistance: scale,
            distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 6000),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            id: { citydata: owner, data: it.data },
          });
      }
      render.request();
    },
    /** Ring the marker for this data (or none). */
    select(data) {
      if (selected) {
        selected.outlineColor = selected._cdOutline;
        selected.outlineWidth = 1.5;
      }
      selected = data == null ? null : byData.get(data) || null;
      if (selected) {
        selected.outlineColor = Cesium.Color.WHITE;
        selected.outlineWidth = 3;
      }
      render.request();
    },
    get count() {
      return points ? points.length : 0;
    },
    destroy() {
      for (const c of [points, labels]) if (c) scene.primitives.remove(c); // remove() destroys it
      points = labels = selected = null;
      byData.clear();
      render.request();
    },
  };
}

/**
 * Draped areas with outlines. set(areas) replaces everything:
 *   areas: [{ polys: [[outer, ...holes]] (rings of [lon, lat]), fill (css), alpha, line (css), data }]
 */
export function createAreas(ctx, owner) {
  const { Cesium, scene, render } = ctx;
  let fill = null, lines = null;
  const clear = () => {
    for (const p of [fill, lines]) if (p) scene.primitives.remove(p);
    fill = lines = null;
  };
  return {
    set(areas) {
      clear();
      if (!areas.length) return void render.request();
      const fills = [], outs = [];
      for (const a of areas) {
        const id = { citydata: owner, data: a.data };
        const fillColor = Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.fromCssColorString(a.fill).withAlpha(a.alpha ?? 0.3));
        const lineColor = Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.fromCssColorString(a.line || a.fill).withAlpha(0.95));
        for (const poly of a.polys) {
          const ring = (r) => Cesium.Cartesian3.fromDegreesArray(r.flat());
          const hierarchy = new Cesium.PolygonHierarchy(ring(poly[0]), poly.slice(1).map((h) => new Cesium.PolygonHierarchy(ring(h))));
          fills.push(new Cesium.GeometryInstance({ geometry: new Cesium.PolygonGeometry({ polygonHierarchy: hierarchy }), id, attributes: { color: fillColor } }));
          for (const r of poly)
            outs.push(
              new Cesium.GeometryInstance({
                geometry: new Cesium.GroundPolylineGeometry({ positions: ring([...r, r[0]]), width: 2.5 }),
                id,
                attributes: { color: lineColor },
              }),
            );
        }
      }
      fill = scene.primitives.add(
        new Cesium.GroundPrimitive({
          geometryInstances: fills,
          appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }),
          classificationType: Cesium.ClassificationType.BOTH,
          asynchronous: true,
        }),
      );
      lines = scene.primitives.add(
        new Cesium.GroundPolylinePrimitive({
          geometryInstances: outs,
          appearance: new Cesium.PolylineColorAppearance(),
          classificationType: Cesium.ClassificationType.BOTH,
          asynchronous: true,
        }),
      );
      // Built asynchronously: ask for frames until both are ready, then stop. Cesium
      // 1.134 reports geometry that failed in its worker by throwing from the next
      // update (a render error), so `ready` may never come: give up after a minute.
      const mine = fill;
      let tries = 400;
      const wait = () => {
        if (fill !== mine || !fill) return; // cleared or drawn again: that draw has its own wait
        render.request();
        if (!(fill.ready && lines.ready) && --tries > 0) setTimeout(wait, 150);
      };
      wait();
    },
    destroy() {
      clear();
      render.request();
    },
  };
}

/** The side panel's box in canvas pixels, or null when it is hidden. */
function panelBox(canvas) {
  const p = globalThis.document?.querySelector('.panel');
  if (!p) return null;
  const r = p.getBoundingClientRect(), c = canvas.getBoundingClientRect();
  return r.width && r.right > c.left ? { left: r.left - c.left, right: r.right - c.left, top: r.top - c.top, bottom: r.bottom - c.top } : null;
}

/** What is under a canvas pixel: the 3D city, else the globe, else the ellipsoid. A Cartesian3, or undefined for sky. */
export function pickGround(ctx, sx, sy) {
  const { Cesium, scene } = ctx;
  const win = new Cesium.Cartesian2(sx, sy);
  if (ctx.sketch?.pickAt) return ctx.sketch.pickAt(win);
  const ray = scene.camera.getPickRay(win);
  return (ray && scene.globe?.pick(ray, scene)) || scene.camera.pickEllipsoid(win) || undefined;
}

/**
 * The part of the ground in view: { west, south, east, north, lon, lat, range, clipped }.
 *   lon, lat  the ground under the middle of the part of the canvas not covered
 *             by the side panel (on the 3D city, else the globe; a little lower
 *             if that is sky)
 *   box       what the visible canvas sees of a level plane at street level
 *             there, no more than `maxRadius` metres from that middle point;
 *             clipped: some of the view lies further away
 *   range     metres from the camera to the middle point
 * Street level comes from the city surface model when it has loaded
 * (heightFn() loads it), else the height of the point picked.
 * null if the view shows no ground at all.
 */
export function viewBox(ctx, maxRadius = 2500) {
  const { Cesium, scene } = ctx;
  const { camera, canvas } = scene;
  const rect = visibleRect({ width: canvas.clientWidth, height: canvas.clientHeight }, panelBox(canvas));
  let p;
  for (const f of [0.5, 0.65, 0.8]) if ((p = pickGround(ctx, rect.cx, rect.y0 + (rect.y1 - rect.y0) * f))) break;
  const camAt = camera.positionCartographic;
  const g = p ? Cesium.Cartographic.fromCartesian(p) : camAt; // no ground down the middle: under the camera
  if (!p && camAt.height > 200000) return null;
  const lon = Cesium.Math.toDegrees(g.longitude), lat = Cesium.Math.toDegrees(g.latitude);
  let street = ctx.terrain?.ready?.ground(lon, lat);
  if (!Number.isFinite(street)) street = p ? g.height : FALLBACK_GROUND;
  street = Math.min(street, camAt.height - 2); // the plane must be below the camera

  // the ground plane at street level under the middle, in local metres east / north / up
  const origin = Cesium.Cartesian3.fromDegrees(lon, lat, street);
  const toEnu = Cesium.Matrix4.inverseTransformation(Cesium.Transforms.eastNorthUpToFixedFrame(origin), new Cesium.Matrix4());
  const cam = Cesium.Matrix4.multiplyByPoint(toEnu, camera.positionWC, new Cesium.Cartesian3());
  const dir = new Cesium.Cartesian3();
  const fp = footprint(rect, (sx, sy) => {
    const ray = camera.getPickRay(new Cesium.Cartesian2(sx, sy));
    return ray ? groundHit(cam, Cesium.Matrix4.multiplyByPointAsVector(toEnu, ray.direction, dir), maxRadius) : null;
  });
  if (!fp) return null;
  const range = p ? Cesium.Cartesian3.distance(camera.positionWC, p) : camAt.height;
  return { ...boxOf(lon, lat, fp.pts), lon, lat, range, clipped: fp.clipped };
}

/** Call fn (debounced) each time the camera stops moving. Returns a function that stops it. */
export function onCameraIdle(ctx, fn, ms = 500) {
  let timer = 0;
  const off = ctx.scene.camera.moveEnd.addEventListener(() => {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  });
  return () => {
    clearTimeout(timer);
    off();
  };
}

/** Fly to look at a place from about `range` metres. */
export function flyTo(ctx, lon, lat, h = 60, range = 450) {
  const { Cesium, scene } = ctx;
  const target = Cesium.Cartesian3.fromDegrees(lon, lat, h);
  scene.camera.flyToBoundingSphere(new Cesium.BoundingSphere(target, 30), {
    offset: new Cesium.HeadingPitchRange(scene.camera.heading, Cesium.Math.toRadians(-40), range),
    duration: 1.6,
  });
}
