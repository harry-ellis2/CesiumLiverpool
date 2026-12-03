// Single static server for the viewer and the 3D tiles.
//   /            -> this project folder (index.html, resources/, ...)
//   /tiles/...   -> TILES_DIR (the Skyline 3D Tiles export)
// Serving both from one origin means only one port needs forwarding and the
// tileset URLs in index.html can be relative, so they work for remote users.
//
// Config (environment variables):
//   PORT       default 8000
//   TILES_DIR  default Z:\DataFromSkyline\Cesium

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = Number(process.env.PORT) || 8000;
const APP_DIR = __dirname;
const TILES_DIR = process.env.TILES_DIR || 'Z:\\DataFromSkyline\\Cesium';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.geojson': 'application/geo+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.b3dm': 'application/octet-stream',
  '.i3dm': 'application/octet-stream',
  '.pnts': 'application/octet-stream',
  '.cmpt': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.geojson', '.gltf', '.svg']);

function send(res, status, msg) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(msg);
}

// Map a URL path onto a file inside `root`, refusing anything that escapes it
// or touches hidden/internal folders (.git, .env, node_modules, ...).
function resolveSafe(root, urlPath) {
  const parts = urlPath.split('/').filter(Boolean);
  if (parts.some(p => p.startsWith('.') || p === 'node_modules')) return null;
  const full = path.resolve(root, ...parts);
  const rel = path.relative(root, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');

  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return send(res, 400, 'Bad request');
  }

  const isTile = urlPath === '/tiles' || urlPath.startsWith('/tiles/');
  const root = isTile ? TILES_DIR : APP_DIR;
  let filePath = resolveSafe(root, isTile ? urlPath.slice('/tiles'.length) : urlPath);
  if (!filePath) return send(res, 403, 'Forbidden');

  fs.stat(filePath, (err, stat) => {
    if (!err && stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      return fs.stat(filePath, (err2, stat2) => serveFile(err2, stat2));
    }
    serveFile(err, stat);
  });

  function serveFile(err, stat) {
    if (err || !stat.isFile()) return send(res, 404, 'Not found');
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      // Tiles never change between exports; let browsers cache them.
      'Cache-Control': isTile ? 'public, max-age=86400' : 'no-cache',
    };
    const gzip = COMPRESSIBLE.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (gzip) headers['Content-Encoding'] = 'gzip';
    else headers['Content-Length'] = stat.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.destroy());
    (gzip ? stream.pipe(zlib.createGzip()) : stream).pipe(res);
  }
});

server.listen(PORT, () => {
  console.log(`Cesium viewer:  http://localhost:${PORT}/`);
  console.log(`3D tiles from:  ${TILES_DIR}  (served at /tiles/)`);
  if (!fs.existsSync(TILES_DIR)) console.warn(`WARNING: TILES_DIR not found: ${TILES_DIR}`);
});
