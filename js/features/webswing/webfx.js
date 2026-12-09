// World-space web effects drawn by Cesium, so buildings hide them correctly:
//   - web lines: a glowing core plus a loose fibre that spirals around it and
//     pulls tight when the web catches
//   - the glowing head of a web in flight
//   - web splats: decals stuck to the wall where a web lands (they stay a while,
//     so you leave a trail of webs across the city)
//   - impact sparks and a shock ring
//
// Everything lives in one PrimitiveCollection, which the game hides while it
// casts collision rays so the player never collides with their own webs.

const ROPE_POINTS = 40;

export function createWebFx(ctx) {
  const { Cesium, scene } = ctx;
  const C3 = Cesium.Cartesian3;

  const root = scene.primitives.add(new Cesium.PrimitiveCollection());
  const lines = root.add(new Cesium.PolylineCollection());
  const bills = root.add(new Cesium.BillboardCollection());

  // ---- materials ----
  const WEB_SOURCE = `
    uniform vec4 color;
    uniform float glow;
    uniform float pulse;
    czm_material czm_getMaterial(czm_materialInput materialInput) {
      czm_material m = czm_getDefaultMaterial(materialInput);
      vec2 st = materialInput.st;
      float d = abs(st.t - 0.5) * 2.0;
      float core = 1.0 - smoothstep(0.2, 0.55, d);
      float halo = pow(max(1.0 - d, 0.0), 2.2) * glow;
      float p = pulse < 0.0 ? 0.0 : exp(-pow((st.s - pulse) * 10.0, 2.0));
      vec3 c = mix(color.rgb, vec3(1.0), core * 0.85);
      m.diffuse = c * 0.25;
      m.emission = c * (core * 0.95 + halo * 0.9 + p * 2.2);
      m.alpha = clamp(core + halo * 0.75 + p, 0.0, 1.0) * color.a;
      return m;
    }`;
  function webMaterial(color, glow) {
    return new Cesium.Material({
      translucent: true,
      fabric: { uniforms: { color, glow, pulse: -1 }, source: WEB_SOURCE },
    });
  }

  // ---- canvas images ----
  function canvas(size, draw) {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    draw(c.getContext('2d'), size);
    return c;
  }
  const headImg = canvas(128, (g, s) => {
    const h = s / 2;
    let gr = g.createRadialGradient(h, h, 0, h, h, h);
    gr.addColorStop(0, 'rgba(255,255,255,1)');
    gr.addColorStop(0.12, 'rgba(255,255,255,0.95)');
    gr.addColorStop(0.3, 'rgba(170,160,255,0.55)');
    gr.addColorStop(1, 'rgba(99,91,255,0)');
    g.fillStyle = gr;
    g.fillRect(0, 0, s, s);
    // four-point glint
    g.globalCompositeOperation = 'lighter';
    for (const [w, hh] of [[s * 0.9, 3], [3, s * 0.9]]) {
      gr = g.createRadialGradient(h, h, 0, h, h, h * 0.9);
      gr.addColorStop(0, 'rgba(255,255,255,0.9)');
      gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr;
      g.fillRect(h - w / 2, h - hh / 2, w, hh);
    }
  });
  const dotImg = canvas(32, (g, s) => {
    const h = s / 2;
    const gr = g.createRadialGradient(h, h, 0, h, h, h);
    gr.addColorStop(0, 'rgba(255,255,255,1)');
    gr.addColorStop(0.35, 'rgba(230,228,255,0.8)');
    gr.addColorStop(1, 'rgba(140,130,255,0)');
    g.fillStyle = gr;
    g.fillRect(0, 0, s, s);
  });
  const ringImg = canvas(128, (g, s) => {
    const h = s / 2;
    g.strokeStyle = 'rgba(255,255,255,0.95)';
    g.shadowColor = 'rgba(140,130,255,1)';
    g.shadowBlur = 10;
    g.lineWidth = 5;
    g.beginPath();
    g.arc(h, h, h - 12, 0, Math.PI * 2);
    g.stroke();
  });

  // A web splat: spokes from a central blob, sagging rings between spokes, a
  // few loose strands. Three random variants.
  function drawSplat(g, s) {
    const h = s / 2;
    const R = h * 0.94;
    g.translate(h, h);
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.shadowColor = 'rgba(200,195,255,0.9)';
    g.shadowBlur = s / 90;
    const n = 11 + Math.floor(Math.random() * 4);
    const spokes = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
      spokes.push({ a, len: R * (0.7 + Math.random() * 0.3), bend: (Math.random() - 0.5) * 0.12 });
    }
    const pt = (sp, r) => {
      const a = sp.a + sp.bend * (r / R);
      return [Math.cos(a) * r, Math.sin(a) * r];
    };
    g.strokeStyle = 'rgba(255,255,255,0.95)';
    for (const sp of spokes) {
      g.lineWidth = s / 110;
      g.beginPath();
      g.moveTo(0, 0);
      for (let r = 0; r <= sp.len; r += sp.len / 8) g.lineTo(...pt(sp, r));
      g.stroke();
    }
    // rings: arcs between neighbouring spokes, sagging towards the centre
    for (const fr of [0.16, 0.29, 0.43, 0.57, 0.71, 0.85]) {
      g.lineWidth = s / (150 + fr * 120);
      g.strokeStyle = `rgba(255,255,255,${0.95 - fr * 0.35})`;
      for (let i = 0; i < n; i++) {
        const a = spokes[i];
        const b = spokes[(i + 1) % n];
        const r = R * fr * (0.92 + Math.random() * 0.16);
        if (r > a.len * 0.98 || r > b.len * 0.98) continue;
        if (Math.random() < 0.08) continue; // a few broken strands
        const p0 = pt(a, r);
        const p1 = pt(b, r);
        const mid = [(p0[0] + p1[0]) * 0.5 * 0.86, (p0[1] + p1[1]) * 0.5 * 0.86];
        g.beginPath();
        g.moveTo(...p0);
        g.quadraticCurveTo(...mid, ...p1);
        g.stroke();
      }
    }
    // central blob
    g.fillStyle = 'rgba(255,255,255,0.97)';
    g.beginPath();
    const blob = 9;
    for (let i = 0; i <= blob; i++) {
      const a = (i / blob) * Math.PI * 2;
      const r = R * (0.07 + Math.random() * 0.05);
      const x = Math.cos(a) * r;
      const y = Math.sin(a) * r;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.fill();
    // stray strands
    g.lineWidth = s / 260;
    g.strokeStyle = 'rgba(255,255,255,0.7)';
    for (let i = 0; i < 5; i++) {
      const a = Math.random() * Math.PI * 2;
      const r0 = R * (0.2 + Math.random() * 0.5);
      g.beginPath();
      g.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      g.quadraticCurveTo(
        Math.cos(a + 0.3) * R * 0.9, Math.sin(a + 0.3) * R * 0.9,
        Math.cos(a + 0.1) * R * 1.0, Math.sin(a + 0.1) * R * 1.0,
      );
      g.stroke();
    }
  }
  const splatImgs = [0, 1, 2].map(() => canvas(512, drawSplat));

  // ---- ropes ----
  // Each rope: a glowing core line and a thin fibre that wraps around it.
  function makeRope() {
    const core = lines.add({
      positions: [C3.ZERO, C3.UNIT_X],
      width: 5,
      material: webMaterial(new Cesium.Color(0.85, 0.84, 1.0, 1.0), 0.9),
      show: false,
    });
    const fibre = lines.add({
      positions: [C3.ZERO, C3.UNIT_X],
      width: 2,
      material: webMaterial(new Cesium.Color(0.75, 0.72, 1.0, 0.9), 0.4),
      show: false,
    });
    return { core, fibre, coreMat: core.material, fibreMat: fibre.material };
  }
  const ropes = [];

  const tmp = new C3();
  const side = new C3();
  const bin = new C3();
  const dirV = new C3();

  /**
   * Draw rope `id` from a to b (Cartesian3).
   * opts: up (Cartesian3, world up), sag (m, droops the middle), wob (m,
   *   amplitude of a travelling wave), time (s), extent (0..1, drawn fraction
   *   for the shoot-out), loose (m, fibre spiral radius), pulse (0..1 or -1),
   *   alpha (0..1)
   * Returns the array of points, so the first-person layer can draw the part
   * nearest the hand.
   */
  function setRope(id, a, b, opts) {
    while (ropes.length <= id) ropes.push(makeRope());
    const r = ropes[id];
    const { up, sag = 0, wob = 0, time = 0, extent = 1, loose = 0, pulse = -1, alpha = 1 } = opts;
    C3.subtract(b, a, dirV);
    const len = C3.magnitude(dirV);
    if (len < 1e-3 || extent <= 0 || alpha <= 0.002) {
      r.core.show = r.fibre.show = false;
      return null;
    }
    C3.divideByScalar(dirV, len, dirV);
    C3.cross(dirV, up, side);
    if (C3.magnitudeSquared(side) < 1e-8) C3.clone(C3.UNIT_X, side);
    C3.normalize(side, side);
    C3.cross(side, dirV, bin);
    const core = [];
    const fibre = [];
    for (let i = 0; i < ROPE_POINTS; i++) {
      // Cluster points near the hand, where the curve is seen up close.
      const u = i / (ROPE_POINTS - 1);
      const s = u * u * 0.6 + u * 0.4;
      const t = s * extent;
      const bell = 4 * t * (1 - t);
      const p = new C3();
      C3.multiplyByScalar(dirV, len * t, p);
      C3.add(a, p, p);
      if (sag) C3.add(p, C3.multiplyByScalar(up, -sag * bell, tmp), p);
      if (wob) C3.add(p, C3.multiplyByScalar(side, wob * bell * Math.sin(t * 11 - time * 32), tmp), p);
      core.push(p);
      // fibre spiral: zero at both ends, ~5 turns over the length
      const amp = 0.012 + loose * bell;
      const th = t * Math.PI * 2 * (3 + len * 0.04) - time * 9;
      const f = C3.clone(p);
      C3.add(f, C3.multiplyByScalar(side, Math.cos(th) * amp, tmp), f);
      C3.add(f, C3.multiplyByScalar(bin, Math.sin(th) * amp, tmp), f);
      fibre.push(f);
    }
    r.core.positions = core;
    r.fibre.positions = fibre;
    r.core.show = r.fibre.show = true;
    r.coreMat.uniforms.color.alpha = alpha;
    r.fibreMat.uniforms.color.alpha = alpha * 0.85;
    r.coreMat.uniforms.pulse = pulse;
    return core;
  }
  function hideRope(id) {
    const r = ropes[id];
    if (r) r.core.show = r.fibre.show = false;
  }

  // ---- web heads (in flight) ----
  const heads = [];
  function setHead(id, pos, scale = 1) {
    while (heads.length <= id) heads.push(bills.add({ image: headImg, width: 54, height: 54, show: false }));
    const h = heads[id];
    if (!pos) {
      h.show = false;
      return;
    }
    h.position = pos;
    h.scale = scale;
    h.show = true;
  }

  // ---- splats ----
  const splats = [];
  const MAX_SPLATS = 14;
  const SPLAT_LIFE = 25; // seconds a released splat stays before fading

  function frameFromNormal(n) {
    // Two tangents perpendicular to the normal, with a random spin.
    const ref = Math.abs(n.z) < 0.9 ? C3.UNIT_Z : C3.UNIT_X;
    const t1 = C3.normalize(C3.cross(ref, n, new C3()), new C3());
    const t2 = C3.cross(n, t1, new C3());
    const a = Math.random() * Math.PI * 2;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const u = C3.add(C3.multiplyByScalar(t1, c, new C3()), C3.multiplyByScalar(t2, s, new C3()), new C3());
    const v = C3.add(C3.multiplyByScalar(t1, -s, new C3()), C3.multiplyByScalar(t2, c, new C3()), new C3());
    return { u, v };
  }
  function splatMatrix(sp, scale) {
    const { u, v } = sp.frame;
    const n = sp.normal;
    const k = sp.size * Math.max(0.001, scale);
    const p = C3.add(sp.pos, C3.multiplyByScalar(n, 0.06, new C3()), new C3());
    // prettier-ignore
    return new Cesium.Matrix4(
      u.x * k, v.x * k, n.x, p.x,
      u.y * k, v.y * k, n.y, p.y,
      u.z * k, v.z * k, n.z, p.z,
      0, 0, 0, 1,
    );
  }

  /** Stick a web splat at pos (Cartesian3) facing normal. Returns a handle. */
  function splat(pos, normal, size = 2.6) {
    if (splats.length >= MAX_SPLATS) removeSplat(splats[0]);
    const sp = {
      pos: C3.clone(pos),
      normal: C3.normalize(normal, new C3()),
      size,
      age: 0,
      released: false,
      releasedAge: 0,
    };
    sp.frame = frameFromNormal(sp.normal);
    const material = Cesium.Material.fromType('Image', {
      image: splatImgs[Math.floor(Math.random() * splatImgs.length)],
      color: new Cesium.Color(1, 1, 1, 0.97),
    });
    sp.material = material;
    sp.prim = root.add(
      new Cesium.Primitive({
        geometryInstances: new Cesium.GeometryInstance({
          geometry: new Cesium.PlaneGeometry({ vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }),
        }),
        appearance: new Cesium.MaterialAppearance({ material, translucent: true, faceForward: true, closed: false, flat: true }),
        modelMatrix: splatMatrix(sp, 0.01),
        asynchronous: false,
        allowPicking: false,
        compressVertices: false,
      }),
    );
    splats.push(sp);
    return {
      release() {
        sp.released = true;
      },
    };
  }
  function removeSplat(sp) {
    const i = splats.indexOf(sp);
    if (i >= 0) splats.splice(i, 1);
    root.remove(sp.prim); // destroys it
  }

  // ---- particles ----
  const parts = [];
  const rings = [];
  function burst(pos, normal, { count = 18, speed = 7, color = null } = {}) {
    for (let i = 0; i < count; i++) {
      // random direction in the hemisphere around the normal
      const r = new C3(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1);
      C3.normalize(r, r);
      if (C3.dot(r, normal) < 0) C3.negate(r, r);
      const v = C3.multiplyByScalar(r, speed * (0.3 + Math.random() * 0.9), new C3());
      C3.add(v, C3.multiplyByScalar(normal, speed * 0.4, tmp), v);
      const b = bills.add({
        image: dotImg,
        position: pos,
        width: 10 + Math.random() * 12,
        height: 10 + Math.random() * 12,
        color: color || Cesium.Color.WHITE,
      });
      parts.push({ b, p: C3.clone(pos), v, life: 0.35 + Math.random() * 0.45, age: 0 });
    }
    const ring = bills.add({ image: ringImg, position: C3.add(pos, C3.multiplyByScalar(normal, 0.2, tmp), new C3()), width: 20, height: 20 });
    rings.push({ b: ring, age: 0, life: 0.32 });
  }

  /** Advance particles and splat animations. up: world up at the player. */
  function update(dt, up) {
    for (let i = parts.length - 1; i >= 0; i--) {
      const q = parts[i];
      q.age += dt;
      if (q.age >= q.life) {
        bills.remove(q.b);
        parts.splice(i, 1);
        continue;
      }
      C3.add(q.v, C3.multiplyByScalar(up, -9 * dt, tmp), q.v);
      C3.multiplyByScalar(q.v, Math.exp(-2.5 * dt), q.v);
      C3.add(q.p, C3.multiplyByScalar(q.v, dt, tmp), q.p);
      q.b.position = q.p;
      const k = 1 - q.age / q.life;
      q.b.scale = 0.4 + k * 0.8;
      q.b.color = new Cesium.Color(1, 1, 1, k);
    }
    for (let i = rings.length - 1; i >= 0; i--) {
      const r = rings[i];
      r.age += dt;
      if (r.age >= r.life) {
        bills.remove(r.b);
        rings.splice(i, 1);
        continue;
      }
      const k = r.age / r.life;
      r.b.scale = 1 + Math.pow(k, 0.6) * 9;
      r.b.color = new Cesium.Color(1, 1, 1, (1 - k) * 0.9);
    }
    for (let i = splats.length - 1; i >= 0; i--) {
      const sp = splats[i];
      sp.age += dt;
      if (sp.released) sp.releasedAge += dt;
      // Elastic pop-in: overshoot then settle.
      const t = Math.min(1, sp.age / 0.35);
      const pop = t >= 1 ? 1 : 1 - Math.pow(2, -9 * t) * Math.cos(t * Math.PI * 3.2);
      if (sp.age < 0.5) sp.prim.modelMatrix = splatMatrix(sp, pop);
      if (sp.releasedAge > SPLAT_LIFE) {
        const fade = 1 - (sp.releasedAge - SPLAT_LIFE) / 2;
        if (fade <= 0) {
          removeSplat(sp);
          continue;
        }
        sp.material.uniforms.color.alpha = 0.97 * fade;
      }
    }
  }

  function clear() {
    for (const r of ropes) r.core.show = r.fibre.show = false;
    for (const h of heads) h.show = false;
    for (const q of parts) bills.remove(q.b);
    for (const r of rings) bills.remove(r.b);
    parts.length = rings.length = 0;
    while (splats.length) removeSplat(splats[0]);
  }

  return {
    root,
    setRope,
    hideRope,
    setHead,
    splat,
    burst,
    update,
    clear,
    destroy() {
      clear();
      scene.primitives.remove(root);
    },
  };
}
