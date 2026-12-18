// Runs the analyses off the main thread. Messages in:
//   { init: terrain.buffers() }   once, first
//   { id, type, params }          start a job
//   { cancel: id }
// and out: { id, progress } | { id, result, ms } | { id, cancelled } | { id, error }.
//
// Jobs run in slices of about 40 ms with a pause between them, which is when a
// cancel gets noticed. Nothing runs, and no timer ticks, while there is no job.

import { createTerrain } from '../../core/terrain.js';
import { sequential } from '../../core/charts.js';
import { bakeGrid, viewshed, sunHours, horizonAt, lineOfSight, ownCells, gridNorth, highestNear, CLASS } from './core.js';
import { daySlices, sunPosition, sunTimes } from './sun.js';
import { paint, pack } from './raster.js';

let terrain = null;
let baked = null; // { trees, grid }: about 70 MB, so only one is kept; freed with the worker
const cancelled = new Set();

function gridFor(trees) {
  if (baked?.trees !== trees) {
    baked = null;
    baked = { trees, grid: bakeGrid(terrain, { trees }) };
  }
  return baked.grid;
}

/** The target's own cells. `base` is the height of the thing itself, before any extra height was added. */
const partsOf = (grid, p) => ownCells(grid, { ...p, z: p.base });

const JOBS = {
  *lineOfSight({ trees, eye, target }) {
    const grid = gridFor(trees);
    return lineOfSight(grid, eye, target, partsOf(grid, target));
  },

  *viewshed({ trees, point, radius, cellHeight, color, isTarget }) {
    const grid = gridFor(trees);
    const r = yield* viewshed(grid, point, { radius, cellHeight, own: isTarget ? partsOf(grid, point) : null });
    const on = pack(color);
    r.image = paint(terrain.frame, r, r.seen, (v) => (v === 2 ? on : 0), { ring: { x: point.x, y: point.y, radius } });
    return r;
  },

  *sunHours({ trees, area, date, minutes, lon, lat }) {
    const grid = gridFor(trees);
    const turn = gridNorth(terrain.frame, lon, lat);
    const day = daySlices(date, lon, lat, minutes);
    for (const s of day.suns) s.azimuth += turn;
    const r = yield* sunHours(grid, area, day);
    r.dayLength = day.hours * day.suns.length;
    r.step = day.hours * 60;
    const lut = Array.from({ length: 101 }, (_, i) => pack(sequential(i / 100)));
    r.image = paint(terrain.frame, r, r.hours, (v) => (v >= 0 ? lut[Math.min(100, Math.round((v / r.dayLength) * 100))] : 0));
    return r;
  },

  *sunPath({ trees, point, date, lon, lat }) {
    const grid = gridFor(trees);
    const turn = gridNorth(terrain.frame, lon, lat);
    const { sunrise, sunset } = sunTimes(date, lon, lat);
    const n = Math.round((sunset - sunrise) / 60000); // every minute
    const path = [];
    for (let i = 0; i <= n; i++) {
      const t = sunrise + ((sunset - sunrise) * i) / n;
      const s = sunPosition(t, lon, lat);
      const hz = horizonAt(grid, point.x, point.y, point.z, s.azimuth + turn);
      path.push({ t, azimuth: s.azimuth, elevation: s.elevation, skyline: hz.angle, distance: hz.distance, lit: s.elevation > Math.max(0, hz.angle) });
      if (i % 50 === 0) yield i / n;
    }
    return { path };
  },

  *skyline({ trees, point, lon, lat, landmarks, step = 0.25 }) {
    const grid = gridFor(trees);
    const turn = gridNorth(terrain.frame, lon, lat);
    const line = [];
    for (let az = 0; az < 360; az += step) {
      const { angle, distance, cell } = horizonAt(grid, point.x, point.y, point.z, az + turn);
      line.push({ az, angle, distance, cls: cell < 0 ? CLASS.NONE : grid.cls[cell] });
      if (line.length % 60 === 0) yield az / 360;
    }
    const marks = [];
    for (const l of landmarks) {
      const top = highestNear(terrain, l.x, l.y, l.radius);
      if (!top || top.above < 30) continue; // only the tall ones stand out
      const dx = top.x - point.x, dy = top.y - point.y, distance = Math.hypot(dx, dy);
      if (distance < 60) continue; // standing on it, or right under it
      marks.push({
        name: l.name,
        bearing: ((Math.atan2(dx, dy) * 180) / Math.PI - turn + 360) % 360,
        distance,
        above: top.above,
        angle: (Math.atan((top.z - point.z) / distance) * 180) / Math.PI,
        visible: lineOfSight(grid, point, top, ownCells(grid, top)).clear,
        x: top.x,
        y: top.y,
        z: top.z,
      });
    }
    return { line, marks };
  },
};

/** The array buffers in a result, so they are handed over instead of copied. */
const buffers = (r) => [r, r.image].flatMap((o) => Object.values(o || {})).filter(ArrayBuffer.isView).map((a) => a.buffer);

const pause = () => new Promise((ok) => setTimeout(ok));

async function run({ id, type, params }) {
  const t0 = performance.now();
  try {
    await pause(); // lets a cancel sent right after (a slider being dragged) win before any work
    const job = JOBS[type](params);
    let slice = performance.now(), told = 0;
    for (;;) {
      if (cancelled.has(id)) return void postMessage({ id, cancelled: true });
      const r = job.next();
      if (r.done) return void postMessage({ id, result: r.value, ms: performance.now() - t0 }, buffers(r.value));
      const now = performance.now();
      if (now - slice < 40) continue;
      if (now - told > 100) {
        postMessage({ id, progress: r.value });
        told = now;
      }
      await pause();
      slice = performance.now();
    }
  } catch (err) {
    postMessage({ id, error: err.message });
  } finally {
    cancelled.delete(id);
  }
}

self.onmessage = ({ data }) => {
  if (data.init) terrain = createTerrain(data.init);
  else if (data.cancel) cancelled.add(data.cancel);
  else run(data);
};
