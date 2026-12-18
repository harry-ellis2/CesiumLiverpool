// Between the camera paths' plain poses (degrees, metres) and Cesium's camera.

export function createCamera(ctx) {
  const { Cesium, scene, settings, render } = ctx;
  const { camera, canvas } = scene;
  const R = Cesium.Math.RADIANS_PER_DEGREE;
  const D = Cesium.Math.DEGREES_PER_RADIAN;
  const at = new Cesium.Cartesian3();

  return {
    pose() {
      const c = camera.positionCartographic;
      return { lon: c.longitude * D, lat: c.latitude * D, height: c.height, heading: camera.heading * D, pitch: camera.pitch * D, roll: Cesium.Math.negativePiToPi(camera.roll) * D };
    },
    set(p) {
      camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(p.lon, p.lat, p.height, undefined, at),
        orientation: { heading: p.heading * R, pitch: p.pitch * R, roll: (p.roll || 0) * R },
      });
      render.request();
    },
    /** Orbit and top-down would fight over the camera. */
    takeOver() {
      camera.cancelFlight();
      if (['orbit', 'topdown'].includes(settings.get('nav.cameraMode'))) settings.set('nav.cameraMode', 'free');
    },
    /** Call fn once when the user takes hold of the camera. Returns a function that stops listening. */
    onUser(fn) {
      const keys = /^(Key[WASDQE]|Arrow(Up|Down|Left|Right))$/;
      const key = (e) => {
        if (settings.get('nav.cameraMode') === 'fly' && keys.test(e.code) && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName)) go();
      };
      const go = () => {
        off();
        fn();
      };
      const off = () => {
        canvas.removeEventListener('pointerdown', go, true);
        canvas.removeEventListener('wheel', go, true);
        window.removeEventListener('keydown', key, true);
      };
      canvas.addEventListener('pointerdown', go, true);
      canvas.addEventListener('wheel', go, { capture: true, passive: true });
      window.addEventListener('keydown', key, true);
      return off;
    },
  };
}
