// Single static server for the viewer and the 3D tiles.
//   /            -> this project folder (index.html, resources/, ...)
//   /tiles/...   -> TILES_DIR (the Skyline 3D Tiles export)
// Serving both from one origin means only one port needs forwarding and the
// tileset URLs in index.html can be relative, so they work for remote users.
//
// Config (environment variables, or a .env file next to this one; see .env.example):
//   PORT       default 8000
//   TILES_DIR  default Z:\DataFromSkyline\Cesium
//   Upstream APIs for /proxy/<name>/... (see PROXIES below)

try {
  require('dotenv').config({ path: require('path').join(__dirname, '.env'), quiet: true });
} catch {
  /* dotenv is optional */
}

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ---- API proxy ----
// The browser calls /proxy/<name>/<path>?<query>; the server forwards it to the
// upstream base URL and adds any credentials from the environment, so keys
// never reach the browser and upstreams without CORS still work.
// Only GET is forwarded, and only to the bases listed here.
const PROXIES = {
  // OpenSky Network live aircraft (anonymous access is rate limited: poll >= 30 s).
  opensky: { base: 'https://opensky-network.org/api/' },
  // Liverpool air-quality sensors (keyless, but no CORS headers).
  airquality: { base: 'https://jonnyhigham.com/ENVS666/' },
  // MetaLiverpool city-data API (FastAPI: /index/, /{name}/point/, /weather/liverpool, ...).
  meta: { base: process.env.META_LIVERPOOL_API_URL, token: process.env.META_LIVERPOOL_API_TOKEN },
  // MetaLiverpool live transport + traffic backend (/transport/vehicles, /segments, /events ...).
  transport: { base: process.env.LIVE_TRANSPORT_URL || process.env.META_LIVERPOOL_API_URL, token: process.env.META_LIVERPOOL_API_TOKEN },
  traffic: { base: process.env.LIVE_TRAFFIC_URL, token: process.env.LIVE_TRAFFIC_TOKEN },
  // MetaLiverpool marine/AIS backend (/vessels/, /ports/, ...).
  marine: { base: process.env.MARINE_API_URL, token: process.env.MARINE_API_TOKEN },
};

function proxyRequest(req, res, urlObj) {
  // The proxy adds server-side credentials, so only the viewer itself may use
  // it: refuse cross-site browser requests (no CORS header is sent either).
  if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, 'Forbidden');
  const m = urlObj.pathname.match(/^\/proxy\/([a-z0-9_-]+)(\/.*)?$/i);
  const entry = m && PROXIES[m[1]];
  if (!entry || !entry.base) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: `proxy "${m ? m[1] : ''}" is not configured` }));
  }
  let target;
  try {
    const base = entry.base.endsWith('/') ? entry.base : entry.base + '/';
    target = new URL((m[2] || '/').replace(/^\//, '') + urlObj.search, base);
    if (!target.href.startsWith(new URL(base).href)) throw new Error('escape');
  } catch {
    return send(res, 400, 'Bad proxy path');
  }
  const headers = { Accept: req.headers.accept || '*/*', 'User-Agent': 'CesiumLiverpool-proxy' };
  if (entry.token) headers.Authorization = `Bearer ${entry.token}`;
  const lib = target.protocol === 'https:' ? https : http;
  const upstream = lib.get(target, { headers, timeout: 20000 }, (up) => {
    const out = {
      'Content-Type': up.headers['content-type'] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      // Upstream content is data, never a page in our origin.
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    };
    if (up.headers['retry-after']) out['Retry-After'] = up.headers['retry-after'];
    if (up.headers['content-encoding']) out['Content-Encoding'] = up.headers['content-encoding'];
    res.writeHead(up.statusCode || 502, out);
    up.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', (err) => {
    if (!res.headersSent) send(res, 502, `Upstream error: ${err.message}`);
    else res.destroy();
  });
}

const PORT = Number(process.env.PORT) || 8000;
const APP_DIR = __dirname;
const TILES_DIR = process.env.TILES_DIR || 'Z:\\DataFromSkyline\\Cesium';
// CesiumJS is served from the installed npm package so the viewer works on a
// LAN without the Cesium CDN and always matches package.json's version.
const CESIUM_DIR = path.join(__dirname, 'node_modules', 'cesium', 'Build', 'Cesium');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.xml': 'application/xml',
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
  // Backslashes (from %5c) and drive colons would act as separators on Windows
  // and slip past the per-segment checks below, e.g. /js%5c..%5c.env.
  if (parts.some(p => p.includes('\\') || p.includes(':') || p.includes('\0'))) return null;
  if (parts.some(p => p.startsWith('.') || p === 'node_modules')) return null;
  const full = path.resolve(root, ...parts);
  const rel = path.relative(root, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  // Belt and braces: check the resolved path's segments too.
  if (rel.split(/[\\/]/).some(p => p.startsWith('.') || p === 'node_modules')) return null;
  return full;
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');

  let urlPath, urlObj;
  try {
    urlObj = new URL(req.url, 'http://x');
    urlPath = decodeURIComponent(urlObj.pathname);
  } catch {
    return send(res, 400, 'Bad request');
  }

  if (urlPath.startsWith('/proxy/')) return proxyRequest(req, res, urlObj);
  // Which optional proxies are configured, so the UI can hide what won't work.
  if (urlPath === '/config.json') {
    const proxies = Object.fromEntries(Object.entries(PROXIES).map(([k, v]) => [k, !!v.base]));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify({ proxies }));
  }

  const isTile = urlPath === '/tiles' || urlPath.startsWith('/tiles/');
  const isCesium = urlPath.startsWith('/cesium/');
  const root = isTile ? TILES_DIR : isCesium ? CESIUM_DIR : APP_DIR;
  const subPath = isTile ? urlPath.slice('/tiles'.length) : isCesium ? urlPath.slice('/cesium'.length) : urlPath;
  let filePath = resolveSafe(root, subPath);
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
      'X-Content-Type-Options': 'nosniff',
      // Tiles never change between exports; let browsers cache them.
      'Cache-Control': isTile || isCesium ? 'public, max-age=86400' : 'no-cache',
    };
    // Only the tiles are meant for other origins (e.g. another Cesium app);
    // the viewer's own files are same-origin.
    if (isTile) headers['Access-Control-Allow-Origin'] = '*';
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
