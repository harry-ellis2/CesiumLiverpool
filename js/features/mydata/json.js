// GeoJSON (also one feature per line) and TopoJSON. Pure.

import { CRS_NAMES, ImportError, Issues, LayerBuilder, crsFromName } from './base.js';

const GEOMS = /^(Point|MultiPoint|LineString|MultiLineString|Polygon|MultiPolygon|GeometryCollection)$/;

/** JSON.parse with a message that points at a line. */
export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    const at = /position (\d+)/.exec(err.message)?.[1];
    const line = at ? text.slice(0, Number(at)).split('\n').length : /line (\d+)/.exec(err.message)?.[1];
    const cut = /end of|unterminated/i.test(err.message);
    throw new ImportError(`This is not valid JSON${line ? ` (problem near line ${line})` : ''}${cut ? ': the file seems to be cut short' : ''}.`);
  }
}

const entries = (p) => (p && typeof p === 'object' && !Array.isArray(p) ? Object.entries(p) : []);
const withId = (id, props) => (id === undefined || id === null || props.some(([k]) => k === 'id') ? props : [['id', id], ...props]);

/** Parsed JSON (GeoJSON in any of its shapes, or TopoJSON) -> layer. */
export function parseGeoJson(root) {
  if (root?.type === 'Topology') return parseTopoJson(root);
  const issues = new Issues();
  const b = new LayerBuilder(issues);
  let features;
  if (root?.type === 'FeatureCollection') features = root.features;
  else if (root?.type === 'Feature' || GEOMS.test(root?.type)) features = [root];
  else if (Array.isArray(root)) features = root;
  if (!Array.isArray(features)) {
    throw new ImportError(root?.type ? `This JSON has the type "${String(root.type).slice(0, 40)}", which is not GeoJSON or TopoJSON.` : 'This JSON file is not GeoJSON or TopoJSON: it has no "type".');
  }
  if (!features.length) throw new ImportError('The file is valid GeoJSON but has no features in it.');
  features.forEach((f, i) => {
    const where = `Feature ${i + 1}`;
    if (!f || typeof f !== 'object') issues.skip(where, 'it is not an object');
    else if (GEOMS.test(f.type)) b.add(f, [], where);
    else b.add(f.geometry, withId(f.id, entries(f.properties)), where);
  });
  return { ...b.finish(declared(root.crs, issues)), issues };
}

function declared(crs, issues) {
  const name = crs?.properties?.name ?? crs?.properties?.code;
  if (!name) return null;
  const c = crsFromName(/^\d+$/.test(String(name)) ? `EPSG:${name}` : name);
  if (!c) issues.note(`The file names a coordinate system this viewer doesn't know (${String(name).slice(0, 60)}), so check the positions. Known ones: ${Object.values(CRS_NAMES).join(', ')}.`);
  return c;
}

/** One JSON feature per line (GeoJSONL / NDJSON). */
export function parseGeoJsonLines(text) {
  const features = [];
  text.split(/\r?\n/).forEach((l, i) => {
    const t = l.replace(/^\x1e/, '').trim();
    if (!t) return;
    try {
      features.push(JSON.parse(t));
    } catch {
      throw new ImportError(`Line ${i + 1} is not valid JSON.`);
    }
  });
  return parseGeoJson({ type: 'FeatureCollection', features });
}

function parseTopoJson(t) {
  const issues = new Issues();
  const b = new LayerBuilder(issues);
  if (!Array.isArray(t.arcs) || !t.objects || typeof t.objects !== 'object') throw new ImportError('This TopoJSON file has no arcs or objects.');
  const { scale: [sx, sy] = [1, 1], translate: [tx, ty] = [0, 0] } = t.transform || {};
  const place = (p) => [p[0] * sx + tx, p[1] * sy + ty];
  const arcs = t.arcs.map((arc) => {
    if (!t.transform) return arc;
    let x = 0, y = 0; // quantised arcs are stored as steps from the point before
    return arc.map((p) => place([(x += p[0]), (y += p[1])]));
  });
  const line = (ids) => {
    const out = [];
    for (const id of ids) {
      const arc = arcs[id < 0 ? ~id : id];
      if (!arc) throw new ImportError(`it uses arc ${id}, which the file doesn't have`);
      const pts = id < 0 ? [...arc].reverse() : arc;
      for (let i = out.length ? 1 : 0; i < pts.length; i++) out.push(pts[i]); // arcs share their end points
    }
    return out;
  };
  const geometry = (o) => {
    switch (o?.type) {
      case 'Point': return { type: o.type, coordinates: place(o.coordinates) };
      case 'MultiPoint': return { type: o.type, coordinates: o.coordinates.map(place) };
      case 'LineString': return { type: o.type, coordinates: line(o.arcs) };
      case 'MultiLineString':
      case 'Polygon': return { type: o.type, coordinates: o.arcs.map(line) };
      case 'MultiPolygon': return { type: o.type, coordinates: o.arcs.map((p) => p.map(line)) };
      case 'GeometryCollection': return { type: o.type, geometries: o.geometries.map(geometry) };
      default: throw new ImportError('it has no geometry');
    }
  };
  const objects = Object.entries(t.objects);
  for (const [name, obj] of objects) {
    const list = obj?.type === 'GeometryCollection' ? obj.geometries || [] : [obj];
    list.forEach((o, i) => {
      const where = `${objects.length > 1 ? `${name.slice(0, 40)}, f` : 'F'}eature ${i + 1}`;
      const props = withId(o?.id, entries(o?.properties));
      if (objects.length > 1) props.push(['object', name]);
      let g;
      try {
        g = geometry(o);
      } catch (err) {
        return issues.skip(where, err instanceof ImportError ? err.message : 'its geometry is damaged');
      }
      b.add(g, props, where);
    });
  }
  return { ...b.finish(declared(t.crs, issues)), issues };
}
