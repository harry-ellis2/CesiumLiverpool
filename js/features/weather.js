// Weather: live conditions in Liverpool (Open-Meteo, the same source the
// MetaLiverpool city-data-framework uses) or a chosen preset, drawn with cheap
// effects:
//
//   - rain / snow, fog, an overcast colour grade and lightning are ONE
//     full-screen post-process stage. Its shader is rebuilt with #defines for
//     only the effects in use, and the stage is removed entirely when none are.
//     Precipitation is procedural (no particles) and depth-aware: three layers
//     at different distances, each hidden behind nearer buildings.
//   - clouds are a Cesium CloudCollection of static cumulus over the city.
//     "Volumetric clouds" (Ultra) is a dense two-layer sky (cumulus plus a high
//     altocumulus deck) that follows cloud cover and drifts with the wind.
//   - lightning also lights the clouds from inside and emits 'weather:flash'
//     (the envelope, every frame of a strike) so lighting can light the city.
//   - scene.fog (owned here) is thickened in fog so distant tiles fade and
//     coarser tiles are requested.
//
// Owns ctx.env.weather and emits 'env:weather' whenever it changes.

// ---- live data ----

const LIVE_URL =
  'https://api.open-meteo.com/v1/forecast?latitude=53.40871&longitude=-3.007835' +
  '&current=temperature_2m,relative_humidity_2m,precipitation,rain,snowfall,cloud_cover,' +
  'wind_speed_10m,wind_direction_10m,weather_code,visibility&timezone=Europe%2FLondon';
const LIVE_INTERVAL_MS = 10 * 60 * 1000;
const LIVE_TIMEOUT_MS = 10000;

// WMO weather codes, as in city-data-framework weather_endpoint.py.
const WEATHER_CODES = {
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Foggy',
  48: 'Depositing rime fog',
  51: 'Light drizzle',
  53: 'Moderate drizzle',
  55: 'Dense drizzle',
  56: 'Light freezing drizzle',
  57: 'Dense freezing drizzle',
  61: 'Slight rain',
  63: 'Moderate rain',
  65: 'Heavy rain',
  66: 'Light freezing rain',
  67: 'Heavy freezing rain',
  71: 'Slight snow fall',
  73: 'Moderate snow fall',
  75: 'Heavy snow fall',
  77: 'Snow grains',
  80: 'Slight rain showers',
  81: 'Moderate rain showers',
  82: 'Violent rain showers',
  85: 'Slight snow showers',
  86: 'Heavy snow showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm with slight hail',
  99: 'Thunderstorm with heavy hail',
};

// Precipitation intensity (0..1) implied by each WMO code.
const CODE_INTENSITY = {
  51: 0.15, 53: 0.25, 55: 0.35, 56: 0.2, 57: 0.35,
  61: 0.35, 63: 0.6, 65: 0.9, 66: 0.4, 67: 0.85,
  71: 0.3, 73: 0.55, 75: 0.9, 77: 0.25,
  80: 0.4, 81: 0.65, 82: 1.0, 85: 0.4, 86: 0.85,
  95: 0.8, 96: 0.9, 99: 1.0,
};

function typeFromCode(code) {
  if (code === 95 || code === 96 || code === 99) return 'storm';
  if (code === 45 || code === 48) return 'fog';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  if (code === 2 || code === 3) return 'cloudy';
  return 'sunny';
}

/** Fog amount 0..1 from visibility in metres (inverse of fogDensity() below: 0 = 20 km, 1 = 250 m). */
function fogFromVisibility(m) {
  if (!(m > 0)) return 0;
  return clamp01(1 - Math.log(m / 250) / Math.log(80));
}

/** Extinction coefficient (1/m) at ground level for a fog amount 0..1 (Koschmieder: ~3/visibility). */
function fogDensity(fog) {
  return 3 / (250 * Math.pow(80, 1 - fog));
}

// ---- preset weather ----

const MODES = [
  { value: 'live', label: 'Live (Liverpool now)' },
  { value: 'sunny', label: 'Sunny' },
  { value: 'cloudy', label: 'Cloudy' },
  { value: 'rain', label: 'Rain' },
  { value: 'snow', label: 'Snow' },
  { value: 'fog', label: 'Fog' },
  { value: 'storm', label: 'Storm' },
];

const PRESET_WEATHER = {
  sunny: { description: 'Sunny', cloudCover: 0.1, precipitation: 0, fog: 0, windSpeedKmh: 12, windDirectionDeg: 250, lightning: false },
  cloudy: { description: 'Cloudy', cloudCover: 0.85, precipitation: 0, fog: 0.1, windSpeedKmh: 20, windDirectionDeg: 240, lightning: false },
  rain: { description: 'Rain', cloudCover: 1, precipitation: 0.65, fog: 0.25, windSpeedKmh: 28, windDirectionDeg: 235, lightning: false },
  snow: { description: 'Snow', cloudCover: 1, precipitation: 0.6, fog: 0.3, windSpeedKmh: 12, windDirectionDeg: 20, lightning: false },
  fog: { description: 'Fog', cloudCover: 0.5, precipitation: 0, fog: 0.7, windSpeedKmh: 5, windDirectionDeg: 200, lightning: false },
  storm: { description: 'Thunderstorm', cloudCover: 1, precipitation: 1, fog: 0.35, windSpeedKmh: 55, windDirectionDeg: 225, lightning: true },
};

// ---- clouds ----

const MAX_CLOUDS = 30;
const CLOUD_CENTRE = { lon: -2.995, lat: 53.405 };
const CLOUD_RADIUS_M = 9000;
// Volumetric (Ultra): cumulus layer + high deck, in a square that wraps as it drifts.
const ULTRA_CUMULUS = 110;
const ULTRA_HIGH = 40;
const ULTRA_HALF_M = 11000;

// ---- helpers ----

function clamp01(x) {
  return Math.min(1, Math.max(0, x));
}
function smoothstep(a, b, x) {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}
function lerpN(a, b, t) {
  return a + (b - a) * t;
}
function lerp3(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
/** Small seeded PRNG so the cloud layout is the same on every load. */
function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function compass(deg) {
  const names = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  return names[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

// ---- shader ----

// Heights here are relative to the fog base (roughly street level, ~55 m
// ellipsoid height on the waterfront). REF_HEIGHT normalises pixel sizes to a
// 900 px tall canvas so the look doesn't change with resolution scale.
const SHADER_BODY = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform float u_time;
uniform float u_rain;        // 0..1, already faded by camera height
uniform float u_snow;
uniform vec2 u_slant;        // screen-space lean (dx per dy): x rain, y snow
uniform vec2 u_offset;       // camera rotation in reference pixels (keeps rain anchored to the world)
uniform float u_streak;      // streak length factor: 1 looking level, smaller looking down
uniform float u_light;       // precipitation brightness (dimmer at night)
uniform float u_fog;         // fog extinction at the fog base, 1/m
uniform float u_camHeight;   // camera height above the fog base, m
uniform vec3 u_up;           // local up at the camera (world coordinates)
uniform vec3 u_fogColor;
uniform float u_grade;       // 0..1 overcast grade
uniform float u_flash;       // 0..1 lightning
in vec2 v_textureCoordinates;

const float REF_HEIGHT = 900.0;
const float FOG_SCALE_HEIGHT = 220.0;
const float SKY_DISTANCE = 30000.0;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

#ifdef USE_DEPTH
// Distance from the camera to the scene at this pixel (SKY_DISTANCE for sky).
float sceneDistance() {
  float raw = texture(depthTexture, v_textureCoordinates).r;
  if (raw >= 1.0) return SKY_DISTANCE;
  vec4 eye = czm_windowToEyeCoordinates(gl_FragCoord.xy, raw);
  return min(length(eye.xyz / eye.w), SKY_DISTANCE);
}
#endif

#ifdef RAIN
// One layer of rain streaks. cell/len in reference pixels; returns 0..1 coverage.
float rainLayer(vec2 px, float cell, float len, float thick, float speed, float seed, float density) {
  px.x += px.y * u_slant.x;
  len *= u_streak;
  vec2 g = vec2(px.x / cell, px.y / (cell * len));
  float col = floor(g.x);
  g.y += u_time * speed + hash12(vec2(col, seed)) * 37.0;
  vec2 id = vec2(col, floor(g.y));
  if (hash12(id + seed) > density) return 0.0;
  vec2 f = fract(g);
  float dx = abs(f.x - (0.2 + 0.6 * hash12(id.yx + seed * 1.7))) * cell;
  float line = 1.0 - smoothstep(thick * 0.5, thick * 0.5 + 0.9, dx);
  // Streak spans 40% of the cell height: bright head at the bottom, fading tail.
  float t = (f.y - 0.6 * hash12(id * 1.31 + seed)) / 0.4;
  float body = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.3, 1.0, t));
  return line * body;
}
#endif

#ifdef SNOW
// One layer of snowflakes drifting with a little sideways wobble.
float snowLayer(vec2 px, float cell, float radius, float speed, float seed, float density) {
  px.x += px.y * u_slant.y;
  vec2 g = px / cell;
  g.y += u_time * speed;
  vec2 id = floor(g);
  float h = hash12(id + seed);
  if (h > density) return 0.0;
  vec2 o = (vec2(hash12(id * 1.7 + seed), hash12(id * 2.3 + seed)) - 0.5) * 0.5;
  o.x += 0.18 * sin(u_time * (0.8 + h) + h * 40.0);
  float d = length(fract(g) - 0.5 - o) * cell;
  return 1.0 - smoothstep(radius * 0.35, radius, d);
}
#endif

void main() {
  vec3 c = texture(colorTexture, v_textureCoordinates).rgb;

#ifdef USE_DEPTH
  float dist = sceneDistance();
#endif

#ifdef GRADE
  // Overcast: a little desaturated, darker and cooler.
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(c, vec3(lum), 0.35 * u_grade);
  c *= (1.0 - 0.12 * u_grade) * mix(vec3(1.0), vec3(0.97, 0.99, 1.03), u_grade);
#endif

#ifdef FOG
  // Exponential height fog integrated along the view ray (thick at street
  // level, thinning with height), so it reads right from the ground and from above.
  vec2 ndc = v_textureCoordinates * 2.0 - 1.0;
  vec4 near = czm_inverseProjection * vec4(ndc, -1.0, 1.0);
  vec3 dirWC = czm_inverseViewRotation * normalize(near.xyz / near.w);
  float mu = dot(dirWC, u_up);
  float h0 = max(u_camHeight, -100.0);
  float h1 = max(h0 + dist * mu, -100.0);
  float e0 = exp(-h0 / FOG_SCALE_HEIGHT);
  // Integral of u_fog * exp(-h / H) along the ray; the level-ray limit avoids 0/0.
  float opticalDepth = abs(h1 - h0) < 1.0
    ? u_fog * e0 * dist
    : u_fog * dist * FOG_SCALE_HEIGHT * (e0 - exp(-h1 / FOG_SCALE_HEIGHT)) / (h1 - h0);
  float fogAmount = 1.0 - exp(-opticalDepth);
  c = mix(c, u_fogColor + u_flash * 0.25, fogAmount);
#endif

  vec2 px = gl_FragCoord.xy * (REF_HEIGHT / czm_viewport.w) + u_offset;

#ifdef RAIN
  if (u_rain > 0.0) {
    float d = u_rain;
    float s = rainLayer(px, 26.0, 7.0, 1.6, 9.0, 1.0, 0.25 * d) * smoothstep(5.0, 8.0, dist);
    s += 0.8 * rainLayer(px, 15.0, 6.0, 1.1, 11.0, 7.0, 0.35 * d) * smoothstep(14.0, 22.0, dist);
    s += 0.6 * rainLayer(px, 9.0, 5.0, 0.8, 13.0, 13.0, 0.45 * d) * smoothstep(35.0, 55.0, dist);
#ifdef PRECIP_HQ
    // Fine distant rain and a grey rain curtain that thickens with distance.
    s += 0.45 * rainLayer(px, 5.0, 4.0, 0.6, 15.0, 19.0, 0.55 * d) * smoothstep(80.0, 130.0, dist);
    c = mix(c, vec3(0.62, 0.65, 0.7) * u_light, d * 0.22 * (1.0 - exp(-dist / 900.0)));
#endif
    c = mix(c, vec3(0.78, 0.81, 0.86) * u_light, clamp(s, 0.0, 1.0) * 0.45);
  }
#endif

#ifdef SNOW
  if (u_snow > 0.0) {
    float d = u_snow;
    float s = snowLayer(px, 70.0, 5.0, 2.0, 3.0, 0.45 * d) * smoothstep(4.0, 7.0, dist);
    s += snowLayer(px, 38.0, 3.0, 2.4, 9.0, 0.55 * d) * smoothstep(12.0, 18.0, dist);
    s += 0.8 * snowLayer(px, 20.0, 1.7, 2.5, 17.0, 0.65 * d) * smoothstep(30.0, 45.0, dist);
    s += 0.6 * snowLayer(px, 11.0, 1.1, 2.6, 23.0, 0.75 * d) * smoothstep(70.0, 100.0, dist);
#ifdef PRECIP_HQ
    s += 0.45 * snowLayer(px, 6.0, 0.8, 2.7, 29.0, 0.8 * d) * smoothstep(140.0, 200.0, dist);
    c = mix(c, vec3(0.86, 0.88, 0.92) * u_light, d * 0.18 * (1.0 - exp(-dist / 1200.0)));
#endif
    c = mix(c, vec3(0.95, 0.96, 1.0) * u_light, clamp(s, 0.0, 1.0) * 0.85);
  }
#endif

  // Lightning: brighten everything, more so the bright parts.
  c += u_flash * (vec3(0.45, 0.48, 0.6) + c * 0.6);

  out_FragColor = vec4(c, 1.0);
}
`;

export default {
  id: 'weather',
  title: 'Weather',

  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env } = ctx;

    // ---- settings ----
    settings.define('weather.mode', 'live');
    settings.define('weather.precip', true, { resetBefore: 2 });
    settings.define('weather.fog', true, { presets: { low: true, medium: true, high: true } });
    settings.define('weather.clouds', true, { resetBefore: 2 });
    settings.define('weather.volumetricClouds', false, { presets: { low: false, medium: false, high: false, ultra: true } });
    settings.define('weather.precipDetail', false, { presets: { low: false, medium: false, high: false, ultra: true } });
    settings.define('weather.grade', false, { presets: { low: false, medium: true, high: true } });
    settings.define('weather.lightning', true, { resetBefore: 2 });
    settings.define('weather.reduceFlashing', true);

    injectStyle();

    // ---- UI ----
    const sec = ui.section('weather', 'Weather', { group: 'environment', icon: '🌦️', order: 35 });
    sec.select('Weather', 'weather.mode', MODES, { hint: 'Live polls Open-Meteo every 10 minutes' });
    const card = ui.el('div', { class: 'weather-card' });
    sec.body.append(card);
    sec.heading('Effects');
    sec.toggle('Rain and snow', 'weather.precip', { cost: 'medium', hint: 'Full-screen rain streaks / snowflakes (animated while visible)' });
    sec.toggle('Fog and haze', 'weather.fog', { cost: 'low', hint: 'Distance fog matched to visibility and time of day' });
    sec.toggle('Clouds', 'weather.clouds', { cost: 'medium', hint: 'Cumulus clouds over the city, more when overcast' });
    sec.toggle('Volumetric cloud sky', 'weather.volumetricClouds', {
      cost: 'high',
      hint: 'A dense two-layer sky (cumulus and a high deck) that follows cloud cover and drifts with the wind. Needs Clouds on; renders continuously.',
    });
    sec.toggle('Detailed rain and snow', 'weather.precipDetail', { cost: 'medium', hint: 'Extra distant rain / snow layers and a rain curtain' });
    sec.toggle('Overcast colour grade', 'weather.grade', { cost: 'low', hint: 'Slightly darker, greyer image under cloud and rain' });
    sec.toggle('Lightning in storms', 'weather.lightning', { cost: 'low' });
    sec.toggle('Reduce flashing', 'weather.reduceFlashing', {
      hint: 'Lightning becomes a soft, slow glow instead of bright flashes (recommended for photosensitive users)',
    });

    // ---- weather state ----
    let live = null; // last live reading (for the card)
    let liveError = null;
    let liveTimer = null;
    let liveAbort = null;

    function setWeather(w) {
      const next = {
        type: w.type,
        cloudCover: clamp01(w.cloudCover),
        precipitation: clamp01(w.precipitation),
        fog: clamp01(w.fog),
        windSpeedKmh: w.windSpeedKmh,
        windDirectionDeg: w.windDirectionDeg,
        lightning: !!w.lightning,
        description: w.description,
      };
      const changed = Object.keys(next).some((k) => env.weather[k] !== next[k]);
      Object.assign(env.weather, next); // in place: readers may keep a reference
      if (changed) events.emit('env:weather', env.weather);
      updateTargets();
      syncLightning();
      updateCard();
    }

    function applyPreset(type) {
      setWeather({ type, ...PRESET_WEATHER[type] });
    }

    function fromLive(cur) {
      const code = cur.weather_code;
      const type = typeFromCode(code);
      const wet = type === 'rain' || type === 'snow' || type === 'storm';
      let fog = fogFromVisibility(cur.visibility);
      if (type === 'fog') fog = Math.max(fog, 0.75);
      return {
        type,
        description: WEATHER_CODES[code] ?? 'Unknown',
        cloudCover: (cur.cloud_cover ?? 0) / 100,
        // Intensity from the code, raised by the measured amount (mm in the last interval).
        precipitation: wet ? Math.max(CODE_INTENSITY[code] ?? 0.3, clamp01((cur.precipitation ?? 0) / 6)) : 0,
        fog,
        windSpeedKmh: cur.wind_speed_10m ?? 0,
        windDirectionDeg: cur.wind_direction_10m ?? 0,
        lightning: type === 'storm',
      };
    }

    async function fetchLive() {
      liveAbort?.abort();
      const abort = new AbortController();
      liveAbort = abort;
      const timeout = setTimeout(() => abort.abort(), LIVE_TIMEOUT_MS);
      try {
        const res = await fetch(LIVE_URL, { signal: abort.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!data?.current) throw new Error('no current conditions');
        if (settings.get('weather.mode') !== 'live') return;
        live = { ...data.current, fetchedAt: new Date() };
        liveError = null;
        setWeather(fromLive(data.current));
      } catch (err) {
        // Superseded by a newer request, or the user left Live mode.
        if (liveAbort !== abort || settings.get('weather.mode') !== 'live') return;
        console.warn('[weather] live weather unavailable, using Sunny:', err.message || err);
        liveError = 'Live weather unavailable, showing Sunny. Retrying in 10 minutes.';
        if (settings.get('weather.mode') === 'live') applyPreset('sunny');
      } finally {
        clearTimeout(timeout);
        if (liveAbort === abort) liveAbort = null;
      }
    }

    function applyMode(mode) {
      clearInterval(liveTimer);
      liveTimer = null;
      if (mode === 'live') {
        updateCard();
        fetchLive();
        liveTimer = setInterval(fetchLive, LIVE_INTERVAL_MS);
      } else {
        liveAbort?.abort();
        applyPreset(PRESET_WEATHER[mode] ? mode : 'sunny');
      }
    }

    function updateCard() {
      const mode = settings.get('weather.mode');
      const w = env.weather;
      const wind = `${Math.round(w.windSpeedKmh)} km/h ${compass(w.windDirectionDeg)}`;
      const rows = [];
      if (mode === 'live' && live && !liveError) {
        const time = live.fetchedAt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        rows.push(
          ui.el('div', { class: 'weather-card-main' },
            ui.el('span', { class: 'weather-card-temp', text: `${Math.round(live.temperature_2m)}°C` }),
            ui.el('span', { text: w.description })),
          ui.el('div', { class: 'weather-card-meta', text: `Wind ${wind} · Humidity ${Math.round(live.relative_humidity_2m)}%` }),
          ui.el('div', { class: 'weather-card-meta', text: `Cloud ${Math.round(w.cloudCover * 100)}% · Visibility ${(live.visibility / 1000).toFixed(1)} km · Updated ${time}` }),
        );
      } else if (mode === 'live') {
        rows.push(ui.el('div', { class: 'weather-card-meta', text: liveError || 'Fetching live weather for Liverpool…' }));
      } else {
        rows.push(
          ui.el('div', { class: 'weather-card-main' }, ui.el('span', { text: `${w.description} (preset)` })),
          ui.el('div', { class: 'weather-card-meta', text: `Wind ${wind} · Choose Live for current conditions` }),
        );
      }
      card.replaceChildren(...rows);
    }

    // ---- effect targets and tweening ----
    // Uniform values ease from `cur` to `tgt` so weather changes fade in and out.
    const TWEEN_KEYS = ['rain', 'snow', 'fog', 'grade'];
    const cur = { rain: 0, snow: 0, fog: 0, grade: 0 };
    const tgt = { rain: 0, snow: 0, fog: 0, grade: 0 };

    function updateTargets() {
      const w = env.weather;
      const precip = settings.get('weather.precip') ? w.precipitation : 0;
      tgt.rain = w.type === 'rain' || w.type === 'storm' ? precip : 0;
      tgt.snow = w.type === 'snow' ? precip : 0;
      tgt.fog = settings.get('weather.fog') ? w.fog : 0;
      const overcast = smoothstep(0.4, 1, w.cloudCover) * 0.6 + w.precipitation * 0.3 + w.fog * 0.3 + (w.type === 'storm' ? 0.2 : 0);
      tgt.grade = settings.get('weather.grade') ? clamp01(overcast) : 0;
      syncStage();
      syncClouds();
      if (stage) render.setAnimating('weather', true); // run the tween; tick() turns it off again
      render.request();
    }

    // ---- post-process stage ----
    let stage = null;
    let stageKey = '';
    const u = {
      time: 0,
      rain: 0,
      snow: 0,
      slant: new Cesium.Cartesian2(),
      offset: new Cesium.Cartesian2(),
      streak: 1,
      light: 1,
      fog: 0,
      camHeight: 0,
      up: new Cesium.Cartesian3(0, 0, 1),
      fogColor: new Cesium.Cartesian3(0.75, 0.78, 0.82),
      grade: 0,
      flash: 0,
    };
    const uniforms = {
      u_time: () => u.time,
      u_rain: () => u.rain,
      u_snow: () => u.snow,
      u_slant: () => u.slant,
      u_offset: () => u.offset,
      u_streak: () => u.streak,
      u_light: () => u.light,
      u_fog: () => u.fog,
      u_camHeight: () => u.camHeight,
      u_up: () => u.up,
      u_fogColor: () => u.fogColor,
      u_grade: () => u.grade,
      u_flash: () => u.flash,
    };

    function lightningActive() {
      return settings.get('weather.lightning') && env.weather.lightning;
    }

    /** Which shader variant is needed now (empty string = no stage at all). */
    function wantedDefines() {
      const on = (k) => Math.max(cur[k], tgt[k]) > 0.003;
      const defs = [];
      if (on('rain')) defs.push('RAIN');
      if (on('snow')) defs.push('SNOW');
      if (on('fog')) defs.push('FOG');
      if (on('grade')) defs.push('GRADE');
      if (defs.some((d) => d !== 'GRADE')) defs.push('USE_DEPTH');
      if ((defs.includes('RAIN') || defs.includes('SNOW')) && settings.get('weather.precipDetail')) defs.push('PRECIP_HQ');
      if (!defs.length && lightningActive()) defs.push('FLASH_ONLY');
      return defs;
    }

    function syncStage() {
      const defs = wantedDefines();
      const key = defs.join('|');
      if (key === stageKey) return;
      if (stage) {
        scene.postProcessStages.remove(stage); // also destroys it
        stage = null;
      }
      stageKey = key;
      if (defs.length) {
        const header = defs.map((d) => `#define ${d}\n`).join('');
        stage = scene.postProcessStages.add(
          new Cesium.PostProcessStage({ name: 'weather', fragmentShader: header + SHADER_BODY, uniforms }),
        );
      }
      syncTick();
      render.request();
    }

    // ---- lightning ----
    let lightningTimer = null;
    let flashStart = -1;

    function syncLightning() {
      if (lightningActive()) {
        if (!lightningTimer) scheduleStrike();
      } else {
        clearTimeout(lightningTimer);
        lightningTimer = null;
        flashStart = -1;
        u.flash = 0;
      }
      syncStage();
    }

    function scheduleStrike() {
      lightningTimer = setTimeout(() => {
        lightningTimer = null;
        if (!document.hidden && stage) {
          flashStart = performance.now();
          render.setAnimating('weather', true);
          events.emit('weather:lightning'); // for anyone who wants to react (thunder, lighting...)
        }
        if (lightningActive()) scheduleStrike();
      }, 5000 + Math.random() * 15000);
    }

    /** Flash brightness t ms after a strike, or -1 once it is over. */
    function flashEnvelope(t) {
      if (settings.get('weather.reduceFlashing')) {
        // A soft 1.5 s glow peaking at +8%: no abrupt luminance change.
        return t > 1500 ? -1 : 0.08 * Math.sin((Math.PI * t) / 1500);
      }
      // Two quick pulses (well under 3 flashes per second), then a short decay.
      if (t < 70) return 0.9;
      if (t < 180) return 0.9 * (1 - (t - 70) / 110) + 0.1;
      if (t < 230) return 0.1;
      if (t < 290) return 0.55;
      if (t < 700) return 0.55 * Math.exp(-(t - 290) / 120);
      return -1;
    }

    // ---- clouds ----
    let clouds = null;
    let cloudSpecs = null;
    let cloudsUltra = false; // the current collection is the volumetric (drifting) sky
    const cloudEnu = Cesium.Transforms.eastNorthUpToFixedFrame(Cesium.Cartesian3.fromDegrees(CLOUD_CENTRE.lon, CLOUD_CENTRE.lat, 0));
    const cloudLocal = new Cesium.Cartesian3();
    let cloudFlash = 0;

    function buildCloudSpecs() {
      const rnd = mulberry32(1207);
      const mPerDegLat = 111320;
      const mPerDegLon = 111320 * Math.cos(Cesium.Math.toRadians(CLOUD_CENTRE.lat));
      const specs = [];
      for (let i = 0; i < MAX_CLOUDS; i++) {
        const r = CLOUD_RADIUS_M * Math.sqrt(rnd());
        const a = rnd() * Math.PI * 2;
        const width = 700 + rnd() * 1100;
        const aspect = 0.3 + rnd() * 0.15;
        specs.push({
          position: Cesium.Cartesian3.fromDegrees(
            CLOUD_CENTRE.lon + (r * Math.cos(a)) / mPerDegLon,
            CLOUD_CENTRE.lat + (r * Math.sin(a)) / mPerDegLat,
            650 + rnd() * 750,
          ),
          // scale is the billboard size in metres; maximumSize is in the cloud
          // shader's noise space (Cesium samples noise at noiseDetail * size),
          // so it stays small, like Cesium's examples, whatever the cloud's size.
          scale: new Cesium.Cartesian2(width, width * aspect),
          maximumSize: new Cesium.Cartesian3(40, 40 * aspect, 12 + rnd() * 6),
          slice: 0.3 + rnd() * 0.3,
          hideRadius: width * 1.2,
        });
      }
      return specs;
    }

    /**
     * Volumetric sky: cumulus (some in clusters of 2-3 puffs) at 600-1500 m
     * and a high, flat altocumulus deck at 2400-3400 m. Positions are local
     * east/north offsets in a square that wraps as the clouds drift.
     */
    function buildUltraSpecs() {
      const rnd = mulberry32(4471);
      const specs = [];
      const local = (x, y, z) => Cesium.Matrix4.multiplyByPoint(cloudEnu, new Cesium.Cartesian3(x, y, z), new Cesium.Cartesian3());
      while (specs.length < ULTRA_CUMULUS) {
        const cx = (rnd() * 2 - 1) * ULTRA_HALF_M;
        const cy = (rnd() * 2 - 1) * ULTRA_HALF_M;
        const base = 600 + rnd() * 900;
        const puffs = 1 + Math.floor(rnd() * 3);
        for (let k = 0; k < puffs && specs.length < ULTRA_CUMULUS; k++) {
          const width = 600 + rnd() * 1600;
          const aspect = 0.32 + rnd() * 0.2;
          const x = cx + (rnd() - 0.5) * width * 1.2;
          const y = cy + (rnd() - 0.5) * width * 0.8;
          const z = base + rnd() * 150;
          specs.push({
            x, y, z,
            position: local(x, y, z),
            scale: new Cesium.Cartesian2(width, width * aspect),
            maximumSize: new Cesium.Cartesian3(42, 42 * aspect, 13 + rnd() * 7),
            slice: 0.32 + rnd() * 0.3,
            hideRadius: width * 1.1,
            layer: 0,
            rank: rnd(), // show order as cover rises
          });
        }
      }
      for (let i = 0; i < ULTRA_HIGH; i++) {
        const width = 2200 + rnd() * 2600;
        const x = (rnd() * 2 - 1) * ULTRA_HALF_M;
        const y = (rnd() * 2 - 1) * ULTRA_HALF_M;
        const z = 2400 + rnd() * 1000;
        specs.push({
          x, y, z,
          position: local(x, y, z),
          scale: new Cesium.Cartesian2(width, width * (0.12 + rnd() * 0.08)),
          maximumSize: new Cesium.Cartesian3(50, 7, 10 + rnd() * 4),
          slice: 0.25 + rnd() * 0.2,
          hideRadius: width * 0.8,
          layer: 1,
          rank: rnd(),
        });
      }
      return specs;
    }

    function wantUltraClouds() {
      return !!settings.get('weather.volumetricClouds');
    }

    function syncClouds() {
      const want = settings.get('weather.clouds') && env.weather.cloudCover > 0.05;
      const ultra = want && wantUltraClouds();
      if (clouds && (!want || ultra !== cloudsUltra)) {
        scene.primitives.remove(clouds); // also destroys it
        clouds = null;
        cloudSpecs = null;
      }
      if (want && !clouds) {
        cloudsUltra = ultra;
        cloudSpecs = ultra ? buildUltraSpecs() : buildCloudSpecs();
        clouds = scene.primitives.add(new Cesium.CloudCollection({ noiseDetail: ultra ? 18 : 16 }));
        for (const s of cloudSpecs) {
          s.cloud = clouds.add({ position: s.position, scale: s.scale, maximumSize: s.maximumSize, slice: s.slice });
        }
      }
      if (clouds) {
        updateCloudLook();
        updateCloudVisibility(true);
      }
      // The volumetric sky drifts, so it renders every frame while it exists.
      render.setAnimating('weather-clouds', !!clouds && cloudsUltra);
      syncTick();
    }

    function updateCloudLook() {
      if (!clouds) return;
      const w = env.weather;
      const overcast = smoothstep(0.4, 1, w.cloudCover) * 0.5 + w.precipitation * 0.3 + (w.type === 'storm' ? 0.2 : 0);
      const brightness = (1 - 0.5 * clamp01(overcast)) * daylight();
      const elev = env.sunElevationDeg ?? 45;
      // Warm tint near sunrise / sunset.
      const warm = 1 - smoothstep(0, 12, elev) * (elev > -4 ? 1 : 0);
      const color = new Cesium.Color(1, 1 - 0.12 * warm, 1 - 0.22 * warm, 1);
      // Lightning lights the clouds from inside (bluish white).
      const fl = cloudFlash;
      const flashColor = fl > 0 ? new Cesium.Color(lerpN(color.red, 0.85, fl), lerpN(color.green, 0.9, fl), lerpN(color.blue, 1, fl), 1) : color;
      for (const s of cloudSpecs) {
        // The high deck is a little brighter and cooler (thin ice/water cloud).
        s.cloud.brightness = Math.min(1, (s.layer === 1 ? brightness * 1.08 : brightness) + 1.2 * fl);
        s.cloud.color = flashColor;
      }
    }

    // Hide clouds the camera is inside or very close to (they would fill the
    // screen and are the most expensive to draw), and show `cloudCover` of them.
    let lastCamPos = new Cesium.Cartesian3();
    function updateCloudVisibility(force) {
      const camPos = scene.camera.positionWC;
      if (!force && !cloudsUltra && Cesium.Cartesian3.equalsEpsilon(camPos, lastCamPos, 0, 20)) return;
      lastCamPos = Cesium.Cartesian3.clone(camPos, lastCamPos);
      const cover = env.weather.cloudCover;
      if (cloudsUltra) {
        // Cumulus fill in with cover; the high deck joins above ~35% cover.
        const lowShare = clamp01(cover * 1.1);
        const highShare = smoothstep(0.35, 1, cover);
        for (const s of cloudSpecs) {
          const share = s.layer === 0 ? lowShare : highShare;
          s.cloud.show = s.rank < share && Cesium.Cartesian3.distance(camPos, s.position) > s.hideRadius;
        }
        return;
      }
      const count = Math.round(cover * MAX_CLOUDS);
      cloudSpecs.forEach((s, i) => {
        s.cloud.show = i < count && Cesium.Cartesian3.distance(camPos, s.position) > s.hideRadius;
      });
    }

    /** Drift the volumetric sky with the wind (positions wrap inside the square). */
    function driftClouds() {
      const w = env.weather;
      const t = (Date.now() / 1000) % 100000;
      const to = Cesium.Math.toRadians((w.windDirectionDeg ?? 250) + 180);
      const speed = Math.max(1.5, (w.windSpeedKmh ?? 15) / 3.6);
      const span = ULTRA_HALF_M * 2;
      const wrap = (v) => ((((v + ULTRA_HALF_M) % span) + span) % span) - ULTRA_HALF_M;
      for (const s of cloudSpecs) {
        // The high deck moves a little faster (stronger wind aloft).
        const k = s.layer === 1 ? 1.6 : 1;
        cloudLocal.x = wrap(s.x + Math.sin(to) * speed * k * t);
        cloudLocal.y = wrap(s.y + Math.cos(to) * speed * k * t);
        cloudLocal.z = s.z;
        Cesium.Matrix4.multiplyByPoint(cloudEnu, cloudLocal, s.position);
        s.cloud.position = s.position;
      }
    }

    // ---- per-frame update (only registered while the stage or clouds exist) ----
    let removeTick = null;
    let lastTick = performance.now();
    let unwrappedHeading = 0;
    let lastHeading = null;
    const upScratch = new Cesium.Cartesian3();

    function syncTick() {
      const want = !!stage || !!clouds;
      if (want && !removeTick) {
        lastTick = performance.now();
        removeTick = scene.preRender.addEventListener(tick);
      } else if (!want && removeTick) {
        removeTick();
        removeTick = null;
        render.setAnimating('weather', false);
        applySceneFog(0);
      }
    }

    function daylight() {
      const e = env.sunElevationDeg ?? 45;
      return 0.25 + 0.75 * smoothstep(-8, 8, e);
    }

    function fogColour() {
      const e = env.sunElevationDeg ?? 45;
      const day = [0.74, 0.77, 0.81];
      const dusk = [0.62, 0.55, 0.52];
      const night = [0.05, 0.06, 0.09];
      let c;
      if (e >= 8) c = day;
      else if (e >= -2) c = lerp3(dusk, day, (e + 2) / 10);
      else if (e >= -10) c = lerp3(night, dusk, (e + 10) / 8);
      else c = night;
      const dim = 1 - 0.2 * cur.grade;
      return Cesium.Cartesian3.fromElements(c[0] * dim, c[1] * dim, c[2] * dim, u.fogColor);
    }

    function applySceneFog(fog) {
      // Cesium's own fog: thicker in fog, and distant tiles are requested at
      // lower detail (a performance win the post-process fog hides anyway).
      scene.fog.enabled = true;
      scene.fog.density = 0.0006 * (1 + 3 * fog);
      scene.fog.screenSpaceErrorFactor = 2 + 6 * fog;
    }

    function tick() {
      const now = performance.now();
      const dt = Math.min(0.25, (now - lastTick) / 1000);
      lastTick = now;

      // Ease current values towards the targets.
      let tweening = false;
      const k = 1 - Math.exp(-dt / 0.5);
      for (const key of TWEEN_KEYS) {
        const d = tgt[key] - cur[key];
        if (Math.abs(d) > 0.004) {
          cur[key] += d * k;
          tweening = true;
        } else {
          cur[key] = tgt[key];
        }
      }

      const camera = scene.camera;
      const height = camera.positionCartographic.height;

      // Precipitation fades out above the cloud base.
      const heightFade = 1 - smoothstep(1200, 2500, height);
      u.rain = cur.rain * heightFade;
      u.snow = cur.snow * heightFade;
      const precipVisible = !!stage && u.rain + u.snow > 0.003;

      if (precipVisible) {
        u.time = (now / 1000) % 3600;
        // Wind leans the streaks: its across-screen component over the fall speed.
        const w = env.weather;
        const toward = Cesium.Math.toRadians(w.windDirectionDeg + 180);
        const across = (w.windSpeedKmh / 3.6) * Math.sin(toward - camera.heading);
        u.slant.x = Cesium.Math.clamp(across / 8, -0.7, 0.7);
        u.slant.y = Cesium.Math.clamp(across / 1.5, -1.2, 1.2);
        // Rotating the camera scrolls the pattern so rain stays put in the world.
        if (lastHeading !== null) {
          unwrappedHeading += Cesium.Math.negativePiToPi(camera.heading - lastHeading);
        }
        lastHeading = camera.heading;
        const pxPerRad = 900 / (camera.frustum.fovy || 1);
        u.offset.x = unwrappedHeading * pxPerRad;
        u.offset.y = camera.pitch * pxPerRad;
        u.streak = 1 - 0.7 * smoothstep(0.5, 1.4, -camera.pitch);
        u.light = 0.35 + 0.65 * daylight();
      }

      // Fog.
      // Fade the density to zero over the bottom of the range so fog doesn't pop off.
      u.fog = cur.fog > 0 ? fogDensity(cur.fog) * Math.min(1, cur.fog / 0.1) : 0;
      u.camHeight = height - 55;
      scene.globe.ellipsoid.geodeticSurfaceNormal(camera.positionWC, upScratch);
      Cesium.Cartesian3.clone(upScratch, u.up);
      fogColour();
      applySceneFog(cur.fog);
      u.grade = cur.grade;

      // Lightning. With realistic relighting on, the lighting feature lights
      // the city itself (from the 'weather:flash' envelope), so the flat
      // full-screen flash is reduced.
      let flashing = false;
      const wasFlash = u.flash > 0 || cloudFlash > 0;
      let envelope = 0;
      if (flashStart >= 0) {
        const f = flashEnvelope(now - flashStart);
        if (f < 0) {
          flashStart = -1;
        } else {
          envelope = f;
          flashing = true;
        }
      }
      u.flash = envelope * (settings.get('lighting.relight') ? 0.6 : 1);
      if (flashing || wasFlash) {
        cloudFlash = envelope;
        events.emit('weather:flash', envelope);
        if (clouds) updateCloudLook();
      }

      if (clouds) {
        if (cloudsUltra) driftClouds();
        updateCloudVisibility(false);
      }

      render.setAnimating('weather', precipVisible || tweening || flashing);
      // A finished fade may let us drop effects from the shader; do it outside the render.
      if (!tweening && wantedDefines().join('|') !== stageKey) setTimeout(syncStage, 0);
    }

    // ---- wiring ----
    settings.onChange('weather.mode', applyMode);
    for (const key of ['weather.precip', 'weather.fog', 'weather.grade']) settings.onChange(key, updateTargets);
    settings.onChange('weather.clouds', syncClouds);
    settings.onChange('weather.volumetricClouds', syncClouds);
    settings.onChange('weather.precipDetail', syncStage);
    settings.onChange('weather.lightning', syncLightning);
    events.on('env:time', () => {
      updateCloudLook();
      render.request();
    });
    document.addEventListener('visibilitychange', () => {
      // Catch up on a live reading that went stale while the tab was hidden.
      if (!document.hidden && settings.get('weather.mode') === 'live' && live && Date.now() - live.fetchedAt > LIVE_INTERVAL_MS) {
        fetchLive();
      }
    });

    applyMode(settings.get('weather.mode'));
    if (settings.get('weather.mode') === 'live') events.emit('env:weather', env.weather); // defaults until the fetch lands
  },
};

function injectStyle() {
  if (document.getElementById('weather-style')) return;
  const style = document.createElement('style');
  style.id = 'weather-style';
  style.textContent = `
.weather-card { background: var(--bg-2); border-radius: var(--radius); padding: 8px 10px; margin: 6px 0; display: flex; flex-direction: column; gap: 3px; }
.weather-card-main { display: flex; align-items: baseline; gap: 8px; font-weight: 600; }
.weather-card-temp { font-family: var(--font-head); font-size: 20px; color: var(--accent); }
.weather-card-meta { color: var(--muted); font-size: 11.5px; line-height: 1.35; }
`;
  document.head.append(style);
}
