// Time of day and lighting (MetaLiverpool "change-time-of-day": dawn / midday /
// dusk / night / live).
//
// - Sets viewer.clock.currentTime from a Europe/London local date + hour (BST
//   handled with Intl). The clock never animates; "Live" re-reads the real
//   clock once a minute, and the optional time-lapse is the only thing that
//   asks for continuous rendering.
// - Owns ctx.env.hour / isNight / sunElevationDeg and emits 'env:time'.
// - The Liverpool photogrammetry is KHR_materials_unlit (baked daylight), so
//   scene lighting does not change it. A small CustomShader on every tileset
//   multiplies the baked colour by a time-of-day tint (warm at dawn/dusk, dark
//   blue at night), adds a gentle sun-facing term at low sun, and optionally
//   draws procedural lit windows on facades at night.
// - Globe lighting, dynamic atmosphere, sun / moon / stars and the scene light
//   colour follow the same curve, so the ground beyond the tiles matches.
// - Optional effects (shadows, HDR, bloom, ambient occlusion, lens flare),
//   each fully disabled when off.
// - Reacts to 'env:weather': overcast and rain dim and desaturate the light,
//   and hide the sun disc, shadows and lens flare under thick cloud.

const TZ = 'Europe/London';
// Liverpool (Pier Head), used for the solar formula and the window-grid frame.
const SITE = { lon: -2.9958, lat: 53.4049, height: 55 };

const DEG = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

// ---------------------------------------------------------------------------
// Time zone helpers (Europe/London, incl. BST)
// ---------------------------------------------------------------------------

const londonFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** Wall-clock parts of an instant in London. */
function londonParts(date) {
  const p = {};
  for (const { type, value } of londonFmt.formatToParts(date)) p[type] = Number(value);
  return p; // { year, month, day, hour, minute, second }
}

/** London UTC offset in ms at an instant (0 in winter, 3600000 in BST). */
function londonOffsetMs(date) {
  const p = londonParts(date);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(date.getTime() / 1000) * 1000;
}

/** London local date (y, m 1-12, d) + decimal hour -> UTC Date. */
function londonToUtc(y, m, d, hour) {
  const guess = Date.UTC(y, m - 1, d) + hour * 3600e3;
  let t = guess - londonOffsetMs(new Date(guess));
  const off2 = londonOffsetMs(new Date(t));
  if (guess - off2 !== t) t = guess - off2; // crossed a DST change
  return new Date(t);
}

function londonToday() {
  const p = londonParts(new Date());
  return { y: p.year, m: p.month, d: p.day, hour: p.hour + p.minute / 60 + p.second / 3600 };
}

function dayOfYear(y, m, d) {
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 1)) / 86400e3) + 1;
}

function dateFromDayOfYear(y, doy) {
  const dt = new Date(Date.UTC(y, 0, doy));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtHour(h) {
  const mins = Math.round((((h % 24) + 24) % 24) * 60) % 1440;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Solar position (NOAA spreadsheet algorithm, accurate to ~0.01 deg)
// ---------------------------------------------------------------------------

function solarTerms(date) {
  const jd = date.getTime() / 86400e3 + 2440587.5;
  const T = (jd - 2451545) / 36525;
  const L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360;
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const Mr = M * DEG;
  const C =
    Math.sin(Mr) * (1.914602 - T * (0.004817 + 0.000014 * T)) +
    Math.sin(2 * Mr) * (0.019993 - 0.000101 * T) +
    Math.sin(3 * Mr) * 0.000289;
  const omega = (125.04 - 1934.136 * T) * DEG;
  const lambda = (L0 + C - 0.00569 - 0.00478 * Math.sin(omega)) * DEG;
  const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const eps = (eps0 + 0.00256 * Math.cos(omega)) * DEG;
  const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));
  const y = Math.tan(eps / 2) ** 2;
  const L0r = L0 * DEG;
  // Equation of time, minutes.
  const eqTime =
    (4 / DEG) *
    (y * Math.sin(2 * L0r) -
      2 * e * Math.sin(Mr) +
      4 * e * y * Math.sin(Mr) * Math.cos(2 * L0r) -
      0.5 * y * y * Math.sin(4 * L0r) -
      1.25 * e * e * Math.sin(2 * Mr));
  return { decl, eqTime };
}

/** Sun elevation and azimuth (degrees) at an instant, for SITE. */
function sunPosition(date) {
  const { decl, eqTime } = solarTerms(date);
  const utcMin = (((date.getTime() / 60000) % 1440) + 1440) % 1440;
  const tst = (((utcMin + eqTime + 4 * SITE.lon) % 1440) + 1440) % 1440;
  const ha = (tst / 4 - 180) * DEG;
  const lat = SITE.lat * DEG;
  const cosZ = clamp(Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(ha), -1, 1);
  const zenith = Math.acos(cosZ);
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(lat) - Math.tan(decl) * Math.cos(lat)) / DEG + 180;
  return { elevation: 90 - zenith / DEG, azimuth: az % 360 };
}

/** Sunrise, solar noon and sunset for a London date, as local decimal hours. */
function sunTimes(y, m, d) {
  const noonUtc = londonToUtc(y, m, d, 12);
  const { decl, eqTime } = solarTerms(noonUtc);
  const offsetH = londonOffsetMs(noonUtc) / 3600e3;
  const lat = SITE.lat * DEG;
  const noonMin = 720 - 4 * SITE.lon - eqTime; // UTC minutes
  const cosHa = (Math.cos(90.833 * DEG) - Math.sin(lat) * Math.sin(decl)) / (Math.cos(lat) * Math.cos(decl));
  const haDeg = Math.acos(clamp(cosHa, -1, 1)) / DEG;
  const toLocal = (min) => min / 60 + offsetH;
  return { sunrise: toLocal(noonMin - 4 * haDeg), noon: toLocal(noonMin), sunset: toLocal(noonMin + 4 * haDeg) };
}

// ---------------------------------------------------------------------------
// Look: light colour / brightness as a function of sun elevation
// ---------------------------------------------------------------------------

// [elevationDeg, r, g, b, brightness]. Brightness multiplies the baked
// photogrammetry colour in linear space (so 0.15 still reads as dusk-dark).
const KEYS = [
  [-18, 0.36, 0.44, 0.72, 0.15],
  [-10, 0.4, 0.47, 0.74, 0.18],
  [-6, 0.52, 0.54, 0.76, 0.26],
  [-2, 0.9, 0.58, 0.5, 0.42],
  [2, 1.0, 0.72, 0.48, 0.68],
  [8, 1.0, 0.9, 0.78, 0.88],
  [20, 1.0, 0.98, 0.95, 1.0],
  [90, 1.0, 1.0, 1.0, 1.0],
];

function lookAt(elev) {
  let i = 0;
  while (i < KEYS.length - 2 && elev > KEYS[i + 1][0]) i++;
  const a = KEYS[i];
  const b = KEYS[i + 1];
  const t = clamp((elev - a[0]) / (b[0] - a[0]), 0, 1);
  return { r: lerp(a[1], b[1], t), g: lerp(a[2], b[2], t), b: lerp(a[3], b[3], t), brightness: lerp(a[4], b[4], t) };
}

// ---------------------------------------------------------------------------
// Tileset custom shader
// ---------------------------------------------------------------------------

const WINDOWS_GLSL = `
    // Procedural lit windows on (near) vertical faces. Positions are rebuilt
    // in a local east-north-up frame from eye coordinates + the camera offset,
    // so the grid is precise (world coordinates in float32 are only ~0.5 m).
    vec3 nL = u_enuRot * (czm_inverseViewRotation * n);
    vec3 pL = u_camLocal + u_enuRot * (czm_inverseViewRotation * fsInput.attributes.positionEC);
    // Facade axis: walls facing east/west run north-south and vice versa.
    float along = abs(nL.x) > abs(nL.y) ? pL.y : pL.x;
    vec2 uv = vec2(along / 3.4, pL.z / 3.2);
    vec2 cell = floor(uv);
    vec2 f = fract(uv);
    float h = fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453);
    float lit = step(1.0 - u_windowDensity, h);
    float inWin = step(0.2, f.x) * step(f.x, 0.8) * step(0.3, f.y) * step(f.y, 0.8);
    // Fade to a dim average glow once a cell is only a few pixels big (no
    // shimmer). The average is set well below the true lit-area fraction
    // because it is added in linear space and would read as a flat wash.
    float px = max(fwidth(uv.x), fwidth(uv.y));
    float pattern = mix(lit * inWin, u_windowDensity * 0.08, smoothstep(0.2, 0.6, px));
    float vertical = smoothstep(0.25, 0.1, abs(nL.z));
    vec3 warm = mix(vec3(1.0, 0.62, 0.28), vec3(1.0, 0.88, 0.7), fract(h * 7.31));
    c += warm * (pattern * vertical * u_windows);
`;

function makeShader(Cesium, withWindows) {
  const U = Cesium.UniformType;
  const uniforms = {
    u_tint: { type: U.VEC3, value: new Cesium.Cartesian3(1, 1, 1) },
    u_brightness: { type: U.FLOAT, value: 1 },
    u_saturation: { type: U.FLOAT, value: 1 },
    u_dir: { type: U.FLOAT, value: 0 },
  };
  if (withWindows) {
    uniforms.u_windows = { type: U.FLOAT, value: 0 };
    uniforms.u_windowDensity = { type: U.FLOAT, value: 0.3 };
    uniforms.u_camLocal = { type: U.VEC3, value: new Cesium.Cartesian3() };
    uniforms.u_enuRot = { type: U.MAT3, value: new Cesium.Matrix3() };
  }
  return new Cesium.CustomShader({
    mode: Cesium.CustomShaderMode.MODIFY_MATERIAL,
    uniforms,
    fragmentShaderText: `
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
    vec3 c = material.diffuse; // linear
    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = mix(vec3(lum), c, u_saturation);
    vec3 n = normalize(fsInput.attributes.normalEC);
    // Faces towards a low sun glow a little; faces away darken a little.
    float ndl = dot(n, czm_lightDirectionEC);
    c *= u_tint * (u_brightness * (1.0 + u_dir * ndl));
${withWindows ? WINDOWS_GLSL : ''}
    material.diffuse = c;
}
`,
  });
}

// ---------------------------------------------------------------------------

export default {
  id: 'lighting',
  title: 'Time & Lighting',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, events, render, env } = ctx;

    // ---- settings ----
    settings.define('lighting.mode', 'custom'); // 'live' | 'custom'
    settings.define('lighting.hour', 13);
    settings.define('lighting.day', 0); // 0 = today, else day of year
    settings.define('lighting.timelapse', false);
    settings.define('lighting.brightness', 1);
    settings.define('lighting.globe', true, { presets: { low: true, medium: true, high: true } });
    settings.define('lighting.cityTint', true, { presets: { low: true, medium: true, high: true } });
    settings.define('lighting.windows', false, { presets: { low: false, medium: false, high: true } });
    settings.define('lighting.shadows', false, { presets: { low: false, medium: false, high: true } });
    // HDR is off in every preset: with draped layers (GroundPrimitive /
    // GroundPolylinePrimitive classification, used by transit, city data and live
    // traffic) the scene rendered black in testing. The tiles are unlit, so HDR
    // adds little here anyway.
    settings.define('lighting.hdr', false, { presets: { low: false, medium: false, high: false } });
    settings.define('lighting.bloom', false, { presets: { low: false, medium: false, high: true } });
    settings.define('lighting.ao', false, { presets: { low: false, medium: false, high: false } });
    settings.define('lighting.lensFlare', false, { presets: { low: false, medium: false, high: true } });

    // ---- UI ----
    const sec = ui.section('lighting', 'Time & Lighting', { icon: '☀️', order: 30 });
    sec.select('Time', 'lighting.mode', [
      { value: 'live', label: 'Live (real clock)' },
      { value: 'custom', label: 'Custom' },
    ]);
    sec.slider('Hour (UK time)', 'lighting.hour', { min: 0, max: 24, step: 0.25, format: fmtHour });
    const presetHours = () => {
      const { y, m, d } = currentDate();
      const t = sunTimes(y, m, d);
      return {
        dawn: t.sunrise + 0.25,
        midday: t.noon,
        dusk: t.sunset - 0.25,
        night: Math.min(t.sunset + 2.5, 23.75),
      };
    };
    const goto = (name) => {
      settings.set('lighting.timelapse', false);
      settings.set('lighting.mode', 'custom');
      settings.set('lighting.hour', Math.round(presetHours()[name] * 4) / 4);
    };
    sec.buttons([
      { label: 'Dawn', hint: 'Just after sunrise', onClick: () => goto('dawn') },
      { label: 'Midday', hint: 'Solar noon', onClick: () => goto('midday') },
      { label: 'Dusk', hint: 'Just before sunset', onClick: () => goto('dusk') },
      { label: 'Night', onClick: () => goto('night') },
    ]);
    sec.slider('Date', 'lighting.day', {
      min: 0,
      max: 365,
      step: 1,
      format: (v) => {
        if (!v) return 'Today';
        const { m, d } = dateFromDayOfYear(londonToday().y, v);
        return `${d} ${MONTHS[m - 1]}`;
      },
      hint: 'Far left = today. Drag to compare the winter and summer sun.',
    });
    sec.toggle('Time-lapse', 'lighting.timelapse', { cost: 'medium', hint: 'Runs the day forwards quickly (renders continuously while on)' });
    const sunNote = sec.note('');
    sec.slider('Brightness', 'lighting.brightness', { min: 0.5, max: 1.6, step: 0.05, format: (v) => `${Math.round(v * 100)}%` });

    sec.heading('Lighting');
    sec.toggle('Time-of-day tint on the 3D city', 'lighting.cityTint', {
      cost: 'low',
      hint: 'The photogrammetry has daylight baked in; this tints it for dawn, dusk and night',
    });
    sec.toggle('Lit windows at night', 'lighting.windows', { cost: 'low', hint: 'Procedural window lights on building facades after dark' });
    sec.toggle('Globe lighting & dynamic sky', 'lighting.globe', { cost: 'low', hint: 'Day/night on the map and sun-driven atmosphere' });

    sec.heading('Effects');
    sec.toggle('Shadows', 'lighting.shadows', { cost: 'high', hint: 'Sun shadows from buildings (2048 px shadow map). Off at night and under thick cloud.' });
    sec.toggle('HDR rendering', 'lighting.hdr', {
      cost: 'medium',
      hint: 'High dynamic range with tone mapping. Can turn the view black on some GPUs when draped layers (rail lines, city data, congestion) are shown.',
    });
    sec.toggle('Bloom', 'lighting.bloom', { cost: 'medium', hint: 'Bright areas glow (nice with lit windows)' });
    sec.toggle('Ambient occlusion', 'lighting.ao', { cost: 'high', hint: 'Darkens corners and creases. Very expensive.' });
    sec.toggle('Lens flare at dawn / dusk', 'lighting.lensFlare', { cost: 'medium', hint: 'Only when the sun is low and the sky is clear' });

    // ---- static scene setup ----
    const sunLight = new Cesium.SunLight();
    // At night a cool "moonlight" from high in the south-east keeps PBR models
    // (cars, birds) readable instead of being lit from below the horizon.
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(Cesium.Cartesian3.fromDegrees(SITE.lon, SITE.lat, SITE.height));
    const moonDirLocal = new Cesium.Cartesian3(-Math.sin(150 * DEG) * Math.cos(40 * DEG), -Math.cos(150 * DEG) * Math.cos(40 * DEG), -Math.sin(40 * DEG));
    const moonLight = new Cesium.DirectionalLight({
      direction: Cesium.Matrix4.multiplyByPointAsVector(enu, moonDirLocal, new Cesium.Cartesian3()),
    });
    scene.light = sunLight;

    // ENU frame for the window grid (world -> local rotation + origin).
    const enuOrigin = Cesium.Matrix4.getTranslation(enu, new Cesium.Cartesian3());
    const enuRot = Cesium.Matrix3.transpose(Cesium.Matrix4.getMatrix3(enu, new Cesium.Matrix3()), new Cesium.Matrix3());

    let state = { elevation: 45, azimuth: 180 };
    let weather = env.weather || {};

    // ---- time ----

    function currentDate() {
      const today = londonToday();
      const day = settings.get('lighting.day');
      if (settings.get('lighting.mode') === 'live' || !day) return today;
      return dateFromDayOfYear(today.y, day);
    }

    let lastEmit = 0;
    let hour = settings.get('lighting.hour');

    /** Set the clock, recompute the sun and refresh everything. */
    function applyTime({ throttleEvent = false } = {}) {
      const { y, m, d } = currentDate();
      const utc = londonToUtc(y, m, d, hour);
      viewer.clock.currentTime = Cesium.JulianDate.fromDate(utc);
      state = sunPosition(utc);

      env.hour = ((hour % 24) + 24) % 24;
      env.sunElevationDeg = state.elevation;
      env.isNight = state.elevation < -4;

      updateLook();
      // During the time-lapse the readout and the event are limited to 4 Hz.
      const now = performance.now();
      if (!throttleEvent || now - lastEmit > 250) {
        lastEmit = now;
        const t = sunTimes(y, m, d);
        sunNote.firstChild.textContent =
          `${fmtHour(hour)} on ${d} ${MONTHS[m - 1]}. Sun ${state.elevation.toFixed(1)}°` +
          ` · rises ${fmtHour(t.sunrise)} · sets ${fmtHour(t.sunset)}`;
        events.emit('env:time', env);
      }
    }

    let internalHourSet = false;
    function setHourSetting(h) {
      internalHourSet = true;
      settings.set('lighting.hour', h);
      internalHourSet = false;
    }

    settings.onChange('lighting.hour', (v) => {
      if (internalHourSet) return;
      // Dragging the slider while live switches to a custom time.
      if (settings.get('lighting.mode') === 'live') settings.set('lighting.mode', 'custom');
      hour = v;
      applyTime();
    });
    settings.onChange('lighting.day', () => {
      if (settings.get('lighting.mode') === 'live') settings.set('lighting.mode', 'custom');
      applyTime();
    });

    let liveTimer = null;
    function applyMode(mode) {
      clearInterval(liveTimer);
      liveTimer = null;
      if (mode === 'live') {
        settings.set('lighting.timelapse', false);
        const tick = () => {
          hour = londonToday().hour;
          setHourSetting(Math.round(hour * 4) / 4);
          applyTime();
        };
        tick();
        liveTimer = setInterval(tick, 60_000);
      } else {
        applyTime();
      }
    }
    settings.onChange('lighting.mode', applyMode);

    // Time-lapse: one hour every 1.5 s. The only per-frame work in this feature.
    const LAPSE_HOURS_PER_SEC = 1 / 1.5;
    let lapseRemove = null;
    let lapseLast = 0;
    let lapseSync = 0;
    function applyTimelapse(on) {
      lapseRemove?.();
      lapseRemove = null;
      if (on) {
        if (settings.get('lighting.mode') === 'live') settings.set('lighting.mode', 'custom');
        lapseLast = performance.now();
        lapseRemove = scene.preUpdate.addEventListener(() => {
          const now = performance.now();
          const dt = Math.min(0.1, (now - lapseLast) / 1000);
          lapseLast = now;
          hour = (hour + dt * LAPSE_HOURS_PER_SEC) % 24;
          applyTime({ throttleEvent: true });
          if (now - lapseSync > 200) {
            lapseSync = now;
            setHourSetting(Math.round(hour * 100) / 100);
          }
        });
      }
      render.setAnimating('lighting', !!on);
      render.request();
    }
    settings.onChange('lighting.timelapse', applyTimelapse);

    // ---- tileset shader ----

    let shader = null;
    let shaderHasWindows = false;
    let camRemove = null;
    const camLocal = new Cesium.Cartesian3();

    function rebuildShader() {
      const want = settings.get('lighting.cityTint');
      const windows = want && settings.get('lighting.windows');
      if (!want) shader = null;
      else if (!shader || shaderHasWindows !== windows) {
        shader = makeShader(Cesium, windows);
        shaderHasWindows = windows;
        if (windows) shader.setUniform('u_enuRot', enuRot);
      }
      for (const ts of ctx.tilesets) ts.customShader = shader ?? undefined;
      updateLook();
    }

    // Lit windows need the camera position in the local frame every frame that
    // renders, but only while it's dark enough for them to show.
    function setCameraTracking(on) {
      if (on && !camRemove) {
        camRemove = scene.preRender.addEventListener(() => {
          if (!shader || !shaderHasWindows) return;
          Cesium.Cartesian3.subtract(scene.camera.positionWC, enuOrigin, camLocal);
          Cesium.Matrix3.multiplyByVector(enuRot, camLocal, camLocal);
          shader.setUniform('u_camLocal', camLocal);
        });
      } else if (!on && camRemove) {
        camRemove();
        camRemove = null;
      }
    }

    events.on('tileset:added', (ts) => {
      if (shader) ts.customShader = shader;
      ts.shadows = settings.get('lighting.shadows') ? Cesium.ShadowMode.ENABLED : Cesium.ShadowMode.DISABLED;
      render.request();
    });

    // ---- post-process effects ----

    let lensFlare = null;
    function setLensFlare(on) {
      if (on && !lensFlare) {
        lensFlare = scene.postProcessStages.add(Cesium.PostProcessStageLibrary.createLensFlareStage());
        lensFlare.uniforms.intensity = 1.0;
        lensFlare.uniforms.distortion = 8;
        lensFlare.uniforms.ghostDispersal = 0.4;
        lensFlare.uniforms.haloWidth = 0.4;
        lensFlare.uniforms.dirtAmount = 0.3;
      } else if (!on && lensFlare) {
        scene.postProcessStages.remove(lensFlare); // also destroys it
        lensFlare = null;
      }
    }

    function applyEffects() {
      const bloom = scene.postProcessStages.bloom;
      bloom.enabled = !!settings.get('lighting.bloom');
      if (bloom.enabled) {
        bloom.uniforms.contrast = 128;
        bloom.uniforms.brightness = -0.3;
        bloom.uniforms.glowOnly = false;
        bloom.uniforms.delta = 1;
        bloom.uniforms.sigma = 3.0;
        bloom.uniforms.stepSize = 4;
      }
      const ao = scene.postProcessStages.ambientOcclusion;
      ao.enabled = !!settings.get('lighting.ao');
      if (ao.enabled) {
        ao.uniforms.intensity = 3;
        ao.uniforms.bias = 0.1;
        ao.uniforms.lengthCap = 0.03;
        ao.uniforms.stepSize = 1;
        ao.uniforms.blurStepSize = 0.86;
      }
      scene.highDynamicRange = !!settings.get('lighting.hdr') && scene.highDynamicRangeSupported;

      const shadowMap = scene.shadowMap;
      if (shadowMap.size !== 2048) shadowMap.size = 2048; // the setter reallocates
      shadowMap.softShadows = false;
      shadowMap.darkness = 0.35;
      shadowMap.maximumDistance = 2500;
      updateLook();
    }

    // ---- the look: called whenever time, weather or a setting changes ----

    function updateLook() {
      const elev = state.elevation;
      const cloud = clamp(weather.cloudCover ?? 0, 0, 1);
      const rain = clamp(weather.precipitation ?? 0, 0, 1);
      const dayness = smoothstep(-6, 6, elev); // 0 night .. 1 day
      const userBrightness = settings.get('lighting.brightness');

      // Tint and brightness from the sun, then overcast / rain on top.
      const look = lookAt(elev);
      // Kept moderate: the weather feature also applies its own overcast grade.
      const dim = 1 - dayness * (0.22 * cloud + 0.1 * rain);
      const brightness = look.brightness * dim * userBrightness;
      const grey = (look.r + look.g + look.b) / 3;
      const overcastMix = 0.65 * cloud * dayness;
      const tint = new Cesium.Cartesian3(
        lerp(look.r, grey * 0.95, overcastMix),
        lerp(look.g, grey * 0.98, overcastMix),
        lerp(look.b, grey * 1.05, overcastMix),
      );
      const saturation = lerp(1, 0.55, 1 - smoothstep(-8, -2, elev)) * (1 - 0.25 * cloud);
      // Directional term: strongest when the sun is low but up, none in cloud.
      const dir = (0.08 + 0.3 * smoothstep(-1, 3, elev) * (1 - smoothstep(12, 35, elev))) * smoothstep(-2, 1, elev) * (1 - cloud);
      const windows = 1 - smoothstep(-7, -1, elev);

      if (shader) {
        shader.setUniform('u_tint', tint);
        shader.setUniform('u_brightness', brightness);
        shader.setUniform('u_saturation', saturation);
        shader.setUniform('u_dir', dir);
        if (shaderHasWindows) shader.setUniform('u_windows', windows);
      }
      setCameraTracking(!!shader && shaderHasWindows && windows > 0.001);

      // Scene light (globe, water, PBR models). czm_lightColor is clamped to 1,
      // so below brightness 0.5 the globe follows the tiles exactly; above it
      // the intensity ramps back up to Cesium's default of 2.
      const light = elev < -3 ? moonLight : sunLight;
      if (scene.light !== light) scene.light = light;
      const intensity = brightness <= 0.5 ? brightness : 0.5 + (brightness - 0.5) * 3;
      light.color = new Cesium.Color(tint.x, tint.y, tint.z, 1);
      light.intensity = intensity;

      // Globe lighting and dynamic atmosphere.
      const globe = scene.globe;
      const globeOn = settings.get('lighting.globe');
      globe.enableLighting = globeOn;
      globe.dynamicAtmosphereLighting = globeOn;
      globe.dynamicAtmosphereLightingFromSun = true;
      scene.atmosphere.dynamicLighting = globeOn
        ? Cesium.DynamicAtmosphereLightingType.SUNLIGHT
        : Cesium.DynamicAtmosphereLightingType.NONE;

      // Sky: greyer and darker under cloud and rain.
      const sky = scene.skyAtmosphere;
      if (sky) {
        sky.show = true;
        sky.saturationShift = -0.7 * cloud;
        sky.brightnessShift = -0.3 * cloud - 0.15 * rain;
      }
      if (scene.sun) {
        scene.sun.show = elev > -2 && cloud <= 0.7;
        scene.sun.glowFactor = 1 - 0.6 * cloud;
      }
      if (scene.moon) scene.moon.show = elev < 2 && cloud <= 0.7;
      if (scene.skyBox) scene.skyBox.show = elev < -4 && cloud < 0.85;

      // Shadows only when there is direct sun to cast them.
      const shadowsOn = settings.get('lighting.shadows') && elev > 3 && cloud <= 0.7;
      viewer.shadows = shadowsOn;
      const mode = shadowsOn ? Cesium.ShadowMode.ENABLED : Cesium.ShadowMode.DISABLED;
      for (const ts of ctx.tilesets) if (ts.shadows !== mode) ts.shadows = mode;

      setLensFlare(settings.get('lighting.lensFlare') && elev > -1 && elev < 10 && cloud < 0.5);

      render.request();
    }

    // ---- wiring ----
    settings.onChange('lighting.cityTint', rebuildShader);
    settings.onChange('lighting.windows', rebuildShader);
    for (const k of ['lighting.brightness', 'lighting.globe', 'lighting.lensFlare']) settings.onChange(k, updateLook);
    for (const k of ['lighting.shadows', 'lighting.hdr', 'lighting.bloom', 'lighting.ao']) settings.onChange(k, applyEffects);
    // The weather feature updates env.weather and then emits; accept either the
    // env object or the weather object as the argument.
    events.on('env:weather', (arg) => {
      weather = arg?.weather ?? (arg && 'cloudCover' in arg ? arg : env.weather) ?? {};
      updateLook();
    });

    rebuildShader();
    applyEffects();
    applyMode(settings.get('lighting.mode'));
    if (settings.get('lighting.timelapse')) applyTimelapse(true);
  },
};
