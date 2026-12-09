// First-person arms for web-slinging mode, drawn with three.js on a
// transparent canvas laid over Cesium's canvas (the usual FPS "viewmodel"
// trick: the arms never clip into walls and always draw on top).
//
// Everything here is in camera space: the three.js camera sits at the origin
// looking down -Z with +Y up, and the game passes targets already converted
// into that space. The game keeps the three.js field of view equal to
// Cesium's, so world-space things (the web) line up with the arms.
//
// Each arm: a tapered forearm in a hex-weave suit, armour plates, a wrist
// cuff and a web launcher on the back of the wrist (the web leaves from its
// barrel), and a gloved hand with jointed fingers and thumb.

import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

const FWD = new THREE.Vector3(0, 0, -1);
const damp = (a, b, lambda, dt) => a + (b - a) * (1 - Math.exp(-lambda * dt));
const smooth = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

// Arm placement presets for the right arm (x is mirrored for the left).
// elbow: camera-space position, dir: forearm direction, hand: finger pose,
// roll: twist about the forearm (negative turns the palm inwards).
const POSES = {
  rest: { elbow: [0.25, -0.34, -0.1], dir: [-0.08, 0.42, -1], roll: -0.3, wrist: 0.12, curl: 0.62, claw: 0.2, spread: 0.08, thumb: 0.55 },
  run: { elbow: [0.24, -0.34, -0.08], dir: [-0.12, 0.4, -1], roll: -1.0, wrist: 0.05, curl: 0.95, claw: 0, spread: 0, thumb: 0.9 },
  air: { elbow: [0.3, -0.31, -0.1], dir: [0.25, 0.42, -1], roll: 0.25, wrist: -0.25, curl: 0.12, claw: 0.35, spread: 0.85, thumb: 0.1 },
  dive: { elbow: [0.22, -0.56, 0.08], dir: [-0.05, -0.15, -1], roll: 0.1, wrist: 0.2, curl: 0.15, claw: 0, spread: 0, thumb: 0.1 },
  web: { elbow: [0.17, -0.25, -0.12], dir: [0, 0.2, -1], roll: -0.5, wrist: -0.12, curl: 1, claw: 0, spread: 0, thumb: 1 },
  flick: { elbow: [0.24, -0.32, -0.08], dir: [0.1, 0.5, -1], roll: 0.2, wrist: -0.45, curl: 0, claw: 0.1, spread: 1, thumb: 0 },
};

const FINGERS = [
  // x, base z, segment lengths, radius, spread direction (index leans to the thumb side)
  { x: -0.028, z: -0.089, len: [0.044, 0.026, 0.021], r: 0.0092, sd: -1 },
  { x: -0.0095, z: -0.092, len: [0.048, 0.029, 0.022], r: 0.0096, sd: -0.33 },
  { x: 0.0095, z: -0.09, len: [0.045, 0.027, 0.021], r: 0.0091, sd: 0.33 },
  { x: 0.0275, z: -0.084, len: [0.036, 0.021, 0.018], r: 0.0082, sd: 1 },
];

function hexTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#1c1a24';
  g.fillRect(0, 0, 256, 256);
  const r = 9;
  const w = Math.sqrt(3) * r;
  g.lineWidth = 1.4;
  for (let row = -1; row < 256 / (r * 1.5) + 1; row++) {
    for (let col = -1; col < 256 / w + 1; col++) {
      const cx = col * w + (row % 2 ? w / 2 : 0);
      const cy = row * r * 1.5;
      g.strokeStyle = (row * 7 + col * 3) % 23 === 0 ? '#3d3566' : '#2a2834';
      g.beginPath();
      for (let i = 0; i <= 6; i++) {
        const a = Math.PI / 6 + (i * Math.PI) / 3;
        const x = cx + Math.cos(a) * r;
        const y = cy + Math.sin(a) * r;
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(3, 5);
  t.anisotropy = 4;
  return t;
}

function glowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.18, 'rgba(235,232,255,0.95)');
  gr.addColorStop(0.45, 'rgba(140,128,255,0.45)');
  gr.addColorStop(1, 'rgba(99,91,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function createViewModel(container) {
  const canvas = document.createElement('canvas');
  canvas.className = 'ws-viewmodel';
  container.appendChild(canvas);

  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'high-performance' });
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.01, 30);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  pmrem.dispose();

  const hemi = new THREE.HemisphereLight(0xcfdcff, 0x3b3542, 0.7);
  const sun = new THREE.DirectionalLight(0xfff3e0, 2.4);
  const rim = new THREE.DirectionalLight(0x8f84ff, 0.9); // brand-purple kicker from behind
  rim.position.set(-0.4, 0.6, 1);
  scene.add(hemi, sun, sun.target, rim, rim.target);

  // ---- materials ----
  const hex = hexTexture();
  const suitMat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: hex, roughness: 0.8, metalness: 0.15 });
  const gloveMat = new THREE.MeshStandardMaterial({ color: 0x1a1920, roughness: 0.5, metalness: 0.25 });
  const armorMat = new THREE.MeshStandardMaterial({ color: 0x34323f, roughness: 0.3, metalness: 0.85 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x111016, roughness: 0.6, metalness: 0.5 });
  const trimMat = new THREE.MeshStandardMaterial({ color: 0x635bff, roughness: 0.28, metalness: 0.7, emissive: 0x231d70, emissiveIntensity: 0.6 });

  // ---- shared geometry ----
  // Forearm: muscled near the elbow, tapering to the wrist (radius along its length).
  const FORE_LEN = 0.34;
  const foreR = (t) => 0.034 + 0.012 * Math.sin(Math.PI * Math.min(1, t * 1.25 + 0.15)) + 0.006 * (1 - t);
  const foreGeo = new THREE.LatheGeometry(
    Array.from({ length: 16 }, (_, i) => new THREE.Vector2(foreR(i / 15), (i / 15) * FORE_LEN)),
    32,
  )
    .rotateX(-Math.PI / 2)
    .translate(0, 0, 0);
  const elbowGeo = new THREE.SphereGeometry(foreR(0), 20, 14);
  const plateGeo = new RoundedBoxGeometry(0.044, 0.011, 0.072, 2, 0.005);
  const stripGeo = new THREE.BoxGeometry(0.003, 0.005, 0.15);
  const cuffGeo = new THREE.TorusGeometry(0.037, 0.0065, 10, 32);
  const cuffGlowGeo = new THREE.TorusGeometry(0.0385, 0.0022, 8, 32);
  const housingGeo = new RoundedBoxGeometry(0.042, 0.024, 0.105, 3, 0.008);
  const ventGeo = new RoundedBoxGeometry(0.03, 0.006, 0.014, 1, 0.002);
  const lightStripGeo = new THREE.BoxGeometry(0.003, 0.005, 0.085);
  const barrelGeo = new THREE.CylinderGeometry(0.0085, 0.0105, 0.05, 18).rotateX(-Math.PI / 2);
  const muzzleGeo = new THREE.TorusGeometry(0.0095, 0.0024, 8, 24);
  const canisterGeo = new THREE.CylinderGeometry(0.0075, 0.0075, 0.036, 14).rotateZ(Math.PI / 2);
  const palmGeo = new RoundedBoxGeometry(0.084, 0.03, 0.09, 3, 0.012);
  const backPlateGeo = new RoundedBoxGeometry(0.068, 0.01, 0.05, 2, 0.004);
  const knuckleGeo = new RoundedBoxGeometry(0.082, 0.013, 0.022, 2, 0.005);
  const capsule = new Map();
  const capsuleGeo = (r, len) => {
    const k = `${r}|${len}`;
    if (!capsule.has(k)) capsule.set(k, new THREE.CapsuleGeometry(r, Math.max(0.001, len - r * 0.6), 4, 12).rotateX(-Math.PI / 2).translate(0, 0, -len / 2));
    return capsule.get(k);
  };
  const tipGeo = new RoundedBoxGeometry(0.016, 0.006, 0.014, 1, 0.002);
  const glowTex = glowTexture();

  function mesh(geo, mat, parent, x = 0, y = 0, z = 0) {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    parent.add(m);
    return m;
  }

  function buildArm(side) {
    const glowMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.6, 0.55, 1).multiplyScalar(3), toneMapped: false });
    const root = new THREE.Group();
    const mirror = new THREE.Group();
    mirror.scale.x = side; // the left arm is the right one mirrored
    const roll = new THREE.Group();
    root.add(mirror);
    mirror.add(roll);

    const fore = mesh(foreGeo, suitMat, roll);
    fore.scale.y = 0.88;
    mesh(elbowGeo, suitMat, roll).scale.y = 0.88;
    const rAt = (z) => foreR(-z / FORE_LEN);
    for (const z of [-0.05, -0.125]) {
      const p = mesh(plateGeo, armorMat, roll, 0, rAt(z) * 0.88 + 0.003, z);
      p.rotation.x = 0.1;
    }
    for (const x of [-1, 1]) mesh(stripGeo, trimMat, roll, x * rAt(-0.12) * 0.8, rAt(-0.12) * 0.5, -0.12).rotation.z = x * 0.75;
    const cuff = mesh(cuffGeo, trimMat, roll, 0, 0, -0.33);
    cuff.scale.y = 0.88;
    const cuffGlow = mesh(cuffGlowGeo, glowMat, roll, 0, 0, -0.312);
    cuffGlow.scale.y = 0.88;

    // Launcher on the back of the wrist.
    const launcher = new THREE.Group();
    launcher.position.set(0, 0.045, -0.27);
    roll.add(launcher);
    mesh(housingGeo, armorMat, launcher);
    mesh(ventGeo, darkMat, launcher, 0, 0.0145, 0.025);
    mesh(ventGeo, darkMat, launcher, 0, 0.0145, 0.005);
    for (const x of [-1, 1]) mesh(lightStripGeo, glowMat, launcher, x * 0.0255, 0.002, -0.005);
    mesh(barrelGeo, darkMat, launcher, 0, 0.002, -0.075);
    mesh(muzzleGeo, glowMat, launcher, 0, 0.002, -0.1);
    mesh(canisterGeo, glowMat, launcher, 0.028, -0.006, 0.02).scale.set(1, 0.7, 0.7);
    const nozzle = new THREE.Object3D();
    nozzle.position.set(0, 0.002, -0.104);
    launcher.add(nozzle);

    // Muzzle flash: a glow sprite and an expanding ring at the barrel.
    const flash = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: glowTex, color: 0xffffff, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity: 0, toneMapped: false }),
    );
    flash.position.set(0, 0, -0.03);
    nozzle.add(flash);
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.8, 1, 32),
      new THREE.MeshBasicMaterial({ color: 0xc8c2ff, blending: THREE.AdditiveBlending, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }),
    );
    ring.position.set(0, 0, -0.02);
    nozzle.add(ring);

    // Hand.
    const wrist = new THREE.Group();
    wrist.position.z = -0.333;
    roll.add(wrist);
    mesh(palmGeo, gloveMat, wrist, 0, 0, -0.047);
    mesh(backPlateGeo, armorMat, wrist, 0, 0.0165, -0.038);
    mesh(knuckleGeo, armorMat, wrist, 0, 0.013, -0.084);
    const fingers = FINGERS.map((f) => {
      const segs = [];
      let parent = wrist;
      let z = f.z;
      for (let i = 0; i < 3; i++) {
        const g = new THREE.Group();
        g.position.set(i === 0 ? f.x : 0, i === 0 ? 0.002 : 0, z);
        parent.add(g);
        const r = f.r * (1 - i * 0.07);
        mesh(capsuleGeo(r, f.len[i]), gloveMat, g);
        if (i === 1) mesh(tipGeo, armorMat, g, 0, r * 0.85, -f.len[i] * 0.5);
        segs.push(g);
        parent = g;
        z = -f.len[i];
      }
      return { segs, f };
    });
    const thumbBase = new THREE.Group();
    thumbBase.position.set(-0.036, -0.01, -0.028);
    wrist.add(thumbBase);
    const thumb = [];
    {
      let parent = thumbBase;
      let z = 0;
      for (const [i, len] of [0.04, 0.03, 0.024].entries()) {
        const g = new THREE.Group();
        g.position.z = z;
        parent.add(g);
        mesh(capsuleGeo(0.0105 * (1 - i * 0.08), len), gloveMat, g);
        thumb.push(g);
        parent = g;
        z = -len;
      }
    }

    // Near part of this arm's web, drawn here with real perspective thickness.
    const SEG = 18;
    const segGeo = new THREE.CylinderGeometry(1, 1, 1, 8, 1, true);
    const webCore = new THREE.InstancedMesh(segGeo, new THREE.MeshBasicMaterial({ color: 0xf4f2ff, toneMapped: false }), SEG);
    const webGlow = new THREE.InstancedMesh(
      segGeo,
      new THREE.MeshBasicMaterial({ color: 0x8c80ff, transparent: true, opacity: 0.28, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
      SEG,
    );
    webCore.frustumCulled = webGlow.frustumCulled = false;
    webCore.visible = webGlow.visible = false;
    scene.add(webCore, webGlow);

    scene.add(root);
    const p = POSES.rest;
    return {
      side,
      root,
      roll,
      wrist,
      fingers,
      thumbBase,
      thumb,
      nozzle,
      flash,
      ring,
      glowMat,
      webCore,
      webGlow,
      SEG,
      // animated state
      elbow: new THREE.Vector3(p.elbow[0] * side, p.elbow[1] - 0.35, p.elbow[2]),
      dir: new THREE.Vector3(p.dir[0] * side, p.dir[1], p.dir[2]).normalize(),
      rollA: p.roll,
      wristA: p.wrist,
      curl: p.curl,
      claw: p.claw,
      spread: p.spread,
      thumbC: p.thumb,
      recoil: 0,
      recoilV: 0,
      fireT: 9,
      flickT: 9,
      glow: new THREE.Color(0.6, 0.55, 1),
      glowLevel: 0,
    };
  }

  const arms = [buildArm(-1), buildArm(1)];

  // ---- per-frame animation ----
  const tmpV = new THREE.Vector3();
  const tmpV2 = new THREE.Vector3();
  const tmpQ = new THREE.Quaternion();
  const ident = new THREE.Quaternion();
  const COL_READY = new THREE.Color(0.62, 0.56, 1.0);
  const COL_ATTACHED = new THREE.Color(0.06, 0.95, 0.52);
  const COL_IDLE = new THREE.Color(0.35, 0.32, 0.7);
  const COL_FLASH = new THREE.Color(1, 1, 1);
  let clock = 0;
  let introT = 0;
  const sway = new THREE.Vector2();

  function clampDir(out, maxAngle) {
    // Keep the hand on screen: limit how far the arm may point from "ahead, slightly up".
    tmpV2.set(0, 0.12, -1).normalize();
    const a = out.angleTo(tmpV2);
    if (a > maxAngle) {
      tmpQ.setFromUnitVectors(tmpV2, out);
      ident.identity();
      ident.slerp(tmpQ, maxAngle / a);
      out.copy(tmpV2).applyQuaternion(ident);
    }
    return out;
  }

  /**
   * Animate one frame.
   * state: {
   *   arms: [{ mode: 'rest'|'run'|'air'|'dive'|'web', target: Vector3|null (camera space),
   *            tension: 0..1, fired: bool, released: bool, ready: bool }, x2 (left, right)],
   *   runPhase, look: { dx, dy } (radians this frame), bob, charge 0..1
   * }
   */
  function animate(dt, state) {
    clock += dt;
    introT += dt;
    sway.x = damp(sway.x, Math.max(-0.08, Math.min(0.08, -state.look.dx * 0.9)), 10, dt);
    sway.y = damp(sway.y, Math.max(-0.08, Math.min(0.08, state.look.dy * 0.9)), 10, dt);
    const intro = smooth(0, 0.9, introT);

    for (let i = 0; i < 2; i++) {
      const arm = arms[i];
      const s = arm.side;
      const inp = state.arms[i];
      if (inp.fired) {
        arm.recoilV += 9;
        arm.fireT = 0;
      }
      if (inp.released) arm.flickT = 0;
      arm.fireT += dt;
      arm.flickT += dt;

      let mode = inp.mode;
      if (mode !== 'web' && arm.flickT < 0.28) mode = 'flick';
      const pose = POSES[mode] || POSES.rest;

      // Spring recoil.
      arm.recoilV += (-260 * arm.recoil - 20 * arm.recoilV) * dt;
      arm.recoil += arm.recoilV * dt;

      // Target elbow position.
      tmpV.set(pose.elbow[0] * s, pose.elbow[1], pose.elbow[2]);
      if (mode === 'run') {
        const ph = state.runPhase + (s > 0 ? 0 : Math.PI);
        tmpV.y += Math.sin(ph) * 0.045;
        tmpV.z += Math.sin(ph) * -0.09;
      }
      if (mode === 'rest' || mode === 'air') tmpV.y += Math.sin(clock * 1.7 + s) * 0.006; // breathing
      tmpV.x += sway.x * 0.5;
      tmpV.y += sway.y * 0.5 + state.bob;
      tmpV.y -= (1 - intro) * 0.4;
      tmpV.z += arm.recoil * 0.06;
      const posRate = mode === 'web' ? 22 : mode === 'flick' ? 16 : 9;
      arm.elbow.x = damp(arm.elbow.x, tmpV.x, posRate, dt);
      arm.elbow.y = damp(arm.elbow.y, tmpV.y, posRate, dt);
      arm.elbow.z = damp(arm.elbow.z, tmpV.z, posRate, dt);

      // Target direction.
      if (mode === 'web' && inp.target) {
        tmpV.copy(inp.target).sub(arm.elbow).normalize();
        clampDir(tmpV, 0.95);
      } else {
        tmpV.set(pose.dir[0] * s, pose.dir[1], pose.dir[2]).normalize();
        if (mode === 'run') {
          const ph = state.runPhase + (s > 0 ? 0 : Math.PI);
          tmpV.y += Math.cos(ph) * 0.18;
          tmpV.normalize();
        }
      }
      tmpV.y += arm.recoil * 0.35;
      tmpV.normalize();
      const dirRate = mode === 'web' ? 26 : 10;
      tmpQ.setFromUnitVectors(arm.dir, tmpV);
      ident.identity().slerp(tmpQ, 1 - Math.exp(-dirRate * dt));
      arm.dir.applyQuaternion(ident).normalize();

      // Hand pose: on a shot the hand snaps open for a beat, then clenches on the line.
      let curl = pose.curl;
      let claw = pose.claw;
      let spread = pose.spread;
      let thumbC = pose.thumb;
      if (mode === 'web' && arm.fireT < 0.09) {
        curl = 0.05;
        claw = 0.2;
        spread = 1;
        thumbC = 0;
      }
      const handRate = mode === 'web' || mode === 'flick' ? 30 : 8;
      arm.curl = damp(arm.curl, curl, handRate, dt);
      arm.claw = damp(arm.claw, claw, handRate, dt);
      arm.spread = damp(arm.spread, spread, handRate, dt);
      arm.thumbC = damp(arm.thumbC, thumbC, handRate, dt);
      arm.rollA = damp(arm.rollA, pose.roll, 10, dt);
      arm.wristA = damp(arm.wristA, pose.wrist - arm.recoil * 0.4, 14, dt);

      // Tension tremble while hanging on a web.
      const tr = mode === 'web' ? inp.tension * 0.0035 : 0;
      arm.root.position.set(
        arm.elbow.x + Math.sin(clock * 53 + i) * tr,
        arm.elbow.y + Math.sin(clock * 47 + 2 * i) * tr,
        arm.elbow.z,
      );
      arm.root.quaternion.setFromUnitVectors(FWD, arm.dir);
      arm.roll.rotation.z = arm.rollA;
      arm.wrist.rotation.x = arm.wristA;

      for (const { segs, f } of arm.fingers) {
        segs[0].rotation.x = -(arm.curl * 1.45 + arm.claw * 0.15);
        segs[1].rotation.x = -(arm.curl * 1.7 + arm.claw * 0.75);
        segs[2].rotation.x = -(arm.curl * 1.15 + arm.claw * 0.6);
        segs[0].rotation.y = -f.sd * arm.spread * 0.2;
      }
      // Thumb: points forward and inward, and wraps across the front of the fist as it curls.
      arm.thumbBase.rotation.set(-0.25 - arm.thumbC * 0.3, 0.85 - arm.thumbC * 0.3, 0);
      arm.thumb[1].rotation.set(-arm.thumbC * 0.2, -arm.thumbC * 0.95, 0);
      arm.thumb[2].rotation.set(0, -arm.thumbC * 0.65, 0);

      // Glow: idle dim violet, bright when a target is in range, green when attached, white on a shot.
      const want = mode === 'web' ? COL_ATTACHED : inp.ready ? COL_READY : COL_IDLE;
      arm.glow.lerp(want, 1 - Math.exp(-8 * dt));
      const flashK = Math.max(0, 1 - arm.fireT / 0.15);
      tmpV2.set(arm.glow.r, arm.glow.g, arm.glow.b);
      arm.glowMat.color.copy(arm.glow).lerp(COL_FLASH, flashK).multiplyScalar((2.2 + flashK * 4) * intro);

      // Muzzle flash.
      const fk = Math.max(0, 1 - arm.fireT / 0.12);
      arm.flash.material.opacity = fk;
      arm.flash.scale.setScalar(0.03 + (1 - fk) * 0.09 + fk * 0.06);
      const rk = Math.min(1, arm.fireT / 0.2);
      arm.ring.material.opacity = (1 - rk) * 0.85;
      arm.ring.scale.setScalar(0.008 + rk * 0.06);
      arm.ring.visible = rk < 1;
      arm.flash.visible = fk > 0;
    }
    scene.updateMatrixWorld();
  }

  // Put the arms in their rest pose straight away, so a render before the
  // first animate() (the game can start paused) doesn't draw them at the eye.
  {
    const restArm = { mode: 'rest', target: null, tension: 0, fired: false, released: false, ready: false };
    animate(0, { arms: [restArm, restArm], runPhase: 0, look: { dx: 0, dy: 0 }, bob: 0 });
    introT = 0;
  }

  /** Camera-space position of the launcher barrel (where the web leaves). */
  function nozzle(i, out = new THREE.Vector3()) {
    return arms[i].nozzle.getWorldPosition(out);
  }

  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const sc = new THREE.Vector3();
  const mid = new THREE.Vector3();
  const seg = new THREE.Vector3();
  const UP = new THREE.Vector3(0, 1, 0);
  let pxPerMetreAt1 = 1000; // updated in render(): screen pixels covered by 1 m at 1 m distance

  /**
   * Near part of arm i's web, as camera-space points from the barrel outwards
   * (array of Vector3), or null to hide. Radii taper from the real web
   * thickness at the hand to the width of Cesium's line further out, so the
   * two join without a step.
   */
  function setNearWeb(i, pts, alpha = 1) {
    const arm = arms[i];
    if (!pts || pts.length < 2 || alpha <= 0.01) {
      arm.webCore.visible = arm.webGlow.visible = false;
      return;
    }
    const n = Math.min(arm.SEG, pts.length - 1);
    for (let k = 0; k < arm.SEG; k++) {
      if (k >= n) {
        m4.makeScale(0, 0, 0);
        arm.webCore.setMatrixAt(k, m4);
        arm.webGlow.setMatrixAt(k, m4);
        continue;
      }
      const a = pts[k];
      const b = pts[k + 1];
      seg.subVectors(b, a);
      const len = seg.length();
      if (len < 1e-6) {
        m4.makeScale(0, 0, 0);
        arm.webCore.setMatrixAt(k, m4);
        arm.webGlow.setMatrixAt(k, m4);
        continue;
      }
      q.setFromUnitVectors(UP, seg.divideScalar(len));
      mid.addVectors(a, b).multiplyScalar(0.5);
      const d = Math.max(0.05, -mid.z);
      const physical = 0.0045;
      const pixelMatched = (2.4 / pxPerMetreAt1) * d; // ~2.4 px radius, like Cesium's 5 px line
      const t = smooth(0.15, 1, k / n);
      const r = (physical * (1 - t) + pixelMatched * t) * alpha;
      m4.compose(mid, q, sc.set(r, len * 1.04, r));
      arm.webCore.setMatrixAt(k, m4);
      m4.compose(mid, q, sc.set(r * 3.2, len * 1.04, r * 3.2));
      arm.webGlow.setMatrixAt(k, m4);
    }
    arm.webCore.instanceMatrix.needsUpdate = true;
    arm.webGlow.instanceMatrix.needsUpdate = true;
    arm.webCore.visible = arm.webGlow.visible = true;
  }

  /**
   * Match Cesium's view and lighting, then draw.
   * view: { fovy (radians), width, height, pixelRatio }
   * light: { sunDir: [x,y,z] camera space (towards the sun), day 0..1, cloud 0..1 }
   */
  function render(view, light) {
    const w = Math.max(1, Math.round(view.width));
    const h = Math.max(1, Math.round(view.height));
    if (canvas.width !== Math.round(w * view.pixelRatio) || canvas.height !== Math.round(h * view.pixelRatio)) {
      renderer.setPixelRatio(view.pixelRatio);
      renderer.setSize(w, h, false);
    }
    camera.fov = THREE.MathUtils.radToDeg(view.fovy);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    pxPerMetreAt1 = h / (2 * Math.tan(view.fovy / 2));

    const day = light.day;
    const cloud = light.cloud;
    sun.position.set(light.sunDir[0], light.sunDir[1], light.sunDir[2]).multiplyScalar(5);
    sun.intensity = 2.6 * day * (1 - 0.65 * cloud) * (light.sunDir[1] > -0.2 ? 1 : 0.3);
    sun.color.setRGB(1, 0.93 + 0.07 * day, 0.82 + 0.16 * day);
    hemi.intensity = 0.22 + 0.6 * day;
    hemi.color.setRGB(0.55 + 0.25 * day, 0.6 + 0.26 * day, 0.85 + 0.15 * day);
    scene.environmentIntensity = 0.22 + 0.7 * day;
    rim.intensity = 0.7 + (1 - day) * 0.8;
    renderer.render(scene, camera);
  }

  return {
    canvas,
    debug: { scene, camera, renderer, arms },
    animate,
    nozzle,
    setNearWeb,
    render,
    intro() {
      introT = 0;
    },
    setVisible(v) {
      canvas.style.display = v ? '' : 'none';
    },
    dispose() {
      renderer.dispose();
      envTex.dispose();
      hex.dispose();
      glowTex.dispose();
      scene.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) o.material.dispose?.();
      });
      canvas.remove();
    },
  };
}
