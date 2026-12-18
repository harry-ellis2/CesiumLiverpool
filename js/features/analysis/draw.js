// Everything the site analysis tools draw on the map. Each result owns one
// PrimitiveCollection (its layer), so showing, hiding and removing a result is
// one switch. Nothing here runs per frame; layers only exist while there are results.

export function createDraw(ctx) {
  const { Cesium, scene, render } = ctx;
  const { Cartesian3, Color } = Cesium;
  const at = (lon, lat, h) => Cartesian3.fromDegrees(lon, lat, h);
  const colour = (css, alpha = 1) => Color.fromCssColorString(css).withAlpha(alpha);

  /**
   * Ground primitives build in the background and only get on with it when
   * frames are drawn, so each layer asks for frames until its pieces are ready.
   * A hidden collection is never updated, so its pieces never get ready:
   * stop while hidden and start again when shown. Cesium 1.134 reports a
   * geometry that failed in its worker by throwing from the next update (a
   * render error), so `ready` may never come: give up after a minute.
   */
  function pumper(root) {
    const waiting = new Map(); // primitive -> ticks left after ready (texture upload)
    let timer = 0;
    let ticks = 0;
    const stop = () => {
      clearInterval(timer);
      timer = 0;
    };
    const tick = () => {
      for (const [prim, extra] of waiting) {
        if (prim.isDestroyed()) waiting.delete(prim);
        else if (prim.ready) {
          if (extra <= 0) waiting.delete(prim);
          else waiting.set(prim, extra - 1);
        }
      }
      if (!waiting.size || root.isDestroyed() || !root.show || ++ticks > 500) {
        if (ticks > 500) waiting.clear();
        stop();
      }
      render.request();
    };
    return {
      add(prim) {
        waiting.set(prim, 4); // the picture's texture is uploaded a frame or two after ready
        this.start();
      },
      start() {
        ticks = 0;
        if (!timer && waiting.size && root.show) timer = setInterval(tick, 120);
      },
      stop() {
        waiting.clear();
        stop();
      },
    };
  }

  function layer() {
    const root = scene.primitives.add(new Cesium.PrimitiveCollection());
    const pump = pumper(root);
    let material = null;
    let dots = null;
    let pointer = null;

    const api = {
      /** Throw away what is drawn, ready to draw again. */
      clear() {
        pump.stop();
        root.removeAll();
        material = dots = pointer = null;
        render.request();
      },
      destroy() {
        pump.stop();
        scene.primitives.remove(root);
        render.request();
      },
      show(on) {
        root.show = on;
        pump.start(); // pieces that were hidden half-built finish now
        render.request();
      },

      /** Drape a picture from raster.js over the city. */
      drape({ width, height, rectangle: r, pixels }, opacity) {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
        material = Cesium.Material.fromType('Image', { image: canvas, color: Color.WHITE.withAlpha(opacity) });
        const prim = new Cesium.GroundPrimitive({
          geometryInstances: new Cesium.GeometryInstance({
            geometry: new Cesium.RectangleGeometry({
              rectangle: Cesium.Rectangle.fromDegrees(r.west, r.south, r.east, r.north),
              vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat,
            }),
          }),
          appearance: new Cesium.MaterialAppearance({ material, flat: true, translucent: true }),
          classificationType: Cesium.ClassificationType.BOTH,
          allowPicking: false, // clicks should reach what is underneath
        });
        root.add(prim);
        pump.add(prim);
      },
      opacity(v) {
        if (material) material.uniforms.color = Color.WHITE.withAlpha(v);
        render.request();
      },

      /** A line draped over the city. pts: [{ lon, lat }] */
      groundLine(pts, css, width = 4) {
        if (!Cesium.GroundPolylinePrimitive.isSupported(scene)) return;
        const prim = new Cesium.GroundPolylinePrimitive({
          geometryInstances: new Cesium.GeometryInstance({
            geometry: new Cesium.GroundPolylineGeometry({ positions: pts.map((p) => at(p.lon, p.lat)), width }),
            attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(colour(css, 0.95)) },
          }),
          appearance: new Cesium.PolylineColorAppearance(),
          classificationType: Cesium.ClassificationType.BOTH,
          allowPicking: false,
        });
        root.add(prim);
        pump.add(prim);
      },

      /** Straight lines through the air, faint where something is in front of them. lines: [{ from, to, color }] */
      airLines(lines, width = 4) {
        const instance = ({ from, to, color }, alpha) =>
          new Cesium.GeometryInstance({
            geometry: new Cesium.PolylineGeometry({ positions: [from, to], width, arcType: Cesium.ArcType.NONE, vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT }),
            attributes: {
              color: Cesium.ColorGeometryInstanceAttribute.fromColor(colour(color, alpha)),
              depthFailColor: Cesium.ColorGeometryInstanceAttribute.fromColor(colour(color, 0.4)),
            },
          });
        root.add(
          new Cesium.Primitive({
            geometryInstances: lines.filter((l) => Cartesian3.distance(l.from, l.to) > 0.01).map((l) => instance(l, 1)),
            appearance: new Cesium.PolylineColorAppearance({ translucent: false }),
            depthFailAppearance: new Cesium.PolylineColorAppearance({ translucent: true }),
            asynchronous: false,
            allowPicking: false,
          }),
        );
        render.request();
      },

      /** A dot that is never hidden by the city. */
      dot(position, css, size = 11) {
        // Translucent points don't write depth, so later clicks go through them.
        dots ??= root.add(new Cesium.PointPrimitiveCollection({ blendOption: Cesium.BlendOption.TRANSLUCENT }));
        dots.add({ position, pixelSize: size, color: colour(css, 0.98), outlineColor: Color.WHITE, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY });
        render.request();
      },

      /** The marker that follows the pointer over a chart: a dot, with a line to it from `from` if given. null hides it. */
      point(to, from, css = '#ffffff') {
        if (!pointer) {
          if (!to) return;
          const points = root.add(new Cesium.PointPrimitiveCollection({ blendOption: Cesium.BlendOption.TRANSLUCENT }));
          pointer = {
            dot: points.add({ pixelSize: 12, outlineColor: Color.BLACK, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY }),
            line: root.add(new Cesium.PolylineCollection()).add({ width: 3 }),
          };
        }
        pointer.dot.show = !!to;
        pointer.line.show = !!(to && from);
        if (to) {
          pointer.dot.position = to;
          pointer.dot.color = colour(css);
        }
        if (to && from) {
          pointer.line.positions = [from, to];
          pointer.line.material = Cesium.Material.fromType('Color', { color: colour(css, 0.9) });
        }
        render.request();
      },
    };
    return api;
  }

  return { layer, at };
}
