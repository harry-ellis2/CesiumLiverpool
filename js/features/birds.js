// Bird animations: flocks of herring gulls over the waterfront, the docks, the
// Mersey and Sefton Park, plus a pigeon flock over St George's Plateau.
//
// Rendering: ONE BillboardCollection. Sprites are drawn procedurally on
// canvases at start-up: four views (plan = seen from above/below, front =
// head-on, side facing right, side facing left), each with 8 wing-flap frames
// and 1 glide frame. Every frame each bird picks the view that matches the
// camera angle and a screen-space rotation that matches its heading.
//
// Note on rotation: Billboard.alignedAxis is NOT used. Cesium's shader turns
// the projected axis into an angle with acos(cos²θ) and ignores perspective,
// so birds would point the wrong way at most headings. Instead the projected
// direction of the bird's heading (or up / wing axis) is computed here with
// the perspective derivative of (X/Z, Y/Z) and written to billboard.rotation.
//
// Behaviour: each flock follows a virtual leader ("anchor") that flies a slow,
// wandering circle / figure-eight / meander with varying altitude. Members
// steer towards a personal slot around the anchor (spring + damping, which
// gives cohesion and alignment), push away from neighbours (separation), and
// circle their slot a little so the flock mills about like real gulls. A few
// gulls break off now and then to soar in wide circles higher up.
// All maths happens in a local East-North-Up frame per flock with plain
// numbers, so the per-frame update allocates nothing.
//
// Environment: at night birds glide down to roost and fade out; heavy rain
// and storms send most of them to shelter; wind drifts flocks downwind.
//
// Cost: off -> no primitives and no listeners besides env/pick. On -> updates
// only run while a flock is within ACTIVE_RANGE of the camera and in view;
// otherwise the feature stops animating and the scene goes back to on-demand
// rendering. Far flocks update at a lower rate.

const ACTIVE_RANGE = 6000; // m: camera must be this close to a flock to animate it
const DISPLAY_FAR = 4500; // m: billboards beyond this are culled on the GPU
const FRAME_PX = 64; // sprite cell size
const FLAP_FRAMES = 8;
const GLIDE_FRAME = 8;
const FRAMES_PER_VIEW = 9;
const VIEW_PLAN = 0;
const VIEW_FRONT = 1;
const VIEW_SIDE_R = 2;
const VIEW_SIDE_L = 3;

const SPECIES = {
  gull: {
    name: 'Herring gull',
    latin: 'Larus argentatus',
    about:
      'The big, loud gull of Liverpool’s waterfront. Silver-grey back, black wing tips with white spots and a yellow bill with a red spot. ' +
      'Wingspan about 1.4 m; it glides on the updrafts along the river wall and the dock warehouses and often circles high in thermals.',
    size: 2.2, // billboard width in metres (real wingspan 1.4 m, exaggerated so they read from a distance)
    tint: [1, 1, 1],
    minSpeed: 6,
    maxSpeed: 16,
    cruise: 10,
    flapHz: 2.8,
    glidiness: 0.65, // share of time spent gliding when not climbing
    separation: 8, // m
    slotSpread: 45, // m: how far slots sit from the anchor
    orbit: [8, 22], // m: radius of the little circles members fly around their slot
    soarChance: 0.07,
    roostZ: 0.4, // sits on the water
  },
  pigeon: {
    name: 'Feral pigeon',
    latin: 'Columba livia',
    about:
      'Flocks wheel around St George’s Hall and Lime Street before settling on the ledges and the plateau. ' +
      'Wingspan about 0.7 m; they flap fast and glide only briefly.',
    size: 1.1,
    tint: [0.6, 0.62, 0.7],
    minSpeed: 9,
    maxSpeed: 18,
    cruise: 13,
    flapHz: 5.5,
    glidiness: 0.2,
    separation: 3,
    slotSpread: 18,
    orbit: [2, 6],
    soarChance: 0,
    roostZ: 0.5,
  },
};

// Hotspots. `base` is the ellipsoid height of the water / ground under the
// flock (measured in the photogrammetry tiles); z ranges are metres above it.
// Pattern axes: `a` along the direction `rot` (degrees counter-clockwise from
// east), `b` across it. Centres sit far enough from tall buildings (Royal
// Liver Building ~150 m, warehouses) that birds never fly through them.
const FLOCKS = [
  {
    id: 'pierhead',
    name: 'Pier Head & Three Graces',
    species: 'gull',
    lon: -2.9982, // over the river wall, in front of the Three Graces
    lat: 53.406,
    base: 53.5,
    weight: 0.24,
    pattern: { type: 'figure8', a: 280, b: 70, rot: 95 },
    zMin: 20,
    zMax: 110,
    // Soft wall 75 m east of the centre, over the Pier Head plaza (~40 m short
    // of the Liver Building's west front): below 125 m above the water, birds
    // turn back before reaching the buildings.
    wall: { east: 75, top: 125 },
  },
  {
    id: 'albertdock',
    name: 'Royal Albert Dock',
    species: 'gull',
    lon: -2.9922,
    lat: 53.4003,
    base: 55.2,
    weight: 0.14,
    pattern: { type: 'circle', a: 120, b: 90, rot: 0 },
    zMin: 32,
    zMax: 85,
  },
  {
    id: 'mersey',
    name: 'Mersey ferry route',
    species: 'gull',
    lon: -3.0085,
    lat: 53.404,
    base: 53.5,
    weight: 0.18,
    pattern: { type: 'meander', a: 420, b: 250, rot: 165 },
    zMin: 12,
    zMax: 60,
  },
  {
    id: 'newbrighton',
    name: 'New Brighton & Perch Rock',
    species: 'gull',
    lon: -3.0405,
    lat: 53.4425,
    base: 53.5,
    weight: 0.13,
    pattern: { type: 'figure8', a: 320, b: 140, rot: 20 },
    zMin: 14,
    zMax: 75,
  },
  {
    id: 'sefton',
    name: 'Sefton Park lake',
    species: 'gull',
    lon: -2.9365,
    lat: 53.3835,
    // Sampled ground by the lake is ~82 m (heights near 100 m are tree tops).
    base: 82,
    weight: 0.12,
    pattern: { type: 'circle', a: 140, b: 100, rot: 30 },
    zMin: 28,
    zMax: 75,
  },
  {
    id: 'stgeorges',
    name: 'St George’s Plateau',
    species: 'pigeon',
    lon: -2.9788,
    lat: 53.4083,
    base: 74, // plateau; the hall roof is ~105 m
    weight: 0.19,
    pattern: { type: 'circle', a: 80, b: 60, rot: 10 },
    zMin: 44,
    zMax: 70,
  },
];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Deterministic PRNG (mulberry32) so flocks look the same on every load. */
function makeRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

/** Wing angles for frame k: arm elevation e1, hand elevation e2 (degrees), tucked on the upstroke. */
function wingPose(k) {
  if (k === GLIDE_FRAME) return { e1: 8, e2: -12, tuck: false }; // the classic gull "M"
  const e1 = 12 + 38 * Math.cos((TAU * k) / FLAP_FRAMES); // 50° top .. -26° bottom
  const up = k >= 5; // elevation rising again: upstroke, hand folds back
  return { e1, e2: up ? e1 - 45 : e1 * 1.1 - 6, tuck: up };
}

// ---------------------------------------------------------------------------
// Procedural sprites
// ---------------------------------------------------------------------------

const C_WHITE = '#f7f8fa';
const C_SHADE = '#d9dee4';
const C_GREY = '#a4afba'; // herring gull "silver" mantle
const C_GREY_DARK = '#7f8a96';
const C_BLACK = '#17191c';
const C_BILL = '#f2c230';
// A strong outline keeps white gulls readable over pale stone and sky once the
// 64 px sprite is minified to ~10-20 px (the atlas has no mipmaps).
const C_OUTLINE = 'rgba(22, 26, 32, 0.85)';

/**
 * Draw one bird frame into a FRAME_PX canvas. Drawing units: half-wingspan = 1,
 * origin at the centre, +y up. Plan view: head towards +y. Side views: head
 * towards +x (right) or -x (left). Front view: bird facing the viewer.
 */
function drawFrame(view, k) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = FRAME_PX;
  const g = canvas.getContext('2d');
  const L = FRAME_PX / 2 - 2; // half-wingspan in pixels
  g.translate(FRAME_PX / 2, FRAME_PX / 2);
  g.scale(view === VIEW_SIDE_L ? -L : L, -L);
  g.lineJoin = 'round';
  g.lineWidth = 2.4 / L;
  g.strokeStyle = C_OUTLINE;

  const poly = (pts, fill, stroke = true) => {
    g.beginPath();
    g.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
    g.closePath();
    g.fillStyle = fill;
    g.fill();
    if (stroke) g.stroke();
  };
  const ellipse = (x, y, rx, ry, fill, stroke = true) => {
    g.beginPath();
    g.ellipse(x, y, rx, ry, 0, 0, TAU);
    g.fillStyle = fill;
    g.fill();
    if (stroke) g.stroke();
  };

  const { e1, e2, tuck } = wingPose(k);
  const c1 = Math.cos(e1 * DEG);
  const s1 = Math.sin(e1 * DEG);
  const c2 = Math.cos(e2 * DEG);
  const s2 = Math.sin(e2 * DEG);
  const ARM = 0.42;
  const HAND = 0.5;

  if (view === VIEW_PLAN) {
    // Seen from above: the span shortens with the wing elevation (foreshortening).
    for (const s of [-1, 1]) {
      const wx = 0.08 + ARM * c1; // wrist
      const tx = wx + HAND * c2 * (tuck ? 0.7 : 1); // tip
      const ty = tuck ? -0.24 : -0.06;
      const wing = [s * 0.06, 0.12, s * wx, 0.17, s * tx, ty, s * (wx + (tx - wx) * 0.55), -0.12, s * wx, -0.15, s * 0.06, -0.17];
      poly(wing, C_GREY);
      // Black hand tip with a white "mirror" spot.
      g.save();
      g.beginPath();
      g.moveTo(wing[0], wing[1]);
      for (let i = 2; i < wing.length; i += 2) g.lineTo(wing[i], wing[i + 1]);
      g.closePath();
      g.clip();
      const cut = wx + (tx - wx) * 0.5;
      poly(s > 0 ? [cut, 1, 2, 1, 2, -1, cut, -1] : [-cut, 1, -2, 1, -2, -1, -cut, -1], C_BLACK, false);
      ellipse(s * (wx + (tx - wx) * 0.85), (ty + 0.02) * 0.9, 0.04, 0.03, C_WHITE, false);
      // White trailing edge on the arm.
      poly([s * 0.06, -0.14, s * wx, -0.12, s * wx, -0.16, s * 0.06, -0.18], C_WHITE, false);
      g.restore();
      g.stroke();
    }
    poly([-0.08, -0.26, 0.08, -0.26, 0.1, -0.45, -0.1, -0.45], C_WHITE); // tail
    ellipse(0, -0.02, 0.1, 0.3, C_WHITE); // body
    ellipse(0, -0.02, 0.07, 0.17, C_GREY, false); // mantle
    ellipse(0, 0.3, 0.085, 0.085, C_WHITE); // head
    poly([-0.025, 0.37, 0.025, 0.37, 0, 0.47], C_BILL);
  } else if (view === VIEW_FRONT) {
    // Head-on: wings drawn as thin tapered strips (the "M" of a gliding gull).
    for (const s of [-1, 1]) {
      const sx = s * 0.08;
      const sy = 0.0;
      const wx = sx + s * ARM * c1;
      const wy = sy + ARM * s1;
      const tx = wx + s * HAND * c2 * (tuck ? 0.75 : 1);
      const ty = wy + HAND * s2 * (tuck ? 0.75 : 1);
      // perpendicular half-thickness at root / wrist / tip
      const strip = (ax, ay, bx, by, ta, tb, fill) => {
        const dx = bx - ax;
        const dy = by - ay;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        poly([ax + nx * ta, ay + ny * ta, bx + nx * tb, by + ny * tb, bx - nx * tb, by - ny * tb, ax - nx * ta, ay - ny * ta], fill);
      };
      strip(sx, sy, wx, wy, 0.07, 0.05, C_SHADE);
      const mx = wx + (tx - wx) * 0.45;
      const my = wy + (ty - wy) * 0.45;
      strip(wx, wy, mx, my, 0.05, 0.035, C_SHADE);
      strip(mx, my, tx, ty, 0.035, 0.012, C_BLACK);
    }
    ellipse(0, -0.05, 0.11, 0.12, C_WHITE); // body
    ellipse(0, 0.09, 0.08, 0.08, C_WHITE); // head
    ellipse(0, 0.06, 0.025, 0.025, C_BILL, false);
    ellipse(-0.035, 0.11, 0.011, 0.011, C_BLACK, false);
    ellipse(0.035, 0.11, 0.011, 0.011, C_BLACK, false);
  } else {
    // Side view, facing +x (mirrored by the canvas transform for the left view).
    const wing = (dy, fill, tipFill) => {
      const ry = 0.04 + dy;
      const wy = ry + ARM * s1;
      const tyy = wy + HAND * s2 * (tuck ? 0.75 : 1);
      const tipX = tuck ? -0.24 : -0.14;
      // Minimum thickness so a wing seen edge-on still shows as a line.
      const t = 0.025;
      // Chord ~0.2 (20 cm on a 1.4 m gull), narrowing and sweeping back to the tip.
      poly([0.12, ry + t, 0.07, wy + t, -0.11, wy - t, -0.1, ry - t], fill);
      const mx = 0.07 + (tipX - 0.07) * 0.45;
      const my = wy + (tyy - wy) * 0.45;
      poly([0.07, wy + t, mx, my + t, mx - 0.1, my - t, -0.11, wy - t], fill);
      poly([mx, my + t, tipX, tyy, mx - 0.1, my - t], tipFill);
    };
    wing(0.035, C_GREY_DARK, C_BLACK); // far wing, peeking out above/below
    poly([-0.24, 0.05, -0.46, 0.03, -0.46, -0.04, -0.24, -0.06], C_WHITE); // tail
    ellipse(0, 0, 0.3, 0.095, C_WHITE); // body
    ellipse(-0.02, 0.04, 0.22, 0.045, C_GREY, false); // folded back / mantle
    ellipse(0.3, 0.06, 0.085, 0.08, C_WHITE); // head
    poly([0.37, 0.075, 0.49, 0.05, 0.37, 0.03], C_BILL);
    ellipse(0.33, 0.085, 0.013, 0.013, C_BLACK, false);
    wing(0, C_GREY, C_BLACK); // near wing
  }
  return canvas;
}

/** All sprite frames, index = view * FRAMES_PER_VIEW + frame. (Exported for debugging.) */
export function drawSprites() {
  const frames = [];
  for (let v = 0; v < 4; v++) for (let k = 0; k < FRAMES_PER_VIEW; k++) frames.push(drawFrame(v, k));
  return frames;
}

// ---------------------------------------------------------------------------
// Feature
// ---------------------------------------------------------------------------

export default {
  id: 'birds',
  title: 'Birds',

  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env } = ctx;
    const { Cartesian3, Color } = Cesium;

    settings.define('birds.enabled', false, { resetBefore: 3 });
    settings.define('birds.count', 60, { presets: { low: 20, medium: 60, high: 200, ultra: 400 } });

    // ---- UI ----
    const sec = ui.section('wildlife', 'Wildlife', { group: 'environment', icon: '🕊️', order: 45 });
    sec.toggle('Birds (gulls & pigeons)', 'birds.enabled', {
      cost: 'medium',
      hint: 'Animated flocks over the waterfront, the docks, the Mersey, New Brighton, Sefton Park and St George’s Hall',
    });
    sec.slider('Number of birds', 'birds.count', { min: 0, max: 400, step: 10, cost: 'low', hint: 'More birds cost a little more CPU' });
    // One-line status ("roosting for the night"...), hidden when empty.
    const statusRow = sec.note('');
    const statusNote = statusRow.querySelector('.note') || statusRow;
    const setStatus = (text) => {
      statusNote.textContent = text;
      statusRow.style.display = text ? '' : 'none';
    };
    setStatus('');
    sec.button(
      'Fly to the Pier Head gulls',
      () => {
        if (!settings.get('birds.enabled')) settings.set('birds.enabled', true);
        if (!settings.get('birds.count')) settings.set('birds.count', 60);
        scene.camera.flyTo({
          destination: Cartesian3.fromDegrees(-2.9975, 53.4025, 180),
          orientation: { heading: 10 * DEG, pitch: -15 * DEG, roll: 0 },
          duration: 2.5,
        });
      },
      { small: true },
    );

    // ---- state ----
    let sprites = null; // canvases, created on first use
    const spriteIds = [];
    let collection = null;
    let flocks = [];
    let removePreRender = null;
    let texturesReady = false;
    let lastTime = 0;
    let animating = false;
    let rebuildTimer = null;

    // Scratch objects (no per-frame allocation).
    const scratchPos = new Cartesian3();
    const scratchColor = new Color();
    const camPos = new Cartesian3();
    const camRight = new Cartesian3();
    const camUp = new Cartesian3();
    const camDir = new Cartesian3();
    const anchorA = { x: 0, y: 0, z: 0 };
    const anchorB = { x: 0, y: 0, z: 0 };

    // ---- environment ----
    function activeFraction() {
      const w = env.weather || {};
      if (w.type === 'storm' || w.lightning) return 0.1;
      const p = clamp(((w.precipitation || 0) - 0.3) / 0.5, 0, 1); // 0.3 drizzle .. 0.8 heavy
      return 1 - 0.85 * p;
    }

    function applyEnv() {
      if (!collection) return; // off: nothing to do (and no status to show)
      const night = !!env.isNight;
      const frac = activeFraction();
      for (const f of flocks) {
        const n = f.birds.length;
        const active = night ? 0 : Math.round(n * frac);
        f.awake = 0;
        for (let i = 0; i < n; i++) {
          const b = f.birds[i];
          b.want = i < active;
          if (b.want || !b.sleeping) f.awake++;
        }
        // Wind: drift the whole flock downwind (wind direction is where it blows FROM).
        const w = env.weather || {};
        const ms = (w.windSpeedKmh || 0) / 3.6;
        const dist = Math.min(300, ms * 10);
        const from = (w.windDirectionDeg ?? 270) * DEG;
        f.driftTargetX = -Math.sin(from) * dist;
        f.driftTargetY = -Math.cos(from) * dist;
      }
      if (night) setStatus('The birds are roosting for the night.');
      else if (frac < 0.5) setStatus('Most birds are sheltering from the weather.');
      else setStatus('');
      render.request();
    }
    events.on('env:time', applyEnv);
    events.on('env:weather', applyEnv);

    // ---- flock construction ----
    function splitCount(total) {
      const sum = FLOCKS.reduce((s, f) => s + f.weight, 0);
      const raw = FLOCKS.map((f) => (total * f.weight) / sum);
      const out = raw.map(Math.floor);
      let left = total - out.reduce((s, v) => s + v, 0);
      const order = raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]);
      for (let i = 0; left > 0; i = (i + 1) % order.length, left--) out[order[i][1]]++;
      return out;
    }

    function buildFlock(def, n, index) {
      const sp = SPECIES[def.species];
      const rand = makeRandom(0x5eed + index * 7919);
      const origin = Cartesian3.fromDegrees(def.lon, def.lat, def.base);
      const enu = Cesium.Transforms.eastNorthUpToFixedFrame(origin);
      const E = Cesium.Matrix4.getColumn(enu, 0, new Cesium.Cartesian4());
      const N = Cesium.Matrix4.getColumn(enu, 1, new Cesium.Cartesian4());
      const U = Cesium.Matrix4.getColumn(enu, 2, new Cesium.Cartesian4());
      const p = def.pattern;
      const zMid = (def.zMin + def.zMax) / 2;
      const extent = Math.max(p.a, p.b) * 1.3 + sp.slotSpread + 350; // includes soarers and wind drift
      const f = {
        def,
        sp,
        index,
        ox: origin.x,
        oy: origin.y,
        oz: origin.z,
        E: [E.x, E.y, E.z],
        N: [N.x, N.y, N.z],
        U: [U.x, U.y, U.z],
        cosRot: Math.cos(p.rot * DEG),
        sinRot: Math.sin(p.rot * DEG),
        omega: sp.cruise / p.a, // rad/s along the pattern
        zMid,
        zAmp: (def.zMax - def.zMin) / 2 - 12,
        seed: rand() * 100,
        t: rand() * 500,
        driftX: 0,
        driftY: 0,
        driftTargetX: 0,
        driftTargetY: 0,
        accDt: 0,
        tick: index,
        awake: n,
        sphere: new Cesium.BoundingSphere(Cartesian3.fromDegrees(def.lon, def.lat, def.base + zMid), extent),
        birds: [],
      };
      anchorAt(f, f.t, anchorA);
      const ah = anchorHeading(f);
      for (let i = 0; i < n; i++) {
        const leader = i === 0;
        const r = leader ? 0 : sp.slotSpread * Math.sqrt(rand());
        const a = rand() * TAU;
        const b = {
          flock: f,
          i,
          bb: null,
          // slot relative to the anchor: x forward, y left, z up
          sx: leader ? 0 : r * Math.cos(a) - sp.slotSpread * 0.4,
          sy: leader ? 0 : r * Math.sin(a),
          sz: leader ? 0 : (rand() - 0.5) * 24,
          orbR: leader ? 0 : sp.orbit[0] + rand() * (sp.orbit[1] - sp.orbit[0]),
          orbW: (rand() < 0.5 ? -1 : 1) * (0.25 + rand() * 0.35),
          orbP: rand() * TAU,
          nzW: 0.2 + rand() * 0.3,
          nzP: rand() * TAU,
          x: 0,
          y: 0,
          z: 0,
          vx: 0,
          vy: 0,
          vz: 0,
          heading: ah,
          bank: 0,
          cyc: rand(),
          hz: sp.flapHz * (0.9 + rand() * 0.2),
          flapping: true,
          burst: rand() * 3,
          gap: 3 + rand() * 6,
          soar: false,
          soarTimer: 20 + rand() * 60,
          soarR: 0,
          soarW: 0,
          soarP: 0,
          soarZ: 0,
          rx: (rand() - 0.5) * p.a,
          ry: (rand() - 0.5) * p.b,
          alpha: 1,
          want: true,
          sleeping: false,
          frame: -1,
          view: VIEW_PLAN,
        };
        // Start on the slot, flying with the anchor.
        slotTarget(f, b, anchorA, ah);
        b.x = b.tx;
        b.y = b.ty;
        b.z = b.tz;
        b.vx = Math.cos(ah) * sp.cruise;
        b.vy = Math.sin(ah) * sp.cruise;
        f.birds.push(b);
      }
      return f;
    }

    // ---- anchor (virtual leader) path in the flock's ENU frame ----
    function anchorAt(f, t, out) {
      const p = f.def.pattern;
      const w = f.omega;
      const mod = 1 + 0.18 * Math.sin(t * 0.013 + f.seed); // the loop slowly breathes
      let u;
      let v;
      if (p.type === 'circle') {
        u = p.a * mod * Math.cos(w * t);
        v = p.b * mod * Math.sin(w * t);
      } else if (p.type === 'figure8') {
        u = p.a * mod * Math.sin(w * t);
        v = p.b * mod * Math.sin(2 * w * t);
      } else {
        // meander: two incommensurate sines per axis
        u = (p.a * mod * (Math.sin(w * t) + 0.45 * Math.sin(2.3 * w * t + 1.1))) / 1.45;
        v = (p.b * (Math.cos(0.8 * w * t) + 0.4 * Math.sin(1.7 * w * t + 2.0))) / 1.4;
      }
      // Slow wander of the loop centre plus the wind drift.
      const cx = 35 * Math.sin(t * 0.007 + f.seed * 2) + f.driftX;
      const cy = 35 * Math.cos(t * 0.009 + f.seed) + f.driftY;
      out.x = cx + u * f.cosRot - v * f.sinRot;
      out.y = cy + u * f.sinRot + v * f.cosRot;
      if (f.def.wall) out.x = Math.min(out.x, f.def.wall.east - 45);
      const wz = TAU / 95;
      out.z = f.zMid + f.zAmp * (0.75 * Math.sin(wz * t + f.seed) + 0.25 * Math.sin(2.7 * wz * t));
      return out;
    }

    // Anchor velocity by central difference (stored in f.avx/avy/avz).
    function anchorVelocity(f) {
      const h = 0.25;
      anchorAt(f, f.t + h, anchorB);
      const bx = anchorB.x;
      const by = anchorB.y;
      const bz = anchorB.z;
      anchorAt(f, f.t - h, anchorB);
      f.avx = (bx - anchorB.x) / (2 * h);
      f.avy = (by - anchorB.y) / (2 * h);
      f.avz = (bz - anchorB.z) / (2 * h);
    }

    function anchorHeading(f) {
      anchorVelocity(f);
      return Math.atan2(f.avy, f.avx);
    }

    // Target position (b.tx/ty/tz) and velocity (b.tvx/tvy/tvz) for one bird.
    function slotTarget(f, b, anchor, ah) {
      const t = f.t;
      if (!b.want) {
        // Going to roost: glide down to the water / ground and settle.
        b.tx = b.rx;
        b.ty = b.ry;
        b.tz = f.sp.roostZ;
        b.tvx = b.tvy = b.tvz = 0;
        return;
      }
      if (b.soar) {
        const a = b.soarP + t * b.soarW;
        b.tx = f.driftX + b.soarR * Math.cos(a);
        b.ty = f.driftY + b.soarR * Math.sin(a);
        b.tz = b.soarZ + 10 * Math.sin(t * 0.05 + b.nzP);
        b.tvx = -b.soarR * b.soarW * Math.sin(a);
        b.tvy = b.soarR * b.soarW * Math.cos(a);
        b.tvz = 0;
        return;
      }
      const ch = Math.cos(ah);
      const sh = Math.sin(ah);
      const o = b.orbP + t * b.orbW;
      const co = Math.cos(o);
      const so = Math.sin(o);
      const lx = b.sx + b.orbR * co;
      const ly = b.sy + b.orbR * so;
      const dlx = -b.orbR * b.orbW * so;
      const dly = b.orbR * b.orbW * co;
      b.tx = anchor.x + lx * ch - ly * sh;
      b.ty = anchor.y + lx * sh + ly * ch;
      b.tz = anchor.z + b.sz + 4 * Math.sin(t * b.nzW + b.nzP);
      b.tvx = f.avx + dlx * ch - dly * sh;
      b.tvy = f.avy + dlx * sh + dly * ch;
      b.tvz = f.avz;
    }

    // ---- simulation step for one flock ----
    function updateFlock(f, dt) {
      const sp = f.sp;
      f.t += dt;
      // Ease the wind drift in slowly.
      const k = Math.min(1, dt * 0.05);
      f.driftX += (f.driftTargetX - f.driftX) * k;
      f.driftY += (f.driftTargetY - f.driftY) * k;

      anchorAt(f, f.t, anchorA);
      anchorVelocity(f);
      const ah = Math.atan2(f.avy, f.avx);
      const birds = f.birds;
      const n = birds.length;
      const sep = sp.separation;
      const sep2 = sep * sep;
      let awake = 0;

      for (let i = 0; i < n; i++) {
        const b = birds[i];
        if (b.sleeping) {
          if (!b.want) continue;
          // Wake up: take off from the roost.
          b.sleeping = false;
          b.x = b.rx;
          b.y = b.ry;
          b.z = sp.roostZ;
          b.vx = Math.cos(ah) * sp.minSpeed;
          b.vy = Math.sin(ah) * sp.minSpeed;
          b.vz = 2;
          b.alpha = 0;
          b.bb.show = true;
        }
        awake++;

        // Occasionally break away to soar higher in wide circles (gulls only).
        b.soarTimer -= dt;
        if (b.soarTimer <= 0) {
          if (b.soar) {
            b.soar = false;
            b.soarTimer = 30 + Math.random() * 60;
          } else if (i > 0 && Math.random() < sp.soarChance * 4) {
            b.soar = true;
            b.soarTimer = 25 + Math.random() * 35;
            b.soarR = Math.max(f.def.pattern.a, 150) * (0.6 + Math.random() * 0.6);
            b.soarW = ((Math.random() < 0.5 ? -1 : 1) * sp.cruise) / b.soarR;
            b.soarP = Math.atan2(b.y - f.driftY, b.x - f.driftX);
            b.soarZ = f.def.zMax + 25 + Math.random() * 60;
          } else {
            b.soarTimer = 20 + Math.random() * 40;
          }
        }

        slotTarget(f, b, anchorA, ah);

        // Spring towards the target + damping towards its velocity
        // (= cohesion + alignment with the leader).
        const kp = b.want ? 0.22 : 0.08;
        const kd = b.want ? 0.9 : 0.5;
        let ax = kp * (b.tx - b.x) + kd * (b.tvx - b.vx);
        let ay = kp * (b.ty - b.y) + kd * (b.tvy - b.vy);
        let az = kp * (b.tz - b.z) + kd * (b.tvz - b.vz);

        // Separation from a few neighbours (index window keeps this O(n)).
        for (let j = 1; j <= 3 && j < n; j++) {
          const o = birds[(i + j) % n];
          if (o.sleeping) continue;
          const dx = b.x - o.x;
          const dy = b.y - o.y;
          const dz = b.z - o.z;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < sep2 && d2 > 1e-4) {
            const d = Math.sqrt(d2);
            const push = ((sep - d) / sep) * 5;
            ax += (dx / d) * push;
            ay += (dy / d) * push;
            az += (dz / d) * push * 0.5;
          }
        }
        // Stay off the water / ground while flying.
        if (b.want && b.z < 8) az += (8 - b.z) * 0.8;
        // Keep out of tall buildings next to some hotspots.
        const wall = f.def.wall;
        if (wall && b.x > wall.east && b.z < wall.top) ax -= (b.x - wall.east) * 0.8;

        // Limit acceleration.
        const am = Math.hypot(ax, ay, az);
        if (am > 6) {
          ax *= 6 / am;
          ay *= 6 / am;
          az *= 6 / am;
        }
        b.vx += ax * dt;
        b.vy += ay * dt;
        b.vz += az * dt;
        b.vz = clamp(b.vz, -6, 5);

        // Speed limits (no stalling in flight; landing birds may slow right down).
        const vs = Math.hypot(b.vx, b.vy, b.vz);
        const vmin = b.want ? sp.minSpeed : 2;
        if (vs > sp.maxSpeed) {
          const s = sp.maxSpeed / vs;
          b.vx *= s;
          b.vy *= s;
          b.vz *= s;
        } else if (vs < vmin) {
          if (vs < 1e-3) {
            b.vx = Math.cos(b.heading) * vmin;
            b.vy = Math.sin(b.heading) * vmin;
          } else {
            const s = vmin / vs;
            b.vx *= s;
            b.vy *= s;
            b.vz *= s;
          }
        }
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        b.z += b.vz * dt;

        // Heading and banking (bank from the turn rate, positive = left turn).
        const hs = Math.hypot(b.vx, b.vy);
        if (hs > 0.5) {
          const h = Math.atan2(b.vy, b.vx);
          let dh = h - b.heading;
          if (dh > Math.PI) dh -= TAU;
          else if (dh < -Math.PI) dh += TAU;
          const yawRate = dt > 0 ? dh / dt : 0;
          const bankTarget = clamp(Math.atan((hs * yawRate) / 9.81), -0.6, 0.6);
          b.bank += (bankTarget - b.bank) * Math.min(1, dt * 3);
          b.heading = h;
        }

        // Flap when climbing, speeding up, during random bursts; otherwise glide.
        b.burst -= dt;
        if (b.burst < -b.gap) {
          b.burst = 1 + Math.random() * 3 * (1 - sp.glidiness);
          b.gap = (2 + Math.random() * 8) * sp.glidiness;
        }
        const accel = hs > 0.1 ? (ax * b.vx + ay * b.vy) / hs : 0;
        b.flapping = b.vz > 0.6 || accel > 1.2 || b.burst > 0 || (!b.want && b.z < 4);
        if (b.flapping || b.cyc > 0) {
          b.cyc += dt * b.hz;
          if (b.cyc >= 1) b.cyc = b.flapping ? b.cyc % 1 : 0; // finish the beat before gliding
        }

        // Fade in on take-off, out while settling to roost.
        const want = b.want ? 1 : 0;
        if (b.alpha !== want) {
          b.alpha = b.want ? Math.min(1, b.alpha + dt * 0.5) : Math.max(0, b.alpha - dt * 0.16);
          scratchColor.red = sp.tint[0];
          scratchColor.green = sp.tint[1];
          scratchColor.blue = sp.tint[2];
          scratchColor.alpha = b.alpha;
          b.bb.color = scratchColor;
          if (!b.want && b.alpha <= 0) {
            b.sleeping = true;
            b.soar = false;
            b.bb.show = false;
            awake--;
            continue;
          }
        }
      }
      f.awake = awake;
    }

    // ---- per-frame: write positions, choose sprite view + rotation ----
    function setFrame(b, idx) {
      if (b.frame === idx) return;
      const cache = collection.billboardTextureCache;
      const tex = cache && cache.get(spriteIds[idx]);
      if (tex && tex.ready && typeof b.bb.setImageTexture === 'function') {
        // Synchronous switch to an atlas image that is already loaded.
        b.bb.setImageTexture(tex);
      } else {
        b.bb.setImage(spriteIds[idx], sprites[idx]);
      }
      b.frame = idx;
    }

    // Eye-space coordinates of the bird being drawn (set in drawFlock).
    let eyeX = 0;
    let eyeY = 0;
    let eyeZ = 1;
    const tmpA = [0, 0];
    const tmpB = [0, 0];

    // Screen-space direction of world direction d at the current bird:
    // d(X/Z, Y/Z) ∝ (dX·Z − X·dZ, dY·Z − Y·dZ)  (perspective-correct).
    function project(dx, dy, dz, out) {
      const dX = dx * camRight.x + dy * camRight.y + dz * camRight.z;
      const dY = dx * camUp.x + dy * camUp.y + dz * camUp.z;
      const dZ = dx * camDir.x + dy * camDir.y + dz * camDir.z;
      out[0] = dX * eyeZ - eyeX * dZ;
      out[1] = dY * eyeZ - eyeY * dZ;
    }

    function drawFlock(f) {
      const ex = f.E[0];
      const ey = f.E[1];
      const ez = f.E[2];
      const nx = f.N[0];
      const ny = f.N[1];
      const nz = f.N[2];
      const ux = f.U[0];
      const uy = f.U[1];
      const uz = f.U[2];
      const birds = f.birds;
      for (let i = 0; i < birds.length; i++) {
        const b = birds[i];
        if (b.sleeping) continue;
        // World position.
        const wx = f.ox + ex * b.x + nx * b.y + ux * b.z;
        const wy = f.oy + ey * b.x + ny * b.y + uy * b.z;
        const wz = f.oz + ez * b.x + nz * b.y + uz * b.z;
        scratchPos.x = wx;
        scratchPos.y = wy;
        scratchPos.z = wz;
        b.bb.position = scratchPos;

        // Eye-space coordinates of the bird.
        const qx = wx - camPos.x;
        const qy = wy - camPos.y;
        const qz = wz - camPos.z;
        eyeX = qx * camRight.x + qy * camRight.y + qz * camRight.z;
        eyeY = qx * camUp.x + qy * camUp.y + qz * camUp.z;
        eyeZ = qx * camDir.x + qy * camDir.y + qz * camDir.z;
        if (eyeZ < 1) continue; // behind the camera: skip the view maths

        const hx = Math.cos(b.heading);
        const hy = Math.sin(b.heading);
        // heading as a world vector
        const hwx = ex * hx + nx * hy;
        const hwy = ey * hx + ny * hy;
        const hwz = ez * hx + nz * hy;

        const qlen = Math.hypot(qx, qy, qz) || 1;
        const qUp = (qx * ux + qy * uy + qz * uz) / qlen; // < 0: camera above the bird
        // Horizontal view direction · heading: 1 = flying straight towards/away.
        const vhx = qx / qlen - qUp * ux;
        const vhy = qy / qlen - qUp * uy;
        const vhz = qz / qlen - qUp * uz;
        const vhl = Math.hypot(vhx, vhy, vhz) || 1;
        const along = Math.abs((vhx * hwx + vhy * hwy + vhz * hwz) / vhl);

        // Pick a view, with hysteresis so birds don't flicker between views.
        const steep = Math.abs(qUp);
        let view;
        if (steep > (b.view === VIEW_PLAN ? 0.55 : 0.62)) view = VIEW_PLAN;
        else if (along > (b.view === VIEW_FRONT ? 0.72 : 0.8)) view = VIEW_FRONT;
        else view = VIEW_SIDE_R; // left/right decided below

        let rot;
        if (view === VIEW_PLAN) {
          project(hwx, hwy, hwz, tmpA);
          rot = Math.atan2(-tmpA[0], tmpA[1]); // image up -> heading
        } else {
          project(ux, uy, uz, tmpB); // world up on screen
          const ul = Math.hypot(tmpB[0], tmpB[1]) || 1;
          const usx = tmpB[0] / ul;
          const usy = tmpB[1] / ul;
          if (view === VIEW_SIDE_R) {
            project(hwx, hwy, hwz, tmpA);
            const across = tmpA[0] * usy - tmpA[1] * usx; // > 0: heading to screen right
            if (across < 0) view = VIEW_SIDE_L;
            const climb = clamp(Math.atan2(b.vz, Math.hypot(b.vx, b.vy)), -0.45, 0.45);
            rot = Math.atan2(-usx, usy) + (across >= 0 ? climb : -climb);
          } else {
            // Front: image x -> banked wing axis, image up kept towards world up.
            const cb = Math.cos(b.bank);
            const sb = Math.sin(b.bank);
            // right wing = heading × up = E*hy − N*hx (in ENU), banked about the heading
            const rwx = cb * (ex * hy - nx * hx) + sb * ux;
            const rwy = cb * (ey * hy - ny * hx) + sb * uy;
            const rwz = cb * (ez * hy - nz * hx) + sb * uz;
            project(rwx, rwy, rwz, tmpA);
            rot = Math.atan2(tmpA[1], tmpA[0]);
            if (-Math.sin(rot) * usx + Math.cos(rot) * usy < 0) rot += Math.PI;
          }
        }
        b.view = view === VIEW_SIDE_L ? VIEW_SIDE_R : view;
        b.bb.rotation = rot;

        const k = b.cyc > 0 || b.flapping ? (Math.floor(b.cyc * FLAP_FRAMES) + 6) % FLAP_FRAMES : GLIDE_FRAME;
        if (texturesReady) setFrame(b, view * FRAMES_PER_VIEW + k);
      }
    }

    function checkTextures() {
      const cache = collection.billboardTextureCache;
      if (!cache) {
        texturesReady = true; // unknown Cesium version: fall back to setImage
        return;
      }
      texturesReady = spriteIds.every((id) => cache.get(id)?.ready);
    }

    // ---- frame loop ----
    function onPreRender() {
      if (!collection) return;
      const now = performance.now();
      let dt = (now - lastTime) / 1000;
      lastTime = now;
      // First frame after a pause (nothing was animating): don't jump ahead.
      if (!animating || !(dt > 0) || dt > 1) dt = 1 / 30;

      const cam = scene.camera;
      Cartesian3.clone(cam.positionWC, camPos);
      Cartesian3.clone(cam.rightWC, camRight);
      Cartesian3.clone(cam.upWC, camUp);
      Cartesian3.clone(cam.directionWC, camDir);
      const cull = cam.frustum.computeCullingVolume(camPos, camDir, camUp);
      if (!texturesReady) checkTextures();

      let anyActive = false;
      for (const f of flocks) {
        if (!f.awake) continue;
        const dist = Cartesian3.distance(camPos, f.sphere.center);
        if (dist > ACTIVE_RANGE + f.sphere.radius) continue;
        if (cull.computeVisibility(f.sphere) === Cesium.Intersect.OUTSIDE) continue;
        anyActive = true;
        // Far flocks are only a few pixels big: update them less often.
        const every = dist > 2500 ? 3 : dist > 1200 ? 2 : 1;
        f.accDt += dt;
        if (++f.tick % every !== 0) continue;
        updateFlock(f, Math.min(f.accDt, 0.25));
        f.accDt = 0;
        drawFlock(f);
      }
      if (anyActive !== animating) {
        animating = anyActive;
        render.setAnimating('birds', animating);
      }
    }

    // ---- build / teardown ----
    function teardown() {
      removePreRender?.();
      removePreRender = null;
      if (collection) scene.primitives.remove(collection); // also destroys it
      collection = null;
      flocks = [];
      texturesReady = false;
      animating = false;
      render.setAnimating('birds', false);
      render.request();
    }

    function build() {
      teardown();
      const count = Math.round(settings.get('birds.count') || 0);
      if (!settings.get('birds.enabled') || count <= 0) {
        setStatus(settings.get('birds.enabled') ? 'Set the number of birds above zero to see them.' : '');
        return;
      }
      if (!sprites) {
        sprites = drawSprites();
        sprites.forEach((_, i) => spriteIds.push(`birds-sprite-${i}`));
      }
      collection = new Cesium.BillboardCollection();
      collection.keepInFirstPerson = true; // stays visible in web-slinging mode (not a marker layer)
      scene.primitives.add(collection);

      // Hidden template billboards load every sprite into the texture atlas
      // once, so birds can later switch frames synchronously.
      const home = Cartesian3.fromDegrees(FLOCKS[0].lon, FLOCKS[0].lat, FLOCKS[0].base + 50);
      sprites.forEach((canvas, i) => collection.add({ show: false, position: home, image: canvas, imageId: spriteIds[i] }));

      const counts = splitCount(Math.min(400, count));
      flocks = FLOCKS.map((def, i) => buildFlock(def, counts[i], i)).filter((f) => f.birds.length);
      const scaleByDistance = new Cesium.NearFarScalar(120, 1.0, 2500, 3.0);
      const ddc = new Cesium.DistanceDisplayCondition(0, DISPLAY_FAR);
      for (const f of flocks) {
        const tint = new Color(f.sp.tint[0], f.sp.tint[1], f.sp.tint[2], 1);
        for (const b of f.birds) {
          b.bb = collection.add({
            position: Cartesian3.fromDegrees(f.def.lon, f.def.lat, f.def.base + f.zMid),
            image: sprites[GLIDE_FRAME],
            imageId: spriteIds[GLIDE_FRAME],
            width: f.sp.size,
            height: f.sp.size,
            sizeInMeters: true,
            color: tint,
            scaleByDistance,
            distanceDisplayCondition: ddc,
            id: b, // lets the pick handler find the bird
          });
          b.frame = GLIDE_FRAME;
        }
      }
      applyEnv();
      // Birds that should not be out right now start asleep (no fade-out on load).
      for (const f of flocks) {
        for (const b of f.birds) {
          if (b.want) continue;
          b.sleeping = true;
          b.alpha = 0;
          b.bb.show = false;
        }
        f.awake = f.birds.filter((b) => b.want).length;
      }
      lastTime = 0;
      removePreRender = scene.preRender.addEventListener(onPreRender);
      render.request();
    }

    const scheduleBuild = () => {
      clearTimeout(rebuildTimer);
      rebuildTimer = setTimeout(build, 200); // the count slider fires on every step
    };
    // A preset changes both keys at once: debounce so we only build once.
    settings.onChange('birds.enabled', (on) => {
      if (on) return scheduleBuild();
      clearTimeout(rebuildTimer);
      teardown();
      setStatus('');
    });
    settings.onChange('birds.count', () => settings.get('birds.enabled') && scheduleBuild());
    if (settings.get('birds.enabled')) build();

    // ---- picking: info card for a clicked bird ----
    events.on('pick', (picked) => {
      if (!collection || !picked || picked.collection !== collection || !picked.id?.flock) return;
      const b = picked.id;
      const f = b.flock;
      const sp = f.sp;
      const speed = Math.round(Math.hypot(b.vx, b.vy, b.vz) * 3.6);
      const over = f.def.species === 'gull' && f.def.id !== 'sefton' ? 'the water' : 'the ground';
      ui.showInfo({
        title: sp.name,
        html:
          `<p><em>${ui.escape(sp.latin)}</em></p><p>${ui.escape(sp.about)}</p>` +
          ui.propertiesTable({
            Flock: f.def.name,
            Height: `about ${Math.max(0, Math.round(b.z))} m above ${over}`,
            Speed: `${speed} km/h`,
            Doing: b.soar ? 'soaring' : b.flapping ? 'flapping' : 'gliding',
          }),
      });
    });
  },
};
