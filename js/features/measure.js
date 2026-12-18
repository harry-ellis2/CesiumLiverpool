// Measurement tools: distance, area, height (vertical) and point / location.
//
//   - Distance: click points along a path; per-segment and total length, both
//     straight-line (3D) and horizontal, plus the elevation change.
//   - Area: click polygon vertices; area in a local east-north-up plane and the
//     (horizontal) perimeter.
//   - Height: click a base and a top (either order) for the vertical
//     difference, horizontal offset and slope; or, in "auto" mode, click a top
//     and the ground is estimated from the lowest surface around it.
//   - Point: latitude / longitude (decimal and DMS), ellipsoid height, an
//     approximate height above Ordnance Datum Newlyn, and the OS National Grid
//     reference (OSGB36 via a 7-parameter Helmert + transverse Mercator).
//
// Cost: nothing while idle. Input handlers, the key listener and the preview
// only exist while a tool is active (ctx.tool.claim/release). The drawing
// collections are created with the first measurement and destroyed by
// "Clear all". There is no per-frame work: the preview is throttled to
// animation frames and only requests a render when the picked point moves.
//
// Picking note: everything this feature draws is in the translucent pass with
// no depth writes, so scene.pickPosition (which reads the depth buffer) sees
// through lines and points. Labels with a background do write depth (at the
// near plane), so where pickPosition fails a click falls back to
// scene.pickFromRay with our own primitives excluded.

const DEG = Math.PI / 180;

/**
 * Approximate geoid-ellipsoid separation at Liverpool (metres): ODN height ≈
 * ellipsoid height − N. OSGM15 / EGM2008 give about 51.6–52.0 m over the city;
 * 51.8 m is good to roughly ±0.3 m across the 3D tiles. (The live feature uses
 * 52 m for aircraft, which is well within its needs.)
 */
const GEOID_N = 51.8;

const TOOLS = [
  { id: 'distance', label: 'Distance', icon: '📏', color: '#0fe580' },
  { id: 'area', label: 'Area', icon: '⬠', color: '#ffb020' },
  { id: 'height', label: 'Height', icon: '↕', color: '#8f88ff' },
  { id: 'point', label: 'Point', icon: '📍', color: '#ff6b70' },
];
const TOOL = Object.fromEntries(TOOLS.map((t) => [t.id, t]));

const HINTS = {
  idle: 'Pick a tool, then click in the 3D view.',
  distance: '<b>Click</b> points along a path. <b>Double-click</b>, <b>right-click</b> or <b>Enter</b> finishes; <b>Backspace</b> removes the last point; <b>Esc</b> cancels.',
  area: '<b>Click</b> the corners of the area. <b>Double-click</b>, <b>right-click</b> or <b>Enter</b> closes it; <b>Backspace</b> removes the last point; <b>Esc</b> cancels.',
  height: '<b>Click</b> the base, then the top (or top then base). <b>Esc</b> cancels.',
  heightAuto: '<b>Click</b> a high point (a roof or tower top); the ground below is estimated from the lowest surface around it. <b>Esc</b> cancels.',
  point: '<b>Click</b> a point for its coordinates, height and OS grid reference. <b>Esc</b> cancels.',
};

const CSS = `
.measure-tools { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; margin: 2px 0 6px; }
.measure-tool {
  display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 6px 2px;
  font: inherit; font-size: 11px; color: var(--text); background: var(--bg-2);
  border: 1px solid var(--bg-3); border-radius: 6px; cursor: pointer;
}
.measure-tool:hover { border-color: var(--primary); }
.measure-tool.measure-on { background: var(--primary); border-color: var(--primary); }
.measure-tool .measure-ico { font-size: 16px; line-height: 1; }
.measure-hint { font-size: 11.5px; line-height: 1.45; color: var(--muted); margin: 0 0 6px; }
.measure-hint b { color: var(--text); font-weight: 600; }
.measure-results { display: flex; flex-direction: column; gap: 6px; max-height: 340px; overflow-y: auto; margin: 6px 0; }
.measure-empty { color: var(--muted); font-size: 11.5px; }
.measure-card {
  background: var(--bg-2); border: 1px solid var(--bg-3); border-left: 3px solid var(--measure-c, var(--primary));
  border-radius: 6px; padding: 5px 7px; font-size: 11.5px;
}
.measure-card-head { display: flex; align-items: center; gap: 2px; }
.measure-card-title {
  flex: 1; min-width: 0; text-align: left; font: inherit; font-weight: 600; color: var(--text);
  background: none; border: 0; padding: 0; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.measure-card-title:hover { color: var(--accent); }
.measure-icon-btn { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 12px; padding: 1px 5px; border-radius: 4px; }
.measure-icon-btn:hover { color: var(--text); background: var(--bg-3); }
.measure-card table { width: 100%; border-collapse: collapse; margin-top: 3px; }
.measure-card th { width: 40%; text-align: left; font-weight: 400; color: var(--muted); padding: 1px 6px 1px 0; vertical-align: top; }
.measure-card td { text-align: right; font-variant-numeric: tabular-nums; padding: 1px 0; }
`;

// ===========================================================================
// Pure maths (no Cesium): OS National Grid, formatting
// ===========================================================================

/**
 * WGS84 / ETRS89 latitude, longitude (degrees) → OSGB36 National Grid
 * easting / northing (EPSG:27700). 7-parameter Helmert to OSGB36 then the OS
 * transverse Mercator. Good to ~2–5 m (OSTN15 would be needed for better).
 */
export function toOsgb(latDeg, lonDeg, h = 0) {
  let a = 6378137;
  let b = 6356752.314245;
  let e2 = 1 - (b * b) / (a * a);
  const phi = latDeg * DEG;
  const lam = lonDeg * DEG;
  let nu = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
  const x1 = (nu + h) * Math.cos(phi) * Math.cos(lam);
  const y1 = (nu + h) * Math.cos(phi) * Math.sin(lam);
  const z1 = (nu * (1 - e2) + h) * Math.sin(phi);

  // Helmert WGS84 → OSGB36 (OS published parameters).
  const tx = -446.448;
  const ty = 125.157;
  const tz = -542.06;
  const s = 20.4894e-6;
  const rx = (-0.1502 / 3600) * DEG;
  const ry = (-0.247 / 3600) * DEG;
  const rz = (-0.8421 / 3600) * DEG;
  const x2 = tx + (1 + s) * x1 - rz * y1 + ry * z1;
  const y2 = ty + rz * x1 + (1 + s) * y1 - rx * z1;
  const z2 = tz - ry * x1 + rx * y1 + (1 + s) * z1;

  // ECEF → Airy 1830 geodetic.
  a = 6377563.396;
  b = 6356256.909;
  e2 = 1 - (b * b) / (a * a);
  const p = Math.hypot(x2, y2);
  let lat = Math.atan2(z2, p * (1 - e2));
  for (let i = 0; i < 10; i++) {
    nu = a / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
    const next = Math.atan2(z2 + e2 * nu * Math.sin(lat), p);
    if (Math.abs(next - lat) < 1e-12) {
      lat = next;
      break;
    }
    lat = next;
  }
  const lon = Math.atan2(y2, x2);

  // Transverse Mercator, OS National Grid parameters.
  const F0 = 0.9996012717;
  const lat0 = 49 * DEG;
  const lon0 = -2 * DEG;
  const N0 = -100000;
  const E0 = 400000;
  const n = (a - b) / (a + b);
  const n2 = n * n;
  const n3 = n2 * n;
  const sinL = Math.sin(lat);
  const cosL = Math.cos(lat);
  const tan2 = Math.tan(lat) ** 2;
  const tan4 = tan2 * tan2;
  nu = (a * F0) / Math.sqrt(1 - e2 * sinL * sinL);
  const rho = (a * F0 * (1 - e2)) / Math.pow(1 - e2 * sinL * sinL, 1.5);
  const eta2 = nu / rho - 1;
  const dL = lat - lat0;
  const sL = lat + lat0;
  const M =
    b *
    F0 *
    ((1 + n + 1.25 * n2 + 1.25 * n3) * dL -
      (3 * n + 3 * n2 + 2.625 * n3) * Math.sin(dL) * Math.cos(sL) +
      (1.875 * n2 + 1.875 * n3) * Math.sin(2 * dL) * Math.cos(2 * sL) -
      (35 / 24) * n3 * Math.sin(3 * dL) * Math.cos(3 * sL));
  const cos3 = cosL ** 3;
  const cos5 = cosL ** 5;
  const I = M + N0;
  const II = (nu / 2) * sinL * cosL;
  const III = (nu / 24) * sinL * cos3 * (5 - tan2 + 9 * eta2);
  const IIIA = (nu / 720) * sinL * cos5 * (61 - 58 * tan2 + tan4);
  const IV = nu * cosL;
  const V = (nu / 6) * cos3 * (nu / rho - tan2);
  const VI = (nu / 120) * cos5 * (5 - 18 * tan2 + tan4 + 14 * eta2 - 58 * tan2 * eta2);
  const d = lon - lon0;
  return {
    easting: E0 + IV * d + V * d ** 3 + VI * d ** 5,
    northing: I + II * d ** 2 + III * d ** 4 + IIIA * d ** 6,
  };
}

/** OS grid reference such as "SJ 33912 90352" (digits: 6, 8 or 10). Null outside the grid. */
export function gridRef(easting, northing, digits = 10) {
  if (!(easting >= 0 && easting < 700000 && northing >= 0 && northing < 1300000)) return null;
  const e100k = Math.floor(easting / 100000);
  const n100k = Math.floor(northing / 100000);
  let l1 = 19 - n100k - ((19 - n100k) % 5) + Math.floor((e100k + 10) / 5);
  let l2 = (((19 - n100k) * 5) % 25) + (e100k % 5);
  if (l1 > 7) l1++; // the grid letters skip "I"
  if (l2 > 7) l2++;
  const k = digits / 2;
  const e = String(Math.floor((easting % 100000) / 10 ** (5 - k))).padStart(k, '0');
  const n = String(Math.floor((northing % 100000) / 10 ** (5 - k))).padStart(k, '0');
  return `${String.fromCharCode(l1 + 65, l2 + 65)} ${e} ${n}`;
}

function dms(deg, pos, neg) {
  const hemi = deg >= 0 ? pos : neg;
  let v = Math.abs(deg);
  let d = Math.floor(v);
  let m = Math.floor((v - d) * 60);
  let s = (v - d - m / 60) * 3600;
  if (s >= 59.995) {
    s = 0;
    m += 1;
  }
  if (m >= 60) {
    m = 0;
    d += 1;
  }
  return `${d}°${String(m).padStart(2, '0')}′${s.toFixed(2).padStart(5, '0')}″${hemi}`;
}

const nf = (v, dp) => v.toLocaleString('en-GB', { minimumFractionDigits: dp, maximumFractionDigits: dp });

function makeFormat(imperial) {
  const FT = 3.28084;
  const len = (m) => {
    if (imperial) {
      const ft = m * FT;
      if (Math.abs(ft) < 5280) return `${nf(ft, Math.abs(ft) < 100 ? 1 : 0)} ft`;
      return `${nf(ft / 5280, 2)} mi`;
    }
    const a = Math.abs(m);
    if (a < 1000) return `${nf(m, a < 10 ? 2 : 1)} m`;
    return `${nf(m / 1000, 3)} km`;
  };
  const signedLen = (m) => (m > 0 ? '+' : m < 0 ? '−' : '±') + len(Math.abs(m));
  // Absolute heights: always plain m / ft, never km / miles.
  const height = (m) => (imperial ? `${nf(m * FT, 1)} ft` : `${nf(m, 1)} m`);
  const area = (m2) => {
    if (imperial) {
      const ft2 = m2 * FT * FT;
      if (ft2 < 43560) return `${nf(ft2, 0)} ft²`;
      const acres = ft2 / 43560;
      if (acres < 640) return `${nf(acres, 2)} acres`;
      return `${nf(acres / 640, 3)} mi²`;
    }
    if (m2 < 10000) return `${nf(m2, 0)} m²`;
    if (m2 < 1e6) return `${nf(m2 / 1e4, 2)} ha`;
    return `${nf(m2 / 1e6, 3)} km²`;
  };
  // Every unit of the system, for the result card.
  const areaAll = (m2) =>
    imperial
      ? `${nf(m2 * FT * FT, 0)} ft² · ${nf((m2 * FT * FT) / 43560, 3)} acres · ${nf((m2 * FT * FT) / 43560 / 640, 4)} mi²`
      : `${nf(m2, 0)} m² · ${nf(m2 / 1e4, 3)} ha · ${nf(m2 / 1e6, 4)} km²`;
  return { len, signedLen, height, area, areaAll };
}

// ===========================================================================
// Feature
// ===========================================================================

export default {
  id: 'measure',
  title: 'Measure',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, render, events } = ctx;
    const { el } = ui;
    const camera = viewer.camera;
    const canvas = scene.canvas;

    document.head.append(el('style', { 'data-feature': 'measure', text: CSS }));

    settings.define('measure.units', 'metric'); // 'metric' | 'imperial'
    settings.define('measure.heightMode', 'click2'); // 'click2' | 'auto'

    const fmt = () => makeFormat(settings.get('measure.units') === 'imperial');

    // Pick-exclusion tag: every primitive we draw carries id === TAG.
    const TAG = { measure: true };

    // ---------------------------------------------------------------------
    // Drawing collections (lazy; destroyed when there is nothing to show)
    // ---------------------------------------------------------------------
    let gfx = null;

    function ensureGfx() {
      if (gfx) return gfx;
      const root = new Cesium.PrimitiveCollection();
      const fills = root.add(new Cesium.PrimitiveCollection());
      const lines = root.add(new Cesium.PolylineCollection());
      // TRANSLUCENT points never write depth, so pickPosition sees through them.
      const points = root.add(new Cesium.PointPrimitiveCollection({ blendOption: Cesium.BlendOption.TRANSLUCENT }));
      const labels = root.add(new Cesium.LabelCollection());
      scene.primitives.add(root);
      gfx = { root, fills, lines, points, labels };
      return gfx;
    }

    function maybeDestroyGfx() {
      if (!gfx || measurements.length || current) return;
      scene.primitives.remove(gfx.root); // destroys (PrimitiveCollection.destroyPrimitives defaults to true)
      gfx = null;
    }

    const colorCache = new Map();
    const color = (css, alpha = 1) => {
      const key = `${css}|${alpha}`;
      let c = colorCache.get(key);
      if (!c) colorCache.set(key, (c = Cesium.Color.fromCssColorString(css).withAlpha(alpha)));
      return c;
    };
    const LABEL_BG = Cesium.Color.fromCssColorString('rgba(30, 28, 38, 0.86)');
    const LABEL_PAD = new Cesium.Cartesian2(7, 4);

    function lineMaterial(css, dashed) {
      // Alpha < 1 keeps lines in the translucent pass (no depth writes).
      return dashed
        ? Cesium.Material.fromType('PolylineDash', { color: color(css, 0.95), gapColor: Cesium.Color.TRANSPARENT, dashLength: 14 })
        : Cesium.Material.fromType('Color', { color: color(css, 0.95) });
    }

    /**
     * Bring a measurement's primitives in line with its spec, reusing existing
     * primitives where possible. spec = { lines:[{positions, color, dashed, width}],
     * points:[{position, color, size}], labels:[{position, text, offset, left}], fill }
     */
    function syncGraphics(m, spec) {
      const g = ensureGfx();
      const own = m.g || (m.g = { lines: [], points: [], labels: [], fill: null, fillKey: '', lineprim: null, lineKey: '' });
      const posKey = (ps) => ps.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}`).join(';');

      // Finished measurements: one static Primitive whose lines also show
      // faintly where they are hidden (depth-fail appearance), so they stay
      // readable behind buildings and never z-fight with the surface.
      const lineKey = spec.static ? spec.lines.map((s) => `${s.color}|${s.width || 3}|${posKey(s.positions)}`).join('/') : '';
      if (lineKey !== own.lineKey) {
        if (own.lineprim) g.fills.remove(own.lineprim);
        own.lineprim = null;
        own.lineKey = lineKey;
        if (spec.static && spec.lines.length) {
          try {
            own.lineprim = g.fills.add(
              new Cesium.Primitive({
                geometryInstances: spec.lines.map(
                  (s) =>
                    new Cesium.GeometryInstance({
                      geometry: new Cesium.PolylineGeometry({
                        positions: s.positions,
                        width: s.width || 3,
                        arcType: Cesium.ArcType.NONE,
                        vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT,
                      }),
                      attributes: {
                        color: Cesium.ColorGeometryInstanceAttribute.fromColor(color(s.color, 0.95)),
                        depthFailColor: Cesium.ColorGeometryInstanceAttribute.fromColor(color(s.color, 0.35)),
                      },
                      id: TAG,
                    }),
                ),
                appearance: new Cesium.PolylineColorAppearance({ translucent: true }),
                depthFailAppearance: new Cesium.PolylineColorAppearance({ translucent: true }),
                asynchronous: false,
              }),
            );
          } catch (err) {
            console.warn('[measure] could not build the lines', err);
          }
        }
      }
      const liveLines = spec.static ? [] : spec.lines;

      while (own.lines.length > liveLines.length) g.lines.remove(own.lines.pop());
      liveLines.forEach((s, i) => {
        const mkey = `${s.color}|${!!s.dashed}`;
        let pl = own.lines[i];
        if (!pl) {
          pl = own.lines[i] = g.lines.add({ positions: s.positions, width: s.width || 3, material: lineMaterial(s.color, s.dashed), id: TAG });
          pl._measureKey = mkey;
          return;
        }
        pl.positions = s.positions;
        pl.width = s.width || 3;
        if (pl._measureKey !== mkey) {
          pl.material = lineMaterial(s.color, s.dashed);
          pl._measureKey = mkey;
        }
      });

      while (own.points.length > spec.points.length) g.points.remove(own.points.pop());
      spec.points.forEach((s, i) => {
        const opts = {
          position: s.position,
          color: color(s.color, 0.98),
          pixelSize: s.size || 8,
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 1.5,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          id: TAG,
        };
        const p = own.points[i];
        if (!p) own.points[i] = g.points.add(opts);
        else {
          p.position = s.position;
          p.color = opts.color;
          p.pixelSize = opts.pixelSize;
        }
      });

      while (own.labels.length > spec.labels.length) g.labels.remove(own.labels.pop());
      spec.labels.forEach((s, i) => {
        const offset = s.offset || [0, -10];
        const l = own.labels[i];
        if (!l) {
          own.labels[i] = g.labels.add({
            position: s.position,
            text: s.text,
            font: '600 13px "Segoe UI", system-ui, sans-serif',
            fillColor: Cesium.Color.WHITE,
            showBackground: true,
            backgroundColor: LABEL_BG,
            backgroundPadding: LABEL_PAD,
            horizontalOrigin: s.left ? Cesium.HorizontalOrigin.LEFT : Cesium.HorizontalOrigin.CENTER,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            pixelOffset: new Cesium.Cartesian2(offset[0], offset[1]),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            id: TAG,
          });
        } else {
          l.position = s.position;
          l.text = s.text;
          l.horizontalOrigin = s.left ? Cesium.HorizontalOrigin.LEFT : Cesium.HorizontalOrigin.CENTER;
          l.pixelOffset = new Cesium.Cartesian2(offset[0], offset[1]);
        }
      });

      // Area fill: one small synchronous Primitive, rebuilt only when its outline changes.
      const fillKey = spec.fill ? posKey(spec.fill) : '';
      if (fillKey !== own.fillKey) {
        if (own.fill) g.fills.remove(own.fill);
        own.fill = null;
        own.fillKey = fillKey;
        if (spec.fill) {
          try {
            own.fill = g.fills.add(
              new Cesium.Primitive({
                geometryInstances: new Cesium.GeometryInstance({
                  geometry: new Cesium.PolygonGeometry({
                    polygonHierarchy: new Cesium.PolygonHierarchy(spec.fill),
                    perPositionHeight: true,
                    vertexFormat: Cesium.PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
                  }),
                  attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(color(spec.fillColor, 0.28)) },
                  id: TAG,
                }),
                appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }),
                asynchronous: false,
              }),
            );
          } catch (err) {
            console.warn('[measure] could not build the area fill', err);
          }
        }
      }
    }

    function removeGraphics(m) {
      if (!m.g || !gfx) return;
      for (const pl of m.g.lines) gfx.lines.remove(pl);
      for (const p of m.g.points) gfx.points.remove(p);
      for (const l of m.g.labels) gfx.labels.remove(l);
      if (m.g.fill) gfx.fills.remove(m.g.fill);
      if (m.g.lineprim) gfx.fills.remove(m.g.lineprim);
      m.g = null;
    }

    // ---------------------------------------------------------------------
    // Geometry helpers
    // ---------------------------------------------------------------------
    const carto = (p) => Cesium.Cartographic.fromCartesian(p);
    const geodesic = new Cesium.EllipsoidGeodesic();
    function horizontal(a, b) {
      const ca = carto(a);
      const cb = carto(b);
      if (Math.abs(ca.longitude - cb.longitude) < 1e-12 && Math.abs(ca.latitude - cb.latitude) < 1e-12) return 0;
      geodesic.setEndPoints(ca, cb);
      return geodesic.surfaceDistance;
    }
    const mid = (a, b) => Cesium.Cartesian3.midpoint(a, b, new Cesium.Cartesian3());

    function segmentStats(a, b) {
      const d3 = Cesium.Cartesian3.distance(a, b);
      const dh = carto(b).height - carto(a).height;
      return { d3, dh, horiz: horizontal(a, b) };
    }

    function pathStats(pts) {
      const segs = [];
      for (let i = 1; i < pts.length; i++) segs.push(segmentStats(pts[i - 1], pts[i]));
      let d3 = 0;
      let horiz = 0;
      let gain = 0;
      let loss = 0;
      for (const s of segs) {
        d3 += s.d3;
        horiz += s.horiz;
        if (s.dh > 0) gain += s.dh;
        else loss -= s.dh;
      }
      const dh = pts.length > 1 ? carto(pts[pts.length - 1]).height - carto(pts[0]).height : 0;
      return { segs, d3, horiz, dh, gain, loss };
    }

    /** Area and perimeter of the polygon projected into a local ENU plane at its centroid. */
    function areaStats(pts) {
      const c = new Cesium.Cartesian3();
      for (const p of pts) Cesium.Cartesian3.add(c, p, c);
      Cesium.Cartesian3.divideByScalar(c, pts.length, c);
      const toLocal = Cesium.Matrix4.inverseTransformation(Cesium.Transforms.eastNorthUpToFixedFrame(c), new Cesium.Matrix4());
      const local = pts.map((p) => Cesium.Matrix4.multiplyByPoint(toLocal, p, new Cesium.Cartesian3()));
      let twice = 0;
      let perim = 0;
      for (let i = 0; i < local.length; i++) {
        const a = local[i];
        const b = local[(i + 1) % local.length];
        twice += a.x * b.y - b.x * a.y;
        perim += Math.hypot(b.x - a.x, b.y - a.y);
      }
      const hs = pts.map((p) => carto(p).height);
      return { area: Math.abs(twice) / 2, perim, centroid: c, minH: Math.min(...hs), maxH: Math.max(...hs) };
    }

    function verticalStats(a, b) {
      const ca = carto(a);
      const cb = carto(b);
      const lowerIsA = ca.height <= cb.height;
      const lo = lowerIsA ? a : b;
      const hi = lowerIsA ? b : a;
      const clo = lowerIsA ? ca : cb;
      const chi = lowerIsA ? cb : ca;
      const dv = chi.height - clo.height;
      const horiz = horizontal(lo, hi);
      const corner = Cesium.Cartesian3.fromRadians(clo.longitude, clo.latitude, chi.height);
      return { lo, hi, clo, chi, dv, horiz, d3: Cesium.Cartesian3.distance(a, b), corner, slopeDeg: Math.atan2(dv, horiz) / DEG };
    }

    function pointInfo(p) {
      const c = carto(p);
      const lat = c.latitude / DEG;
      const lon = c.longitude / DEG;
      const os = toOsgb(lat, lon, c.height);
      return { lat, lon, h: c.height, odn: c.height - GEOID_N, ...os, ref: gridRef(os.easting, os.northing) };
    }
    const latLonText = (i) => `${Math.abs(i.lat).toFixed(5)}° ${i.lat >= 0 ? 'N' : 'S'}, ${Math.abs(i.lon).toFixed(5)}° ${i.lon >= 0 ? 'E' : 'W'}`;

    // ---------------------------------------------------------------------
    // Measurements: spec (graphics) and result rows
    // ---------------------------------------------------------------------
    const measurements = []; // finished
    let current = null; // in progress: { type, points: [{pos, win}], hover, ground? }
    const counters = { distance: 0, area: 0, height: 0, point: 0 };

    /** Points of a measurement including the live hover point (when drawing). */
    const livePoints = (m) => {
      const pts = m.points.map((p) => p.pos);
      if (m === current && m.hover) pts.push(m.hover);
      return pts;
    };

    function buildSpec(m) {
      const f = fmt();
      const col = TOOL[m.type].color;
      const live = m === current;
      const pts = livePoints(m);
      const spec = { lines: [], points: [], labels: [], static: !live };
      const hoverPoint = () => {
        if (live && m.hover) spec.points.push({ position: m.hover, color: col, size: 7 });
      };
      for (const p of m.points) spec.points.push({ position: p.pos, color: col, size: 8 });

      if (m.type === 'distance') {
        if (pts.length >= 2) {
          const fixed = m.points.map((p) => p.pos);
          if (fixed.length >= 2) spec.lines.push({ positions: fixed, color: col });
          if (live && m.hover && fixed.length) spec.lines.push({ positions: [fixed[fixed.length - 1], m.hover], color: col, dashed: true });
          const st = pathStats(pts);
          st.segs.forEach((s, i) => {
            const dh = Math.abs(s.dh) >= 0.5 ? `  ${s.dh > 0 ? '↗' : '↘'} ${f.len(Math.abs(s.dh))}` : '';
            spec.labels.push({ position: mid(pts[i], pts[i + 1]), text: `${f.len(s.d3)}${dh}`, offset: [0, -6] });
          });
          if (st.segs.length > 1 || !live) {
            spec.labels.push({
              position: pts[pts.length - 1],
              text: `Total ${f.len(st.d3)}\nHorizontal ${f.len(st.horiz)} · Δh ${f.signedLen(st.dh)}`,
              offset: [14, -14],
              left: true,
            });
          }
        }
        hoverPoint();
      } else if (m.type === 'area') {
        if (pts.length >= 2) {
          spec.lines.push({ positions: [...pts, pts[0]], color: col, dashed: live });
        }
        if (pts.length >= 3) {
          const st = areaStats(pts);
          const top = carto(st.centroid);
          spec.labels.push({
            position: Cesium.Cartesian3.fromRadians(top.longitude, top.latitude, st.maxH),
            text: `${f.area(st.area)}\nPerimeter ${f.len(st.perim)}`,
          });
          if (!live) {
            spec.fill = pts;
            spec.fillColor = col;
          }
        }
        hoverPoint();
      } else if (m.type === 'height') {
        if (pts.length >= 2) {
          const st = verticalStats(pts[0], pts[1]);
          spec.lines.push({ positions: [st.lo, st.corner], color: col, width: 3 });
          if (st.horiz > 0.3) spec.lines.push({ positions: [st.corner, st.hi], color: col, dashed: true, width: 2 });
          const extra = st.horiz > 0.3 ? `\n↔ ${f.len(st.horiz)} · slope ${st.slopeDeg.toFixed(1)}°` : '';
          spec.labels.push({ position: mid(st.lo, st.corner), text: `↕ ${f.len(st.dv)}${extra}`, offset: [12, 0], left: true });
          if (m.auto) spec.points.push({ position: st.lo, color: col, size: 6 });
        } else if (live && m.hover) {
          const info = pointInfo(m.hover);
          spec.labels.push({ position: m.hover, text: `≈ ${f.height(info.odn)} ODN`, offset: [14, -14], left: true });
        }
        hoverPoint();
      } else if (m.type === 'point') {
        const p = pts[0];
        if (p) {
          const i = pointInfo(p);
          spec.labels.push({
            position: p,
            text: `${i.ref || '(outside OS grid)'}\n${latLonText(i)}\n≈ ${f.height(i.odn)} ODN · ${f.height(i.h)} ellipsoid`,
            offset: [14, -14],
            left: true,
          });
        }
        hoverPoint();
      }
      return spec;
    }

    /** [label, value] rows for the result card / clipboard. */
    function resultRows(m) {
      const f = fmt();
      const pts = m.points.map((p) => p.pos);
      const rows = [];
      if (m.type === 'distance') {
        const st = pathStats(pts);
        rows.push(['Total (3D)', f.len(st.d3)], ['Horizontal', f.len(st.horiz)], ['Elevation change', f.signedLen(st.dh)]);
        if (st.segs.length > 1) {
          rows.push(['Climb / descent', `+${f.len(st.gain)} / −${f.len(st.loss)}`]);
          st.segs.forEach((s, i) => rows.push([`Segment ${i + 1}`, `${f.len(s.d3)} (horiz ${f.len(s.horiz)}, Δh ${f.signedLen(s.dh)})`]));
        }
        rows.push(['Points', String(pts.length)]);
      } else if (m.type === 'area') {
        const st = areaStats(pts);
        rows.push(['Area (plan)', f.area(st.area)], ['', f.areaAll(st.area)], ['Perimeter (horizontal)', f.len(st.perim)]);
        rows.push(['Height range', `${f.height(st.minH - GEOID_N)} – ${f.height(st.maxH - GEOID_N)} ODN`], ['Vertices', String(pts.length)]);
      } else if (m.type === 'height') {
        const st = verticalStats(pts[0], pts[1]);
        rows.push(['Vertical', f.len(st.dv)], ['Horizontal offset', f.len(st.horiz)], ['Straight line (3D)', f.len(st.d3)]);
        rows.push(['Slope', `${st.slopeDeg.toFixed(1)}°${st.horiz > 0.01 ? ` (${nf((st.dv / st.horiz) * 100, 0)}%)` : ''}`]);
        rows.push([m.auto ? 'Ground (estimated)' : 'Base', `${f.height(st.clo.height - GEOID_N)} ODN · ${f.height(st.clo.height)} ellipsoid`]);
        rows.push(['Top', `${f.height(st.chi.height - GEOID_N)} ODN · ${f.height(st.chi.height)} ellipsoid`]);
        if (m.auto) rows.push(['Ground method', `lowest surface within ${m.auto.radius} m (${m.auto.samples} samples)`]);
      } else if (m.type === 'point') {
        const i = pointInfo(pts[0]);
        rows.push(['OS grid ref', i.ref || 'outside the grid']);
        rows.push(['Easting, northing', `${nf(i.easting, 0).replace(/,/g, '')}, ${nf(i.northing, 0).replace(/,/g, '')}`]);
        rows.push(['Lat, lon', `${i.lat.toFixed(6)}, ${i.lon.toFixed(6)}`]);
        rows.push(['DMS', `${dms(i.lat, 'N', 'S')} ${dms(i.lon, 'E', 'W')}`]);
        rows.push(['Height (approx. ODN)', `${f.height(i.odn)} (±0.5 m)`]);
        rows.push(['Ellipsoid height (WGS84)', f.height(i.h)]);
      }
      return rows;
    }

    const titleOf = (m) => `${TOOL[m.type].label} ${m.n}`;
    const textOf = (m) => [titleOf(m), ...resultRows(m).map(([k, v]) => (k ? `${k}: ${v}` : `  ${v}`))].join('\n');

    function redraw(m) {
      syncGraphics(m, buildSpec(m));
    }

    // ---------------------------------------------------------------------
    // Picking
    // ---------------------------------------------------------------------
    const scratchPick = new Cesium.Cartesian3();

    function sane(p) {
      return p && Number.isFinite(p.x) && Cesium.Cartesian3.magnitude(p) > 6.3e6 && Cesium.Cartesian3.distance(p, camera.positionWC) < 150000;
    }

    /**
     * World position under a window position. precise=true (clicks) adds a
     * ray-cast that ignores our own labels, then the globe and the ellipsoid.
     */
    function pickAt(win, precise) {
      if (!(win.x >= 0 && win.y >= 0 && win.x < canvas.clientWidth && win.y < canvas.clientHeight)) return undefined;
      if (scene.pickPositionSupported) {
        try {
          const p = scene.pickPosition(win, scratchPick);
          if (sane(p)) return Cesium.Cartesian3.clone(p);
        } catch {
          /* depth not available this frame */
        }
      }
      if (!precise) return undefined;
      const ray = camera.getPickRay(win);
      if (!ray) return undefined;
      try {
        const hit = scene.pickFromRay(ray, [TAG]);
        if (hit && sane(hit.position)) return Cesium.Cartesian3.clone(hit.position);
      } catch {
        /* ray picking unsupported (2D / no depth texture) */
      }
      const g = scene.globe?.pick(ray, scene);
      if (sane(g)) return g;
      const e = camera.pickEllipsoid(win);
      return sane(e) ? e : undefined;
    }

    /**
     * Estimate the ground below a high point: sample the top surface on rings
     * around it and take a low percentile (the lowest few samples are usually
     * the street or plaza beside the building).
     */
    function estimateGround(top) {
      if (!scene.sampleHeightSupported) return null;
      const enu = Cesium.Transforms.eastNorthUpToFixedFrame(top);
      const radii = [15, 30, 45];
      const heights = [];
      const local = new Cesium.Cartesian3();
      const world = new Cesium.Cartesian3();
      for (const r of radii) {
        for (let k = 0; k < 12; k++) {
          const a = (k * 30 + (r % 2) * 15) * DEG;
          Cesium.Cartesian3.fromElements(Math.cos(a) * r, Math.sin(a) * r, 0, local);
          Cesium.Matrix4.multiplyByPoint(enu, local, world);
          try {
            const h = scene.sampleHeight(Cesium.Cartographic.fromCartesian(world), [TAG]);
            if (Number.isFinite(h)) heights.push(h);
          } catch {
            /* sample failed: skip */
          }
        }
      }
      if (heights.length < 4) return null;
      heights.sort((x, y) => x - y);
      const h = heights[Math.floor(heights.length * 0.1)];
      return { height: h, samples: heights.length, radius: radii[radii.length - 1] };
    }

    // ---------------------------------------------------------------------
    // Tool lifecycle
    // ---------------------------------------------------------------------
    let handler = null;
    let rafId = 0;
    let pendingMove = null;
    let savedCursor = '';
    let savedDoubleClick = null; // the Viewer's own double-click (track entity / 3D tile feature)
    const DBL = Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK;

    const isTyping = (e) => {
      const t = e.target;
      return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    };

    function startTool(type) {
      if (current?.type === type) {
        cancel();
        return;
      }
      if (current) teardown(true);
      ctx.tool.claim('measure', () => teardown(true)); // another tool took over
      current = { type, points: [], hover: null };
      handler = new Cesium.ScreenSpaceEventHandler(canvas);
      handler.setInputAction((e) => onClick(e.position), Cesium.ScreenSpaceEventType.LEFT_CLICK);
      handler.setInputAction((e) => onMove(e.endPosition), Cesium.ScreenSpaceEventType.MOUSE_MOVE);
      handler.setInputAction(() => finish(), Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
      handler.setInputAction(() => (current && (current.type === 'distance' || current.type === 'area') ? finish() : cancel()), Cesium.ScreenSpaceEventType.RIGHT_CLICK);
      window.addEventListener('keydown', onKey, true);
      // Double-click finishes a measurement; don't let the Viewer also zoom to / track what's under it.
      savedDoubleClick = viewer.screenSpaceEventHandler.getInputAction(DBL) || null;
      if (savedDoubleClick) viewer.screenSpaceEventHandler.removeInputAction(DBL);
      savedCursor = canvas.style.cursor;
      canvas.style.cursor = 'crosshair';
      updateUi();
    }

    /** Remove handlers and the in-progress drawing. Zero cost afterwards. */
    function teardown(discard) {
      if (handler) {
        handler.destroy();
        handler = null;
      }
      window.removeEventListener('keydown', onKey, true);
      if (savedDoubleClick && !viewer.screenSpaceEventHandler.getInputAction(DBL)) viewer.screenSpaceEventHandler.setInputAction(savedDoubleClick, DBL);
      savedDoubleClick = null;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      pendingMove = null;
      canvas.style.cursor = savedCursor;
      if (current && discard) removeGraphics(current);
      current = null;
      maybeDestroyGfx();
      updateUi();
      render.request();
    }

    function cancel() {
      teardown(true);
      ctx.tool.release('measure');
    }

    function minPoints(type) {
      return { distance: 2, area: 3, height: 2, point: 1 }[type];
    }

    function finish() {
      const m = current;
      if (!m) return;
      if (m.points.length < minPoints(m.type)) {
        cancel();
        return;
      }
      m.hover = null;
      m.n = ++counters[m.type];
      measurements.push(m);
      current = null; // so buildSpec draws it as finished
      redraw(m);
      teardown(false);
      ctx.tool.release('measure');
      renderResults();
    }

    function onClick(win) {
      const m = current;
      if (!m) return;
      // Ignore the second click of a double-click (same pixel as the last point).
      const last = m.points[m.points.length - 1];
      if (last && Cesium.Cartesian2.distance(last.win, win) < 4) return;
      const pos = pickAt(win, true);
      if (!pos) {
        ui.status('Measure: nothing under the cursor there.');
        return;
      }
      m.points.push({ pos, win: Cesium.Cartesian2.clone(win) });
      m.hover = null;

      if (m.type === 'height' && settings.get('measure.heightMode') === 'auto' && m.points.length === 1) {
        const ground = estimateGround(pos);
        if (!ground) {
          ui.toast('Could not sample the ground here; click the base instead.', { kind: 'warn' });
        } else {
          const c = carto(pos);
          const base = Cesium.Cartesian3.fromRadians(c.longitude, c.latitude, Math.min(ground.height, c.height));
          m.points.unshift({ pos: base, win: new Cesium.Cartesian2(-99, -99) });
          m.auto = ground;
        }
      }
      if (m.points.length >= minPoints(m.type) && (m.type === 'height' || m.type === 'point')) {
        finish();
        return;
      }
      redraw(m);
      render.request();
    }

    function onMove(win) {
      if (!current) return;
      pendingMove = Cesium.Cartesian2.clone(win, pendingMove || new Cesium.Cartesian2());
      if (!rafId) rafId = requestAnimationFrame(processMove);
    }

    function processMove() {
      rafId = 0;
      const m = current;
      if (!m || !pendingMove) return;
      const p = pickAt(pendingMove, false);
      if (!p) return; // sky or our own label: keep the last preview
      if (m.hover && Cesium.Cartesian3.equalsEpsilon(p, m.hover, 0, 0.02)) return;
      m.hover = p;
      redraw(m);
      render.request();
    }

    function onKey(e) {
      if (!current || isTyping(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        if (current.points.length) {
          current.points.pop();
          if (current.auto) {
            current.points.length = 0;
            current.auto = null;
          }
          redraw(current);
          render.request();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        finish();
      }
    }

    // ---------------------------------------------------------------------
    // Results list, clipboard
    // ---------------------------------------------------------------------
    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = el('textarea', { style: 'position:fixed;left:-9999px;top:0' });
        ta.value = text;
        document.body.append(ta);
        ta.select();
        try {
          document.execCommand('copy');
        } catch {
          /* ignore */
        }
        ta.remove();
      }
      ui.toast('Copied to the clipboard.', { timeout: 1800 });
    }

    function flyTo(m) {
      const sphere = Cesium.BoundingSphere.fromPoints(m.points.map((p) => p.pos));
      sphere.radius = Math.max(sphere.radius, 40);
      camera.flyToBoundingSphere(sphere, { offset: new Cesium.HeadingPitchRange(camera.heading, -35 * DEG, sphere.radius * 3.2), duration: 1.6 });
    }

    function removeMeasurement(m) {
      const i = measurements.indexOf(m);
      if (i >= 0) measurements.splice(i, 1);
      removeGraphics(m);
      maybeDestroyGfx();
      renderResults();
      render.request();
    }

    function clearAll() {
      if (current) cancel();
      for (const m of measurements) removeGraphics(m);
      measurements.length = 0;
      for (const k of Object.keys(counters)) counters[k] = 0;
      maybeDestroyGfx();
      renderResults();
      render.request();
    }

    // ---------------------------------------------------------------------
    // Panel
    // ---------------------------------------------------------------------
    const sec = ui.section('measure', 'Measure', { group: 'tools', icon: '📏', order: 25 });
    const toolBtns = {};
    const toolsRow = el(
      'div',
      { class: 'measure-tools' },
      TOOLS.map((t) => {
        const b = el(
          'button',
          { class: 'measure-tool', title: `${t.label} tool`, onclick: () => startTool(t.id) },
          el('span', { class: 'measure-ico', text: t.icon }),
          el('span', { text: t.label }),
        );
        toolBtns[t.id] = b;
        return b;
      }),
    );
    const hint = el('div', { class: 'measure-hint' });
    sec.body.append(toolsRow, hint);
    sec.select('Units', 'measure.units', [
      { value: 'metric', label: 'Metric (m, km, ha)' },
      { value: 'imperial', label: 'Imperial (ft, mi, acres)' },
    ]);
    sec.select(
      'Height tool',
      'measure.heightMode',
      [
        { value: 'click2', label: 'Click base and top' },
        { value: 'auto', label: 'Click top, find ground' },
      ],
      { hint: 'Auto mode samples the surface around the clicked point and uses the lowest part as the ground. Two clicks are more reliable next to water or slopes.' },
    );
    const resultsEl = el('div', { class: 'measure-results' });
    sec.body.append(resultsEl);
    const [copyAllBtn, clearBtn] = sec.buttons([
      { label: 'Copy all', onClick: () => copyText(measurements.map(textOf).join('\n\n')), hint: 'Copy every result as text' },
      { label: 'Clear all', onClick: clearAll, hint: 'Remove every measurement' },
    ]);
    sec.note(`Heights above sea level use an approximate geoid separation of ${GEOID_N} m (ODN ≈ ellipsoid − ${GEOID_N} m, about ±0.5 m). Grid references use a Helmert transformation (about ±5 m).`);

    function updateUi() {
      const type = current?.type || null;
      for (const [id, b] of Object.entries(toolBtns)) b.classList.toggle('measure-on', id === type);
      const key = type === 'height' && settings.get('measure.heightMode') === 'auto' ? 'heightAuto' : type || 'idle';
      hint.innerHTML = HINTS[key];
    }

    function renderResults() {
      copyAllBtn.disabled = clearBtn.disabled = measurements.length === 0;
      if (!measurements.length) {
        resultsEl.replaceChildren(el('div', { class: 'measure-empty', text: 'No measurements yet.' }));
        return;
      }
      resultsEl.replaceChildren(
        ...measurements
          .slice()
          .reverse()
          .map((m) =>
            el(
              'div',
              { class: 'measure-card', style: `--measure-c:${TOOL[m.type].color}` },
              el(
                'div',
                { class: 'measure-card-head' },
                el('button', { class: 'measure-card-title', title: 'Fly to this measurement', text: `${TOOL[m.type].icon} ${titleOf(m)}`, onclick: () => flyTo(m) }),
                el('button', { class: 'measure-icon-btn', title: 'Copy to clipboard', text: '⧉', onclick: () => copyText(textOf(m)) }),
                el('button', { class: 'measure-icon-btn', title: 'Remove', text: '✕', onclick: () => removeMeasurement(m) }),
              ),
              el(
                'table',
                {},
                resultRows(m).map(([k, v]) => el('tr', {}, el('th', { text: k }), el('td', { text: v }))),
              ),
            ),
          ),
      );
    }

    settings.onChange('measure.units', () => {
      for (const m of measurements) redraw(m);
      if (current) redraw(current);
      renderResults();
      render.request();
    });
    settings.onChange('measure.heightMode', () => {
      if (current?.type === 'height') {
        current.points.length = 0;
        current.auto = null;
        redraw(current);
        render.request();
      }
      updateUi();
    });

    updateUi();
    renderResults();

    // Small API for tests and the console (window.app.measure).
    ctx.measure = {
      start: startTool,
      cancel,
      finish,
      clearAll,
      click: (x, y) => onClick(new Cesium.Cartesian2(x, y)),
      move: (x, y) => {
        onMove(new Cesium.Cartesian2(x, y));
      },
      /** Synchronous version of the preview (tests can't rely on rAF timing). */
      hover: (x, y) => {
        pendingMove = new Cesium.Cartesian2(x, y);
        processMove();
      },
      results: () => measurements.map((m) => ({ type: m.type, title: titleOf(m), rows: resultRows(m) })),
      get active() {
        return current?.type || null;
      },
      toOsgb,
      gridRef,
    };
    events.on('tool:changed', updateUi);
  },
};
