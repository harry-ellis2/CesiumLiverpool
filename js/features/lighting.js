// Time of day and lighting (MetaLiverpool "change-time-of-day": dawn / midday /
// dusk / night / live).
//
// - Sets viewer.clock.currentTime from a Europe/London local date + hour (BST
//   handled with Intl). The clock never animates; "Live" re-reads the real
//   clock once a minute, and the optional time-lapse is the only thing that
//   asks for continuous rendering.
// - Owns ctx.env.hour / isNight / sunElevationDeg and emits 'env:time'.
// - The Liverpool photogrammetry is KHR_materials_unlit (baked daylight), so
//   scene lighting does not change it. A CustomShader on every tileset does the
//   lighting instead. Its GLSL is assembled from only the pieces in use:
//     * time-of-day tint (warm at dawn/dusk, dark blue at night) and a gentle
//       sun-facing term at low sun (every preset);
//     * "realistic relighting" (Ultra): a sun + sky lighting model from the
//       mesh normals (warm key light, cool sky fill), wet streets with sky
//       reflections and sun glints in rain, snow settling on flat surfaces,
//       lightning lighting the city from above;
//     * drifting cloud shadows (Ultra);
//     * procedural lit windows at night: a per-facade grid aligned to the wall
//       orientation, level floors, offices / homes / shopfronts that switch on
//       and off with the hour, varied tungsten / LED / fluorescent / TV tints,
//       and (Ultra) parallax room interiors with curtains and blinds;
//     * street-light glow on pavements and lower walls at night (Ultra).
//   Height above ground comes from data/flood_dem.bin (25 m ground grid),
//   uploaded once as a texture.
// - Globe lighting, dynamic atmosphere, sun / moon / stars and the scene light
//   colour follow the same curve, so the ground beyond the tiles matches.
// - Optional effects, each fully disabled when off: shadows (2048 / 4096,
//   soft), HDR + tone mapping + exposure, bloom, ambient occlusion, lens flare
//   and one "cinematic" post-process stage (aerial-perspective haze, colour
//   grade + vignette, film grain).
// - Reacts to 'env:weather': overcast and rain dim and desaturate the light,
//   and hide the sun disc, shadows and lens flare under thick cloud.
//   'weather:flash' (lightning envelope) lights the city when relighting is on.
// - Other features add GLSL to the tileset shader through ctx.tileShader (see
//   js/main.js); their code runs at the start of fragmentMain.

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

/** Interpolate rows [x, ...values] at x (clamped at both ends). */
function keyed(rows, x) {
  let i = 0;
  while (i < rows.length - 2 && x > rows[i + 1][0]) i++;
  const a = rows[i];
  const b = rows[i + 1];
  const t = clamp((x - a[0]) / (b[0] - a[0]), 0, 1);
  return a.slice(1).map((v, k) => lerp(v, b[k + 1], t));
}

function lookAt(elev) {
  const [r, g, b, brightness] = keyed(KEYS, elev);
  return { r, g, b, brightness };
}

// Relighting model (Ultra). Sun colour by elevation, sky (fill) colour by elevation.
const SUN_COLOUR = [
  [-1, 1.0, 0.42, 0.18],
  [2, 1.0, 0.56, 0.28],
  [6, 1.0, 0.74, 0.48],
  [15, 1.0, 0.9, 0.78],
  [35, 1.0, 0.97, 0.92],
  [90, 1.0, 0.98, 0.95],
];
const SKY_COLOUR = [
  [-18, 0.32, 0.38, 0.6],
  [-8, 0.34, 0.42, 0.72],
  [-3, 0.42, 0.5, 0.86],
  [3, 0.56, 0.62, 0.9],
  [15, 0.6, 0.7, 0.95],
  [90, 0.62, 0.72, 0.95],
];
// Aerial-perspective haze colour (display space) by elevation.
const HAZE_COLOUR = [
  [-14, 0.03, 0.035, 0.055],
  [-6, 0.12, 0.14, 0.22],
  [-2, 0.42, 0.4, 0.48],
  [2, 0.9, 0.7, 0.55],
  [8, 0.82, 0.8, 0.8],
  [20, 0.68, 0.75, 0.86],
  [90, 0.66, 0.74, 0.87],
];

// Share of windows lit by local hour (homes, offices, shopfronts).
const HOME_LIT = [[0, 0.14], [1, 0.08], [2, 0.05], [4, 0.035], [5.5, 0.06], [6.5, 0.22], [8, 0.16], [9, 0.07], [16, 0.1], [17.5, 0.36], [19, 0.5], [21, 0.5], [22, 0.42], [23, 0.28], [24, 0.14]];
const OFFICE_LIT = [[0, 0.05], [6, 0.06], [7, 0.25], [8, 0.6], [9, 0.75], [17, 0.75], [18, 0.55], [19, 0.35], [20, 0.22], [21, 0.14], [22, 0.08], [23, 0.05], [24, 0.05]];
const SHOP_LIT = [[0, 0.14], [6, 0.15], [7.5, 0.4], [9, 0.85], [17.5, 0.85], [19, 0.65], [21, 0.45], [22, 0.3], [23, 0.2], [24, 0.14]];

const lum3 = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

// ---------------------------------------------------------------------------
// Ground grid (data/flood_dem.*, built by tools/build-flood.mjs) for height
// above ground in the shader: shopfronts on the ground floor, no windows on
// the street, street glow on pavements. The shader's local frame is the
// grid's east-north-up tangent plane, so the same frame serves the windows.
// ---------------------------------------------------------------------------

const DEM_DEFAULT = { origin: { lon: -2.9552, lat: 53.4017, height: 0 }, curvature: { inv2N: 7.822348873278368e-8, inv2M: 7.841088033693609e-8 } };

async function loadDem(Cesium) {
  const meta = await (await fetch('data/flood_dem.json')).json();
  const buf = await (await fetch('data/flood_dem.bin')).arrayBuffer();
  const { nx, ny } = meta;
  const src = new Int16Array(buf, 0, nx * ny);
  const rgba = new Uint8Array(nx * ny * 4);
  for (let i = 0; i < nx * ny; i++) {
    const v = src[i];
    if (v === meta.nodata) continue; // alpha 0 = no data
    const flags = v & 3;
    const h = (v - flags) / 40;
    const q = clamp(Math.round((h + 50) * 100), 0, 65535);
    rgba[i * 4] = q >> 8;
    rgba[i * 4 + 1] = q & 255;
    rgba[i * 4 + 2] = flags ? 255 : 0;
    rgba[i * 4 + 3] = 255;
  }
  return {
    meta,
    texture: new Cesium.TextureUniform({
      typedArray: rgba,
      width: nx,
      height: ny,
      repeat: false,
      minificationFilter: Cesium.TextureMinificationFilter.NEAREST,
      magnificationFilter: Cesium.TextureMagnificationFilter.NEAREST,
    }),
  };
}

// ---------------------------------------------------------------------------
// Tileset custom shader
// ---------------------------------------------------------------------------

const LT_FUNCS = /* glsl */ `
float lt_hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float lt_noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(lt_hash(i), lt_hash(i + vec2(1.0, 0.0)), u.x), mix(lt_hash(i + vec2(0.0, 1.0)), lt_hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float lt_fbm(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    s += a * lt_noise(p);
    p = p * 2.03 + 17.1;
    a *= 0.5;
  }
  return s;
}
`;

const LT_DEM = /* glsl */ `
// Ground height (ellipsoid metres) from the 25 m grid, bilinear over valid cells.
float lt_demTap(vec2 cellIdx, float wt, inout float wsum, inout float water) {
  if (any(lessThan(cellIdx, vec2(0.0))) || any(greaterThanEqual(cellIdx, u_demSize))) return 0.0;
  vec4 t = texture(u_dem, (cellIdx + 0.5) / u_demSize);
  float w = wt * step(0.5, t.a);
  wsum += w;
  water += w * t.b;
  return w * ((floor(t.r * 255.0 + 0.5) * 256.0 + floor(t.g * 255.0 + 0.5)) / 100.0 - 50.0);
}
float lt_ground(vec2 xy, out float ok, out float water) {
  vec2 g = (xy - u_demOrigin) / 25.0 - 0.5;
  vec2 i = floor(g);
  vec2 f = g - i;
  float wsum = 0.0;
  water = 0.0;
  float h = lt_demTap(i, (1.0 - f.x) * (1.0 - f.y), wsum, water)
          + lt_demTap(i + vec2(1.0, 0.0), f.x * (1.0 - f.y), wsum, water)
          + lt_demTap(i + vec2(0.0, 1.0), (1.0 - f.x) * f.y, wsum, water)
          + lt_demTap(i + vec2(1.0, 1.0), f.x * f.y, wsum, water);
  ok = step(0.001, wsum);
  water = wsum > 0.0 ? water / wsum : 0.0;
  return wsum > 0.0 ? h / wsum : 0.0;
}
`;

// Albedo changes from the weather (before lighting).
const RELIGHT_SURFACE = /* glsl */ `
    float upN = nL.z;
    float snowCov = u_snow * smoothstep(0.45, 0.8, upN)
      * smoothstep(0.35, 0.6, lt_noise(pL.xy * 0.6) * 0.4 + lt_noise(pL.xy * 0.07) * 0.6 + u_snow * 0.35 - 0.15);
    alb = mix(alb, vec3(0.8, 0.83, 0.88), snowCov);
    float puddle = smoothstep(0.58, 0.78, lt_noise(pL.xy * 0.3)) * smoothstep(0.9, 0.97, upN);
    float wetness = u_wet * mix(0.35, 1.0, smoothstep(0.3, 0.8, upN)) * (1.0 - snowCov);
    alb *= 1.0 - 0.38 * wetness - 0.2 * puddle * u_wet;
`;

// Sun + sky lighting from the normals, replacing most of the flat tint.
const RELIGHT_LIGHT = /* glsl */ `
    vec3 relit = u_skyColor * (0.7 + 0.3 * (0.5 + 0.5 * nL.z)) + u_sunColor * max(dot(n, czm_sunDirectionEC), 0.0);
    light = mix(light, relit * u_brightness, u_relight);
`;

// Reflections, glints and lightning (after lighting).
const RELIGHT_SPEC = /* glsl */ `
    vec3 V = normalize(-fsInput.attributes.positionEC);
    float fres = 0.04 + 0.96 * pow(1.0 - clamp(dot(n, V), 0.0, 1.0), 5.0);
    float gloss = wetness * smoothstep(0.55, 0.9, upN) * (0.35 + 0.65 * puddle);
    c += u_skyReflect * fres * (gloss + 0.05 * (1.0 - smoothstep(0.2, 0.35, abs(upN))));
    vec3 Hs = normalize(czm_sunDirectionEC + V);
    c += u_sunColor * (pow(max(dot(n, Hs), 0.0), 120.0) * gloss * 2.0);
    c += alb * u_flash * (0.35 + 0.65 * (0.5 + 0.5 * upN)) * vec3(0.75, 0.8, 1.0);
`;

const CLOUD_SHADOW_GLSL = /* glsl */ `
    float cloudMask = smoothstep(u_cloudCut - 0.07, u_cloudCut + 0.07, lt_fbm((pL.xy + u_cloudOffset) / 1100.0));
    light *= 1.0 - u_cloudShadow * cloudMask;
`;

const STREET_GLOW_GLSL = /* glsl */ `
    {
      // Street lights: warm pools on pavements and roads, a little on lower walls.
      float flr = smoothstep(0.55, 0.8, nL.z) * (1.0 - smoothstep(1.2, 3.0, hag)) * (1.0 - isWater);
      float wallLo = (1.0 - smoothstep(0.2, 0.35, abs(nL.z))) * (1.0 - smoothstep(2.0, 8.0, hag)) * step(0.3, hag);
      float pools = 0.12 + 0.88 * smoothstep(0.4, 0.9, lt_noise(pL.xy / 24.0));
      vec3 lamp = mix(vec3(1.0, 0.6, 0.28), vec3(1.0, 0.88, 0.74), step(0.45, lt_noise(pL.xy / 350.0 + 3.7)));
      c += base * lamp * (u_streetGlow * pools * (flr * (1.0 + 1.5 * u_wet) + 0.45 * wallLo));
    }
`;

/** Lit-window GLSL. `interiors` adds parallax rooms; `dem` adds shopfronts and the ground-floor mask. */
function windowsGlsl(interiors, dem) {
  return /* glsl */ `
    {
      // ---- lit windows ----
      // Facades only: near-vertical, not vegetation-green.
      float facade = 1.0 - smoothstep(0.2, 0.34, abs(nL.z));
      float veg = smoothstep(0.02, 0.07, base.g - max(base.r, base.b));
      // Each wall picks the nearest of 8 orientations (45 deg apart), so the
      // grid follows the facade without swimming; walls right between two
      // orientations get no windows instead of a seam.
      float ang = atan(nL.y, nL.x) / 0.78539816;
      float kf = floor(ang + 0.5);
      float seam = 1.0 - smoothstep(0.36, 0.46, abs(ang - kf));
      float ka = kf * 0.78539816;
      vec2 fn = vec2(cos(ka), sin(ka));
      vec2 ft = vec2(-fn.y, fn.x);
      float along = dot(pL.xy, ft);
      float across = dot(pL.xy, fn);
      // A ~32 m stretch of one facade line is one "building": type and rhythm.
      vec2 blockId = vec2(floor(along / 32.0), floor(across / 45.0) + mod(kf, 8.0) * 1013.0);
      float hb = lt_hash(blockId);
      float hb2 = lt_hash(blockId + 7.31);
      float office = step(hb, 0.4);
      float floorH = mix(mix(2.9, 3.4, hb2), mix(3.6, 4.2, hb2), office);
      float bay = mix(mix(2.3, 3.6, fract(hb2 * 7.13)), mix(1.5, 2.1, fract(hb2 * 5.37)), office);
      float winW = mix(mix(0.4, 0.62, fract(hb * 13.7)), 0.84, office);
      float winB = mix(0.3, 0.16, office);
      float winT = mix(0.8, 0.86, office);
      // Level floors (absolute height), offset per building.
      vec2 uv = vec2(along / bay, (hEll + hb * 7.0) / floorH);
      vec2 cell = floor(uv);
      vec2 f = fract(uv);
      vec2 aa = fwidth(uv);
      float px = max(aa.x, aa.y);
      float far = smoothstep(0.22, 0.65, px);
      float x0 = 0.5 - 0.5 * winW;
      float x1 = 0.5 + 0.5 * winW;
      float rect = (smoothstep(x0 - aa.x, x0 + aa.x, f.x) - smoothstep(x1 - aa.x, x1 + aa.x, f.x))
                 * (smoothstep(winB - aa.y, winB + aa.y, f.y) - smoothstep(winT - aa.y, winT + aa.y, f.y));
      float hw = lt_hash(cell + blockId * 17.0);
      float hf = lt_hash(vec2(cell.y, blockId.x * 3.1 + blockId.y));
      // Homes switch on window by window; offices mostly floor by floor.
      float share = mix(u_homeLit, u_officeLit, office);
      float lit = step(mix(hw, mix(hf, hw, 0.15), office), share);
      float hc = fract(hw * 31.7);
      vec3 col = hc < 0.45 ? vec3(1.0, 0.56, 0.24) : hc < 0.78 ? vec3(1.0, 0.76, 0.48) : hc < 0.92 ? vec3(0.82, 0.9, 1.0) : vec3(0.42, 0.55, 1.0);
      col = mix(col, hc < 0.75 ? vec3(0.86, 0.94, 1.0) : vec3(1.0, 0.86, 0.66), office);
      float bright = mix(0.4, 1.0, fract(hw * 57.3)) * mix(hc >= 0.92 ? 0.45 : 1.0, 1.0, office);
      vec2 r = vec2((f.x - 0.5) / (0.5 * winW), (f.y - 0.5 * (winB + winT)) / (0.5 * (winT - winB)));
      float curtain = (1.0 - office) * step(0.62, fract(hw * 13.3));
      vec3 inner;
${
  interiors
    ? `
      // Parallax room behind the glass (interior mapping).
      vec3 vL = u_enuRot * (czm_inverseViewRotation * normalize(fsInput.attributes.positionEC));
      float side = dot(nL.xy, fn) >= 0.0 ? 1.0 : -1.0;
      vec2 halfM = vec2(0.5 * winW * bay, 0.5 * (winT - winB) * floorH);
      vec3 d = vec3(dot(vL.xy, ft) / halfM.x, vL.z / halfM.y, max(-side * dot(vL.xy, fn), 0.05) / 4.0);
      if (abs(d.x) < 1e-4) d.x = 1e-4;
      if (abs(d.y) < 1e-4) d.y = 1e-4;
      float RW = 1.0 / winW;
      float mid = 0.5 * (winB + winT);
      float RF = mid * floorH / halfM.y;
      float RC = (1.0 - mid) * floorH / halfM.y;
      float tx = ((d.x > 0.0 ? RW : -RW) - r.x) / d.x;
      float ty = ((d.y > 0.0 ? RC : -RF) - r.y) / d.y;
      float tz = 1.0 / d.z;
      float t = min(min(tx, ty), tz);
      vec3 hit = vec3(r, 0.0) + d * t;
      vec3 wallCol = mix(vec3(0.92, 0.86, 0.76), vec3(0.78, 0.82, 0.86), fract(hw * 91.1));
      float shade = t == tz ? 0.55 : (t == ty ? (d.y > 0.0 ? 0.95 : 0.32) : 0.72);
      shade *= 1.0 - 0.4 * clamp(hit.z, 0.0, 1.0);
      if (t == ty && d.y > 0.0) shade += 0.9 * exp(-3.0 * hit.x * hit.x / (RW * RW) - 12.0 * (hit.z - 0.45) * (hit.z - 0.45));
      float furn = t == tz ? step(abs(hit.x - (fract(hw * 7.7) - 0.5) * RW), 0.35 * RW) * step(hit.y, -RF + 0.9 / halfM.y) : 0.0;
      shade *= 1.0 - 0.6 * furn;
      inner = wallCol * shade * 1.45;
      float cw = mix(0.2, 0.55, fract(hw * 3.7));
      inner = mix(inner, vec3(1.0, 0.8, 0.6) * 0.75, curtain * step(1.0 - cw, abs(r.x)));
      inner *= 1.0 - 0.55 * office * step(0.55, fract(hw * 5.9)) * step(0.5, fract(r.y * 5.0 + 0.25)) * (1.0 - far);
`
    : `
      inner = vec3(mix(0.7, 1.15, 0.5 + 0.5 * r.y));
      inner = mix(inner, vec3(1.0, 0.82, 0.62) * 0.7, curtain);
`
}
      // Glass in the photo is darker than plain wall: favour dark pixels and
      // keep the brightest plain stone unlit.
      float cue = 1.0 - 0.75 * smoothstep(0.12, 0.5, dot(base, vec3(0.2126, 0.7152, 0.0722)));
      float upper = smoothstep(1.0, 1.2, hag / floorH);
      vec3 nearGlow = col * inner * (lit * rect * bright * cue);
      // Far away: the average of the pattern (kept a little under the true mean) instead of shimmer.
      vec3 avgGlow = vec3(1.0, 0.8, 0.55) * (share * winW * (winT - winB) * 0.3 * mix(1.0, cue, 0.6));
      vec3 glow = mix(nearGlow, avgGlow, far) * upper;
${
  dem
    ? `
      // Ground floor: shopfronts (wide glazing 0.6-3.1 m above the pavement).
      float shopRow = smoothstep(0.45, 0.7, hag) * (1.0 - smoothstep(3.0, 3.3, hag));
      if (shopRow > 0.0) {
        float su = along / (bay * 2.0);
        float sa = 0.5 * aa.x;
        float sf = fract(su);
        float sh = lt_hash(vec2(floor(su), blockId.x * 7.0 + blockId.y));
        float slit = step(hb2, 0.65) * step(sh, u_shopLit);
        float srect = smoothstep(0.05 - sa, 0.05 + sa, sf) - smoothstep(0.95 - sa, 0.95 + sa, sf);
        vec3 scol = mix(vec3(1.0, 0.84, 0.64), vec3(0.94, 0.97, 1.0), step(0.6, fract(sh * 7.0)));
        vec3 shopGlow = mix(scol * (slit * srect * mix(0.8, 1.3, fract(sh * 3.3))), scol * (u_shopLit * 0.65 * 0.35), far);
        glow += shopGlow * shopRow * 1.2 * mix(1.0, cue, 0.5);
      }
`
    : ''
}
      c += glow * (facade * seam * (1.0 - veg) * u_windows * u_windowGain);
    }
`;
}

/**
 * Build the tileset shader. `parts` are extra pieces other features register
 * through ctx.tileShader (see js/main.js): each may add uniforms and GLSL that
 * runs at the start of fragmentMain (it may read/modify `material`, read
 * `fsInput`, or `discard`), plus optional `declarations` (functions) placed
 * before fragmentMain. `opts`: { interiors, streetGlow, relight, cloudShadows, dem }.
 */
function makeShader(Cesium, withWindows, withTint = true, parts = [], opts = {}) {
  const U = Cesium.UniformType;
  const o = { interiors: false, streetGlow: false, relight: false, cloudShadows: false, dem: null, ...opts };
  if (!withTint) o.relight = o.cloudShadows = o.streetGlow = false;
  const windows = !!withWindows && withTint;
  const dem = o.dem && (windows || o.streetGlow) ? o.dem : null;
  if (!dem) o.streetGlow = false; // street glow needs height above ground
  const needLocal = windows || o.streetGlow || o.relight || o.cloudShadows;

  const v3 = () => ({ type: U.VEC3, value: new Cesium.Cartesian3(1, 1, 1) });
  const fl = (value = 0) => ({ type: U.FLOAT, value });
  const uniforms = {};
  if (withTint) Object.assign(uniforms, { u_tint: v3(), u_brightness: fl(1), u_saturation: fl(1), u_dir: fl(0) });
  if (needLocal) {
    uniforms.u_camLocal = { type: U.VEC3, value: new Cesium.Cartesian3() };
    uniforms.u_enuRot = { type: U.MAT3, value: new Cesium.Matrix3() };
    uniforms.u_curv = { type: U.VEC2, value: new Cesium.Cartesian2() };
  }
  if (dem) {
    uniforms.u_dem = { type: U.SAMPLER_2D, value: dem.texture };
    uniforms.u_demOrigin = { type: U.VEC2, value: new Cesium.Cartesian2(dem.meta.x0, dem.meta.y0) };
    uniforms.u_demSize = { type: U.VEC2, value: new Cesium.Cartesian2(dem.meta.nx, dem.meta.ny) };
  }
  if (windows) Object.assign(uniforms, { u_windows: fl(), u_homeLit: fl(), u_officeLit: fl(), u_shopLit: fl(), u_windowGain: fl(1) });
  if (o.streetGlow) uniforms.u_streetGlow = fl();
  if (o.relight || o.streetGlow) uniforms.u_wet = fl();
  if (o.relight) {
    Object.assign(uniforms, { u_relight: fl(), u_sunColor: v3(), u_skyColor: v3(), u_skyReflect: v3(), u_snow: fl(), u_flash: fl() });
  }
  if (o.cloudShadows) Object.assign(uniforms, { u_cloudOffset: { type: U.VEC2, value: new Cesium.Cartesian2() }, u_cloudCut: fl(1), u_cloudShadow: fl() });

  for (const part of parts) {
    for (const [name, u] of Object.entries(part.uniforms || {})) uniforms[name] = { type: u.type, value: u.value };
  }
  const decls = parts.map((p) => p.declarations || '').join('\n');
  const pre = parts.map((p) => (p.glsl ? `    { // ${p.id}\n${p.glsl}\n    }` : '')).join('\n');
  // Optional vertex hook: only when some part has vertexGlsl.
  const vparts = parts.filter((p) => p.vertexGlsl);
  const vertexShaderText = vparts.length
    ? `
${parts.map((p) => p.vertexDeclarations || '').join('\n')}
void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
${vparts.map((p) => `    { // ${p.id}\n${p.vertexGlsl}\n    }`).join('\n')}
}
`
    : undefined;
  if (!withTint) {
    return new Cesium.CustomShader({
      mode: Cesium.CustomShaderMode.MODIFY_MATERIAL,
      uniforms,
      vertexShaderText,
      fragmentShaderText: `
${decls}
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
${pre}
}
`,
    });
  }

  const shader = new Cesium.CustomShader({
    mode: Cesium.CustomShaderMode.MODIFY_MATERIAL,
    uniforms,
    vertexShaderText,
    fragmentShaderText: `
${needLocal ? LT_FUNCS : ''}
${dem ? LT_DEM : ''}
${decls}
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
${pre}
    vec3 base = material.diffuse; // linear, baked capture colour
    vec3 n = normalize(fsInput.attributes.normalEC);
${
  needLocal
    ? `
    // Local east-north-up frame (the ground grid's tangent plane). Positions
    // are rebuilt from eye coordinates + the camera offset, so they are precise
    // (world coordinates in float32 are only good to ~0.5 m).
    vec3 nL = u_enuRot * (czm_inverseViewRotation * n);
    vec3 pL = u_camLocal + u_enuRot * (czm_inverseViewRotation * fsInput.attributes.positionEC);
    float hEll = pL.z + dot(pL.xy * pL.xy, u_curv); // ~ellipsoid height
    float hag = 1000.0; // height above ground (unknown = high)
    float isWater = 0.0;
${dem ? '    float demOk;\n    float gh = lt_ground(pL.xy, demOk, isWater);\n    if (demOk > 0.5) hag = hEll - gh;\n' : ''}`
    : ''
}
    vec3 alb = base;
${o.relight ? RELIGHT_SURFACE : ''}
    float lum = dot(alb, vec3(0.2126, 0.7152, 0.0722));
    alb = mix(vec3(lum), alb, u_saturation);
    // Faces towards a low sun glow a little; faces away darken a little.
    float ndl = dot(n, czm_lightDirectionEC);
    vec3 light = u_tint * (u_brightness * (1.0 + u_dir * ndl));
${o.relight ? RELIGHT_LIGHT : ''}
${o.cloudShadows ? CLOUD_SHADOW_GLSL : ''}
    vec3 c = alb * light;
${o.relight ? RELIGHT_SPEC : ''}
${o.streetGlow ? STREET_GLOW_GLSL : ''}
${windows ? windowsGlsl(o.interiors, !!dem) : ''}
    material.diffuse = c;
}
`,
  });
  shader.lt = { ...o, windows, needLocal, dem: !!dem };
  return shader;
}

// ---------------------------------------------------------------------------
// Cinematic post-process (runs after tone mapping, in display space)
// ---------------------------------------------------------------------------

const CINE_GLSL = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform vec3 u_hazeColor;
uniform float u_haze;       // extinction at street level, 1/m
uniform float u_camHeight;  // m above street level
uniform vec3 u_up;
uniform float u_contrast;
uniform float u_sat;
uniform vec3 u_shadowTint;
uniform vec3 u_highTint;
uniform float u_vignette;
uniform float u_grain;
uniform float u_aoRadius;   // m
uniform float u_aoStrength;
in vec2 v_textureCoordinates;

const float HAZE_SCALE_HEIGHT = 1200.0;

float cine_hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Eye-space position of the scene at a window position; w = 1 for sky.
vec4 cine_eye(vec2 fragXY) {
  float raw = texture(depthTexture, fragXY / czm_viewport.zw).r;
  vec4 e = czm_windowToEyeCoordinates(fragXY, raw);
  return vec4(e.xyz / e.w, raw >= 1.0 ? 1.0 : 0.0);
}

void main() {
  vec3 c = texture(colorTexture, v_textureCoordinates).rgb;
#ifdef AO
  {
    // Alchemy-style SSAO, sized in metres (contact shadow in creases and at
    // wall bases), range-limited so near buildings don't halo the distance.
    vec4 P4 = cine_eye(gl_FragCoord.xy);
    vec3 P = P4.xyz;
    vec3 N = normalize(cross(dFdx(P), dFdy(P)));
    if (dot(N, P) > 0.0) N = -N;
    float depthEC = max(-P.z, 1.0);
    float pxPerM = 0.5 * czm_viewport.w * czm_projection[1][1] / depthEC;
    float rPx = clamp(u_aoRadius * pxPerM, 3.0, 40.0);
    float rW = rPx / pxPerM;
    float ang0 = cine_hash(gl_FragCoord.xy) * 6.2831853;
    float occ = 0.0;
    for (int i = 0; i < 12; i++) {
      float fi = (float(i) + 0.5) / 12.0;
      float a = ang0 + float(i) * 2.3999632;
      vec4 S4 = cine_eye(gl_FragCoord.xy + vec2(cos(a), sin(a)) * rPx * sqrt(fi));
      vec3 v = S4.xyz - P;
      float vv = dot(v, v);
      float range = 1.0 - smoothstep(rW * rW, 4.0 * rW * rW, vv);
      occ += (1.0 - S4.w) * range * rW * max(0.0, dot(v, N) - 0.05 * rW) / (vv + 0.05 * rW * rW);
    }
    float ao = clamp(1.0 - u_aoStrength * occ / 6.0, 0.0, 1.0);
    ao = mix(ao, 1.0, smoothstep(1500.0, 4000.0, depthEC) + P4.w);
    c *= ao;
  }
#endif
#ifdef HAZE
  // Aerial perspective: exponential height haze integrated along the view ray.
  float raw = texture(depthTexture, v_textureCoordinates).r;
  if (raw < 1.0) {
    vec4 eye = czm_windowToEyeCoordinates(gl_FragCoord.xy, raw);
    float dist = min(length(eye.xyz / eye.w), 60000.0);
    vec3 dirWC = czm_inverseViewRotation * normalize(eye.xyz / eye.w);
    float mu = dot(dirWC, u_up);
    float h0 = max(u_camHeight, -50.0);
    float h1 = max(h0 + dist * mu, -50.0);
    float e0 = exp(-h0 / HAZE_SCALE_HEIGHT);
    float od = abs(h1 - h0) < 1.0
      ? u_haze * e0 * dist
      : u_haze * dist * HAZE_SCALE_HEIGHT * (e0 - exp(-h1 / HAZE_SCALE_HEIGHT)) / (h1 - h0);
    c = mix(c, u_hazeColor, (1.0 - exp(-od)) * 0.9);
  }
#endif
#ifdef GRADE
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, u_sat);
  // Gentle filmic S-curve, then split toning (cool shadows, warm highlights).
  c = mix(c, c * c * (3.0 - 2.0 * c), u_contrast);
  c += u_shadowTint * (1.0 - l) * (1.0 - l) + u_highTint * l * l;
  vec2 q = v_textureCoordinates - 0.5;
  q.x *= czm_viewport.z / czm_viewport.w;
  c *= mix(1.0, smoothstep(1.05, 0.25, length(q)), u_vignette);
#endif
#ifdef GRAIN
  float g = cine_hash(gl_FragCoord.xy + mod(czm_frameNumber, 97.0) * vec2(13.1, 7.7)) - 0.5;
  c += g * u_grain * (1.0 - 0.6 * dot(c, vec3(0.333)));
#endif
  out_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

// ---------------------------------------------------------------------------

export default {
  id: 'lighting',
  title: 'Time & Lighting',

  async init(ctx) {
    const { Cesium, viewer, scene, settings, ui, events, render, env } = ctx;

    // ---- settings ----
    // Presets: low / medium / high keep their previous look; "ultra" turns on
    // everything below (a setting without an ultra value uses its high value).
    const P = (low, medium, high, ultra) => ({ presets: { low, medium, high, ultra } });
    settings.define('lighting.mode', 'live', { resetBefore: 3 }); // 'live' (current time) | 'custom'
    settings.define('lighting.hour', 13);
    settings.define('lighting.day', 0); // 0 = today, else day of year
    settings.define('lighting.timelapse', false);
    settings.define('lighting.brightness', 1);
    settings.define('lighting.globe', true, P(true, true, true, true));
    settings.define('lighting.cityTint', true, P(true, true, true, true));
    settings.define('lighting.relight', false, P(false, false, false, true));
    settings.define('lighting.cloudShadows', false, P(false, false, false, true));
    settings.define('lighting.windows', false, P(false, false, true, true));
    settings.define('lighting.windowInteriors', false, P(false, false, false, true));
    settings.define('lighting.streetGlow', false, P(false, false, false, true));
    settings.define('lighting.sky', false, P(false, false, false, true));
    settings.define('lighting.shadows', false, P(false, false, true, true));
    settings.define('lighting.shadowSize', 2048, P(2048, 2048, 2048, 4096));
    settings.define('lighting.softShadows', false, P(false, false, false, false));
    // HDR: draped layers classifying the 3D tiles (rail lines, city data,
    // congestion) render the whole view black with HDR on, at least in Chrome's
    // SwiftShader, so HDR pauses itself while any of them is shown (see
    // hdrGuard below). Ultra only.
    settings.define('lighting.hdr', false, P(false, false, false, true));
    settings.define('lighting.tonemapper', 'PBR_NEUTRAL');
    settings.define('lighting.exposure', 1);
    settings.define('lighting.bloom', false, P(false, false, true, true));
    settings.define('lighting.ao', false, P(false, false, false, true));
    settings.define('lighting.lensFlare', false, P(false, false, true, true));
    settings.define('lighting.haze', false, P(false, false, false, true));
    settings.define('lighting.grade', false, P(false, false, false, true));
    settings.define('lighting.grain', false, P(false, false, false, true));

    // ---- UI ----
    const sec = ui.section('lighting', 'Time & Lighting', { group: 'environment', icon: '☀️', order: 30 });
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
    sec.toggle('Realistic relighting', 'lighting.relight', {
      cost: 'medium',
      hint: 'Relights the city from the sun and sky (warm sunlit walls, cool shade), wet streets with reflections in rain, settling snow, lightning flashes. Needs the tint above.',
    });
    sec.toggle('Cloud shadows', 'lighting.cloudShadows', { cost: 'low', hint: 'Shadows of passing clouds drifting with the wind on sunny and partly cloudy days' });
    sec.toggle('Lit windows at night', 'lighting.windows', {
      cost: 'low',
      hint: 'Offices, homes and shopfronts light up after dark and switch off through the night (follows the hour)',
    });
    sec.toggle('Rooms behind lit windows', 'lighting.windowInteriors', { cost: 'medium', hint: '3D-looking rooms, curtains and blinds behind lit windows (parallax)' });
    sec.toggle('Street-light glow', 'lighting.streetGlow', { cost: 'low', hint: 'Warm pools of street light on pavements and lower walls at night' });
    sec.toggle('Globe lighting & dynamic sky', 'lighting.globe', { cost: 'low', hint: 'Day/night on the map and sun-driven atmosphere' });
    sec.toggle('High-quality sky', 'lighting.sky', { cost: 'low', hint: 'Per-pixel sky scattering, hazier under cloud' });

    sec.heading('Effects');
    sec.toggle('Shadows', 'lighting.shadows', { cost: 'high', hint: 'Sun shadows from buildings. Off at night and under thick cloud.' });
    sec.select(
      'Shadow resolution',
      'lighting.shadowSize',
      [
        { value: 1024, label: '1024 px' },
        { value: 2048, label: '2048 px' },
        { value: 4096, label: '4096 px' },
      ],
      { cost: 'high', hint: 'Sharper shadows at higher resolution (more GPU memory)' },
    );
    sec.toggle('Soft shadows', 'lighting.softShadows', { cost: 'medium', hint: 'Filtered, soft-edged shadows' });
    sec.toggle('HDR rendering', 'lighting.hdr', {
      cost: 'medium',
      hint: 'High dynamic range with tone mapping: richer light and colour, glowing windows. Pauses automatically while draped layers (rail lines, city data, congestion) are shown.',
    });
    const hdrNote = sec.note('');
    hdrNote.style.display = 'none';
    sec.select(
      'Tone mapping (HDR)',
      'lighting.tonemapper',
      [
        { value: 'PBR_NEUTRAL', label: 'PBR Neutral (true to the photos)' },
        { value: 'ACES', label: 'ACES (filmic contrast)' },
        { value: 'FILMIC', label: 'Filmic' },
        { value: 'MODIFIED_REINHARD', label: 'Reinhard' },
      ],
      { hint: 'How HDR brightness is mapped to the screen' },
    );
    sec.slider('Exposure (HDR)', 'lighting.exposure', { min: 0.5, max: 2, step: 0.05, format: (v) => `${v.toFixed(2)}×` });
    sec.toggle('Bloom', 'lighting.bloom', { cost: 'medium', hint: 'Bright areas glow (nice with lit windows)' });
    sec.toggle('Ambient occlusion', 'lighting.ao', { cost: 'high', hint: 'Soft contact shadows in corners, creases and at the foot of walls (screen-space, sized for a city)' });
    sec.toggle('Lens flare at dawn / dusk', 'lighting.lensFlare', { cost: 'medium', hint: 'Only when the sun is low and the sky is clear' });
    sec.toggle('Atmospheric haze', 'lighting.haze', { cost: 'low', hint: 'Distant buildings fade into the air (aerial perspective), mistier at dawn' });
    sec.toggle('Cinematic colour grade', 'lighting.grade', { cost: 'low', hint: 'Gentle contrast curve, cool shadows / warm highlights and a soft vignette' });
    sec.toggle('Film grain', 'lighting.grain', { cost: 'low', hint: 'Very light grain, like a real camera' });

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

    // Local frame for the tileset shader: the ground grid's ENU tangent plane.
    let frameMeta = DEM_DEFAULT;
    let enuOrigin = new Cesium.Cartesian3();
    let enuRot = new Cesium.Matrix3();
    const curv = new Cesium.Cartesian2();
    function setFrame(meta) {
      frameMeta = meta;
      const { lon, lat, height } = meta.origin;
      const m = Cesium.Transforms.eastNorthUpToFixedFrame(Cesium.Cartesian3.fromDegrees(lon, lat, height || 0));
      enuOrigin = Cesium.Matrix4.getTranslation(m, new Cesium.Cartesian3());
      enuRot = Cesium.Matrix3.transpose(Cesium.Matrix4.getMatrix3(m, new Cesium.Matrix3()), new Cesium.Matrix3());
      curv.x = meta.curvature?.inv2N ?? 0;
      curv.y = meta.curvature?.inv2M ?? 0;
    }
    setFrame(DEM_DEFAULT);

    let state = { elevation: 45, azimuth: 180 };
    let weather = env.weather || {};
    let flash = 0;

    // ---- time ----

    function currentDate() {
      const today = londonToday();
      const day = settings.get('lighting.day');
      if (settings.get('lighting.mode') === 'live' || !day) return today;
      return dateFromDayOfYear(today.y, day);
    }

    let lastEmit = 0;
    let hour = settings.get('lighting.hour');
    let sunrise = 7;

    /** Set the clock, recompute the sun and refresh everything. */
    function applyTime({ throttleEvent = false } = {}) {
      const { y, m, d } = currentDate();
      const utc = londonToUtc(y, m, d, hour);
      viewer.clock.currentTime = Cesium.JulianDate.fromDate(utc);
      state = sunPosition(utc);

      env.hour = ((hour % 24) + 24) % 24;
      env.sunElevationDeg = state.elevation;
      env.isNight = state.elevation < -4;

      const t = sunTimes(y, m, d);
      sunrise = t.sunrise;
      updateLook();
      // During the time-lapse the readout and the event are limited to 4 Hz.
      const now = performance.now();
      if (!throttleEvent || now - lastEmit > 250) {
        lastEmit = now;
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

    // ---- ground grid (loaded on demand, once) ----
    let dem = null;
    let demState = 'none'; // 'none' | 'loading' | 'ready' | 'failed'
    function ensureDem() {
      if (demState !== 'none') return;
      demState = 'loading';
      loadDem(Cesium)
        .then((d) => {
          dem = d;
          demState = 'ready';
          setFrame(d.meta);
          rebuildShader();
        })
        .catch((err) => {
          demState = 'failed';
          console.warn('[lighting] ground grid unavailable; windows will not know the ground floor:', err.message || err);
        });
    }

    // ---- tileset shader ----

    let shader = null;
    let shaderKey = '';
    let camRemove = null;
    const camLocal = new Cesium.Cartesian3();
    const cloudOffset = new Cesium.Cartesian2();

    // Parts are compared by their GLSL and uniform names/types: an identical
    // set() only pushes changed uniform values (no rebuild).
    let partsSig = '';
    const partValues = new Map(); // uniform name -> value last given to the live shader
    function signature(parts) {
      return JSON.stringify(
        parts.map((p) => [
          p.id,
          p.glsl || '',
          p.declarations || '',
          p.vertexGlsl || '',
          p.vertexDeclarations || '',
          Object.entries(p.uniforms || {}).map(([n, u]) => `${n}:${u.type}`),
        ]),
      );
    }
    // A replaced shader is destroyed (freeing its texture uniforms) once the
    // tiles have rendered a few frames with the new one.
    const retired = [];
    let retireRemove = null;
    function retire(old) {
      if (!old || old === shader) return;
      retired.push({ shader: old, frames: 0, since: performance.now() });
      if (!retireRemove) {
        retireRemove = scene.postRender.addEventListener(() => {
          const now = performance.now();
          for (let i = retired.length - 1; i >= 0; i--) {
            const r = retired[i];
            r.frames++;
            if (r.frames >= 3 && now - r.since > 500 && r.shader !== shader && !ctx.tilesets.some((ts) => ts.customShader === r.shader)) {
              retired.splice(i, 1);
              if (!r.shader.isDestroyed?.()) r.shader.destroy();
            }
          }
          if (!retired.length) {
            const off = retireRemove; // remove outside the event dispatch
            retireRemove = null;
            setTimeout(off, 0);
          } else {
            render.request(); // keep frames coming until the old shader is gone
          }
        });
      }
      render.request();
    }

    function rebuildShader() {
      const want = settings.get('lighting.cityTint');
      const windows = want && settings.get('lighting.windows');
      const streetGlow = want && settings.get('lighting.streetGlow');
      if (windows || streetGlow) ensureDem();
      const opts = {
        interiors: windows && settings.get('lighting.windowInteriors'),
        streetGlow,
        relight: want && settings.get('lighting.relight'),
        cloudShadows: want && settings.get('lighting.cloudShadows'),
        dem: demState === 'ready' ? dem : null,
      };
      const parts = [...ctx.tileShader.parts.values()];
      const key = [want, windows, opts.interiors, streetGlow, opts.relight, opts.cloudShadows, !!opts.dem].join('|');
      const sig = signature(parts);
      const old = shader;
      if (!want && !parts.length) {
        shader = null;
        shaderKey = '';
        partsSig = '';
      } else if (!shader || sig !== partsSig || key !== shaderKey) {
        shader = makeShader(Cesium, windows, want, parts, opts);
        shaderKey = key;
        partsSig = sig;
        partValues.clear();
        for (const p of parts) for (const [n, u] of Object.entries(p.uniforms || {})) partValues.set(n, u.value);
        if (shader.lt?.needLocal) {
          shader.setUniform('u_enuRot', enuRot);
          shader.setUniform('u_curv', curv);
        }
      } else {
        // Same shader: only push uniform values that changed.
        for (const p of parts) {
          for (const [n, u] of Object.entries(p.uniforms || {})) {
            if (partValues.get(n) !== u.value) {
              partValues.set(n, u.value);
              shader.setUniform(n, u.value);
            }
          }
        }
      }
      ctx.tileShader.current = shader;
      for (const ts of ctx.tilesets) ts.customShader = shader ?? undefined;
      if (old !== shader) retire(old);
      updateLook();
    }
    // Another feature added/removed a shader part (ctx.tileShader.set/remove).
    events.on('tileshader:changed', rebuildShader);

    // The shader's local frame needs the camera position every frame that
    // renders (and the cloud shadows drift with the wind); only while in use.
    function setCameraTracking(on) {
      if (on && !camRemove) {
        camRemove = scene.preRender.addEventListener(() => {
          const lt = shader?.lt;
          if (!lt?.needLocal) return;
          Cesium.Cartesian3.subtract(scene.camera.positionWC, enuOrigin, camLocal);
          Cesium.Matrix3.multiplyByVector(enuRot, camLocal, camLocal);
          shader.setUniform('u_camLocal', camLocal);
          if (lt.cloudShadows) {
            // The pattern moves with the wind (only advances on frames that render anyway).
            const t = (Date.now() / 1000) % 20000;
            const to = ((weather.windDirectionDeg ?? 250) + 180) * DEG;
            const speed = Math.max(2, (weather.windSpeedKmh ?? 15) / 3.6);
            cloudOffset.x = -Math.sin(to) * speed * t;
            cloudOffset.y = -Math.cos(to) * speed * t;
            shader.setUniform('u_cloudOffset', cloudOffset);
          }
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

    // Cinematic stage: one shader with #defines for haze / grade / grain; no stage when all are off.
    const cine = {
      stage: null,
      key: '',
      u: {
        hazeColor: new Cesium.Cartesian3(0.7, 0.75, 0.85),
        haze: 0,
        contrast: 0.2,
        sat: 1.05,
        shadowTint: new Cesium.Cartesian3(),
        highTint: new Cesium.Cartesian3(),
        vignette: 0.25,
        grain: 0.03,
        aoRadius: 2.5,
        aoStrength: 1,
      },
    };
    const cineUp = new Cesium.Cartesian3(0, 0, 1);
    const cineUniforms = {
      u_hazeColor: () => cine.u.hazeColor,
      u_haze: () => cine.u.haze,
      u_camHeight: () => scene.camera.positionCartographic.height - 55,
      u_up: () => scene.globe.ellipsoid.geodeticSurfaceNormal(scene.camera.positionWC, cineUp),
      u_contrast: () => cine.u.contrast,
      u_sat: () => cine.u.sat,
      u_shadowTint: () => cine.u.shadowTint,
      u_highTint: () => cine.u.highTint,
      u_vignette: () => cine.u.vignette,
      u_grain: () => cine.u.grain,
      u_aoRadius: () => cine.u.aoRadius,
      u_aoStrength: () => cine.u.aoStrength,
    };
    function syncCinematic() {
      const defs = [];
      if (settings.get('lighting.ao')) defs.push('AO');
      if (settings.get('lighting.haze')) defs.push('HAZE');
      if (settings.get('lighting.grade')) defs.push('GRADE');
      if (settings.get('lighting.grain')) defs.push('GRAIN');
      const key = defs.join('|');
      if (key === cine.key) return;
      if (cine.stage) {
        scene.postProcessStages.remove(cine.stage); // also destroys it
        cine.stage = null;
      }
      cine.key = key;
      if (defs.length) {
        cine.stage = scene.postProcessStages.add(
          new Cesium.PostProcessStage({
            name: 'lighting-cinematic',
            fragmentShader: defs.map((d) => `#define ${d}\n`).join('') + CINE_GLSL,
            uniforms: cineUniforms,
          }),
        );
      }
      render.request();
    }

    // HDR guard: pause HDR while any shown primitive classifies the 3D tiles.
    let hdrWanted = false;
    let hdrBlocked = false;
    let hdrGuardRemove = null;
    function drapedOnTiles(coll) {
      if (!coll) return false;
      for (let i = 0; i < coll.length; i++) {
        const p = coll.get(i);
        if (!p || p.show === false) continue;
        if (p instanceof Cesium.PrimitiveCollection) {
          if (drapedOnTiles(p)) return true;
        } else if (p.classificationType !== undefined && p.classificationType !== Cesium.ClassificationType.TERRAIN) {
          return true;
        }
      }
      return false;
    }
    function hdrActive() {
      return hdrWanted && !hdrBlocked;
    }
    function checkHdr() {
      const blocked = hdrWanted && (drapedOnTiles(scene.primitives) || drapedOnTiles(scene.groundPrimitives));
      if (blocked !== hdrBlocked) {
        hdrBlocked = blocked;
        hdrNote.firstChild.textContent = 'HDR is paused while draped layers (rail lines, city data or congestion) are shown.';
        hdrNote.style.display = blocked ? '' : 'none';
      }
      const want = hdrActive();
      if (scene.highDynamicRange !== want) {
        scene.highDynamicRange = want;
        updateLook(); // window brightness depends on HDR
      }
    }
    function updateHdrGuard() {
      hdrWanted = !!settings.get('lighting.hdr') && scene.highDynamicRangeSupported;
      if (hdrWanted && !hdrGuardRemove) hdrGuardRemove = scene.preRender.addEventListener(checkHdr);
      else if (!hdrWanted && hdrGuardRemove) {
        hdrGuardRemove();
        hdrGuardRemove = null;
      }
      checkHdr();
    }

    function applyEffects() {
      const pp = scene.postProcessStages;
      const bloom = pp.bloom;
      bloom.enabled = !!settings.get('lighting.bloom');
      if (bloom.enabled) {
        bloom.uniforms.glowOnly = false;
        bloom.uniforms.delta = 1;
        if (settings.get('lighting.hdr')) {
          // HDR: only real highlights (windows, sun glints, flare) bloom.
          bloom.uniforms.contrast = 119;
          bloom.uniforms.brightness = -0.4;
          bloom.uniforms.sigma = 3.2;
          bloom.uniforms.stepSize = 3.5;
        } else {
          bloom.uniforms.contrast = 128;
          bloom.uniforms.brightness = -0.3;
          bloom.uniforms.sigma = 3.0;
          bloom.uniforms.stepSize = 4;
        }
      }
      // Ambient occlusion is our own SSAO in the cinematic stage: Cesium's
      // built-in AO followed by its bloom renders black in Cesium 1.134 (the
      // post-process texture cache lets bloom overwrite the AO output).
      pp.ambientOcclusion.enabled = false;
      const tm = Cesium.Tonemapper[settings.get('lighting.tonemapper')] ?? Cesium.Tonemapper.PBR_NEUTRAL;
      if (pp.tonemapper !== tm) pp.tonemapper = tm;
      // PBR Neutral subtracts a small toe (~0.04) from everything, which reads
      // about 15% darker than LDR on the unlit photogrammetry: compensate.
      pp.exposure = (Number(settings.get('lighting.exposure')) || 1) * (tm === Cesium.Tonemapper.PBR_NEUTRAL ? 1.2 : 1);
      updateHdrGuard();

      const shadowMap = scene.shadowMap;
      const size = Number(settings.get('lighting.shadowSize')) || 2048;
      if (shadowMap.size !== size) shadowMap.size = size; // the setter reallocates
      shadowMap.softShadows = !!settings.get('lighting.softShadows');
      shadowMap.darkness = settings.get('lighting.relight') ? 0.42 : 0.35;
      shadowMap.maximumDistance = size >= 4096 ? 3500 : 2500;
      syncCinematic();
      updateLook();
    }

    // ---- the look: called whenever time, weather or a setting changes ----

    function updateLook() {
      const elev = state.elevation;
      const cloud = clamp(weather.cloudCover ?? 0, 0, 1);
      const rain = clamp(weather.precipitation ?? 0, 0, 1);
      const fog = clamp(weather.fog ?? 0, 0, 1);
      const type = weather.type;
      const dayness = smoothstep(-6, 6, elev); // 0 night .. 1 day
      const nightness = 1 - smoothstep(-8, -2, elev);
      const userBrightness = settings.get('lighting.brightness');
      const lt = shader?.lt;

      // Tint and brightness from the sun, then overcast / rain on top.
      const look = lookAt(elev);
      // Kept moderate: the weather feature also applies its own overcast grade.
      const dim = 1 - dayness * (0.22 * cloud + 0.1 * rain);
      let brightness = look.brightness * dim * userBrightness;
      // Relit (Ultra) nights are darker so windows and street lights carry the scene.
      if (lt?.relight) brightness *= lerp(1, 0.72, nightness);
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
      const sunVis = smoothstep(-1.5, 3, elev) * (1 - smoothstep(0.55, 0.95, cloud)) * (1 - 0.6 * fog);
      const windows = 1 - smoothstep(-5, 4, elev - 3 * cloud);
      const darkness = 1 - smoothstep(-6, 6, elev);
      const h = env.hour ?? hour;

      if (shader?.lt) {
        shader.setUniform('u_tint', tint);
        shader.setUniform('u_brightness', brightness);
        shader.setUniform('u_saturation', saturation);
        shader.setUniform('u_dir', dir);
        if (lt.windows) {
          shader.setUniform('u_windows', windows);
          shader.setUniform('u_homeLit', keyed(HOME_LIT, h)[0] * (0.3 + 0.7 * darkness));
          shader.setUniform('u_officeLit', keyed(OFFICE_LIT, h)[0]);
          shader.setUniform('u_shopLit', keyed(SHOP_LIT, h)[0]);
          shader.setUniform('u_windowGain', hdrActive() ? 2.4 : 1.15);
        }
        const wet = type === 'rain' || type === 'storm' ? clamp(0.3 + rain, 0, 1) : type === 'snow' ? 0.25 : 0;
        if (lt.relight || lt.streetGlow) shader.setUniform('u_wet', wet);
        if (lt.streetGlow) shader.setUniform('u_streetGlow', (1 - smoothstep(-6, 1, elev)) * 0.9);
        if (lt.relight) {
          const sunCol = keyed(SUN_COLOUR, elev);
          let sky = keyed(SKY_COLOUR, elev);
          const overcast = cloud * dayness;
          sky = sky.map((v, i) => lerp(v, [0.85, 0.87, 0.9][i], overcast));
          // Redistribute the baked light rather than darken it: a flat roof gets
          // about 1 (sky + sun), sunlit walls more, shaded walls less.
          const lowSun = smoothstep(-2, 3, elev) * (1 - smoothstep(10, 30, elev));
          // Stronger, warmer key light at golden hour; a less saturated blue fill.
          const sunK = (0.8 + 0.35 * lowSun) * sunVis;
          sky = sky.map((v) => lerp(v, lum3(sky), 0.35));
          const sinE = Math.max(0, Math.sin(elev * DEG));
          const ambK = Math.max(0.55, 1 - sunK * sinE);
          const skyL = lum3(sky);
          shader.setUniform('u_relight', lerp(0.4 + 0.3 * lowSun, 0.5, nightness));
          shader.setUniform('u_sunColor', new Cesium.Cartesian3(sunCol[0] * sunK, sunCol[1] * sunK, sunCol[2] * sunK));
          shader.setUniform('u_skyColor', new Cesium.Cartesian3((sky[0] / skyL) * ambK, (sky[1] / skyL) * ambK, (sky[2] / skyL) * ambK));
          const refl = [0, 1, 2].map((i) => lerp([0.06, 0.05, 0.045][i], sky[i] * 0.6 * brightness, dayness) * userBrightness);
          shader.setUniform('u_skyReflect', new Cesium.Cartesian3(...refl));
          shader.setUniform('u_snow', type === 'snow' ? 0.4 + 0.5 * rain : 0);
          shader.setUniform('u_flash', flash);
        }
        if (lt.cloudShadows) {
          shader.setUniform('u_cloudCut', lerp(0.72, 0.42, smoothstep(0, 0.8, cloud)));
          shader.setUniform('u_cloudShadow', 0.32 * smoothstep(-1, 6, elev) * (1 - smoothstep(0.65, 0.95, cloud)));
        }
      }
      setCameraTracking(!!lt?.needLocal);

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
      const skyHQ = !!settings.get('lighting.sky');
      if (sky) {
        sky.show = true;
        sky.saturationShift = -0.7 * cloud;
        sky.brightnessShift = -0.3 * cloud - 0.15 * rain;
        sky.perFragmentAtmosphere = skyHQ;
        // Hazier, whiter horizon in murk (more Mie scattering).
        const mie = skyHQ ? 21e-6 * (1 + 1.5 * fog + 0.8 * cloud) : 21e-6;
        sky.atmosphereMieCoefficient = new Cesium.Cartesian3(mie, mie, mie);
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

      // Cinematic grade / haze.
      if (cine.stage) {
        const u = cine.u;
        const hz = keyed(HAZE_COLOUR, elev);
        const greyHz = (hz[0] + hz[1] + hz[2]) / 3;
        const glow = 0.05 * nightness * (0.4 + cloud); // sodium sky-glow over the city at night
        Cesium.Cartesian3.fromElements(
          lerp(hz[0], greyHz * 1.02, 0.6 * cloud) + glow,
          lerp(hz[1], greyHz * 1.03, 0.6 * cloud) + glow * 0.7,
          lerp(hz[2], greyHz * 1.06, 0.6 * cloud) + glow * 0.4,
          u.hazeColor,
        );
        // Morning mist for a couple of hours after sunrise in calm, dry weather.
        const sinceRise = h - sunrise;
        const mist = Math.exp(-(((sinceRise - 0.6) / 1.3) ** 2)) * (1 - rain) * (1 - smoothstep(15, 35, weather.windSpeedKmh ?? 10));
        u.haze = 4e-5 * (1 + 1.2 * cloud + 2.5 * mist);
        const golden = smoothstep(-3, 2, elev) * (1 - smoothstep(8, 18, elev)) * (1 - cloud);
        u.contrast = 0.2 + 0.1 * dayness * (1 - cloud);
        u.sat = lerp(1.1, 0.98, cloud) + 0.05 * golden;
        Cesium.Cartesian3.fromElements(-0.012, -0.002, 0.018 + 0.01 * nightness, u.shadowTint);
        Cesium.Cartesian3.fromElements(0.02 + 0.03 * golden, 0.008 + 0.012 * golden, -0.01 - 0.01 * golden, u.highTint);
        u.vignette = 0.18;
        u.aoStrength = lerp(0.5, 1.0, dayness);
        u.grain = 0.022 + 0.015 * nightness;
      }

      render.request();
    }

    // ---- wiring ----
    for (const k of ['lighting.cityTint', 'lighting.windows', 'lighting.windowInteriors', 'lighting.streetGlow', 'lighting.relight', 'lighting.cloudShadows']) {
      settings.onChange(k, rebuildShader);
    }
    for (const k of ['lighting.brightness', 'lighting.globe', 'lighting.lensFlare', 'lighting.sky']) settings.onChange(k, updateLook);
    for (const k of [
      'lighting.shadows',
      'lighting.shadowSize',
      'lighting.softShadows',
      'lighting.hdr',
      'lighting.tonemapper',
      'lighting.exposure',
      'lighting.bloom',
      'lighting.ao',
      'lighting.haze',
      'lighting.grade',
      'lighting.grain',
      'lighting.relight',
    ]) {
      settings.onChange(k, applyEffects);
    }
    // The weather feature updates env.weather and then emits; accept either the
    // env object or the weather object as the argument.
    events.on('env:weather', (arg) => {
      weather = arg?.weather ?? (arg && 'cloudCover' in arg ? arg : env.weather) ?? {};
      updateLook();
    });
    // Lightning envelope from the weather feature (0..1 per frame while a strike lasts).
    events.on('weather:flash', (v) => {
      flash = Number(v) || 0;
      if (shader?.lt?.relight) {
        shader.setUniform('u_flash', flash);
        render.request();
      }
    });

    rebuildShader();
    applyEffects();
    applyMode(settings.get('lighting.mode'));
    if (settings.get('lighting.timelapse')) applyTimelapse(true);
  },
};
