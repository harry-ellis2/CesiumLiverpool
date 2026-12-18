// What the route planner draws on the 3D city: the route line, the stops, the
// moving marker and the travel-time areas. Everything here is static: it's
// built once per route and destroyed by clear(), nothing runs per frame.
//
// The route is drawn twice. A draped line lies on the streets (and on bridges
// and treetops, whatever is uppermost); a second, dashed line just above the
// ground shows only where something stands in front of it, so you can follow
// the route behind buildings. Stretches under the ground or across the river
// have nothing to lie on and are drawn as a dashed line in the open.

const COLOR = '#338ced';
const DENSE = 30; // m between points of the 3D line, so it follows hills
const OUTSIDE = 2; // ellipsoid height of the bare globe beyond the 3D city

/**
 * A route as evenly spaced points with heights: [{ lon, lat, d, z, kind }].
 * z is the ellipsoid height of the street itself: on bridges between the two
 * ends, in tunnels a little under the ground. kind: '' | 'tunnel' | 'ferry' | 'bridge'.
 */
export function densify(route, terrain) {
  const out = [];
  const { line, dist, spans } = route;
  const ground = (lon, lat) => {
    const h = terrain?.ready && terrain.ready.contains(lon, lat) ? terrain.ready.ground(lon, lat) : NaN;
    return Number.isFinite(h) ? h : OUTSIDE;
  };
  let k = 0;
  const kindAt = (d) => {
    while (k < spans.length && spans[k].to <= d) k++;
    const s = spans[k];
    return s && s.from <= d && s.type !== 'push' ? s.type : '';
  };
  for (let i = 1; i < line.length; i++) {
    const len = dist[i] - dist[i - 1], n = Math.max(1, Math.ceil(len / DENSE));
    for (let j = 0; j < n; j++) {
      const t = j / n, d = dist[i - 1] + len * t;
      const lon = line[i - 1][0] + (line[i][0] - line[i - 1][0]) * t, lat = line[i - 1][1] + (line[i][1] - line[i - 1][1]) * t;
      out.push({ lon, lat, d, z: ground(lon, lat), kind: kindAt(d + 0.01) });
    }
  }
  const end = line[line.length - 1];
  out.push({ lon: end[0], lat: end[1], d: dist[dist.length - 1], z: ground(...end), kind: '' });
  for (const s of spans) {
    if (s.type !== 'bridge' && s.type !== 'tunnel') continue;
    const a = out.findIndex((p) => p.d >= s.from - 0.5);
    let b = out.findIndex((p) => p.d >= s.to - 0.5);
    if (b < 0) b = out.length - 1;
    if (a < 0 || b <= a) continue;
    const z0 = out[a].z, z1 = out[b].z;
    for (let i = a + 1; i < b; i++) {
      const t = (out[i].d - out[a].d) / (out[b].d - out[a].d || 1);
      if (s.type === 'bridge') out[i].z = z0 + (z1 - z0) * t;
      else out[i].z -= Math.min(12, (Math.min(t, 1 - t) * (out[b].d - out[a].d)) / 12); // sinks gently from each portal
    }
  }
  return out;
}

export function createView(ctx) {
  const { Cesium, scene, render } = ctx;
  const { Cartesian3, Color, Material } = Cesium;
  const parts = { route: [], stops: [], marker: null, area: null };
  const timers = new Set();

  const at = (p, lift = 0) => Cartesian3.fromDegrees(p.lon, p.lat, p.z + lift);

  /** Geometry is built in a worker; the scene only redraws when asked, so ask until it is ready. */
  function pump(prim) {
    const timer = setInterval(() => {
      if (prim.isDestroyed() || prim.ready) {
        clearInterval(timer);
        timers.delete(timer);
      }
      render.request();
    }, 120);
    timers.add(timer);
    render.request();
  }
  function drop(list) {
    for (const p of list.splice(0)) scene.primitives.remove(p);
    render.request();
  }

  function dashed(positions, color, width) {
    const appearance = (c) =>
      new Cesium.PolylineMaterialAppearance({ translucent: true, material: Material.fromType('PolylineDash', { color: c, gapColor: Color.TRANSPARENT, dashLength: 14 }) });
    return { geometry: new Cesium.PolylineGeometry({ positions, width, arcType: Cesium.ArcType.NONE, vertexFormat: Cesium.PolylineMaterialAppearance.VERTEX_FORMAT }), appearance, color };
  }

  /** Draw a route from densify(). `through`: show it faintly behind buildings. */
  function showRoute(path, { through = true, color = COLOR } = {}) {
    drop(parts.route);
    const css = Color.fromCssColorString(color);
    // cut the path wherever it goes under the ground or onto the water
    const runs = [];
    for (const p of path) {
      const open = p.kind === 'tunnel' || p.kind === 'ferry';
      const last = runs[runs.length - 1];
      if (last && last.open === open) last.points.push(p);
      else {
        last?.points.push(p); // pieces share their end point, so no gaps
        runs.push({ open, kind: p.kind, points: [p] });
      }
    }
    const add = (prim) => {
      parts.route.push(scene.primitives.add(prim));
      pump(prim);
    };
    const usable = (r) => r.points.length > 1 && r.points[r.points.length - 1].d - r.points[0].d > 0.5;
    const draped = runs.filter((r) => !r.open && usable(r));
    if (draped.length) {
      add(
        new Cesium.GroundPolylinePrimitive({
          geometryInstances: draped.map(
            (r) => new Cesium.GeometryInstance({ geometry: new Cesium.GroundPolylineGeometry({ positions: Cartesian3.fromDegreesArray(r.points.flatMap((p) => [p.lon, p.lat])), width: 9 }) }),
          ),
          appearance: new Cesium.PolylineMaterialAppearance({ material: Material.fromType('PolylineOutline', { color: css, outlineColor: Color.WHITE, outlineWidth: 2.5 }) }),
          classificationType: Cesium.ClassificationType.BOTH,
        }),
      );
      if (through) {
        for (const r of draped) {
          const { geometry, appearance } = dashed(r.points.map((p) => at(p, 4)), css, 4);
          add(
            new Cesium.Primitive({
              geometryInstances: new Cesium.GeometryInstance({ geometry }),
              appearance: appearance(css.withAlpha(0)), // in the open the draped line is enough
              depthFailAppearance: appearance(css.withAlpha(0.55)),
            }),
          );
        }
      }
    }
    for (const r of runs.filter((q) => q.open && usable(q))) {
      const { geometry, appearance } = dashed(r.points.map((p) => at(p, p.kind === 'ferry' ? 3 : 0)), css, 6);
      const light = Color.lerp(css, Color.WHITE, 0.35, new Color());
      add(new Cesium.Primitive({ geometryInstances: new Cesium.GeometryInstance({ geometry }), appearance: appearance(light), depthFailAppearance: appearance(light.withAlpha(0.9)) }));
    }
  }

  function pin(letter, color) {
    const s = 2, c = document.createElement('canvas');
    c.width = 28 * s;
    c.height = 38 * s;
    const g = c.getContext('2d');
    g.scale(s, s);
    g.fillStyle = color;
    g.strokeStyle = '#fff';
    g.lineWidth = 2;
    g.beginPath();
    g.arc(14, 13, 11, Math.PI * 0.8, Math.PI * 0.2);
    g.lineTo(14, 36);
    g.closePath();
    g.fill();
    g.stroke();
    g.fillStyle = '#fff';
    g.font = '700 13px Inter, "Segoe UI", sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(letter, 14, 13.5);
    return c;
  }

  /** stops: [{ lon, lat, letter, color }] */
  function showStops(stops) {
    drop(parts.stops);
    if (!stops.length) return;
    const pins = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
    parts.stops.push(pins);
    for (const s of stops) {
      const t = ctx.terrain.ready;
      const h = t?.contains(s.lon, s.lat) ? t.ground(s.lon, s.lat) : NaN;
      pins.add({
        position: Cartesian3.fromDegrees(s.lon, s.lat, Number.isFinite(h) ? h : (s.height ?? OUTSIDE)),
        image: pin(s.letter, s.color),
        width: 28,
        height: 38,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        scaleByDistance: new Cesium.NearFarScalar(800, 1, 20000, 0.6),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
    }
    render.request();
  }

  /** The dot that mirrors the profile's crosshair and leads the fly-along; null hides it. */
  function showMarker(p) {
    if (!p) {
      if (parts.marker) scene.primitives.remove(parts.marker);
      parts.marker = null;
    } else if (parts.marker) parts.marker.get(0).position = at(p, 3);
    else {
      parts.marker = scene.primitives.add(new Cesium.PointPrimitiveCollection());
      parts.marker.add({ position: at(p, 3), pixelSize: 13, color: Color.WHITE, outlineColor: Color.fromCssColorString(COLOR), outlineWidth: 4, disableDepthTestDistance: Number.POSITIVE_INFINITY });
    }
    render.request();
  }

  /** Travel-time bands: one picture laid over the city. `area` is the worker's answer. */
  function showArea(area) {
    hideArea();
    if (!Cesium.GroundPrimitive.supportsMaterials(scene)) return false;
    const c = document.createElement('canvas');
    c.width = area.w;
    c.height = area.h;
    c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(area.pixels), area.w, area.h), 0, 0);
    parts.area = scene.primitives.add(
      new Cesium.GroundPrimitive({
        geometryInstances: new Cesium.GeometryInstance({
          geometry: new Cesium.RectangleGeometry({ rectangle: Cesium.Rectangle.fromDegrees(area.west, area.south, area.east, area.north), vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }),
        }),
        appearance: new Cesium.MaterialAppearance({ material: Material.fromType('Image', { image: c.toDataURL('image/png'), transparent: true }), flat: true, translucent: true }),
        classificationType: Cesium.ClassificationType.BOTH,
      }),
    );
    pump(parts.area);
    return true;
  }
  function hideArea() {
    if (parts.area) scene.primitives.remove(parts.area);
    parts.area = null;
    render.request();
  }

  /** How much of the canvas (px) the side panel and the open window cover on the left. */
  function coveredLeft() {
    const width = scene.canvas.clientWidth;
    let edge = 0;
    for (const n of document.querySelectorAll('#app-ui .panel, [data-window="routing"]')) {
      const r = n.getBoundingClientRect();
      if (r.left < width / 2) edge = Math.max(edge, r.right);
    }
    return edge < width * 0.6 ? Math.max(0, edge) : 0; // on a narrow screen there's no free side to use
  }

  /** Fly to see all of `points`, in the part of the screen that isn't under the panel. */
  function frame(points, { pad = 1.25 } = {}) {
    const { camera } = ctx.viewer;
    const sphere = Cesium.BoundingSphere.fromPoints(points.map((p) => Cartesian3.fromDegrees(p.lon, p.lat, p.z ?? 60)));
    const width = scene.canvas.clientWidth, height = scene.canvas.clientHeight, left = coveredLeft();
    const tanY = Math.tan(camera.frustum.fovy / 2); // of half the view's height
    const room = Math.min(width - left, height) / height;
    const range = Math.max(450, (sphere.radius * pad) / (tanY * room));
    // Aim to the left of the points, so that they land in the middle of the free part.
    const shift = (left / height) * tanY * range;
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(sphere.center);
    const heading = camera.heading;
    sphere.center = Cesium.Matrix4.multiplyByPoint(enu, new Cartesian3(-Math.cos(heading) * shift, Math.sin(heading) * shift, 0), new Cartesian3());
    camera.flyToBoundingSphere(sphere, { offset: new Cesium.HeadingPitchRange(heading, Cesium.Math.toRadians(-50), range), duration: 1.6 });
  }

  return {
    showRoute, showStops, showMarker, showArea, hideArea, frame,
    covered: () => coveredLeft() / scene.canvas.clientHeight,
    hideRoute: () => drop(parts.route),
    clear() {
      for (const t of timers) clearInterval(t);
      timers.clear();
      drop(parts.route);
      drop(parts.stops);
      showMarker(null);
      hideArea();
    },
    get empty() {
      return !parts.route.length && !parts.stops.length && !parts.marker && !parts.area;
    },
  };
}
