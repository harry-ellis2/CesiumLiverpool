// Headless smoke test for the viewer, using the Chrome DevTools Protocol
// (no npm dependencies: Node's built-in WebSocket + a locally installed Chrome/Edge).
//
//   node tools/smoke.mjs [options]
//
// Options:
//   --query "?preset=high&set=water.enabled:true"   appended to the URL
//   --wait 15            seconds to wait after the app reports ready
//   --shot out.png       screenshot path (default: tools/.smoke.png)
//   --eval "js expr"     evaluated in the page after waiting; result printed as JSON
//   --wheel "x,y,dy,n"   n real mouse-wheel events at (x, y), in order with the --eval steps
//                        (may be repeated; may return a Promise)
//   --snap out.png       take a screenshot at this point of the --eval / --wheel sequence (may be repeated)
//   --fly "lon,lat,height,headingDeg,pitchDeg"  set the camera before waiting
//   --tiles              load the North + South Liverpool 3D tilesets
//   --size 1400x900
//   --ready 60           seconds to wait for the app to report ready (raise it on slow networks)
//
// It starts server.js on a free port if nothing is listening on $PORT (default 8000),
// prints every console message / exception, and exits 1 if there were any errors.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = { query: '', wait: 12, shot: path.join(ROOT, 'tools', '.smoke.png'), evals: [], fly: null, tiles: false, size: '1400x900', ready: 60 };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--query') opt.query = args[++i];
  else if (a === '--wait') opt.wait = Number(args[++i]);
  else if (a === '--ready') opt.ready = Number(args[++i]);
  else if (a === '--shot') opt.shot = args[++i];
  else if (a === '--eval') opt.evals.push(args[++i]);
  else if (a === '--wheel') opt.evals.push({ wheel: args[++i] }); // "x,y,deltaY,count": real mouse-wheel input, in order with --eval
  else if (a === '--snap') opt.evals.push({ snap: args[++i] }); // screenshot in order with --eval
  else if (a === '--fly') opt.fly = args[++i];
  else if (a === '--tiles') opt.tiles = true;
  else if (a === '--size') opt.size = args[++i];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function up(url) {
  try {
    const r = await fetch(url);
    return r.ok || r.status === 404;
  } catch {
    return false;
  }
}

const CHROMES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

async function main() {
  let port = Number(process.env.PORT) || 8000;
  let server = null;
  if (!(await up(`http://localhost:${port}/`))) {
    port = 8200 + Math.floor(Math.random() * 500);
    server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
    for (let i = 0; i < 50 && !(await up(`http://localhost:${port}/`)); i++) await sleep(100);
  }

  const chromePath = CHROMES.find((p) => existsSync(p));
  if (!chromePath) throw new Error('Chrome/Edge not found');
  const profile = mkdtempSync(path.join(tmpdir(), 'cesium-smoke-'));
  const debugPort = 9300 + Math.floor(Math.random() * 500);
  const [w, h] = opt.size.split('x').map(Number);
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      `--window-size=${w},${h}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let errors = 0;
  const cleanup = () => {
    try {
      chrome.kill();
    } catch {}
    try {
      server?.kill();
    } catch {}
    setTimeout(() => {
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {}
    }, 500);
  };

  try {
    let targets;
    for (let i = 0; i < 50; i++) {
      try {
        targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        if (targets.some((t) => t.type === 'page')) break;
      } catch {}
      await sleep(200);
    }
    const page = targets.find((t) => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = rej;
    });
    let nextId = 1;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        const { type, args: a } = msg.params;
        const text = a.map((x) => (x.value !== undefined ? (typeof x.value === 'string' ? x.value : JSON.stringify(x.value)) : x.description || x.type)).join(' ');
        if (type === 'error') errors++;
        console.log(`[console.${type}] ${text}`);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        errors++;
        const d = msg.params.exceptionDetails;
        console.log(`[exception] ${d.exception?.description || d.text} (${d.url || ''}:${d.lineNumber})`);
      } else if (msg.method === 'Log.entryAdded') {
        const e = msg.params.entry;
        if (e.level === 'error' && !/favicon/.test(e.url || '')) {
          console.log(`[log.${e.level}] ${e.text} ${e.url || ''}`);
        }
      }
    };
    const send = (method, params = {}) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };

    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');
    const url = `http://localhost:${port}/${opt.query}`;
    console.log(`[smoke] ${url}`);
    await send('Page.navigate', { url });

    // wait for app ready (max opt.ready seconds)
    let ready = false;
    for (let i = 0; i < opt.ready * 5; i++) {
      await sleep(200);
      try {
        ready = await evaluate(`!!(window.app && window.app.ready)`);
      } catch {}
      if (ready) break;
    }
    console.log(ready ? '[smoke] app ready' : `[smoke] app NOT ready after ${opt.ready} s`);
    if (!ready) errors++;

    // Settings only exist once their feature has initialised, so don't touch them before ready.
    if (opt.tiles && ready) await evaluate(`app.settings.set('tiles.ne', true); app.settings.set('tiles.se', true); true`);
    if (opt.fly) {
      const [lon, lat, height, heading = 0, pitch = -30] = opt.fly.split(',').map(Number);
      await evaluate(
        `app.viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(${lon}, ${lat}, ${height}), orientation: { heading: Cesium.Math.toRadians(${heading}), pitch: Cesium.Math.toRadians(${pitch}), roll: 0 } }); app.render.request(); true`,
      );
    }
    // Keep requesting renders while we wait (headless rAF can be lazy).
    const end = Date.now() + opt.wait * 1000;
    while (Date.now() < end) {
      await sleep(500);
      try {
        await evaluate(`app.render.request(); true`);
      } catch {}
    }

    for (const ex of opt.evals) {
      if (typeof ex === 'object' && ex.snap) {
        const snap = await send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(ex.snap, Buffer.from(snap.data, 'base64'));
        console.log(`[snap] ${ex.snap}`);
        continue;
      }
      if (typeof ex === 'object') {
        const [x, y, dy, n = 1] = ex.wheel.split(',').map(Number);
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        for (let k = 0; k < n; k++) {
          await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy });
          await sleep(16);
        }
        await sleep(300);
        console.log(`[wheel] ${n} x ${dy} at ${x},${y}`);
        continue;
      }
      try {
        const v = await evaluate(ex);
        console.log(`[eval] ${ex}\n  => ${JSON.stringify(v)}`);
      } catch (err) {
        errors++;
        console.log(`[eval] ${ex}\n  !! ${err.message}`);
      }
    }

    const shot = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(opt.shot, Buffer.from(shot.data, 'base64'));
    console.log(`[smoke] screenshot: ${opt.shot}`);
    console.log(`[smoke] errors: ${errors}`);
    ws.close();
  } finally {
    cleanup();
  }
  process.exit(errors ? 1 : 0);
}

main().catch((err) => {
  console.error('[smoke] failed', err);
  process.exit(2);
});
