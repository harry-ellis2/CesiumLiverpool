// KML placemarks, and GPX waypoints, routes and tracks. Pure (see xml.js for why
// there is no DOMParser). Links inside a KML file (NetworkLink, images, styles)
// are never followed.

import { ImportError, Issues, LayerBuilder } from './base.js';
import { child, childText, htmlToText, parseXml } from './xml.js';

/** The message of an ImportError; anything else is a bug and is thrown on. */
const reason = (err) => {
  if (!(err instanceof ImportError)) throw err;
  return err.message;
};
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function kmlCoords(text) {
  const out = [];
  for (const t of text.trim().replace(/\s*,\s*/g, ',').split(/\s+/)) {
    if (!t) continue;
    const [x, y, z] = t.split(',').map((v) => (v === '' ? NaN : Number(v)));
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ImportError(`"${t.slice(0, 40)}" is not a coordinate`);
    out.push(Number.isFinite(z) ? [x, y, z] : [x, y]);
  }
  if (!out.length) throw new ImportError('its coordinates are empty');
  return out;
}

const KML_GEOM = /^(Point|LineString|LinearRing|Polygon|MultiGeometry|Track|MultiTrack)$/;

function kmlGeometry(n) {
  const coords = (x) => kmlCoords(childText(x, 'coordinates'));
  switch (n.name) {
    case 'Point': return { type: 'Point', coordinates: coords(n)[0] };
    case 'LineString':
    case 'LinearRing': return { type: 'LineString', coordinates: coords(n) };
    case 'Polygon': {
      const rings = (name) => n.children.filter((c) => c.name === name).flatMap((b) => b.children.filter((c) => c.name === 'LinearRing').map(coords));
      const outer = rings('outerBoundaryIs');
      if (!outer.length) throw new ImportError('its area has no outer boundary');
      return { type: 'Polygon', coordinates: [outer[0], ...rings('innerBoundaryIs')] };
    }
    case 'Track': {
      const pts = n.children.filter((c) => c.name === 'coord').map((c) => kmlCoords(c.text.trim().split(/\s+/).join(','))[0]);
      return pts.length === 1 ? { type: 'Point', coordinates: pts[0] } : { type: 'LineString', coordinates: pts };
    }
    default: {
      const parts = n.children.filter((c) => KML_GEOM.test(c.name)).map(kmlGeometry);
      if (!parts.length) throw new ImportError('it has no geometry');
      if (parts.length === 1) return parts[0];
      const type = parts[0].type;
      if (/^(Point|LineString|Polygon)$/.test(type) && parts.every((p) => p.type === type)) return { type: `Multi${type}`, coordinates: parts.map((p) => p.coordinates) };
      return { type: 'GeometryCollection', geometries: parts };
    }
  }
}

export function parseKml(text) {
  const root = parseXml(text);
  if (!/^(kml|Document|Folder|Placemark)$/.test(root.name)) throw new ImportError(`This XML file is <${root.name.slice(0, 40)}>, not KML or GPX.`);
  const issues = new Issues();
  const b = new LayerBuilder(issues);
  let n = 0, links = 0, overlays = 0;

  const placemark = (p, folder) => {
    n++;
    const name = childText(p, 'name');
    const where = `Placemark ${n}${name ? ` ("${name.slice(0, 40)}")` : ''}`;
    const props = [['name', name], ['description', htmlToText(child(p, 'description')?.text || '')], ['folder', folder.join(' / ')]];
    props.push(['time', childText(child(p, 'TimeStamp') || p, 'when') || childText(child(p, 'TimeSpan') || p, 'begin')]);
    for (const d of child(p, 'ExtendedData')?.children || []) {
      if (d.name === 'Data') props.push([d.attrs.get('name') || 'value', htmlToText(child(d, 'value')?.text || '')]);
      else if (d.name === 'SchemaData') for (const s of d.children) if (s.name === 'SimpleData') props.push([s.attrs.get('name') || 'value', s.text.trim()]);
    }
    const g = p.children.find((c) => KML_GEOM.test(c.name));
    if (!g) return issues.skip(where, 'it has no geometry');
    let geometry;
    try {
      geometry = kmlGeometry(g);
    } catch (err) {
      return issues.skip(where, reason(err));
    }
    b.add(geometry, props.filter(([, v]) => v !== ''), where);
  };
  const walk = (node, folder) => {
    for (const c of node.children) {
      if (c.name === 'Document') walk(c, folder);
      else if (c.name === 'Folder') walk(c, [...folder, childText(c, 'name')].filter(Boolean));
      else if (c.name === 'NetworkLink') links++;
      else if (/Overlay$/.test(c.name)) overlays++;
      else if (c.name === 'Placemark') placemark(c, folder);
    }
  };
  if (root.name === 'Placemark') placemark(root, []);
  else walk(root, []);

  if (links) issues.note(`${plural(links, 'link to another KML file was', 'links to other KML files were')} not followed. Open the linked file and import it directly.`);
  if (overlays) issues.note(`${plural(overlays, 'image overlay was', 'image overlays were')} left out: only points, lines and areas are imported.`);
  if (!n) throw new ImportError(links ? 'This KML file only links to another file. Download the linked file and import that.' : 'This KML file has no placemarks.');
  return { ...b.finish('wgs84'), issues };
}

export function parseGpx(text) {
  const root = parseXml(text);
  if (root.name !== 'gpx') throw new ImportError(`This XML file is <${root.name.slice(0, 40)}>, not GPX.`);
  const issues = new Issues();
  const b = new LayerBuilder(issues);
  const num = (s) => (s ? Number(s) : NaN);
  const point = (p) => {
    const lon = num(p.attrs.get('lon')), lat = num(p.attrs.get('lat')), ele = num(childText(p, 'ele'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new ImportError('a point has no lat / lon');
    return Number.isFinite(ele) ? [lon, lat, ele] : [lon, lat];
  };
  const about = (n, kind) => [['kind', kind], ...['name', 'desc', 'cmt', 'type', 'sym', 'time'].map((k) => [k, htmlToText(childText(n, k))]).filter(([, v]) => v)];
  const kids = (n, name) => n.children.filter((c) => c.name === name);
  const counts = { wpt: 0, rte: 0, trk: 0 };

  for (const n of root.children) {
    if (!Object.hasOwn(counts, n.name)) continue;
    const where = `${{ wpt: 'Waypoint', rte: 'Route', trk: 'Track' }[n.name]} ${++counts[n.name]}`;
    try {
      if (n.name === 'wpt') {
        const c = point(n);
        b.add({ type: 'Point', coordinates: c }, [...about(n, 'waypoint'), ['elevation_m', c[2] ?? null]], where);
      } else if (n.name === 'rte') {
        const pts = kids(n, 'rtept');
        b.add({ type: 'LineString', coordinates: pts.map(point) }, [...about(n, 'route'), ['points', pts.length]], where);
      } else {
        // Each segment stays its own line: joining them would draw a track where the GPS was off
        const segs = kids(n, 'trkseg').map((s) => kids(s, 'trkpt'));
        const usable = segs.filter((s) => s.length > 1);
        const short = segs.length - usable.length;
        if (short) issues.note(`${where}: ${plural(short, 'segment', 'segments')} with fewer than two points left out.`);
        if (!usable.length) throw new ImportError('it has no segment with two or more points');
        const all = usable.flat();
        const times = all.map((p) => childText(p, 'time')).filter(Boolean);
        b.add(
          usable.length === 1 ? { type: 'LineString', coordinates: usable[0].map(point) } : { type: 'MultiLineString', coordinates: usable.map((s) => s.map(point)) },
          [...about(n, 'track'), ['segments', usable.length], ['points', all.length], ...(times.length ? [['start', times[0]], ['end', times[times.length - 1]]] : [])],
          where,
        );
      }
    } catch (err) {
      issues.skip(where, reason(err));
    }
  }
  return { ...b.finish('wgs84'), issues };
}
