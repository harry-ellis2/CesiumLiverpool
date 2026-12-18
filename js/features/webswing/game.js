// Web-slinging mode: a first-person swing through the Liverpool photogrammetry.
//
// Design notes (what makes swinging feel good, and how it's done here):
//   - You choose the anchor: the web sticks exactly where the reticle is
//     (depth-buffer pick at the screen centre), if it's within range. No aim
//     assist. The reticle says whether you're in range before you fire.
//   - Real pendulum physics with momentum kept (position-based rope constraint,
//     integrated at 120 Hz), plus a little rope stretch so catching the web
//     feels springy instead of a hard stop (Fristrom, "Swinging physics for
//     player movement", Spider-Man 2 / Energy Hook).
//   - The web shortens on contact (a "yank" into the swing), and is kept short
//     enough that the bottom of the arc clears the street (Insomniac's ground
//     avoidance), so swings flow instead of dragging you along the road.
//   - A small swing assist along the arc keeps momentum alive; WASD pumps and
//     steers, strongest at the bottom of the arc.
//   - Letting go flings you: an upward pop plus a speed bonus, bigger for a
//     "perfect" release on the upswing, so swings chain into each other.
//   - Speed is sold by the camera and screen: field of view widens with speed
//     and kicks on every shot (Insomniac's dolly "heartbeat"), the camera banks
//     into the swing's pull, speed lines, wind, and shake on big impacts.
//   - Two hands: left and right mouse buttons each fire their own web, so you
//     can alternate hands or hang from two webs at once.
//
// Collision uses Cesium ray picks against the 3D tiles (scene.pickFromRay),
// with every other primitive hidden during the casts, except those marked
// `solidInFirstPerson` (shown building models), which are solid too. Web
// anchors come from the rendered depth (scene.pickPosition), so they land on
// whatever is drawn, models included.
//
// Coordinates: physics runs directly in Earth-fixed (ECEF) metres, as plain
// [x, y, z] arrays; "up" is the ellipsoid normal under the player.

import * as THREE from 'three';
import { createWebFx } from './webfx.js';
import { createViewModel } from './viewmodel.js';
import { createHud } from './hud.js';
import { BOUNDS } from '../../core/geo.js';
import { PHYSICS_KEYS, physicsFromSettings } from './tuning.js';

// ---- tuning ----
// The original ("Arcade") values. The physics values that the in-game menu
// controls are overwritten from the settings by physicsFromSettings() (tuning.js).
const T = {
  gravity: 24, // m/s² (about 2.5 g: city-scale arcs that still feel snappy)
  diveGravity: 42,
  terminal: 80,
  diveTerminal: 105,
  chest: 1.1, // body centre above the feet
  eye: 0.55, // eye above the body centre
  radius: 0.45, // collision radius
  stepUp: 1.05,
  runSpeed: 10,
  sprintSpeed: 19,
  groundAccel: 12,
  jump: 9.5,
  superJump: 28,
  chargeTime: 0.85,
  airAccel: 11,
  airMax: 14,
  airDrag: 0.05,
  swingDrag: 0.012,
  pump: 15,
  pumpBottom: 1.3,
  maxPump: 50,
  swingAssist: 6,
  reelOn: true, // hold Space on a web to reel in
  reelSpeed: 20, // m/s at full pull (it ramps up over reelRamp seconds)
  reelRamp: 0.5,
  slack: 16,
  minLen: 3,
  yank: 0.88, // web shortens to this fraction of its length when it catches
  yankRate: 20, // m/s it shortens at
  stiffness: 0.32, // rope correction per 1/120 s step (< 1 = a little stretch)
  clearance: 3.5, // the bottom of a swing stays this high above the street
  range: 220,
  minAnchorDist: 2.5,
  shotSpeed: 340, // m/s a web flies
  releasePop: 5,
  releaseBoost: 1, // scales the speed gained on letting go (0 = none)
  releasePopScale: 1, // scales the upward pop on letting go
  zipSpeed: 55,
  zipLaunchUp: 14,
  maxSpeed: 95,
};

// Spawn perch: the roof of the Royal Liver Building, looking up Water Street into the business district.
const SPAWN = { lon: -2.99594, lat: 53.40583, heading: 98 };

// ---- tiny vector helpers on [x, y, z] ----
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scl = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const madd = (a, b, k) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const norm = (a) => {
  const l = len(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const smooth = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const damp = (a, b, lambda, dt) => a + (b - a) * (1 - Math.exp(-lambda * dt));

const GAME_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ShiftLeft', 'ShiftRight', 'KeyE', 'KeyQ', 'KeyC', 'KeyR', 'KeyH']);

export async function createGame(ctx, { audio, onExit, noLock = false, spawn = 'auto' }) {
  const { Cesium, viewer, scene, settings, render, ui, events } = ctx;
  const camera = scene.camera;
  const canvas = scene.canvas;
  const controller = scene.screenSpaceCameraController;
  const C3 = (a) => new Cesium.Cartesian3(a[0], a[1], a[2]);
  const A3 = (c) => [c.x, c.y, c.z];
  const upAt = (p) => A3(Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(C3(p), new Cesium.Cartesian3()));

  // ================================================================
  // Take over the viewer (everything here is undone in teardown()).
  // ================================================================
  const saved = {
    enableInputs: controller.enableInputs,
    collision: controller.enableCollisionDetection,
    near: camera.frustum.near,
    fov: camera.frustum.fov,
    navMode: settings.get('nav.cameraMode'),
  };
  if (saved.navMode && saved.navMode !== 'free') settings.set('nav.cameraMode', 'free');
  controller.enableInputs = false;
  controller.enableCollisionDetection = false;
  camera.cancelFlight?.();
  ui.hideInfo?.();
  ctx.tool.claim('webswing', () => exit());
  // Markers, labels and map pins would float in front of your face, so they're
  // hidden while swinging. Features re-show their layers when they update, so
  // this runs every frame just before Cesium draws. Ambient life (gulls,
  // traffic sprites, lamp glows) opts out with collection.keepInFirstPerson.
  const markerWanted = new Set(); // layers we hid that were showing, to restore on exit
  function isMarkerLayer(p) {
    if (p.keepInFirstPerson) return false;
    return p instanceof Cesium.BillboardCollection || p instanceof Cesium.LabelCollection || p instanceof Cesium.PointPrimitiveCollection;
  }
  function hideMarkers(coll) {
    for (let i = 0; i < coll.length; i++) {
      const p = coll.get(i);
      if (p === fx?.root || p instanceof Cesium.Cesium3DTileset) continue;
      if (isMarkerLayer(p)) {
        if (p.show) {
          markerWanted.add(p);
          p.show = false;
        }
      } else if (p instanceof Cesium.PrimitiveCollection && p.show) hideMarkers(p);
    }
  }
  function hideAllMarkers() {
    hideMarkers(scene.primitives);
    for (let i = 0; i < viewer.dataSources.length; i++) {
      const ds = viewer.dataSources.get(i);
      if (ds.show) {
        markerWanted.add(ds);
        ds.show = false;
      }
    }
    if (viewer.entities.show) {
      markerWanted.add(viewer.entities);
      viewer.entities.show = false;
    }
  }
  let fx = null;
  hideAllMarkers();
  const offPreRender = scene.preRender.addEventListener(hideAllMarkers);
  // Keep loading tiles while moving fast, whatever the quality preset says.
  const tilesetLoading = () => {
    for (const ts of ctx.tilesets) ts.cullRequestsWhileMoving = false;
  };
  tilesetLoading();
  const offTileset = events.on('tileset:added', tilesetLoading);
  const offVolume = settings.onChange('webswing.volume', (v) => audio.setVolume(v));
  const applyPhysics = () => Object.assign(T, physicsFromSettings(settings));
  applyPhysics();
  const offPhysics = [...PHYSICS_KEYS, 'webswing.reel', 'webswing.reelSpeed'].map((k) => settings.onChange(k, applyPhysics));
  render.setAnimating('webswing', true);

  fx = createWebFx(ctx);
  const vm = createViewModel(viewer.container);
  vm.setVisible(false);
  let exiting = false;
  const hud = createHud({ settings, onResume: () => resume(), onExit: () => exit() });

  // ================================================================
  // State
  // ================================================================
  const P = {
    pos: [0, 0, 0],
    vel: [0, 0, 0],
    heading: 0,
    pitch: 0,
    onGround: false,
    leaveT: 0, // seconds during which ground snapping is off (just jumped)
    charge: -1, // super-jump charge time, -1 = not charging
    dive: false,
    groundPoint: null, // street point below (long probe), for altitude and ground avoidance
    groundAge: 99,
    noGroundT: 0,
    lastSafe: null,
    safeT: 0,
    chain: 0,
    prevVel: [0, 0, 0],
  };
  const mkWeb = (i) => ({ i, state: 'off', target: null, normal: null, t: 0, dur: 0, held: false, len: 0, lenTarget: 0, attachT: 0, zip: false, splat: null, twang: 0, fired: false, released: false });
  const webs = [mkWeb(0), mkWeb(1)];
  const dangles = [];
  let dangleSlot = 0;
  const cam = { roll: 0, fovKick: 0, trauma: 0, eyeLag: 0, bob: 0, runPhase: 0, latAcc: 0, time: 0 };
  const look = { dx: 0, dy: 0 };
  const keys = new Set();
  const aim = { pos: null, dist: 0, valid: false, dir: [0, 0, 0] };
  let phase = 'swoop'; // 'swoop' | 'play' | 'exit'
  let paused = false;
  let hover = false; // waiting for the city to load under the player
  let hoverT = 0;
  let focus = 0;
  let frameNo = 0;
  let lastT = performance.now();
  let rayCount = 0;
  let rayMs = 0;
  // Mouse/zip input is queued and handled inside the frame step, where the
  // camera still matches the depth buffer the reticle is read from.
  const pending = [];

  // ================================================================
  // Ray casts against the 3D city only
  // ================================================================
  // The 3D tiles, plus any primitive another feature marks as part of the
  // solid city with `solidInFirstPerson = true` (a shown building model: the
  // tiles under it are cut away by a tile-shader discard, which the rays miss
  // too). Their Models are made double-sided for the casts, like the tiles.
  function eachModel(p, fn) {
    if (p instanceof Cesium.Model) fn(p);
    else if (p instanceof Cesium.PrimitiveCollection) for (let i = 0; i < p.length; i++) eachModel(p.get(i), fn);
  }
  function withRays(fn) {
    const hidden = [];
    const culled = [];
    const prims = scene.primitives;
    for (let i = 0; i < prims.length; i++) {
      const p = prims.get(i);
      if (!p.show || p instanceof Cesium.Cesium3DTileset) continue;
      if (p.solidInFirstPerson === true) {
        eachModel(p, (m) => {
          if (m.show && m.backFaceCulling) {
            m.backFaceCulling = false;
            culled.push(m);
          }
        });
        continue;
      }
      p.show = false;
      hidden.push(p);
    }
    if (scene.groundPrimitives.show) {
      scene.groundPrimitives.show = false;
      hidden.push(scene.groundPrimitives);
    }
    // Photogrammetry is single-sided: make walls solid from both sides for the
    // rays, so the player can never slip inside a building and get stuck there.
    for (const ts of ctx.tilesets) ts.backFaceCulling = false;
    const t0 = performance.now();
    try {
      return fn();
    } finally {
      rayMs += performance.now() - t0;
      for (const ts of ctx.tilesets) ts.backFaceCulling = true;
      for (const m of culled) if (!m.isDestroyed()) m.backFaceCulling = true;
      for (const p of hidden) p.show = true;
    }
  }
  /** First hit of the 3D tiles from origin along unit dir within maxDist, or null. Call inside withRays(). */
  function ray(origin, dir, maxDist) {
    const back = 0.3; // start a little behind so surfaces right at the origin are found
    const o = madd(origin, dir, -back);
    rayCount++;
    let r;
    try {
      r = scene.pickFromRay(new Cesium.Ray(C3(o), C3(dir)), undefined, 0.15);
    } catch (err) {
      console.warn('[webswing] ray failed', err);
      return null;
    }
    if (!r || !r.position) return null;
    const p = A3(r.position);
    const d = dist(p, o) - back;
    if (d > maxDist || d < -back) return null;
    return { pos: p, dist: Math.max(0, d), object: r.object };
  }

  // ================================================================
  // Frames
  // ================================================================
  function basis(up, heading) {
    let east = norm(cross([0, 0, 1], up));
    if (len(east) < 0.5) east = [1, 0, 0];
    const north = cross(up, east);
    const ch = Math.cos(heading);
    const sh = Math.sin(heading);
    const fwd = add(scl(north, ch), scl(east, sh));
    const right = sub(scl(east, ch), scl(north, sh));
    return { east, north, fwd, right };
  }
  function camFrame() {
    return {
      eye: A3(camera.positionWC),
      dir: A3(camera.directionWC),
      up: A3(camera.upWC),
      right: A3(camera.rightWC),
    };
  }
  const toCam = (f, p) => {
    const d = sub(p, f.eye);
    return new THREE.Vector3(dot(d, f.right), dot(d, f.up), -dot(d, f.dir));
  };
  const fromCam = (f, v) => add(add(add(f.eye, scl(f.right, v.x)), scl(f.up, v.y)), scl(f.dir, -v.z));

  function inBounds(p) {
    const c = Cesium.Cartographic.fromCartesian(C3(p));
    if (!c) return false;
    const lon = Cesium.Math.toDegrees(c.longitude);
    const lat = Cesium.Math.toDegrees(c.latitude);
    return lon > BOUNDS.west && lon < BOUNDS.east && lat > BOUNDS.south && lat < BOUNDS.north;
  }

  // ================================================================
  // Aim: the exact point under the reticle, from the depth buffer
  // ================================================================
  const centre = new Cesium.Cartesian2();
  function pickScreen(dx = 0, dy = 0) {
    centre.x = canvas.clientWidth / 2 + dx;
    centre.y = canvas.clientHeight / 2 + dy;
    if (!scene.pickPositionSupported) return null;
    try {
      const p = scene.pickPosition(centre);
      return p ? A3(p) : null;
    } catch {
      return null;
    }
  }
  function updateAim() {
    const f = camFrame();
    aim.dir = f.dir;
    const p = pickScreen();
    if (!p) {
      aim.pos = null;
      aim.valid = false;
      aim.dist = 0;
      return;
    }
    const d = dist(p, f.eye);
    // Ignore depth from the sky / far globe, and points behind (shouldn't happen).
    aim.pos = dot(sub(p, f.eye), f.dir) > 0 ? p : null;
    aim.dist = d;
    aim.valid = !!aim.pos && d <= T.range && d >= T.minAnchorDist;
  }
  // Surface normal at the reticle from two neighbouring depth samples.
  function aimNormal() {
    const f = camFrame();
    const p0 = aim.pos;
    const p1 = pickScreen(6, 0);
    const p2 = pickScreen(0, -6);
    let n = null;
    if (p0 && p1 && p2 && dist(p0, p1) < 3 && dist(p0, p2) < 3) {
      n = norm(cross(sub(p1, p0), sub(p2, p0)));
      if (len(n) < 0.5) n = null;
    }
    if (!n) n = scl(f.dir, -1);
    if (dot(n, sub(f.eye, p0)) < 0) n = scl(n, -1);
    return n;
  }

  // ================================================================
  // Webs
  // ================================================================
  function handWorld(i) {
    return fromCam(camFrame(), vm.nozzle(i));
  }

  function fire(i, zip = false) {
    const w = webs[i];
    if (w.state === 'attached' || w.state === 'flying') detach(w, false);
    const f = camFrame();
    w.zip = zip;
    w.held = true;
    w.t = 0;
    w.fired = true;
    w.twang = 0;
    if (aim.valid) {
      w.state = 'flying';
      w.target = aim.pos;
      w.normal = aimNormal();
      w.dur = clamp(aim.dist / T.shotSpeed, 0.06, 0.65);
    } else {
      w.state = 'missed';
      w.target = madd(f.eye, f.dir, aim.pos ? Math.min(aim.dist, T.range) : T.range * 0.6);
      w.dur = clamp(dist(w.target, f.eye) / T.shotSpeed, 0.06, 0.5);
      hud.denied();
    }
    audio.thwip(i === 0 ? -0.45 : 0.45);
    cam.fovKick = Math.min(cam.fovKick + 7, 12);
  }

  function attach(w) {
    const d = dist(P.pos, w.target);
    w.state = 'attached';
    w.attachT = 0;
    w.len = d;
    w.lenTarget = d * (P.onGround ? 0.82 : T.yank);
    w.twang = 1;
    const up = upAt(P.pos);
    if (P.onGround) {
      // Pulled off your feet into the swing.
      P.vel = madd(P.vel, up, 7);
      P.onGround = false;
      P.leaveT = 0.25;
    }
    if (w.zip) audio.zip();
    if (!P.onGround) P.chain++;
    w.splat = fx.splat(C3(w.target), C3(w.normal), clamp(d * 0.03, 1.3, 4.2));
    fx.burst(C3(w.target), C3(w.normal), { count: 16, speed: clamp(d * 0.12, 4, 12) });
    audio.attach(d, w.i === 0 ? -1 : 1);
    cam.trauma = Math.min(1, cam.trauma + 0.18);
  }

  // Stick without swinging (the button was let go while the web was in flight).
  function stickOnly(w) {
    w.splat = fx.splat(C3(w.target), C3(w.normal), clamp(dist(P.pos, w.target) * 0.03, 1.3, 4.2));
    fx.burst(C3(w.target), C3(w.normal), { count: 10, speed: 5 });
    audio.attach(dist(P.pos, w.target) + 60, w.i === 0 ? -1 : 1);
    detach(w, false);
  }

  /** Let go of web w. fling: apply the release boost. */
  function detach(w, fling) {
    if (w.state === 'attached' || w.state === 'flying') {
      if (w.state === 'attached' && fling) applyRelease(w);
      if (w.splat || w.state === 'attached') {
        dangles.push({
          anchor: w.target,
          end: handWorld(w.i),
          vel: scl(P.vel, 0.55),
          t: 0,
          life: 1.0,
          len: dist(w.target, P.pos),
          id: 2 + (dangleSlot++ % 6),
          splat: w.splat,
        });
      }
    }
    if (w.state !== 'off') w.released = true;
    w.state = 'off';
    w.held = false;
    w.zip = false;
    w.splat = null;
  }

  function applyRelease(w) {
    const others = webs.some((o) => o !== w && o.state === 'attached');
    const speed = len(P.vel);
    if (P.onGround || others || w.zip) {
      audio.release(false, speed);
      return;
    }
    const up = upAt(P.pos);
    const v = P.vel;
    const vUp = dot(v, up);
    const rn = norm(sub(P.pos, w.target));
    const fromBottom = Math.acos(clamp(-dot(rn, up), -1, 1)); // 0 = hanging straight down
    // Perfect: let go on the upswing, in front of the anchor, at speed.
    const perfect = vUp > 2.5 && fromBottom > 0.35 && fromBottom < 1.3 && speed > 16;
    const pop = (T.releasePop + Math.min(7, speed * 0.1) + (perfect ? 4 : 0)) * T.releasePopScale;
    const gain = 1 + T.releaseBoost * Math.min(perfect ? 0.24 : 0.12, speed / 200 + (perfect ? 0.08 : 0));
    const target = speed * gain;
    const vy = Math.max(vUp, 0) + pop;
    let h = sub(v, scl(up, vUp));
    const hl = len(h);
    if (hl > 0.5 && target > vy) h = scl(h, Math.max(1, Math.sqrt(target * target - vy * vy) / hl));
    P.vel = madd(h, up, vy);
    audio.release(perfect, speed);
    if (perfect) {
      hud.pop('PERFECT RELEASE');
      hud.flash(0.18);
      cam.fovKick = Math.min(cam.fovKick + 6, 14);
    }
  }

  function zipLaunch(w) {
    const up = upAt(P.pos);
    const toA = norm(sub(w.target, P.pos));
    const horiz = norm(sub(toA, scl(up, dot(toA, up))));
    P.vel = add(add(scl(P.vel, 0.45), scl(up, T.zipLaunchUp)), scl(horiz, 9));
    detach(w, false);
    audio.jump(0.7);
    hud.pop('LAUNCH', true);
    cam.fovKick = Math.min(cam.fovKick + 6, 14);
  }

  function freeHand() {
    if (webs[1].state === 'off') return 1;
    if (webs[0].state === 'off') return 0;
    return 1;
  }

  function updateWebs(dt) {
    for (const w of webs) {
      w.twang *= Math.exp(-dt * 5);
      if (w.state === 'flying') {
        w.t += dt;
        if (w.t >= w.dur) {
          if (w.held) attach(w);
          else stickOnly(w);
        }
      } else if (w.state === 'missed') {
        w.t += dt;
        if (w.t >= w.dur && !w.missSounded) {
          w.missSounded = true;
          audio.miss();
        }
        if (w.t >= w.dur + 0.4) {
          w.state = 'off';
          w.missSounded = false;
        }
      } else if (w.state === 'attached') {
        w.attachT += dt;
      }
    }
    const up = upAt(P.pos);
    for (let i = dangles.length - 1; i >= 0; i--) {
      const d = dangles[i];
      d.t += dt;
      if (d.t >= d.life) {
        fx.hideRope(d.id);
        d.splat?.release();
        dangles.splice(i, 1);
        continue;
      }
      d.vel = madd(d.vel, up, -T.gravity * dt);
      d.end = madd(d.end, d.vel, dt);
      d.len *= Math.exp(-dt * 1.6); // the loose strand snaps back towards the wall
      const r = sub(d.end, d.anchor);
      const l = len(r);
      if (l > d.len) d.end = madd(d.anchor, r, d.len / l);
    }
  }

  // ================================================================
  // Physics
  // ================================================================
  function wishDir(b) {
    const k = (c) => keys.has(c);
    const f = (k('KeyW') ? 1 : 0) - (k('KeyS') ? 1 : 0);
    const s = (k('KeyD') ? 1 : 0) - (k('KeyA') ? 1 : 0);
    let w = add(scl(b.fwd, f), scl(b.right, s));
    if (len(w) > 1) w = norm(w);
    return w;
  }

  function physics(dt) {
    const up = upAt(P.pos);
    const b = basis(up, P.heading);
    const wish = wishDir(b);
    const sprint = keys.has('ShiftLeft') || keys.has('ShiftRight');
    const space = keys.has('Space');
    const attached = webs.filter((w) => w.state === 'attached');
    P.dive = keys.has('KeyC') && !P.onGround && !attached.length;
    P.leaveT = Math.max(0, P.leaveT - dt);
    if (P.charge >= 0) P.charge += dt;

    // Reeling in: hold Space on a web. The pull starts gently and builds up.
    const reeling = T.reelOn && space && attached.some((w) => !w.zip);
    P.reelT = reeling ? (P.reelT || 0) + dt : 0;
    const reelRate = reeling ? T.reelSpeed * Math.min(1, 0.2 + (0.8 * P.reelT) / T.reelRamp) : 0;
    const pullRate = Math.max(T.yankRate, reelRate);

    const start = P.pos.slice();
    P.prevVel = P.vel.slice();
    const n = Math.max(1, Math.ceil(dt * 120));
    const h = dt / n;
    for (let s = 0; s < n; s++) {
      const prev = P.pos.slice();
      let v = P.vel;
      if (P.onGround && !attached.length) {
        // ---- running ----
        const vUp = dot(v, up);
        let hv = sub(v, scl(up, vUp));
        const crouch = P.charge >= 0 ? 0.45 : 1;
        const target = scl(wish, (sprint ? T.sprintSpeed : T.runSpeed) * crouch);
        if (len(hv) > T.sprintSpeed + 1) {
          // Landed fast: keep the momentum and slide it off, steering a little.
          hv = scl(hv, Math.exp(-2.4 * h));
          hv = madd(hv, wish, T.groundAccel * 0.5 * h);
        } else {
          hv = add(hv, scl(sub(target, hv), 1 - Math.exp(-T.groundAccel * h)));
        }
        v = hv;
      } else {
        // ---- in the air / on a web ----
        const zipW = attached.find((w) => w.zip);
        if (zipW) {
          const to = sub(zipW.target, P.pos);
          const d = len(to);
          const want = scl(to, T.zipSpeed / Math.max(d, 1e-3));
          v = add(v, scl(sub(want, v), 1 - Math.exp(-7 * h)));
          zipW.len = d;
        } else {
          const g = P.dive ? T.diveGravity : T.gravity;
          v = madd(v, up, -g * h);
        }
        if (attached.length && !zipW) {
          for (const w of attached) {
            const r = sub(P.pos, w.target);
            const d = len(r) || 1e-3;
            const rn = scl(r, 1 / d);
            const bottom = Math.max(0, -dot(rn, up));
            // Pump / steer along the plane of the swing.
            if (len(wish) > 0) {
              let t = sub(wish, scl(rn, dot(wish, rn)));
              const tl = len(t);
              if (tl > 1e-3) {
                t = scl(t, 1 / tl);
                if (dot(v, t) < T.maxPump) v = madd(v, t, T.pump * (1 + T.pumpBottom * bottom) * h);
              }
            }
            // Swing assist: keep the arc alive.
            const vt = sub(v, scl(rn, dot(v, rn)));
            const vtl = len(vt);
            if (vtl > 2 && d >= w.len * 0.98) v = madd(v, vt, (T.swingAssist * bottom * h) / vtl);
            // Web length: reel in, let out, yank, and keep the arc off the street.
            if (reeling) w.lenTarget = Math.max(T.minLen, Math.min(w.lenTarget, w.len - reelRate * h));
            if (sprint) w.lenTarget += T.slack * h;
            if (P.groundPoint) {
              const anchorAlt = dot(sub(w.target, P.groundPoint), up);
              const maxLen = anchorAlt - T.clearance;
              if (maxLen > 5) w.lenTarget = Math.min(w.lenTarget, maxLen);
            }
            w.len = w.len > w.lenTarget ? Math.max(w.lenTarget, w.len - pullRate * h) : w.lenTarget;
          }
          v = scl(v, Math.exp(-T.swingDrag * h));
        } else if (!zipW) {
          // Air control.
          if (len(wish) > 0 && dot(v, wish) < T.airMax) v = madd(v, wish, T.airAccel * h);
          const vUp = dot(v, up);
          const hv = scl(sub(v, scl(up, vUp)), Math.exp(-(P.dive ? 0.01 : T.airDrag) * h));
          v = madd(hv, up, vUp);
        }
        const vUp = dot(v, up);
        const term = P.dive ? T.diveTerminal : T.terminal;
        if (vUp < -term) v = madd(v, up, -term - vUp);
      }
      const sp = len(v);
      if (sp > T.maxSpeed) v = scl(v, T.maxSpeed / sp);
      P.vel = v;
      P.pos = madd(P.pos, v, h);
      // Rope constraints (position based, slightly soft). Velocity is then
      // taken from the corrected motion, so the swing keeps its momentum.
      if (attached.length) {
        let moved = false;
        for (const w of attached) {
          if (w.zip) continue;
          const r = sub(P.pos, w.target);
          const d = len(r);
          if (d > w.len) {
            P.pos = madd(w.target, r, (d - (d - w.len) * T.stiffness) / d);
            moved = true;
          }
        }
        if (moved) {
          const nv = scl(sub(P.pos, prev), 1 / h);
          // Don't let a correction inject more speed than the yank (or reel) allows.
          const extra = len(nv) - len(P.vel);
          P.vel = extra > pullRate ? scl(nv, (len(P.vel) + pullRate) / len(nv)) : nv;
        }
      }
    }

    withRays(() => {
      collide(start, up, attached);
      groundCheck(up, dt);
      // Long probe for the street below: altitude readout, ground avoidance, safety.
      P.groundAge += dt;
      if (P.groundAge > 0.18 || !P.groundPoint) {
        P.groundAge = 0;
        const hit = ray(P.pos, scl(up, -1), 700);
        if (hit) {
          P.groundPoint = hit.pos;
          P.noGroundT = 0;
        } else {
          P.noGroundT += 0.18;
        }
      }
    });

    // Safety nets.
    if (P.groundPoint && dot(sub(P.pos, P.groundPoint), up) < -25) respawn('Fell through the city');
    else if (P.noGroundT > 3 && !P.onGround && dot(P.vel, up) < 0) respawn('Nothing below you: back to safety');
    else if (!inBounds(P.pos)) respawn('Left the 3D city');

    // Stuck in mid-air (wedged in broken geometry): airborne, no web, hardly moving.
    if (!P.onGround && !attached.length && dist(P.pos, start) < 0.02 * Math.max(1, dt * 60)) {
      P.stuckT = (P.stuckT || 0) + dt;
      if (P.stuckT > 1.5) {
        P.stuckT = 0;
        respawn('Got stuck: back to safety');
      }
    } else P.stuckT = 0;

    if (P.onGround && !attached.length && len(P.vel) < 25) {
      P.safeT += dt;
      if (P.safeT > 0.5) {
        P.lastSafe = P.pos.slice();
        P.safeT = 0;
      }
    }

    // Zip arrival.
    for (const w of webs) if (w.state === 'attached' && w.zip && (dist(P.pos, w.target) < 3.5 || w.attachT > 2.2)) zipLaunch(w);
  }

  function collide(start, up, attached) {
    const D = sub(P.pos, start);
    const L = len(D);
    if (L < 1e-4) return;
    const dir = scl(D, 1 / L);
    const hit = ray(start, dir, L + T.radius);
    if (!hit) return;
    const t = Math.max(0, hit.dist - T.radius);
    P.pos = madd(start, dir, t);
    let n;
    if (dot(dir, up) < -0.6) n = up;
    else {
      // Surface normal from two parallel rays offset sideways.
      const a = norm(cross(dir, Math.abs(dot(dir, up)) < 0.9 ? up : [1, 0, 0]));
      const c = cross(dir, a);
      const h1 = ray(madd(start, a, 0.35), dir, L + T.radius + 3);
      const h2 = ray(madd(start, c, 0.35), dir, L + T.radius + 3);
      if (h1 && h2) {
        n = norm(cross(sub(h1.pos, hit.pos), sub(h2.pos, hit.pos)));
        if (dot(n, dir) > 0) n = scl(n, -1);
        if (len(n) < 0.5) n = scl(dir, -1);
      } else n = scl(dir, -1);
    }
    const vn = dot(P.vel, n);
    if (vn < 0) {
      const impact = -vn;
      const bounce = impact > 18 ? 0.18 : 0;
      P.vel = madd(P.vel, n, -vn * (1 + bounce));
      if (dot(n, up) < 0.6 && impact > 12) {
        cam.trauma = Math.min(1, cam.trauma + clamp(impact / 60, 0.15, 0.6));
        audio.wallHit(impact / 50);
      }
    }
    // Hitting the wall right by a zip point launches you over it.
    for (const w of attached) if (w.zip && dist(P.pos, w.target) < 7) zipLaunch(w);
  }

  function groundCheck(up, dt) {
    const vUp = dot(P.vel, up);
    if (P.leaveT > 0 || (vUp > 0.5 && !P.onGround)) {
      P.onGround = false;
      return;
    }
    const reach = P.onGround ? T.chest + 0.7 : T.chest + Math.max(0, -vUp * dt) + 0.2;
    const hit = ray(P.pos, scl(up, -1), reach);
    if (!hit) {
      P.onGround = false;
      return;
    }
    const rise = T.chest - hit.dist; // > 0: the ground is above the feet
    if (rise > T.stepUp) {
      P.onGround = false;
      return;
    }
    if (!P.onGround) land(-vUp);
    P.pos = madd(P.pos, up, rise);
    cam.eyeLag -= rise;
    if (vUp < 0) P.vel = madd(P.vel, up, -vUp);
    P.onGround = true;
    P.groundPoint = hit.pos;
  }

  function land(impact) {
    if (P.chain >= 3) hud.pop(`${P.chain} SWING CHAIN`, true);
    P.chain = 0;
    if (impact < 4) return;
    const k = clamp(impact / 45, 0, 1);
    cam.eyeLag -= 0.12 + k * 0.6; // knees bend
    cam.trauma = Math.min(1, cam.trauma + k * 0.7);
    audio.land(k);
    if (k > 0.6) {
      hud.flash(0.12);
      if (P.groundPoint) fx.burst(C3(P.groundPoint), C3(upAt(P.pos)), { count: 26, speed: 9 });
    }
  }

  function jump() {
    const up = upAt(P.pos);
    const power = clamp((P.charge - 0.12) / T.chargeTime, 0, 1);
    P.charge = -1;
    P.vel = madd(P.vel, up, T.jump + power * (T.superJump - T.jump));
    P.onGround = false;
    P.leaveT = 0.2;
    audio.jump(power);
    if (power > 0.5) {
      cam.fovKick = Math.min(cam.fovKick + 8, 14);
      cam.trauma = Math.min(1, cam.trauma + 0.25);
      if (P.groundPoint) fx.burst(C3(P.groundPoint), C3(up), { count: 14, speed: 6 });
    }
  }

  function respawn(why) {
    for (const w of webs) detach(w, false);
    const target = P.lastSafe || P.spawn;
    if (!target) return;
    P.pos = madd(target, upAt(target), 0.5);
    P.vel = [0, 0, 0];
    P.onGround = false;
    P.noGroundT = 0;
    P.groundPoint = null;
    P.chain = 0;
    if (why) hud.message(why, 2200);
    hud.flash(0.35);
  }

  // ================================================================
  // Camera
  // ================================================================
  const noise = (t, s) => Math.sin(t * 13.1 + s) * 0.5 + Math.sin(t * 27.7 + s * 2.3) * 0.3 + Math.sin(t * 41.3 + s * 4.1) * 0.2;
  function placeCamera(dt, rdt) {
    const up = upAt(P.pos);
    const b = basis(up, P.heading);
    const speed = len(P.vel);
    cam.time += rdt;
    // Bank into the pull of the swing (sideways acceleration).
    const acc = scl(sub(P.vel, P.prevVel), 1 / Math.max(dt, 1e-3));
    cam.latAcc = damp(cam.latAcc, dot(acc, b.right), 4, rdt);
    const airborne = !P.onGround;
    const rollT = airborne ? clamp(cam.latAcc * 0.006, -0.2, 0.2) : 0;
    cam.roll = damp(cam.roll, rollT, 4, rdt);
    // Head bob and landing dip.
    if (P.onGround && speed > 1) cam.runPhase += dt * (4 + speed * 0.55);
    const bob = P.onGround ? Math.abs(Math.sin(cam.runPhase)) * Math.min(1, speed / 12) * 0.045 : 0;
    cam.bob = damp(cam.bob, bob, 12, rdt);
    cam.eyeLag = damp(cam.eyeLag, 0, 9, dt);
    const crouch = P.charge >= 0 ? clamp((P.charge - 0.12) / T.chargeTime, 0, 1) * 0.4 : 0;
    // Shake (trauma squared, smooth noise).
    cam.trauma = Math.max(0, cam.trauma - rdt * 1.6);
    const sh = cam.trauma * cam.trauma;
    const eye = madd(P.pos, up, T.eye + cam.eyeLag + cam.bob - crouch);
    camera.setView({
      destination: C3(eye),
      orientation: {
        heading: P.heading + sh * 0.035 * noise(cam.time, 1),
        pitch: P.pitch + sh * 0.035 * noise(cam.time, 7),
        roll: cam.roll + sh * 0.05 * noise(cam.time, 13),
      },
    });
    // Field of view: widens with speed, kicks on every shot ("dolly heartbeat"), narrows in focus.
    cam.fovKick = damp(cam.fovKick, 0, 5, rdt);
    const base = settings.get('webswing.fov');
    const fovDeg = clamp(base + smooth(10, 65, speed) * 24 + cam.fovKick - focus * 12 - crouch * 15 + (P.dive ? 6 : 0), 45, 135);
    camera.frustum.fov = Cesium.Math.toRadians(damp(Cesium.Math.toDegrees(camera.frustum.fov), fovDeg, 8, rdt));
  }

  // ================================================================
  // Visuals: arms, ropes
  // ================================================================
  let nearStash = [null, null];
  function updateVisuals(dt, rdt) {
    const f = camFrame();
    const speed = len(P.vel);
    const up = C3(upAt(P.pos));
    // Arms.
    const armState = webs.map((w) => {
      let mode;
      if (w.state === 'flying' || w.state === 'attached' || (w.state === 'missed' && w.t < w.dur + 0.1)) mode = 'web';
      else if (P.dive) mode = 'dive';
      else if (P.onGround) mode = speed > 3 ? 'run' : 'rest';
      else mode = 'air';
      const target = w.state !== 'off' && w.target ? toCam(f, w.target) : null;
      const out = {
        mode,
        target,
        tension: w.state === 'attached' ? clamp(speed / 40, 0.15, 1) : 0,
        fired: w.fired,
        released: w.released,
        ready: aim.valid,
      };
      w.fired = w.released = false;
      return out;
    });
    vm.animate(dt, { arms: armState, runPhase: cam.runPhase, look, bob: -cam.bob * 0.4, charge: 0 });
    look.dx = look.dy = 0;

    // Webs from each hand.
    const time = cam.time;
    for (let i = 0; i < 2; i++) {
      const w = webs[i];
      if (w.state === 'off') {
        fx.hideRope(i);
        fx.setHead(i, null);
        nearStash[i] = null;
        continue;
      }
      const hand = handWorld(i);
      const d = dist(hand, w.target);
      let opts;
      let headAt = null;
      if (w.state === 'flying') {
        const e = 1 - Math.pow(1 - Math.min(1, w.t / w.dur), 2.2);
        opts = { up, extent: e, sag: d * 0.004 * e, wob: 0.35 * (1 - e) * Math.min(1, d / 25), loose: 0.05 + 0.3 * (1 - e) * Math.min(1, d / 40), time, alpha: 1 };
        headAt = e;
      } else if (w.state === 'attached') {
        const slack = Math.max(0, w.len - dist(P.pos, w.target));
        opts = {
          up,
          sag: Math.min(6, slack * 0.45),
          wob: w.twang * Math.min(0.7, d * 0.02),
          loose: 0.02 + w.twang * 0.14,
          pulse: w.attachT < 0.35 ? w.attachT / 0.35 : -1,
          time,
          alpha: 1,
        };
      } else {
        const e = Math.min(1, w.t / w.dur);
        const fade = 1 - clamp((w.t - w.dur) / 0.4, 0, 1);
        opts = { up, extent: e, sag: e >= 1 ? 2 + (w.t - w.dur) * 25 : d * 0.01, wob: 0.3 * (1 - e), loose: 0.15, time, alpha: fade };
        headAt = e < 1 ? e : null;
      }
      const pts = fx.setRope(i, C3(hand), C3(w.target), opts);
      fx.setHead(i, headAt !== null && pts ? pts[pts.length - 1] : null, 1 + (headAt ?? 0) * 0.3);
      // Near part for the first-person layer (camera space, from the barrel out to ~3 m).
      if (pts) {
        const near = [vm.nozzle(i, new THREE.Vector3())];
        for (let k = 1; k < pts.length; k++) {
          const p = A3(pts[k]);
          near.push(toCam(f, p));
          if (dist(p, hand) > 3.2) break;
        }
        nearStash[i] = { pts: near, alpha: opts.alpha };
      } else nearStash[i] = null;
    }
    for (let i = 0; i < 2; i++) vm.setNearWeb(i, nearStash[i]?.pts, nearStash[i]?.alpha ?? 0);

    // Loose strands left behind on release.
    for (const d of dangles) {
      const k = d.t / d.life;
      fx.setRope(d.id, C3(d.anchor), C3(d.end), { up, sag: 0.6 + k * 2, wob: 0.15 * (1 - k), loose: 0.08, time, alpha: 1 - k * k });
    }
    fx.update(dt, up);
  }

  function hudUpdate(rdt) {
    const speed = len(P.vel);
    const up = upAt(P.pos);
    const height = P.groundPoint ? dot(sub(P.pos, P.groundPoint), up) - T.chest : null;
    hud.update({
      aim: aim.pos ? (aim.valid ? 'valid' : 'invalid') : 'invalid',
      aimDist: aim.pos ? aim.dist : 0,
      range: T.range,
      hands: webs.map((w) => (w.state === 'attached' ? 'on' : w.state === 'flying' ? 'fly' : 'off')),
      speed,
      height: P.onGround ? 0 : height,
      chain: P.chain,
      charge: P.charge >= 0 ? clamp((P.charge - 0.12) / T.chargeTime, 0, 1) : 0,
      focus,
      dt: rdt,
    });
    const tension = webs.some((w) => w.state === 'attached') ? clamp(speed / 45, 0.2, 1) : 0;
    audio.update(speed, tension);
  }

  // ================================================================
  // Frame loop (after Cesium renders, so ray picks don't disturb the frame)
  // ================================================================
  function viewInfo() {
    return {
      fovy: camera.frustum.fovy,
      width: canvas.clientWidth,
      height: canvas.clientHeight,
      pixelRatio: Math.min(2, window.devicePixelRatio || 1),
    };
  }
  function lightInfo() {
    const f = camFrame();
    let s = scene.context?.uniformState?.sunDirectionWC;
    s = s ? A3(s) : f.up;
    const env = ctx.env || {};
    const day = smooth(-8, 14, env.sunElevationDeg ?? 30);
    return {
      sunDir: [dot(s, f.right), dot(s, f.up), -dot(s, f.dir)],
      day,
      cloud: env.weather?.cloudCover ?? 0.2,
    };
  }

  function frame() {
    const now = performance.now();
    const rdt = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
    lastT = now;
    frameNo++;
    // 1. Draw the arms for the frame Cesium just drew (same camera, same web).
    if (phase === 'play') {
      try {
        vm.render(viewInfo(), lightInfo());
      } catch (err) {
        console.error('[webswing] viewmodel render failed', err);
      }
    }
    if (phase !== 'play' || paused) return;
    // 2. Step the game and set up the next frame.
    const focusWant = keys.has('KeyQ') ? 1 : 0;
    focus = damp(focus, focusWant, focusWant ? 10 : 6, rdt);
    const dt = rdt * (1 - 0.7 * focus);
    try {
      updateAim();
      while (pending.length) {
        const ev = pending.shift();
        if (hover) continue;
        if (ev.t === 'down') fire(ev.i);
        else if (ev.t === 'zip') {
          if (aim.valid) fire(freeHand(), true);
          else hud.denied();
        } else {
          const w = webs[ev.i];
          w.held = false;
          if (w.state === 'attached') detach(w, true);
        }
      }
      if (hover) {
        hoverT += rdt;
        P.groundAge += rdt;
        if (P.groundAge > 0.25) {
          P.groundAge = 0;
          const up = upAt(P.pos);
          const hit = withRays(() => ray(P.pos, scl(up, -1), 900));
          if (hit) {
            hover = false;
            P.groundPoint = hit.pos;
            hud.message('', 0);
          } else if (hoverT > 1.5) hud.message('Waiting for the 3D city to load under you…', 0);
        }
      } else {
        updateWebs(dt);
        physics(dt);
      }
      placeCamera(dt, rdt);
      updateVisuals(dt, rdt);
      hudUpdate(rdt);
    } catch (err) {
      console.error('[webswing] frame failed', err);
    }
  }
  const offFrame = scene.postRender.addEventListener(frame);

  // ================================================================
  // Input
  // ================================================================
  const locked = () => document.pointerLockElement === canvas;
  function requestLock() {
    if (noLock) return;
    try {
      const r = canvas.requestPointerLock({ unadjustedMovement: true });
      if (r && r.catch) r.catch(() => canvas.requestPointerLock()?.catch?.(() => {}));
    } catch {
      try {
        canvas.requestPointerLock();
      } catch {
        /* unsupported */
      }
    }
  }
  function setPaused(p) {
    if (paused === p) return;
    paused = p;
    hud.setPaused(p);
    if (p) {
      keys.clear();
      pending.length = 0;
      for (const w of webs) if (w.state !== 'off') detach(w, false);
      audio.silence();
      P.charge = -1;
      focus = 0;
    }
  }
  function resume() {
    audio.resume();
    if (noLock) setPaused(false);
    else requestLock();
  }
  function onLockChange() {
    if (phase !== 'play' || noLock) return;
    setPaused(!locked());
  }
  function onMouseMove(e) {
    if (phase !== 'play' || paused || (!noLock && !locked())) return;
    const k = 0.0022 * settings.get('webswing.sensitivity') * (1 - 0.45 * focus);
    const dx = e.movementX * k;
    const dy = e.movementY * k * (settings.get('webswing.invertY') ? -1 : 1);
    P.heading = Cesium.Math.zeroToTwoPi(P.heading + dx);
    P.pitch = clamp(P.pitch - dy, -1.5, 1.5);
    look.dx += dx;
    look.dy += dy;
  }
  function onMouseDown(e) {
    if (phase !== 'play') return;
    if (paused || (!noLock && !locked())) return;
    if (e.button === 0 || e.button === 2) {
      e.preventDefault();
      pending.push({ t: 'down', i: e.button === 0 ? 0 : 1 });
    }
  }
  function onMouseUp(e) {
    if (phase !== 'play' || paused) return;
    if (e.button === 0 || e.button === 2) pending.push({ t: 'up', i: e.button === 0 ? 0 : 1 });
  }
  const noMenu = (e) => e.preventDefault();
  function onKeyDown(e) {
    if (phase === 'exit') return;
    if (!GAME_KEYS.has(e.code)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (phase !== 'play' || paused || e.repeat) {
      if (!e.repeat) keys.add(e.code);
      return;
    }
    keys.add(e.code);
    if (hover) return;
    if (e.code === 'Space' && P.onGround && !webs.some((w) => w.state === 'attached')) P.charge = 0;
    if (e.code === 'KeyE') pending.push({ t: 'zip' });
    if (e.code === 'KeyR') respawn('Respawned');
    if (e.code === 'KeyH') hud.toggleHelp();
    if (e.code === 'KeyQ') audio.setFocus(true);
  }
  function onKeyUp(e) {
    if (!GAME_KEYS.has(e.code)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    keys.delete(e.code);
    if (phase !== 'play' || paused) return;
    if (e.code === 'Space' && P.charge >= 0) {
      if (P.onGround) jump();
      else P.charge = -1;
    }
    if (e.code === 'KeyQ') audio.setFocus(false);
  }
  function onBlur() {
    keys.clear();
    P.charge = -1;
  }
  document.addEventListener('pointerlockchange', onLockChange);
  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mousedown', onMouseDown, true);
  document.addEventListener('mouseup', onMouseUp, true);
  document.addEventListener('contextmenu', noMenu, true);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', onBlur);
  canvas.addEventListener('click', resumeOnClick);
  function resumeOnClick() {
    if (phase === 'play' && paused) resume();
  }

  // ================================================================
  // Enter: title card, then swoop to the spawn (or start where you are)
  // ================================================================
  hud.title();
  audio.sting();
  hud.flash(0.5);

  async function ensureTiles() {
    if (ctx.tilesets.length) return;
    if (!settings.get('tiles.ne') && !settings.get('tiles.se')) {
      settings.set('tiles.ne', true);
      settings.set('tiles.se', true);
      ui.toast('Loading the Liverpool 3D city for web mode…', { timeout: 4000 });
    }
    await new Promise((resolve) => {
      const off = events.on('tileset:added', () => {
        off();
        resolve();
      });
      setTimeout(() => {
        off();
        resolve();
      }, 12000);
    });
  }

  function startPlay(eye, heading, pitch) {
    if (exiting) return;
    const up = upAt(eye);
    P.pos = madd(eye, up, -T.eye);
    P.spawn = P.pos.slice();
    P.lastSafe = null;
    P.vel = [0, 0, 0];
    P.heading = heading;
    P.pitch = pitch;
    P.groundPoint = null;
    hover = true; // until a probe finds the city below
    hoverT = 0;
    camera.frustum.near = 0.1;
    phase = 'play';
    vm.setVisible(true);
    vm.intro();
    lastT = performance.now();
    if (!noLock && !locked()) setPaused(true);
  }

  (async () => {
    await ensureTiles();
    if (exiting) return;
    const camPos = A3(camera.positionWC);
    const up = upAt(camPos);
    // Close to the city already? Start right here.
    let local = null;
    if (spawn !== 'liver' && inBounds(camPos)) local = withRays(() => ray(camPos, scl(up, -1), 260));
    if (local && local.dist > 1) {
      startPlay(camPos, camera.heading, clamp(camera.pitch, -1.2, 0.5));
      return;
    }
    // Otherwise swoop down onto the Liver Building.
    let roof = null;
    try {
      const carto = [Cesium.Cartographic.fromDegrees(SPAWN.lon, SPAWN.lat)];
      const res = await Promise.race([scene.sampleHeightMostDetailed(carto), new Promise((r) => setTimeout(() => r(null), 5000))]);
      if (res && Number.isFinite(res[0]?.height)) roof = res[0].height;
    } catch {
      /* fall back to a guess */
    }
    if (exiting) return;
    const eyeH = (roof ?? 140) + 24;
    const dest = Cesium.Cartesian3.fromDegrees(SPAWN.lon, SPAWN.lat, eyeH);
    const heading = Cesium.Math.toRadians(SPAWN.heading);
    const pitch = Cesium.Math.toRadians(-10);
    camera.flyTo({
      destination: dest,
      orientation: { heading, pitch, roll: 0 },
      duration: 2.6,
      easingFunction: Cesium.EasingFunction.QUARTIC_IN_OUT,
      complete: () => startPlay(A3(dest), heading, pitch),
      cancel: () => startPlay(A3(camera.positionWC), camera.heading, camera.pitch),
    });
  })().catch((err) => {
    console.error('[webswing] spawn failed', err);
    startPlay(A3(camera.positionWC), camera.heading, clamp(camera.pitch, -1.2, 0.5));
  });

  // ================================================================
  // Exit
  // ================================================================
  function exit() {
    if (exiting) return;
    exiting = true;
    const wasPlaying = phase === 'play';
    phase = 'exit';
    audio.exitSound();
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    // Pull the camera up and back for an overview of where you were.
    if (wasPlaying) {
      const up = upAt(P.pos);
      const b = basis(up, P.heading);
      const dest = madd(madd(P.pos, up, 140), b.fwd, -170);
      camera.frustum.fov = saved.fov;
      camera.flyTo({ destination: C3(dest), orientation: { heading: P.heading, pitch: Cesium.Math.toRadians(-32), roll: 0 }, duration: 1.8 });
    } else camera.cancelFlight?.();
    teardown();
    onExit?.();
  }

  function teardown() {
    offFrame();
    offTileset();
    offVolume();
    for (const off of offPhysics) off();
    document.removeEventListener('pointerlockchange', onLockChange);
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mousedown', onMouseDown, true);
    document.removeEventListener('mouseup', onMouseUp, true);
    document.removeEventListener('contextmenu', noMenu, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', onBlur);
    canvas.removeEventListener('click', resumeOnClick);
    fx.destroy();
    vm.dispose();
    hud.destroy();
    audio.close();
    controller.enableInputs = saved.enableInputs;
    controller.enableCollisionDetection = saved.collision;
    camera.frustum.near = saved.near;
    camera.frustum.fov = saved.fov;
    offPreRender();
    for (const o of markerWanted) if (!o.isDestroyed?.()) o.show = true;
    for (const ts of ctx.tilesets) ts.cullRequestsWhileMoving = !settings.get('tiles.loadWhileMoving');
    if (saved.navMode && saved.navMode !== 'free') settings.set('nav.cameraMode', saved.navMode);
    ctx.tool.release('webswing');
    render.setAnimating('webswing', false);
    render.request();
  }

  // ================================================================
  // Debug / test hooks (app.webswing.game)
  // ================================================================
  return {
    exit,
    get phase() {
      return phase;
    },
    debug: {
      T,
      P,
      webs,
      aim,
      keys,
      state: () => ({
        phase,
        paused,
        hover,
        onGround: P.onGround,
        speed: len(P.vel),
        height: P.groundPoint ? dot(sub(P.pos, P.groundPoint), upAt(P.pos)) - T.chest : null,
        webs: webs.map((w) => w.state),
        aim: { valid: aim.valid, dist: aim.dist },
        chain: P.chain,
        rays: rayCount,
        rayMs: Math.round(rayMs),
        frames: frameNo,
      }),
      /** The physics' view of the city: first solid hit from origin along dir ({ pos, dist, object }) or null. */
      ray(origin, dir, maxDist = 1000) {
        return withRays(() => ray(origin, norm(dir), maxDist));
      },
      look(headingDeg, pitchDeg) {
        P.heading = Cesium.Math.toRadians(headingDeg);
        P.pitch = Cesium.Math.toRadians(pitchDeg);
      },
      press(button) {
        onMouseDown({ button, preventDefault() {} });
      },
      releaseButton(button) {
        onMouseUp({ button });
      },
      key(code, down) {
        const e = { code, repeat: false, preventDefault() {}, stopImmediatePropagation() {} };
        if (down) onKeyDown(e);
        else onKeyUp(e);
      },
      unpause() {
        setPaused(false);
      },
    },
  };
}
