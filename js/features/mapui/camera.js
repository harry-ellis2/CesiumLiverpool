// Turning and tilting the camera around whatever is at the centre of the
// screen. Used by the compass and the "Face north" / "Top-down view" commands.

export function createCamera(ctx) {
  const { Cesium, viewer, scene, settings, render } = ctx;
  const { Cartesian2, Cartesian3, Matrix3, Quaternion } = Cesium;
  const camera = viewer.camera;
  let raf = 0;

  /** Cartesian3 at the centre of the view, or null when looking at the sky. */
  const centre = () => ctx.sketch.pickAt(new Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight / 2)) ?? null;

  /** Orbit mode moves the camera every frame, so it has to stop before anything else can. */
  function stopOrbit() {
    if (settings.get('nav.cameraMode') === 'orbit') settings.set('nav.cameraMode', 'free');
  }

  function stopSwing() {
    cancelAnimationFrame(raf);
    raf = 0;
  }

  /** Remember the view; returns set(headingChange, pitchChange), in radians from it. */
  function grab() {
    stopOrbit();
    stopSwing();
    const pos = Cartesian3.clone(camera.positionWC);
    const dir = Cartesian3.clone(camera.directionWC);
    const up = Cartesian3.clone(camera.upWC);
    const right = Cartesian3.clone(camera.rightWC);
    const pivot = centre() ?? pos; // nothing there: turn on the spot
    const vertical = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(pivot, new Cartesian3());
    const offset = Cartesian3.subtract(pos, pivot, new Cartesian3());
    const rotated = (m, v) => Matrix3.multiplyByVector(m, v, new Cartesian3());
    return (dHeading, dPitch = 0) => {
      const turn = Matrix3.fromQuaternion(Quaternion.fromAxisAngle(vertical, -dHeading));
      const tilt = Matrix3.fromQuaternion(Quaternion.fromAxisAngle(right, dPitch));
      const m = Matrix3.multiply(turn, tilt, new Matrix3());
      camera.setView({
        destination: Cartesian3.add(pivot, rotated(m, offset), new Cartesian3()),
        orientation: { direction: rotated(m, dir), up: rotated(m, up) },
      });
      render.request();
    };
  }

  /** Swing smoothly by these angles (radians); pressing on the map stops it. */
  function swing(dHeading, dPitch = 0) {
    camera.cancelFlight();
    const set = grab();
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      set(dHeading, dPitch);
      return;
    }
    const t0 = performance.now();
    const ms = 350 + 250 * Math.min(1, (Math.abs(dHeading) + Math.abs(dPitch)) / 2);
    const step = () => {
      const t = Math.min(1, (performance.now() - t0) / ms);
      const e = t * t * (3 - 2 * t);
      set(dHeading * e, dPitch * e);
      if (t < 1) raf = requestAnimationFrame(step);
      else scene.canvas.removeEventListener('pointerdown', stopSwing);
    };
    scene.canvas.addEventListener('pointerdown', stopSwing, { once: true });
    raf = requestAnimationFrame(step);
  }

  return {
    centre,
    grab,
    swing,
    stopOrbit,
    north: () => swing(-Cesium.Math.negativePiToPi(camera.heading)),
    /** Look straight down, or tilt back up if already doing so. */
    topDown() {
      if (settings.get('nav.cameraMode') === 'topdown') {
        settings.set('nav.cameraMode', 'free');
        swing(0, Cesium.Math.toRadians(-40) - camera.pitch);
      } else settings.set('nav.cameraMode', 'topdown');
    },
  };
}
