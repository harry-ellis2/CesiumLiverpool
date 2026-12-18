// A drone light show over the Mersey in front of the Pier Head.
//
// The drones take off from a barge in the river off the Three Graces, form a
// picture 200 m wide above the waterfront skyline, facing the Wirral (the
// audience, and the View camera, look east across the river at the Pier
// Head), and move through Liverpool pictures (shapes.js SEQUENCE): the word
// LIVERPOOL, the Three Graces, the Liver Bird, a Mersey ferry, the
// University of Liverpool's Victoria Building and its name, the Virtual
// Engineering Centre with a turning cube and its name, and a Liver Bird
// finale in colour; then round again. Each move is smooth (zero speed at
// both ends) and colours blend over the whole move, so nothing blinks. From
// the Liverpool side the picture is seen from behind, mirrored, as it would
// be for real.
//
// Cost while running: one PointPrimitiveCollection with one point per drone
// (300 to 800); positions change every frame while the drones move. During
// a still hold update() returns false and wakeIn() says when the next move
// starts, so the scene goes back to rendering on demand until then. Only
// the Liver Birds (flapping) and the VEC cube (turning) move while they
// hold, and not with reduced motion.

import { FORMATIONS, SHOW, ANIMATIONS, assign, sequenceFor } from './shapes.js';
import { ease } from './physics.js';

// Over the river 230 m off the Royal Liver Building (53.4058, -2.9959).
// facing: bearing from the picture to its audience (west, across the river).
export const DRONES_SITE = { lon: -2.9995, lat: 53.4052, water: 52, facing: 270 };

/**
 * "Fly to a good place to watch": 550 m out over the river, 48 m above the
 * water, looking east-north-east at the show with the Three Graces below it.
 */
export const DRONES_VIEW = {
  camera: { lon: -3.0075, lat: 53.404, height: DRONES_SITE.water + 48 },
  target: { lon: DRONES_SITE.lon, lat: DRONES_SITE.lat, height: DRONES_SITE.water + 115 },
};

const hsv = (h, s = 0.85, v = 1) => {
  const f = (k) => {
    const x = (k + h * 6) % 6;
    return v - v * s * Math.max(0, Math.min(x, 4 - x, 1));
  };
  return [f(5), f(3), f(1), 1];
};

// Colour of each part of each picture: an RGBA array or (u, z) -> RGBA, with
// u and z from 0 to 1 across and up the picture.
const BRICK = [0.96, 0.38, 0.25, 1];
export const PALETTE = {
  pad: [[0.75, 0.78, 0.9, 0.55]],
  word: [(u) => [1, 0.96 - 0.12 * u, 0.86 - 0.4 * u, 1]],
  graces: [[1, 0.95, 0.84, 1], [1, 0.84, 0.35, 1], [1, 0.74, 0.18, 1], [0.78, 0.9, 1, 1], [0.25, 0.55, 1, 1], [1, 0.82, 0.48, 0.85]],
  liverbird: [[1, 0.8, 0.28, 1], [1, 0.9, 0.52, 1], [0.95, 0.68, 0.22, 1], [0.4, 0.95, 0.5, 1], [0.95, 0.62, 0.18, 0.75]],
  ferry: [[0.95, 0.97, 1, 1], [1, 0.22, 0.15, 1], [0.4, 0.4, 0.46, 1], [1, 0.84, 0.45, 1], [0.25, 0.6, 1, 1]],
  victoria: [BRICK, [0.82, 0.26, 0.3, 1], [1, 0.95, 0.75, 1], [1, 0.8, 0.45, 1]],
  university: [BRICK, [1, 0.97, 0.92, 1]],
  vec: [[0.3, 0.9, 1, 1], [0.9, 0.97, 1, 1]],
  vectext: [[0.9, 0.97, 1, 1], [0.35, 0.85, 1, 1]],
  finale: [
    (u, z) => hsv(0.08 + 0.1 * z, 0.75), // body: gold to orange
    (u, z) => hsv(0.95 + 0.25 * z), // wings: red through gold
    (u, z) => hsv(0.85 + 0.2 * z),
    [0.4, 0.95, 0.5, 1],
    (u, z) => hsv(0.1, 0.8, 0.85),
    (u, z) => hsv((Math.atan2(z - 0.5, u - 0.5) / (2 * Math.PI) + 1) % 1), // ring: the rainbow round it
  ],
};

/** Seconds each picture holds: longer for words, so they can be read. */
export function holdFor(name, reduced) {
  if (name === 'pad') return 3;
  const base = name === 'university' || name === 'vectext' ? 9 : name === 'word' ? 8 : 7;
  return reduced ? base + 3 : base;
}

/** RGBA for each drone of a formation, 4 values per drone. */
export function coloursOf(name, f) {
  const n = f.on.length;
  const out = new Float32Array(4 * n);
  const parts = PALETTE[name];
  for (let i = 0; i < n; i++) {
    if (!f.on[i]) continue; // parked: lights off
    const u = f.pos[3 * i] / SHOW.width + 0.5, z = (f.pos[3 * i + 2] - SHOW.base) / SHOW.height;
    const c = parts[f.part?.[i] ?? 0] ?? parts[0];
    out.set(typeof c === 'function' ? c(u, z) : c, 4 * i);
  }
  return out;
}

export function createDrones(ctx, { count = 400 } = {}) {
  const { Cesium, scene } = ctx;
  const n = Math.max(20, Math.round(count));
  const b = (DRONES_SITE.facing * Math.PI) / 180;
  // picture axes in east/north: w towards the audience, u to their right
  const W = [Math.sin(b), Math.cos(b)];
  const U = [Math.sin(b - Math.PI / 2), Math.cos(b - Math.PI / 2)];
  const origin = Cesium.Cartesian3.fromDegrees(DRONES_SITE.lon, DRONES_SITE.lat, DRONES_SITE.water);
  const collection = new Cesium.PointPrimitiveCollection({ modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(origin) });
  collection.keepInFirstPerson = true; // part of the scene, not a map marker
  const scale = new Cesium.NearFarScalar(250, 1.5, 3000, 0.75);
  const points = [];
  for (let i = 0; i < n; i++) points.push(collection.add({ position: new Cesium.Cartesian3(), pixelSize: 3.4, color: Cesium.Color.WHITE, scaleByDistance: scale }));
  scene.primitives.add(collection);

  const shapes = new Map();
  const shape = (name) => {
    if (!shapes.has(name)) shapes.set(name, FORMATIONS[name](n));
    return shapes.get(name);
  };
  const coloursFor = (name) => coloursOf(name, shape(name));
  const SEQUENCE = sequenceFor(n); // pictures with more lettering than drones are left out

  // state: drone i is at cur, moving from `from` to target point perm[i] of the next shape
  let step = 0; // index in SEQUENCE
  let phase = 'hold';
  let t = 0;
  let idleLeft = 0; // show seconds left in a still hold (0 while moving)
  let takeoff = false;
  const cur = new Float32Array(shape('pad').pos);
  const curCol = coloursFor('pad');
  const moved = new Float32Array(3 * n); // an animated shape's points this frame, in formation order
  let from = null, fromCol = null, to = null, toCol = null, perm = null;

  const cart = new Cesium.Cartesian3();
  const color = new Cesium.Color();

  function startMove() {
    const next = step + 1 < SEQUENCE.length ? step + 1 : 1; // loop back to the first picture, not the pad
    takeoff = SEQUENCE[step] === 'pad';
    from = cur.slice();
    fromCol = curCol.slice();
    to = shape(SEQUENCE[next]).pos;
    toCol = coloursFor(SEQUENCE[next]);
    perm = assign(from, to);
    step = next;
    phase = 'move';
    t = 0;
  }

  function draw() {
    for (let i = 0; i < n; i++) {
      const u = cur[3 * i], w = cur[3 * i + 1], z = cur[3 * i + 2];
      const p = points[i];
      cart.x = u * U[0] + w * W[0];
      cart.y = u * U[1] + w * W[1];
      cart.z = z;
      p.position = cart;
      color.red = curCol[4 * i];
      color.green = curCol[4 * i + 1];
      color.blue = curCol[4 * i + 2];
      color.alpha = curCol[4 * i + 3];
      p.color = color;
      p.show = color.alpha > 0.02;
    }
  }
  draw();

  const top = SHOW.base + SHOW.height + 15; // parked drones wait just above the picture
  return {
    id: 'drones',
    // from the barge on the water up to the parked row, with the picture's width
    sphere: new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(DRONES_SITE.lon, DRONES_SITE.lat, DRONES_SITE.water + top / 2), Math.hypot(top / 2, SHOW.width / 2) + 10),
    range: 12000,
    update(dt, { reduced }) {
      t += dt;
      idleLeft = 0;
      const name = SEQUENCE[step];
      if (phase === 'hold') {
        const hold = holdFor(name, reduced);
        const animate = ANIMATIONS[name];
        if (animate && !reduced) {
          // a shape that keeps moving while it holds: wings flap, the cube turns
          animate(shape(name), t, moved);
          for (let i = 0; i < n; i++) {
            const j = perm ? perm[i] : i;
            cur[3 * i] = moved[3 * j];
            cur[3 * i + 1] = moved[3 * j + 1];
            cur[3 * i + 2] = moved[3 * j + 2];
          }
          draw();
          if (t >= hold) startMove();
          return true;
        }
        if (t >= hold) {
          startMove();
          return true; // the move starts next frame
        }
        // Holding still: nothing changes, so no frames are needed. wakeIn() tells
        // skyshow.js when to look again; time while idle comes in as real time.
        idleLeft = hold - t;
        return false;
      }
      const dur = (takeoff ? 7 : 5) * (reduced ? 1.6 : 1); // take-off is slower
      const k = ease(t / dur);
      for (let i = 0; i < n; i++) {
        const j = perm[i];
        for (let a = 0; a < 3; a++) cur[3 * i + a] = from[3 * i + a] + (to[3 * j + a] - from[3 * i + a]) * k;
        for (let a = 0; a < 4; a++) curCol[4 * i + a] = fromCol[4 * i + a] + (toCol[4 * j + a] - fromCol[4 * i + a]) * k;
      }
      draw();
      if (t >= dur) {
        phase = 'hold';
        t = 0;
      }
      return true;
    },
    /** Seconds until the next visible change while holding still, else 0. */
    wakeIn: () => idleLeft,
    status: () => ({ drones: n, shape: SEQUENCE[step], phase }),
    /** For tests: put the drones in a shape straight away. */
    jump(name) {
      step = Math.max(0, SEQUENCE.indexOf(name));
      cur.set(shape(SEQUENCE[step]).pos);
      curCol.set(coloursFor(SEQUENCE[step]));
      perm = null;
      phase = 'hold';
      t = 0;
      draw();
      ctx.render.request(); // the show may be idle in a hold
    },
    destroy() {
      scene.primitives.remove(collection);
    },
  };
}
