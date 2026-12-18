// "Fly along route": a camera that follows the route from behind and above.
// makeFlight() works the whole flight out beforehand (pure, tested in Node);
// createFlyer() plays it. Only while it is playing does the scene redraw every
// frame, and any click, scroll or key hands the camera back.

import { distance, metresPerLat, metresPerLon } from './graph.js';

const STEP = 20; // m between the flight's key points
const BACK = 190; // m behind the point it looks at
const ABOVE = 45; // m clear of the highest roof nearby
const LEAST = 95; // m above the street at any rate

/** Weighted moving average; `r` samples each side. */
function smooth(a, r) {
  return a.map((_, i) => {
    let s = 0, w = 0;
    for (let k = -r; k <= r; k++) {
      const j = Math.max(0, Math.min(a.length - 1, i + k));
      const g = Math.exp(-((k / r) ** 2) * 2);
      s += a[j] * g;
      w += g;
    }
    return s / w;
  });
}

/**
 * path: [{ lon, lat, d, z }] from densify(); surfaceAt(lon, lat) -> ellipsoid height of the roofs, or NaN
 * side: metres the camera keeps to the left, so the route clears a panel covering that side of the screen
 * @returns {{ length, pose(d) -> { lon, lat, height, heading, pitch, mark: { lon, lat, z } } }} radians
 */
export function makeFlight(path, surfaceAt = () => NaN, side = 0) {
  const length = path[path.length - 1].d;
  const n = Math.max(2, Math.ceil(length / STEP) + 1);
  const gap = length / (n - 1) || 1;
  const along = (d) => {
    let lo = 0, hi = path.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (path[m].d <= d) lo = m;
      else hi = m;
    }
    const a = path[lo], b = path[hi], t = b.d > a.d ? Math.max(0, Math.min(1, (d - a.d) / (b.d - a.d))) : 0;
    return { lon: a.lon + (b.lon - a.lon) * t, lat: a.lat + (b.lat - a.lat) * t, z: a.z + (b.z - a.z) * t };
  };
  const keys = Array.from({ length: n }, (_, i) => along(i * gap));
  const kx = metresPerLon(keys[0].lat), ky = metresPerLat(keys[0].lat);
  // The camera looks at a rounded-off version of the route, not at every kink.
  const lon = smooth(keys.map((k) => k.lon), 4), lat = smooth(keys.map((k) => k.lat), 4), z = smooth(keys.map((k) => k.z), 4);
  let last = [0, 1];
  const dir = keys.map((_, i) => {
    const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 5);
    const dx = (lon[b] - lon[a]) * kx, dy = (lat[b] - lat[a]) * ky, l = Math.hypot(dx, dy);
    return (last = l > 2 ? [dx / l, dy / l] : last);
  });
  const sx = smooth(dir.map((v) => v[0]), 9), sy = smooth(dir.map((v) => v[1]), 9);
  const cam = keys.map((_, i) => {
    const l = Math.hypot(sx[i], sy[i]) || 1;
    const ux = sx[i] / l, uy = sy[i] / l; // the way ahead; (-uy, ux) is to its left
    return { lon: lon[i] - (ux * BACK + uy * side) / kx, lat: lat[i] - (uy * BACK - ux * side) / ky, heading: Math.atan2(ux, uy) };
  });
  // High enough for the roofs under the camera and between it and the street.
  const roofs = cam.map((c, i) => {
    let top = -Infinity;
    for (const t of [-0.3, 0, 0.3, 0.6]) {
      const h = surfaceAt(c.lon + (lon[i] - c.lon) * t, c.lat + (lat[i] - c.lat) * t);
      if (Number.isFinite(h)) top = Math.max(top, h);
    }
    return Math.max(z[i] + LEAST, top + ABOVE);
  });
  const high = smooth(roofs.map((_, i) => Math.max(...roofs.slice(Math.max(0, i - 5), i + 6))), 8);

  return {
    length,
    pose(d) {
      const f = Math.max(0, Math.min(n - 1, d / gap)), i = Math.min(n - 2, Math.floor(f)), t = f - i;
      const mix = (a) => a[i] + (a[i + 1] - a[i]) * t;
      const turn = ((cam[i + 1].heading - cam[i].heading + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
      const c = { lon: cam[i].lon + (cam[i + 1].lon - cam[i].lon) * t, lat: cam[i].lat + (cam[i + 1].lat - cam[i].lat) * t };
      const height = mix(high);
      const far = Math.sqrt(Math.max(0, distance(c.lon, c.lat, mix(lon), mix(lat)) ** 2 - side ** 2)) + 40;
      return { ...c, height, heading: cam[i].heading + turn * t, pitch: -Math.atan2(height - mix(z), far), mark: along(d) };
    },
  };
}

/**
 * onTick(d, mark) every frame, onEnd(finished) once.
 * speed() in metres per second is read every frame, so a slider works mid-flight.
 */
export function createFlyer(ctx, { speed, onTick, onEnd }) {
  const { Cesium, viewer, scene, render } = ctx;
  let flight = null, d = 0, last = 0, unhook = null;
  const stopEvents = ['pointerdown', 'wheel', 'touchstart'];

  function frame() {
    const now = performance.now();
    d = Math.min(flight.length, d + speed() * Math.min(0.25, (now - last) / 1000));
    last = now;
    const p = flight.pose(d);
    viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(p.lon, p.lat, p.height), orientation: { heading: p.heading, pitch: p.pitch, roll: 0 } });
    onTick?.(d, p.mark);
    if (d >= flight.length) stop(true);
  }
  function onKey(e) {
    if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) stop();
  }
  const onUser = () => stop();

  /** covered: share of the screen's height (px / px) that panels take up on its left side. */
  function start(path, { from = 0, covered = 0 } = {}) {
    stop();
    const t = ctx.terrain.ready;
    const side = covered * Math.tan(viewer.camera.frustum.fovy / 2) * Math.hypot(BACK, LEAST);
    flight = makeFlight(path, t ? (lon, lat) => t.surface(lon, lat) : undefined, side);
    d = from;
    const p = flight.pose(d);
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(p.lon, p.lat, p.height),
      orientation: { heading: p.heading, pitch: p.pitch, roll: 0 },
      duration: 1.8,
      complete: () => {
        if (!flight) return;
        last = performance.now();
        unhook = scene.preUpdate.addEventListener(frame);
        render.setAnimating('routing', true);
      },
      cancel: () => stop(),
    });
    for (const e of stopEvents) scene.canvas.addEventListener(e, onUser, { passive: true });
    window.addEventListener('keydown', onKey, true);
  }

  function stop(finished = false) {
    if (!flight) return;
    flight = null;
    unhook?.();
    unhook = null;
    for (const e of stopEvents) scene.canvas.removeEventListener(e, onUser);
    window.removeEventListener('keydown', onKey, true);
    viewer.camera.cancelFlight();
    render.setAnimating('routing', false);
    onEnd?.(finished);
  }

  return {
    start,
    stop,
    get flying() {
      return !!flight;
    },
  };
}
