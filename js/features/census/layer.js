// The census map in the scene: about 500 areas draped over the city, or raised
// into blocks, plus outlines and hover.
//
// Cost: eight GroundPrimitives, or three Primitives for the blocks. Changing the indicator, classes,
// opacity or block height only writes per-area values into the primitive's batch
// table; the shapes are built once. Hover picks once each time the mouse comes
// to rest over the map (not while it moves), and only while the map is on.

import { bbox, groupApart } from './stats.js';

// Blocks are built this tall (m), and the vertex shader lowers each roof to its level.
const FULL = 1000;
const GROUND = 60; // ellipsoid height of the ground where the surface model has none

// `lift` points up on roof vertices and is zero on floor vertices.
const INPUTS = `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 lift;
in float batchId;`;
// Inside main(), because Cesium declares the batch table just before it.
const PLACE = `
    vec4 p = czm_computePosition();
    p.xyz += lift * (czm_batchTable_level(batchId) - ${FULL.toFixed(1)});
    gl_Position = czm_modelViewProjectionRelativeToEye * p;`;
const BLOCK_VS = `${INPUTS}
in vec3 normal;
in vec4 color;
out vec4 v_color;
void main()
{
    // Roofs show the legend colour as it is. Walls are a little darker, by the way they face.
    vec3 up = normalize(position3DHigh + position3DLow);
    float roof = smoothstep(0.5, 0.9, dot(normal, up));
    float side = 0.66 + 0.14 * normal.x - 0.12 * normal.y;
    v_color = vec4(color.rgb * mix(side, 1.0, roof), color.a);
${PLACE}
}`;
const BLOCK_FS = `
in vec4 v_color;
void main() { out_FragColor = czm_gammaCorrect(v_color); }`;
const PLAIN_VS = `${INPUTS}
void main()
{${PLACE}
}`;
const PLAIN_FS = `
void main() { out_FragColor = vec4(0.05, 0.05, 0.09, 0.8); }`;

/**
 * options: { colorOf(i) -> { css, alpha }, levelOf(i) -> metres above ground, onHover(area, position), onClick(area) }
 */
export function createLayer(ctx, model, { colorOf, levelOf, onHover, onClick }) {
  const { Cesium, scene, render, events } = ctx;
  const { Cartesian3, Color } = Cesium;
  const { areas } = model;
  const ids = areas.map((a) => a.polys.map((_, part) => ({ census: a.i, part })));
  const colorCache = new Map();
  const parse = (css) => {
    if (!colorCache.has(css)) colorCache.set(css, Color.fromCssColorString(css));
    return colorCache.get(css);
  };

  let prim = null; // the map
  let raised = false;
  let hovered = null;
  const outlines = new Map(); // id -> { items, prim }
  const groundOf = (a) => a.ground ?? GROUND;

  const colour = (i) => {
    const { css, alpha } = colorOf(i);
    const c = parse(css);
    if (areas[i] !== hovered) return c.withAlpha(alpha);
    // hover: lighter and more solid, so it reads on any class colour
    return Color.lerp(c, Color.WHITE, 0.45, new Color()).withAlpha(Math.min(1, alpha + 0.25));
  };
  const hierarchy = (rings) => {
    const ring = (r) => Cartesian3.fromDegreesArray(r.flat());
    return new Cesium.PolygonHierarchy(ring(rings[0]), rings.slice(1).map((r) => new Cesium.PolygonHierarchy(ring(r))));
  };

  /** Keep asking for frames until a primitive built in a worker is ready (on-demand rendering would stall it). */
  function pump(p, done) {
    const timer = setInterval(() => {
      if (p.isDestroyed()) return clearInterval(timer);
      if (p.ready) {
        clearInterval(timer);
        done?.();
      }
      render.request();
    }, 120);
  }

  /**
   * Inside one GroundPrimitive, Cesium only trims each colour to the shape's
   * bounding rectangle, so neighbours would paint over each other. Areas
   * whose rectangles overlap therefore go in different primitives.
   */
  function buildDraped() {
    const parts = areas.flatMap((a) => a.polys.map((rings, part) => ({ a, rings, id: ids[a.i][part] })));
    const group = new Cesium.PrimitiveCollection();
    const holder = new Map(); // id -> the primitive it is in
    for (const members of groupApart(parts.map((p) => bbox([p.rings])), 0.0002)) {
      const q = group.add(new Cesium.GroundPrimitive({
        geometryInstances: members.map((k) => new Cesium.GeometryInstance({
          id: parts[k].id,
          geometry: new Cesium.PolygonGeometry({ polygonHierarchy: hierarchy(parts[k].rings) }),
          attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(colour(parts[k].a.i)) },
        })),
        appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }),
        classificationType: Cesium.ClassificationType.BOTH,
      }));
      for (const k of members) holder.set(parts[k].id, q);
    }
    const all = [...new Set(holder.values())];
    group.facesOf = (id) => holder.get(id);
    return Object.defineProperty(group, 'ready', { get: () => all.every((q) => q.ready) });
  }

  const levelAttribute = (i) => new Cesium.GeometryInstanceAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 1, value: [levelOf(i)] });
  const vec3 = (values, type = Cesium.ComponentDatatype.FLOAT) => new Cesium.GeometryAttribute({ componentDatatype: type, componentsPerAttribute: 3, values });

  /** Closed blocks, floor to FULL metres. */
  function blockInstances() {
    const carto = new Cesium.Cartographic(), p = new Cartesian3(), up = new Cartesian3();
    const out = [];
    for (const a of areas) {
      const top = groundOf(a) + FULL;
      a.polys.forEach((rings, part) => {
        const geometry = Cesium.PolygonGeometry.createGeometry(new Cesium.PolygonGeometry({
          polygonHierarchy: hierarchy(rings),
          height: 0, // down to the ellipsoid, so slopes and gaps in the tiles show no floating edges
          extrudedHeight: top,
          vertexFormat: Cesium.VertexFormat.POSITION_AND_NORMAL,
        }));
        if (!geometry) return; // a sliver
        const pos = geometry.attributes.position.values;
        const lift = new Float32Array(pos.length);
        for (let k = 0; k < pos.length; k += 3) {
          Cartesian3.fromArray(pos, k, p);
          Cesium.Cartographic.fromCartesian(p, undefined, carto);
          if (carto.height > top / 2) Cartesian3.pack(Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(p, up), lift, k);
        }
        geometry.attributes.lift = vec3(lift);
        out.push(new Cesium.GeometryInstance({ id: ids[a.i][part], geometry, attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(colour(a.i)), level: levelAttribute(a.i) } }));
      });
    }
    return out;
  }
  /** A line around the top of each block. */
  function edgeInstances() {
    return areas.flatMap((a) => a.polys.map((rings, part) => {
      const position = [], lift = [], indices = [], up = new Cartesian3();
      for (const ring of rings) {
        const first = position.length / 3;
        ring.forEach(([lon, lat], k) => {
          const p = Cartesian3.fromDegrees(lon, lat, groundOf(a) + FULL + 0.6);
          Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(p, up);
          position.push(p.x, p.y, p.z);
          lift.push(up.x, up.y, up.z);
          if (k) indices.push(first + k - 1, first + k);
        });
      }
      return new Cesium.GeometryInstance({
        id: ids[a.i][part],
        geometry: new Cesium.Geometry({
          attributes: { position: vec3(new Float64Array(position), Cesium.ComponentDatatype.DOUBLE), lift: vec3(new Float32Array(lift)) },
          indices: new Uint32Array(indices),
          primitiveType: Cesium.PrimitiveType.LINES,
          boundingSphere: Cesium.BoundingSphere.fromVertices(position),
        }),
        attributes: { level: levelAttribute(a.i) },
      });
    }));
  }
  /**
   * Three passes: the blocks into the depth buffer only, then their nearest
   * faces in colour, then the roof edges. Without the first, every block behind
   * would show through the ones in front. They are in the opaque pass, which
   * draws in the order given and after the city, so the city still shows through.
   */
  function buildRaised() {
    const pass = (geometryInstances, vertexShaderSource, fragmentShaderSource, renderState, allowPicking = false) =>
      new Cesium.Primitive({
        geometryInstances,
        allowPicking,
        asynchronous: false,
        compressVertices: false, // it would pack `normal` away from the shader
        appearance: new Cesium.Appearance({ translucent: false, closed: true, vertexShaderSource, fragmentShaderSource, renderState: { depthTest: { enabled: true, func: Cesium.DepthFunction.LESS_OR_EQUAL }, ...renderState } }),
      });
    const cull = { enabled: true, face: Cesium.CullFace.BACK };
    const blending = Cesium.BlendingState.ALPHA_BLEND;
    const faces = pass(blockInstances(), BLOCK_VS, BLOCK_FS, { cull, blending }, true);
    // the same shader as the faces: the depths have to match exactly
    const depth = pass(blockInstances(), BLOCK_VS, BLOCK_FS, { cull, colorMask: { red: false, green: false, blue: false, alpha: false } });
    const edges = pass(edgeInstances(), PLAIN_VS, PLAIN_FS, { blending });
    const group = new Cesium.PrimitiveCollection();
    for (const q of [depth, faces, edges]) group.add(q);
    return Object.defineProperty(Object.assign(group, { facesOf: () => faces, levels: [depth, faces, edges] }), 'ready', { get: () => faces.ready && depth.ready && edges.ready });
  }

  /** Write colours and heights for every area, or just the ones in `only`. Nothing is rebuilt. */
  function update(only = areas) {
    if (prim?.ready) {
      for (const a of only) {
        const value = Cesium.ColorGeometryInstanceAttribute.toValue(colour(a.i));
        for (const id of ids[a.i]) {
          const attrs = prim.facesOf(id).getGeometryInstanceAttributes(id);
          if (!attrs) continue; // a sliver that made no geometry
          attrs.color = value;
          if (raised && only === areas) for (const q of prim.levels) q.getGeometryInstanceAttributes(id).level = [levelOf(a.i)];
        }
      }
    }
    if (raised && only === areas) for (const id of outlines.keys()) drawOutline(id);
    render.request();
  }

  // ---- outlines: areas being looked at. items: [{ polys, color, i? }] ----
  function drawOutline(id) {
    const o = outlines.get(id);
    if (o.prim) scene.primitives.remove(o.prim);
    const rings = o.items.flatMap((it) => it.polys.flatMap((poly) => poly.map((ring) => ({ ring, it }))));
    if (raised && prim) {
      // a plain line around the top of the block
      o.prim = scene.primitives.add(new Cesium.PolylineCollection());
      for (const { ring, it } of rings) {
        const h = it.i === undefined ? GROUND + 5 : groundOf(areas[it.i]) + levelOf(it.i) + 1;
        o.prim.add({ positions: Cartesian3.fromDegreesArrayHeights(ring.flatMap(([x, y]) => [x, y, h])), width: 3.5, material: Cesium.Material.fromType('Color', { color: parse(it.color) }) });
      }
    } else {
      o.prim = scene.primitives.add(new Cesium.GroundPolylinePrimitive({
        geometryInstances: rings.map(({ ring, it }) => new Cesium.GeometryInstance({
          geometry: new Cesium.GroundPolylineGeometry({ positions: Cartesian3.fromDegreesArray(ring.flat()), width: 4 }),
          attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(parse(it.color)) },
        })),
        appearance: new Cesium.PolylineColorAppearance(),
        classificationType: Cesium.ClassificationType.BOTH,
      }));
      pump(o.prim);
    }
    render.request();
  }
  function outline(id, items) {
    const old = outlines.get(id);
    if (old?.prim) scene.primitives.remove(old.prim);
    outlines.delete(id);
    if (items?.length) {
      outlines.set(id, { items });
      const draw = () => outlines.has(id) && drawOutline(id);
      // lines on the ground need this loaded first
      if (raised && prim) draw();
      else Cesium.GroundPolylinePrimitive.initializeTerrainHeights().then(draw);
    }
    render.request();
  }

  // ---- hover and click ----
  const canvas = scene.canvas;
  let timer = 0, last = null, dragging = false;

  function areaUnder(win) {
    if (raised) {
      const id = scene.pick(win)?.id;
      return id?.census === undefined ? null : areas[id.census];
    }
    const p = ctx.sketch.pickAt(win);
    if (!p) return null;
    const { lon, lat } = ctx.sketch.toPoint(p);
    return model.areaAt(lon, lat);
  }
  function hover(area, win = null) {
    if (area !== hovered) {
      const before = hovered;
      hovered = area;
      update([before, area].filter(Boolean));
    }
    onHover?.(area, win);
  }
  // Each pick renders a pick pass, so the area under the mouse is looked up only
  // once the mouse rests (REST ms without moving), not while it sweeps across
  // the map. Meanwhile the label just follows the mouse.
  const REST = 140;
  const move = (e) => {
    if (dragging || e.buttons || document.pointerLockElement) return;
    const r = canvas.getBoundingClientRect();
    last = new Cesium.Cartesian2(e.clientX - r.left, e.clientY - r.top);
    if (hovered) onHover?.(hovered, last);
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = 0;
      if (!prim || !last || ctx.tool.active) return hovered && hover(null);
      hover(areaUnder(last), last);
    }, REST);
  };
  const down = () => {
    dragging = true;
    clearTimeout(timer);
    timer = 0;
    if (hovered) hover(null);
  };
  const up = () => (dragging = false);
  const leave = () => {
    last = null;
    clearTimeout(timer);
    timer = 0;
    if (hovered) hover(null);
  };
  let offPick = null;
  function listen(on) {
    const f = on ? 'addEventListener' : 'removeEventListener';
    canvas[f]('pointermove', move);
    canvas[f]('pointerdown', down);
    window[f]('pointerup', up);
    canvas[f]('pointerleave', leave);
    offPick?.();
    offPick = on
      ? events.on('pick', (picked, win) => {
          // something else's pin or model was clicked: leave it to its owner
          if (picked?.id !== undefined && picked.id?.census === undefined) return;
          const a = win && areaUnder(win);
          if (a) onClick?.(a);
        })
      : null;
  }

  return {
    get on() {
      return !!prim;
    },
    get raised() {
      return raised;
    },
    get hovered() {
      return hovered;
    },
    get ready() {
      return !!prim?.ready;
    },
    /** Put the map in the scene, draped or raised. Switching between them swaps the primitive. */
    show(asBlocks) {
      if (prim && raised === asBlocks) return update();
      if (prim) scene.primitives.remove(prim);
      else listen(true);
      raised = asBlocks;
      prim = scene.primitives.add(asBlocks ? buildRaised() : buildDraped());
      pump(prim, () => update()); // picks up anything that changed while it was being built
      for (const id of outlines.keys()) drawOutline(id);
      render.request();
    },
    hide() {
      clearTimeout(timer);
      timer = 0;
      if (hovered) hover(null);
      if (prim) {
        listen(false);
        scene.primitives.remove(prim);
      }
      prim = null;
      if (raised) {
        raised = false;
        for (const id of outlines.keys()) drawOutline(id);
      }
      render.request();
    },
    update,
    outline,
    /** Highlight an area from outside the map, such as a dot in the scatter plot. */
    highlight: (area) => prim && hover(area),
  };
}
