// Better water: animated water on the Mersey, the docks and inland lakes.
//
// Geometry comes from data/water.geojson (built by tools/build-water.mjs from
// OSM: the Mersey estuary is rebuilt from the coastline, docks / lakes / canals
// carry water heights sampled from the photogrammetry). It is drawn as two
// batched Primitives: the tidal estuary (follows the tide slider) and still
// water (docks, lakes, canals). Each polygon sits a little above the
// photogrammetry's own water surface, so the 3D tiles (quaysides, ships,
// bridges) still occlude it through the normal depth test.
//
// Quality ('water.quality'):
//   off       nothing is created
//   simple    flat colour with a sky reflection; static, no textures (cheap)
//   animated  normal-mapped waves moving with the wind, Fresnel sky reflection
//             and sun glints; renders every frame only while waves are close
//             enough to be seen
//   ocean     (Ultra) real geometric Gerstner waves near the camera over the
//             river, physically based shading, foam, rain rings, night
//             reflections; see "Ocean quality" below

import { fetchJson } from '../core/geo.js';

const DATA_URL = 'data/water.geojson';

// Origin of the local metric texture coordinates (Pier Head area).
const ORIGIN = { lon: -3.0, lat: 53.4 };

// How far above the sampled photogrammetry water surface to draw our water.
// The photographed water is not flat (the river surface varies by about
// +-0.3 m), so lift ours just enough to keep it on top; quaysides are 3+ m higher.
const LIFT = { tidal: 0.6, still: 0.5 };

// Areas covered by each Liverpool / Wirral 3D tileset (west, south, east, north).
// Water is only shown where a tileset is loaded: elsewhere the globe is at 0 m
// and water at ~55 m would float in the air.
const TILE_REGIONS = {
  ne: [-3.0595, 53.3882, -2.8784, 53.4831],
  nw: [-3.0967, 53.3739, -2.9964, 53.4481],
  se: [-2.9962, 53.3203, -2.8137, 53.4149],
  sw: [-3.0653, 53.3218, -2.939, 53.3921],
};

// Known open-water points used by "Auto-calibrate" (inside the 3D tiles).
const CALIBRATION_POINTS = {
  river: [
    [-3.0005, 53.4045], // Pier Head
    [-3.014, 53.406], // off Seacombe
    [-3.004, 53.386], // off Toxteth
    [-2.98, 53.364], // off Otterspool
  ],
  still: [
    [-2.9925, 53.4003], // Albert Dock
    [-2.9915, 53.4025], // Canning Dock
  ],
};

// Animated waves are only worth rendering every frame when the camera is this
// close to some visible water.
const ANIMATE_MAX_HEIGHT = 20000;
const ANIMATE_MAX_DISTANCE = 6000;

// ---------------------------------------------------------------------------
// Shaders (Cesium material fabric). st = metres east/north of ORIGIN.

const COMMON_GLSL = /* glsl */ `
vec3 waterSky(vec3 R, vec3 up) {
  float rz = clamp(dot(R, up), 0.0, 1.0);
  return mix(skyHorizon.rgb, skyZenith.rgb, pow(rz, 0.55));
}
`;

const ANIMATED_GLSL = /* glsl */ `
${COMMON_GLSL}
czm_material czm_getMaterial(czm_materialInput materialInput)
{
  czm_material m = czm_getDefaultMaterial(materialInput);
  vec3 up = normalize(materialInput.normalEC);
  vec3 east = normalize(czm_viewRotation * eastWC);
  vec3 north = normalize(cross(up, east));
  east = cross(north, up);
  vec3 toEye = normalize(materialInput.positionToEyeEC);
  float dist = length(materialInput.positionToEyeEC);

  // Texture space aligned with the wind: x points downwind.
  vec2 d = windDir;
  vec2 q = vec2(-d.y, d.x);
  vec2 w = vec2(dot(materialInput.st, d), dot(materialInput.st, q));
  float t = time * waveSpeed;

  // Three scrolling layers of the normal map at different scales.
  vec3 n0 = texture(normalMap, (w - vec2(0.9 * t, 0.15 * t)) / 31.0).xyz * 2.0 - 1.0;
  vec3 n1 = texture(normalMap, (w - vec2(1.4 * t, -0.3 * t)) / 11.0 + 0.37).xyz * 2.0 - 1.0;
  vec3 n2 = texture(normalMap, (w - vec2(0.5 * t, 0.05 * t)) / 97.0 + 0.71).xyz * 2.0 - 1.0;
  vec2 slope = n0.xy * 0.45 + n1.xy * 0.3 + n2.xy * 0.5;

  // Calm the surface with distance (mipmaps average far waves out anyway).
  slope *= waveStrength * mix(1.0, 0.35, smoothstep(400.0, 8000.0, dist));
  vec2 slopeEN = slope.x * d + slope.y * q;
  vec3 N = normalize(east * slopeEN.x + north * slopeEN.y + up);

  vec3 L = normalize(czm_lightDirectionEC);
  float sunUp = smoothstep(-0.02, 0.1, dot(L, up));

  float cosI = clamp(dot(N, toEye), 0.0, 1.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - cosI, 5.0);
  vec3 sky = waterSky(reflect(-toEye, N), up);

  // Murky water body, a little lighter on wave faces turned to the sun.
  // (plus a little diffuse skylight scattered back out of the water).
  vec3 body = waterColor.rgb * daylight * (0.8 + 0.35 * sunUp * clamp(dot(N, L), 0.0, 1.0)) + skyZenith.rgb * 0.06;
  vec3 color = mix(body, sky, fresnel * 0.75);

  // Sun glints: a sharp highlight plus a broad sheen.
  vec3 H = normalize(L + toEye);
  float nh = max(dot(N, H), 0.0);
  float spec = pow(nh, 400.0) * 2.5 + pow(nh, 48.0) * 0.12;
  color += czm_lightColor * spec * sunGlint * sunUp;

  m.diffuse = vec3(0.0);
  m.emission = color;
  m.alpha = opacity;
  return m;
}
`;

const SIMPLE_GLSL = /* glsl */ `
${COMMON_GLSL}
czm_material czm_getMaterial(czm_materialInput materialInput)
{
  czm_material m = czm_getDefaultMaterial(materialInput);
  vec3 up = normalize(materialInput.normalEC);
  vec3 toEye = normalize(materialInput.positionToEyeEC);
  float cosI = clamp(dot(up, toEye), 0.0, 1.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - cosI, 5.0);
  vec3 body = waterColor.rgb * daylight + skyZenith.rgb * 0.06;
  vec3 color = mix(body, waterSky(reflect(-toEye, up), up), fresnel * 0.75);
  m.diffuse = vec3(0.0);
  m.emission = color;
  m.alpha = opacity;
  return m;
}
`;

// ===========================================================================
// "Ocean" quality (Ultra preset)
//
// Drawn with our own DrawCommands instead of Primitives/Materials so the vertex
// shader can move the surface:
//   - near field: a camera-following polar grid (rings get exponentially wider
//     with distance, ~0.6 m spacing under the camera) over the tidal Mersey,
//     displaced by a sum of Gerstner waves driven by the wind. It is clipped to
//     the river with a signed-distance mask rasterised from water.geojson.
//   - far field: the water polygons themselves (flat, same shading). The flat
//     estuary discards exactly where the grid draws (same test on the same
//     mask), and the grid's displacement fades to zero before its edge and near
//     the shore, so there is no seam or popping.
//   - docks, lakes and canals: flat, sheltered (short, small waves).
// Every surface uses the same shading: per-pixel Gerstner normals filtered by
// the pixel footprint (lost detail becomes roughness, so the sun stretches into
// a glitter path in the distance), three scrolling detail normal-map layers,
// Fresnel reflection of an analytic sky that follows the sun (golden-hour glow,
// overcast, night city glow), GGX sun and moon glints (HDR values, bloom picks
// them up), murky green-brown water body with sun-lit scattering in the wave
// crests, whitecaps, shoreline foam, rain ripples, warm streaks of city lights
// at night and Cesium's own fog. Output is linear when HDR is on, otherwise
// tone mapped and converted to sRGB like Cesium's own lit models.
// ===========================================================================

const OCEAN_PERIOD = 600; // s: wave frequencies are quantised so the sea loops seamlessly
const OCEAN_NW = 16; // Gerstner waves
const GRID_SEG = 256; // segments around the polar grid
const GRID_RINGS = 192;
const GRID_BASE_R = 2000; // m: grid radius at scale 1 (camera < ~70 m above the water)
const GRID_EXP = 5; // ring radii grow like exp(GRID_EXP * i / GRID_RINGS)
const GRID_EDGE = 2; // m: the grid only covers tidal water at least this far from the shore
const GRID_MAX_HEIGHT = 4000; // m above the water: above this only the flat far field is drawn
const MASK_TEXEL = 8; // m per water-mask texel
const SDF_STEP = 0.4; // m per 8-bit step of the signed distance to the shore
// Box the estuary polygon is clipped to (tools/build-water.mjs). Its straight
// edges are not real shores, so they do not count as land in the mask.
const ESTUARY_BOX = [-3.1, 53.315, -2.86, 53.47];

const f1 = (v) => (Number.isInteger(v) ? `${v}.0` : String(v));

const OCEAN_COMMON = /* glsl */ `
#define NW ${OCEAN_NW}
const float TAU = 6.28318531;
const float W0 = TAU / ${f1(OCEAN_PERIOD)};
const float SDF_STEP = ${f1(SDF_STEP)};
const float GRID_EDGE = ${f1(GRID_EDGE)};

uniform sampler2D u_mask;
uniform vec4 u_maskRect;  // minX, minY, 1/width, 1/height (origin-frame metres)
uniform float u_time;     // seconds, mod period
uniform vec4 u_wind;      // xy: direction the waves travel (origin frame), z: wind m/s
uniform vec4 u_wave;      // x: peak wavelength, y: amplitude scale, z: Gerstner Q, w: detail strength
uniform vec4 u_gridC;     // xy: grid centre (origin frame), z: grid scale, w: cut radius (0 = no grid)

float oceanHash(float n) { return fract(sin(n * 12.9898) * 43758.5453); }

// Signed distance (m) to the shore: x = tidal river, y = docks / lakes. Positive in water.
vec2 oceanSdf(vec2 st) {
  vec4 m = texture(u_mask, (st - u_maskRect.xy) * u_maskRect.zw);
  return (vec2(m.r, m.a) * 255.0 - 128.0) * SDF_STEP;
}

bool oceanInGrid(vec2 st, float tidalSdf) {
  return u_gridC.w > 0.0 && tidalSdf > GRID_EDGE && distance(st, u_gridC.xy) < u_gridC.w;
}

// Sum of NW Gerstner waves at the undisplaced position p (origin-frame metres).
// Waves shorter than a few footprints fade out (and their slope variance is
// returned in lostVar, to be turned into roughness).
//   disp: displacement (x, y horizontal, z up)
//   grad: xy = slope sums, z = sum of Q k A sin (1 - z = Jacobian, < 1 on crests)
void oceanWaves(vec2 p, float footprint, float ampMul, vec4 wave, out vec3 disp, out vec3 grad, out float lostVar) {
  disp = vec3(0.0);
  grad = vec3(0.0);
  lostVar = 0.0;
  float lp = wave.x;
  float base = atan(u_wind.y, u_wind.x);
  for (int i = 0; i < NW; i++) {
    float fi = float(i);
    float lambda = lp * 2.2 * pow(0.8, fi);
    float rel = lambda / lp;
    float a = (rel < 1.0 ? pow(rel, 0.9) : exp((1.0 - rel) * 1.6)) * wave.y * ampMul;
    float k = TAU / lambda;
    float keep = 1.0 - smoothstep(lambda * 0.12, lambda * 0.3, footprint);
    float ka = k * a;
    lostVar += ka * ka * 0.5 * (1.0 - keep);
    a *= keep;
    if (a <= 0.0) continue;
    float w = max(floor(sqrt(9.81 * k) / W0 + 0.5), 1.0) * W0;
    float ang = base + (oceanHash(fi + 1.7) * 2.0 - 1.0) * mix(0.55, 1.35, fi / float(NW - 1));
    vec2 D = vec2(cos(ang), sin(ang));
    float th = k * mod(dot(D, p), lambda) - w * u_time + oceanHash(fi + 9.3) * TAU;
    float s = sin(th);
    float c = cos(th);
    disp += vec3(wave.z * a * c * D, a * s);
    grad += vec3(k * a * c * D, wave.z * k * a * s);
  }
}
`;

// Shading pieces shared by the water fragment shader and the reflection pass.
const OCEAN_SHADE = /* glsl */ `
uniform sampler2D u_normalMap;
uniform vec4 u_det01;       // detail normal-map scroll offsets, layers 0 and 1
uniform vec2 u_det2;        // layer 2
uniform vec3 u_skyZenith;   // all colours linear
uniform vec3 u_skyHorizon;
uniform vec3 u_skyGlow;     // horizon glow towards the sun (dawn / dusk)
uniform vec3 u_shoreColor;  // the far bank seen at grazing angles
uniform vec3 u_cityLights;  // warm lights on the far bank at night

vec3 oceanSky(vec3 R, vec3 S) {
  float e = R.z;
  vec3 c = mix(u_skyHorizon, u_skyZenith, pow(clamp(e, 0.0, 1.0), 0.45));
  vec2 rh = normalize(R.xy + vec2(1e-5));
  vec2 sh = normalize(S.xy + vec2(1e-5));
  float toward = clamp(dot(rh, sh) * 0.5 + 0.5, 0.0, 1.0);
  float band = pow(1.0 - clamp(e, 0.0, 1.0), 5.0);
  c += u_skyGlow * (pow(toward, 3.0) * band + 0.35 * pow(clamp(dot(R, S), 0.0, 1.0), 8.0));
  // The far bank: buildings and land at grazing angles, with lights at night.
  float shore = 1.0 - smoothstep(-0.04, 0.1, e);
  float az = atan(R.y, R.x) * 240.0;
  float cell = floor(az);
  float lit = step(0.68, oceanHash(cell)) * oceanHash(cell + 31.7) * smoothstep(0.5, 0.2, abs(fract(az) - 0.5));
  float rows = smoothstep(0.03, 0.004, abs(e - 0.012));
  // (Kept faint by day: the reflection pass shows the real waterfront where it can.)
  return mix(c, u_shoreColor, shore * 0.3) + u_cityLights * lit * rows * 1.8 * shore;
}

// Slopes of the surface at st: the Gerstner waves plus three scrolling layers
// of the detail normal map aligned with the wind.
void oceanSlopes(vec2 st, float footprint, float dist, float shoreDist, vec4 wave, out vec3 disp, out vec3 grad, out vec2 slope, out float lostVar) {
  float shoreAtt = mix(0.35, 1.0, smoothstep(0.0, 30.0, shoreDist));
  oceanWaves(st, footprint * 1.5, shoreAtt, wave, disp, grad, lostVar);
  slope = grad.xy;
  vec2 d = u_wind.xy;
  vec2 q = vec2(-d.y, d.x);
  vec2 w = vec2(dot(st, d), dot(st, q));
  vec3 n0 = texture(u_normalMap, w / 9.7 + u_det01.xy).xyz * 2.0 - 1.0;
  vec3 n1 = texture(u_normalMap, w / 3.1 + u_det01.zw).xyz * 2.0 - 1.0;
  vec3 n2 = texture(u_normalMap, w / 23.0 + u_det2).xyz * 2.0 - 1.0;
  vec2 ds = (n0.xy * 0.4 + n1.xy * 0.22 + n2.xy * 0.4) * wave.w;
  float detailFade = 1.0 - smoothstep(60.0, 2500.0, dist);
  slope += (ds.x * d + ds.y * q) * mix(0.25, 1.0, detailFade);
  lostVar += wave.w * wave.w * 0.05 * (1.0 - detailFade);
}

vec3 oceanNormal(vec2 slope, float gradZ, vec3 V) {
  vec3 N = normalize(vec3(-slope, 1.0 - gradZ));
  float nv = dot(N, V);
  if (nv < 0.02) N = normalize(N + V * (0.02 - nv)); // no back-facing normals at grazing angles
  return N;
}

float oceanRoughness(float lostVar, float rain) {
  return clamp(sqrt(0.0012 + lostVar * 2.0 + rain * 0.004), 0.03, 0.5);
}

float oceanFresnel(float NV, float rough) {
  // Rough water reflects less at grazing angles.
  return (0.02 + 0.98 * pow(1.0 - NV, 5.0)) * mix(1.0, 0.7, smoothstep(0.08, 0.4, rough));
}

vec3 oceanReflectDir(vec3 V, vec3 N) {
  vec3 R = reflect(-V, N);
  R.z = abs(R.z); // a second bounce off the next wave
  return R;
}
`;

const OCEAN_VS = /* glsl */ `
${OCEAN_COMMON}
in vec3 a_position;
#ifndef GRID
in vec2 a_st;
#endif
uniform vec4 u_gridK; // x: 1/(2N), y: 1/(2M), z: ring step a/N, w: ring offset Rb/(e^a - 1)

out vec3 v_positionEC;
out vec2 v_st;
out float v_height;
out vec3 v_fog;

void main() {
#ifdef GRID
  vec2 local = a_position.xy * u_gridC.z;
  vec2 st = u_gridC.xy + local;
  float r = length(a_position.xy);
  float spacing = max(u_gridK.z * (r + u_gridK.w), TAU * r / ${f1(GRID_SEG)}) * u_gridC.z;
  float rs = r * u_gridC.z;
  float att = (1.0 - smoothstep(0.5, 0.88, rs / u_gridC.w)) * smoothstep(GRID_EDGE, 30.0, oceanSdf(st).x);
  vec3 disp;
  vec3 grad;
  float lost;
  oceanWaves(st, spacing, att, u_wave, disp, grad, lost);
  // The grid lies in a frame with the origin's axes, centred under the camera:
  // drop it with the Earth's curvature relative to that centre.
  float z = -((2.0 * u_gridC.x + local.x) * local.x * u_gridK.x + (2.0 * u_gridC.y + local.y) * local.y * u_gridK.y);
  vec3 pos = vec3(local + disp.xy, z + disp.z);
  v_height = disp.z;
#else
  vec2 st = a_st;
  vec3 pos = a_position;
  v_height = 0.0;
#endif
  v_st = st;
  vec4 pEC = czm_modelView * vec4(pos, 1.0);
  v_positionEC = pEC.xyz;
  gl_Position = czm_projection * pEC;

  // Fog colour, as Cesium's models compute it (ground atmosphere).
  vec3 positionWC = (czm_model * vec4(pos, 1.0)).xyz;
  vec3 lightDir = czm_getDynamicAtmosphereLightDirection(positionWC, czm_atmosphereDynamicLighting);
  vec3 rayleigh;
  vec3 mie;
  float opacity;
  czm_computeGroundAtmosphereScattering(positionWC, lightDir, rayleigh, mie, opacity);
  rayleigh = czm_applyHSBShift(rayleigh, czm_atmosphereHsbShift, true);
  mie = czm_applyHSBShift(mie, czm_atmosphereHsbShift, true);
  vec3 fog = czm_computeAtmosphereColor(positionWC, lightDir, rayleigh, mie, opacity).rgb;
  if (czm_atmosphereDynamicLighting != 0.0) {
    fog *= clamp(dot(normalize(czm_viewerPositionWC), lightDir), czm_fogMinimumBrightness, 1.0);
  }
  v_fog = max(fog, vec3(0.0));
}
`;

const OCEAN_FS = /* glsl */ `
${OCEAN_COMMON}
${OCEAN_SHADE}
uniform sampler2D u_foamMap;
uniform mat3 u_originRot;   // origin east/north/up axes in world coordinates
uniform vec3 u_sunColor;    // glint radiance (0 when the sun is down or hidden)
uniform vec3 u_moonColor;
uniform vec3 u_body;        // water body (refracted) colour, lit
uniform vec3 u_scatter;     // sun light scattered through wave crests
uniform vec3 u_foamColor;
uniform vec4 u_fx;          // x: whitecaps, y: rain, z: shore foam, w: 1 = docks / lakes
uniform float u_opacity;

in vec3 v_positionEC;
in vec2 v_st;
in float v_height;
in vec3 v_fog;

vec2 oceanRain(vec2 p, float t) {
  vec2 slope = vec2(0.0);
  for (int layer = 0; layer < 2; layer++) {
    float fl = float(layer);
    vec2 q = p / (0.75 + 0.35 * fl) + fl * vec2(17.3, 5.1);
    vec2 id = floor(q);
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 cid = id + vec2(float(i), float(j));
        float h = oceanHash(dot(cid, vec2(7.13, 157.1)));
        vec2 c = cid + 0.5 + (vec2(h, oceanHash(h * 91.7)) - 0.5) * 0.8;
        float ph = fract(t * (0.8 + 0.4 * h) + h * 7.0);
        vec2 dv = q - c;
        float d = length(dv);
        float x = d - ph * 1.1;
        float env = (1.0 - ph) * (1.0 - ph) * exp(-x * x * 40.0);
        slope += (dv / max(d, 1e-3)) * cos(x * 28.0) * env;
      }
    }
  }
  return slope;
}

void main() {
  vec2 st = v_st;
  vec2 sdf = oceanSdf(st);
  bool still = u_fx.w > 0.5;
#ifdef GRID
  if (!oceanInGrid(st, sdf.x)) discard;
#else
  if (!still && oceanInGrid(st, sdf.x)) discard;
#endif
  float shoreDist = still ? sdf.y : sdf.x;
  float dist = length(v_positionEC);

  // Frames: everything is shaded in the origin east/north/up frame.
  mat3 toEC = czm_viewRotation * u_originRot;
  vec3 Vec = -v_positionEC / max(dist, 1e-3);
  vec3 V = vec3(dot(toEC[0], Vec), dot(toEC[1], Vec), dot(toEC[2], Vec));
  vec3 S = vec3(dot(toEC[0], czm_sunDirectionEC), dot(toEC[1], czm_sunDirectionEC), dot(toEC[2], czm_sunDirectionEC));
  vec3 M = vec3(dot(toEC[0], czm_moonDirectionEC), dot(toEC[1], czm_moonDirectionEC), dot(toEC[2], czm_moonDirectionEC));

  // Waves, filtered by the pixel footprint.
  vec2 fw = fwidth(st);
  float footprint = max(max(fw.x, fw.y), 0.005);
  vec3 disp;
  vec3 grad;
  vec2 slope;
  float lostVar;
  oceanSlopes(st, footprint, dist, shoreDist, u_wave, disp, grad, slope, lostVar);

  // Rain rings near the camera.
  if (u_fx.y > 0.0 && dist < 120.0) {
    slope += oceanRain(st, u_time) * (0.12 * u_fx.y * (1.0 - smoothstep(30.0, 120.0, dist)));
  }

  vec3 N = oceanNormal(slope, grad.z, V);
  float NV = clamp(dot(N, V), 1e-3, 1.0);
  float rough = oceanRoughness(lostVar, u_fx.y);
  float fresnel = oceanFresnel(NV, rough);
  vec3 R = oceanReflectDir(V, N);
  vec3 refl = oceanSky(R, S);

  // Water body: murky, a little brighter on faces turned to the sun, plus
  // sun light scattered through thin wave crests.
  float sunUp = smoothstep(-0.02, 0.08, S.z);
  float NL = clamp(dot(N, S), 0.0, 1.0);
  vec3 body = u_body * (0.75 + 0.5 * NL * sunUp);
  float crest = clamp(v_height / max(u_wave.y * 1.5, 1e-3), 0.0, 1.5) + clamp(grad.z / max(u_wave.z, 1e-3), 0.0, 1.0) * 0.4;
  vec2 sh = normalize(S.xy + vec2(1e-5));
  vec2 vh = normalize(V.xy + vec2(1e-5));
  float back = pow(clamp(dot(-vh, sh) * 0.5 + 0.5, 0.0, 1.0), 3.0);
  body += u_scatter * crest * (0.25 + back) * sunUp;

  vec3 color = mix(body, refl, fresnel);

  // Glints: GGX, HDR values; the moon too at night.
  float a2 = rough * rough;
  vec3 H = normalize(S + V);
  float NH = clamp(dot(N, H), 0.0, 1.0);
  float dd = NH * NH * (a2 - 1.0) + 1.0;
  float D = a2 / (3.14159265 * dd * dd);
  float FH = 0.02 + 0.98 * pow(1.0 - clamp(dot(V, H), 0.0, 1.0), 5.0);
  color += u_sunColor * (D * FH * 0.25 / NV) * step(0.0, dot(N, S)) * sunUp;
  vec3 Hm = normalize(M + V);
  float NHm = clamp(dot(N, Hm), 0.0, 1.0);
  float am = a2 + 0.002;
  float dm = NHm * NHm * (am - 1.0) + 1.0;
  float Dm = am / (3.14159265 * dm * dm);
  color += u_moonColor * (Dm * 0.02 * 0.25 / NV) * smoothstep(-0.02, 0.05, M.z);

  // Foam: whitecaps on steep crests, and lapping foam along the quays.
  vec2 drift = u_wind.xy * (u_time * 0.35);
  float fa = texture(u_foamMap, (st - drift) / 9.0).r;
  float fb = texture(u_foamMap, (st - drift * 1.3) / 3.3 + 0.5).r;
  float foamTex = fa * 0.6 + fb * 0.55;
  float caps = smoothstep(0.5, 0.92, grad.z / max(u_wave.z, 1e-3)) * u_fx.x;
  caps += u_fx.x * 0.25 * smoothstep(0.55, 0.95, fa) * smoothstep(0.2, 0.9, clamp(v_height / max(u_wave.y, 1e-3), 0.0, 1.0));
  float foam = clamp(caps * smoothstep(0.25, 0.75, foamTex), 0.0, 1.0);
  float lap = 0.5 + 0.5 * sin(shoreDist * 1.4 - u_time * 1.3 + fa * 5.0);
  float shoreFoam = exp(-max(shoreDist, 0.0) / 3.5) * smoothstep(0.35, 0.95, foamTex * (0.55 + 0.7 * lap)) * u_fx.z;
  foam = max(foam, shoreFoam);
  foam *= 1.0 - smoothstep(300.0, 2500.0, dist) * 0.85;
  color = mix(color, u_foamColor * (0.85 + 0.25 * NL * sunUp), foam);

  // Fog, as on the 3D tiles.
  color = czm_fog(dist, color, v_fog, czm_fogVisualDensityScalar);

  // Never let a NaN / Inf through: with HDR, bloom would smear it over the screen.
  if (!(color.r >= 0.0 && color.g >= 0.0 && color.b >= 0.0)) color = vec3(0.0);
  color = min(color, vec3(64.0));
#ifndef HDR
  color = czm_pbrNeutralTonemapping(color);
  color = czm_linearToSrgb(color);
#endif
  out_FragColor = vec4(color, u_opacity);
}
`;

// Screen-space reflections of the waterfront (post-process, after tone mapping).
// Finds water pixels from the depth buffer (inside the water mask, at the river
// level or a level dock surface), recomputes the same wave normal, marches the
// reflected ray through the depth buffer and swaps the sky reflection the water
// shader used for the scene colour it hits. Where the ray leaves the screen or
// finds nothing, the water keeps its sky reflection.
const OCEAN_SSR = /* glsl */ `
${OCEAN_COMMON}
${OCEAN_SHADE}
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform mat4 u_eyeToOrigin; // eye coordinates -> origin east/north/up frame
uniform vec4 u_waveStill;
uniform vec4 u_water;       // x: river surface height, y: 1/(2N), z: 1/(2M), w: tolerance above it
uniform float u_waterBelow; // tolerance below it (the depth buffer may hold the photographed water, a little lower)
uniform float u_rain;
uniform float u_strength;
in vec2 v_textureCoordinates;

// Eye position from the depth buffer. With several frustums the buffer holds
// the nearest frustum's logarithmic depth, while the post-process uniforms
// describe the whole camera frustum, so decode it with that frustum's planes.
uniform vec2 u_depthFrustum; // near, far of the frustum that wrote the depth buffer
vec3 eyeAt(vec2 uv, out bool sky) {
  float logZ = texture(depthTexture, uv).r;
  sky = logZ >= 1.0;
  float near = u_depthFrustum.x;
  float d = exp2(logZ * log2(u_depthFrustum.y - near + 1.0)) - 1.0 + near;
  vec4 p = czm_inverseProjection * vec4(uv * 2.0 - 1.0, 0.0, 1.0);
  vec3 dir = p.xyz / p.w;
  return dir * (d / -dir.z);
}

vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }
vec3 linearToSrgb(vec3 c) { return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2)); }

void main() {
  vec2 uv = v_textureCoordinates;
  vec4 scene = texture(colorTexture, uv);
  out_FragColor = scene;
  bool sky;
  vec3 P = eyeAt(uv, sky);
  if (sky) return;
  vec3 Po = (u_eyeToOrigin * vec4(P, 1.0)).xyz;
  vec2 st = Po.xy;
  vec2 sdf = oceanSdf(st);
  bool tidal = sdf.x > 0.5;
  bool still = !tidal && sdf.y > 1.0;
  if (!tidal && !still) return;
  mat3 e2o = mat3(u_eyeToOrigin);
  vec2 px = 1.0 / czm_viewport.zw;
  bool s1;
  vec3 Pr = eyeAt(uv + vec2(px.x, 0.0), s1);
  vec3 Pu = eyeAt(uv + vec2(0.0, px.y), s1);
  float bandFade = 1.0;
  if (tidal) {
    float zw = u_water.x - (st.x * st.x * u_water.y + st.y * st.y * u_water.z);
    float dzw = Po.z - zw;
    if (dzw > u_water.w || dzw < -u_waterBelow) return;
    bandFade = (1.0 - smoothstep(0.6 * u_water.w, u_water.w, dzw)) * (1.0 - smoothstep(0.7 * u_waterBelow, u_waterBelow, -dzw));
  } else {
    vec3 n = normalize(e2o * cross(Pr - P, Pu - P));
    if (abs(n.z) < 0.995) return;
  }

  float dist = length(P);
  vec3 V = normalize(e2o * (-P / dist));
  vec3 S = e2o * czm_sunDirectionEC;
  // Pixel footprint on the water from the view geometry (as fwidth(st) in the water
  // shader), not from depth neighbours, which jump at wave silhouettes.
  vec4 p0 = czm_inverseProjection * vec4(uv * 2.0 - 1.0, 0.0, 1.0);
  vec4 p1 = czm_inverseProjection * vec4((uv + px) * 2.0 - 1.0, 0.0, 1.0);
  vec3 d0 = normalize(p0.xyz / p0.w);
  vec3 d1 = normalize(p1.xyz / p1.w);
  float pixAng = length(d1 - d0) * 0.7071;
  // x4: a smoother normal than the water shader, so reflections blur rather than alias.
  float footprint = max(4.0 * dist * pixAng / max(abs(V.z), 0.03), 0.02);
  vec4 wave = tidal ? u_wave : u_waveStill;
  vec3 disp;
  vec3 grad;
  vec2 slope;
  float lostVar;
  oceanSlopes(st, footprint, dist, tidal ? sdf.x : sdf.y, wave, disp, grad, slope, lostVar);
  vec3 N = oceanNormal(slope, grad.z, V);
  float NV = clamp(dot(N, V), 1e-3, 1.0);
  float rough = oceanRoughness(lostVar, u_rain);
  float fresnel = oceanFresnel(NV, rough);
  vec3 R = oceanReflectDir(V, N);
  vec3 Rec = vec3(dot(e2o[0], R), dot(e2o[1], R), dot(e2o[2], R));

  // March the reflected ray through the depth buffer.
  float t = 0.3 + dist * 0.002;
  float stepLen = clamp(dist * 0.004, 0.25, 3.0);
  float conf = 0.0;
  vec2 hitUV = vec2(0.0);
  float prevT = 0.0;
  for (int i = 0; i < 48; i++) {
    vec3 Q = P + Rec * t;
    if (Q.z > -0.5) break;
    vec4 clip = czm_projection * vec4(Q, 1.0);
    vec2 quv = clip.xy / clip.w * 0.5 + 0.5;
    if (quv.x < 0.0 || quv.y < 0.0 || quv.x > 1.0 || quv.y > 1.0) break;
    bool qsky;
    float sz = eyeAt(quv, qsky).z;
    float dz = sz - Q.z; // > 0: the ray has gone behind the surface
    // Only accept hits once the ray has risen clear of the waves (no self-reflection).
    if (!qsky && dz > 0.0 && dz < max(2.0, stepLen * 2.5) && t * R.z > 0.6 + 2.0 * wave.y) {
      // Refine between the last two samples.
      float a = prevT;
      float b = t;
      for (int j = 0; j < 5; j++) {
        float m = 0.5 * (a + b);
        vec3 Qm = P + Rec * m;
        vec4 cm = czm_projection * vec4(Qm, 1.0);
        vec2 muv = cm.xy / cm.w * 0.5 + 0.5;
        bool msky;
        float mz = eyeAt(muv, msky).z;
        if (!msky && mz - Qm.z > 0.0) b = m;
        else a = m;
      }
      vec3 Qh = P + Rec * b;
      vec4 ch = czm_projection * vec4(Qh, 1.0);
      hitUV = ch.xy / ch.w * 0.5 + 0.5;
      bool hsky;
      vec3 Ho = (u_eyeToOrigin * vec4(eyeAt(hitUV, hsky), 1.0)).xyz;
      vec2 hsdf = oceanSdf(Ho.xy);
      float hzw = u_water.x - (Ho.x * Ho.x * u_water.y + Ho.y * Ho.y * u_water.z);
      if (hsdf.x > 0.0 && Ho.z - hzw < u_water.w + 1.0) break;
      if (hsdf.y > 0.0 && abs(Ho.z - Po.z) < 1.0) break;
      vec2 edge = smoothstep(vec2(0.0), vec2(0.06), hitUV) * smoothstep(vec2(0.0), vec2(0.06), 1.0 - hitUV);
      conf = edge.x * edge.y * (1.0 - smoothstep(2500.0, 4000.0, b));
      break;
    }
    prevT = t;
    t += stepLen;
    stepLen *= 1.17;
  }
  if (conf <= 0.0) return;

  vec3 hit = srgbToLinear(texture(colorTexture, hitUV).rgb);
  vec3 skyRefl = czm_pbrNeutralTonemapping(oceanSky(R, S));
  float sFog = dist * czm_fogDensity;
  float c = czm_fogVisualDensityScalar;
  float fog = 1.0 - exp(-((c * sFog + c) * (sFog * (1.0 + c))));
  float w = fresnel * conf * bandFade * u_strength * (1.0 - fog);
  // Swap the sky reflection for the scene colour, never removing more light than the pixel holds.
  vec3 sceneLin = srgbToLinear(scene.rgb);
  vec3 skyPart = min(w * skyRefl, sceneLin * 0.85);
  vec3 outLin = sceneLin - skyPart + w * hit;
  out_FragColor = vec4(linearToSrgb(outLin), scene.a);
}
`;

/** Spectrum shape of wave i for peak wavelength lp (mirrors oceanWaves in GLSL). */
function waveShape(i, lp) {
  const lambda = lp * 2.2 * Math.pow(0.8, i);
  const rel = lambda / lp;
  return { lambda, a: rel < 1 ? Math.pow(rel, 0.9) : Math.exp((1 - rel) * 1.6) };
}

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * Wave parameters from the wind (m/s). The Mersey is fetch-limited: a few km of
 * open water, so short steep chop (Hs ~0.2 m in a breeze, ~0.7 m in a gale);
 * the docks are sheltered (a few cm).
 */
function waveParams(windMs, mul, sheltered) {
  const U = windMs * mul;
  let lp;
  let hs;
  let chop;
  if (sheltered) {
    lp = Math.min(2.5, 0.6 + 0.04 * U * U);
    hs = 0.01 + 0.006 * U;
    chop = 0.3;
  } else {
    lp = Math.min(25, 1.2 + 0.25 * U * U);
    hs = 0.03 + 0.045 * U;
    chop = 0.35 + 0.5 * smooth(3, 14, U);
  }
  hs *= Math.min(1, mul);
  let sumSq = 0;
  let sumK = 0;
  let sumA = 0;
  for (let i = 0; i < OCEAN_NW; i++) {
    const { lambda, a } = waveShape(i, lp);
    sumSq += a * a;
    sumK += ((2 * Math.PI) / lambda) * a;
    sumA += a;
  }
  const amp = hs > 0 ? hs / (4 * Math.sqrt(sumSq / 2)) : 0;
  return { lp, amp, q: amp > 0 ? chop / (sumK * amp) : 0, hs, maxTrough: sumA * amp };
}

/** Felzenszwalb & Huttenlocher squared Euclidean distance transform, in place. */
function edt(grid, w, h) {
  const n = Math.max(w, h);
  const f = new Float64Array(n);
  const dd = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  const pass = (len) => {
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    for (let q = 1; q < len; q++) {
      let s;
      do {
        const p = v[k];
        s = (f[q] + q * q - (f[p] + p * p)) / (2 * q - 2 * p);
      } while (s <= z[k] && --k >= 0);
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < len; q++) {
      while (z[k + 1] < q) k++;
      const p = v[k];
      dd[q] = (q - p) * (q - p) + f[p];
    }
  };
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = grid[y * w + x];
    pass(h);
    for (let y = 0; y < h; y++) grid[y * w + x] = dd[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = grid[y * w + x];
    pass(w);
    for (let x = 0; x < w; x++) grid[y * w + x] = dd[x];
  }
}

/**
 * The ocean renderer: a Cesium primitive (update/isDestroyed/destroy) that
 * pushes its own draw commands.
 *   features: water features ({ rings, h, tidal, visible }) with heights incl. lift
 *   toLocal(lon, lat, h) -> [x, y, z] in the origin east/north/up frame
 */
function createOcean(Cesium, { features, toLocal, originWC, originRot, originUp, normalImage, foamImage, uniforms, onReady }) {
  const ATTR = { a_position: 0, a_st: 1 };
  const S = {
    show: true,
    tidalOffset: 0,
    stillOffset: 0,
    stillDirty: true,
    estuaryVisible: false,
    opacity: 1,
  };
  let ctxGL = null;
  let res = null; // GPU resources
  let destroyed = false;
  // Grid state (updated every frame from the camera).
  const grid = { on: false, centre: new Cesium.Cartesian3(), model: new Cesium.Matrix4(), st: new Cesium.Cartesian4(), sphere: new Cesium.BoundingSphere() };

  const estuary = features.find((f) => f.tidal);
  const stillFeatures = features.filter((f) => !f.tidal);

  // ---- mask ----
  function buildMask() {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const local = features.map((f) =>
      f.rings.map((ring) =>
        ring.map(([lon, lat]) => {
          const p = toLocal(lon, lat, f.h);
          minX = Math.min(minX, p[0]);
          minY = Math.min(minY, p[1]);
          maxX = Math.max(maxX, p[0]);
          maxY = Math.max(maxY, p[1]);
          return p;
        }),
      ),
    );
    const pad = 200;
    minX -= pad;
    minY -= pad;
    maxX += pad;
    maxY += pad;
    const w = Math.ceil((maxX - minX) / MASK_TEXEL / 4) * 4;
    const h = Math.ceil((maxY - minY) / MASK_TEXEL);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const toPx = (p) => [(p[0] - minX) / MASK_TEXEL, (maxY - p[1]) / MASK_TEXEL]; // canvas row 0 = north
    const fill = (list) => {
      g.fillStyle = '#000';
      g.fillRect(0, 0, w, h);
      g.fillStyle = '#fff';
      for (const rings of list) {
        g.beginPath();
        for (const ring of rings) {
          ring.forEach((p, i) => {
            const [x, y] = toPx(p);
            if (i) g.lineTo(x, y);
            else g.moveTo(x, y);
          });
          g.closePath();
        }
        g.fill('evenodd');
      }
      return g.getImageData(0, 0, w, h).data;
    };
    // Pixels outside the estuary box are neither water nor shore for the tidal channel.
    // (Pixel -> lon/lat with a local approximation, good to a few metres.)
    const o = ellipsoid.cartesianToCartographic(originWC);
    const lat0 = Cesium.Math.toDegrees(o.latitude);
    const lon0 = Cesium.Math.toDegrees(o.longitude);
    const DEG = 180 / Math.PI;
    const inset = MASK_TEXEL / 111000; // one texel, in degrees of latitude
    const inBox = (px, py) => {
      const lat = lat0 + ((maxY - (py + 0.5) * MASK_TEXEL) / Mr) * DEG;
      const lon = lon0 + ((minX + (px + 0.5) * MASK_TEXEL) / (Nr * Math.cos(lat / DEG))) * DEG;
      return lon > ESTUARY_BOX[0] + inset * 1.7 && lon < ESTUARY_BOX[2] - inset * 1.7 && lat > ESTUARY_BOX[1] + inset && lat < ESTUARY_BOX[3] - inset;
    };

    const out = new Uint8Array(w * h * 2);
    const N = w * h;
    const toLand = new Float32Array(N);
    const toWater = new Float32Array(N);
    const channel = (img, ch, boxed) => {
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          const water = img[i * 4] >= 128;
          const land = !water && (!boxed || inBox(x, y));
          toLand[i] = land ? 0 : 1e20;
          toWater[i] = water ? 0 : 1e20;
        }
      edt(toLand, w, h);
      edt(toWater, w, h);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = y * w + x; // canvas order, row 0 = north
          const water = toWater[i] === 0;
          const dm = water ? Math.sqrt(toLand[i]) - 0.5 : -(Math.sqrt(toWater[i]) - 0.5);
          const v = Math.round(128 + (dm * MASK_TEXEL) / SDF_STEP);
          out[((h - 1 - y) * w + x) * 2 + ch] = Math.max(0, Math.min(255, v)); // texture row 0 = south
        }
    };
    channel(fill(local.filter((_, i) => features[i].tidal)), 0, true);
    channel(fill(local.filter((_, i) => !features[i].tidal)), 1, false);
    return { data: out, w, h, rect: new Cesium.Cartesian4(minX, minY, 1 / (w * MASK_TEXEL), 1 / (h * MASK_TEXEL)) };
  }

  // ---- geometry ----
  function polygonVA(list) {
    const pos = [];
    const st = [];
    const idx = [];
    for (const f of list) {
      const toH = (rings) =>
        new Cesium.PolygonHierarchy(
          rings[0].slice(0, -1).map(([x, y]) => Cesium.Cartesian3.fromDegrees(x, y)),
          rings.slice(1).map((r) => new Cesium.PolygonHierarchy(r.slice(0, -1).map(([x, y]) => Cesium.Cartesian3.fromDegrees(x, y)))),
        );
      let geom;
      try {
        geom = Cesium.PolygonGeometry.createGeometry(
          new Cesium.PolygonGeometry({ polygonHierarchy: toH(f.rings), height: f.h, vertexFormat: Cesium.VertexFormat.POSITION_ONLY, granularity: Cesium.Math.toRadians(0.01) }),
        );
      } catch {
        geom = undefined;
      }
      if (!geom) continue;
      const p = geom.attributes.position.values;
      const base = pos.length / 3;
      const c = new Cesium.Cartesian3();
      const r = new Cesium.Cartesian3();
      for (let i = 0; i < p.length; i += 3) {
        Cesium.Cartesian3.fromElements(p[i] - originWC.x, p[i + 1] - originWC.y, p[i + 2] - originWC.z, c);
        pos.push(c.x, c.y, c.z);
        Cesium.Matrix3.multiplyByVector(originRotT, c, r);
        st.push(r.x, r.y);
      }
      for (const i of geom.indices) idx.push(base + i);
    }
    if (!idx.length) return null;
    const vb = (arr, n, loc) => ({
      index: loc,
      vertexBuffer: Cesium.Buffer.createVertexBuffer({ context: ctxGL, typedArray: new Float32Array(arr), usage: Cesium.BufferUsage.STATIC_DRAW }),
      componentsPerAttribute: n,
      componentDatatype: Cesium.ComponentDatatype.FLOAT,
    });
    const indices = Cesium.IndexDatatype.createTypedArray(pos.length / 3, idx);
    const va = new Cesium.VertexArray({
      context: ctxGL,
      attributes: [vb(pos, 3, ATTR.a_position), vb(st, 2, ATTR.a_st)],
      indexBuffer: Cesium.Buffer.createIndexBuffer({
        context: ctxGL,
        typedArray: indices,
        usage: Cesium.BufferUsage.STATIC_DRAW,
        indexDatatype: Cesium.IndexDatatype.fromTypedArray(indices),
      }),
    });
    return { va, sphere: Cesium.BoundingSphere.fromVertices(pos, originWC, 3) };
  }

  function gridVA() {
    const verts = [0, 0, 0];
    const ea = Math.exp(GRID_EXP) - 1;
    for (let j = 1; j <= GRID_RINGS; j++) {
      const r = (GRID_BASE_R * (Math.exp((GRID_EXP * j) / GRID_RINGS) - 1)) / ea;
      for (let s = 0; s < GRID_SEG; s++) {
        const a = (s / GRID_SEG) * Math.PI * 2;
        verts.push(r * Math.cos(a), r * Math.sin(a), 0);
      }
    }
    const idx = [];
    const at = (j, s) => 1 + (j - 1) * GRID_SEG + (s % GRID_SEG);
    for (let s = 0; s < GRID_SEG; s++) idx.push(0, at(1, s), at(1, s + 1));
    for (let j = 1; j < GRID_RINGS; j++)
      for (let s = 0; s < GRID_SEG; s++) idx.push(at(j, s), at(j + 1, s), at(j + 1, s + 1), at(j, s), at(j + 1, s + 1), at(j, s + 1));
    const indices = Cesium.IndexDatatype.createTypedArray(verts.length / 3, idx);
    return new Cesium.VertexArray({
      context: ctxGL,
      attributes: [
        {
          index: ATTR.a_position,
          vertexBuffer: Cesium.Buffer.createVertexBuffer({ context: ctxGL, typedArray: new Float32Array(verts), usage: Cesium.BufferUsage.STATIC_DRAW }),
          componentsPerAttribute: 3,
          componentDatatype: Cesium.ComponentDatatype.FLOAT,
        },
      ],
      indexBuffer: Cesium.Buffer.createIndexBuffer({
        context: ctxGL,
        typedArray: indices,
        usage: Cesium.BufferUsage.STATIC_DRAW,
        indexDatatype: Cesium.IndexDatatype.fromTypedArray(indices),
      }),
    });
  }

  const originRotT = Cesium.Matrix3.transpose(originRot, new Cesium.Matrix3());
  const ellipsoid = Cesium.Ellipsoid.WGS84;
  const originCarto = ellipsoid.cartesianToCartographic(originWC);
  const sinLat = Math.sin(originCarto.latitude);
  const e2 = 0.00669437999014;
  const Nr = 6378137 / Math.sqrt(1 - e2 * sinLat * sinLat);
  const Mr = (6378137 * (1 - e2)) / Math.pow(1 - e2 * sinLat * sinLat, 1.5);
  const gridK = new Cesium.Cartesian4(1 / (2 * Nr), 1 / (2 * Mr), GRID_EXP / GRID_RINGS, GRID_BASE_R / (Math.exp(GRID_EXP) - 1));

  function texture(image, { repeat = true, mip = true } = {}) {
    const t = new Cesium.Texture({
      context: ctxGL,
      source: image,
      sampler: new Cesium.Sampler({
        wrapS: repeat ? Cesium.TextureWrap.REPEAT : Cesium.TextureWrap.CLAMP_TO_EDGE,
        wrapT: repeat ? Cesium.TextureWrap.REPEAT : Cesium.TextureWrap.CLAMP_TO_EDGE,
        minificationFilter: mip ? Cesium.TextureMinificationFilter.LINEAR_MIPMAP_LINEAR : Cesium.TextureMinificationFilter.LINEAR,
        magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
        maximumAnisotropy: Math.min(8, ctxGL.maximumTextureFilterAnisotropy || 1),
      }),
    });
    if (mip) t.generateMipmap();
    return t;
  }

  function makeUniformMap(kind) {
    const k = kind === 'still' ? 'still' : 'tidal';
    return {
      u_mask: () => res.mask,
      u_maskRect: () => res.maskRect,
      u_normalMap: () => res.normal,
      u_foamMap: () => res.foam,
      u_originRot: () => originRot,
      u_time: () => uniforms.time,
      u_wind: () => uniforms.wind,
      u_wave: () => uniforms.wave[k],
      u_fx: () => uniforms.fx[k],
      u_gridC: () => grid.st,
      u_gridK: () => gridK,
      u_det01: () => uniforms.det01,
      u_det2: () => uniforms.det2,
      u_skyZenith: () => uniforms.skyZenith,
      u_skyHorizon: () => uniforms.skyHorizon,
      u_skyGlow: () => uniforms.skyGlow,
      u_sunColor: () => uniforms.sunColor,
      u_moonColor: () => uniforms.moonColor,
      u_body: () => uniforms.body[k],
      u_scatter: () => uniforms.scatter,
      u_foamColor: () => uniforms.foamColor,
      u_shoreColor: () => uniforms.shoreColor,
      u_cityLights: () => uniforms.cityLights,
      u_opacity: () => S.opacity,
    };
  }

  function program(defines) {
    return Cesium.ShaderProgram.fromCache({
      context: ctxGL,
      vertexShaderSource: new Cesium.ShaderSource({ defines, sources: [OCEAN_VS] }),
      fragmentShaderSource: new Cesium.ShaderSource({ defines, sources: [OCEAN_FS] }),
      attributeLocations: ATTR,
    });
  }

  function renderState() {
    const translucent = S.opacity < 0.999;
    return Cesium.RenderState.fromCache({
      depthTest: { enabled: true },
      depthMask: !translucent,
      cull: { enabled: false },
      blending: translucent ? Cesium.BlendingState.ALPHA_BLEND : Cesium.BlendingState.DISABLED,
    });
  }

  function command(va, sp, kind, sphere) {
    return new Cesium.DrawCommand({
      vertexArray: va,
      shaderProgram: sp,
      uniformMap: makeUniformMap(kind),
      renderState: renderState(),
      primitiveType: Cesium.PrimitiveType.TRIANGLES,
      pass: S.opacity < 0.999 ? Cesium.Pass.TRANSLUCENT : Cesium.Pass.OPAQUE,
      boundingVolume: sphere,
      modelMatrix: new Cesium.Matrix4(),
      owner: api,
      cull: true,
    });
  }

  function createResources(context) {
    ctxGL = context;
    const m = buildMask();
    res = {
      mask: new Cesium.Texture({
        context,
        width: m.w,
        height: m.h,
        pixelFormat: Cesium.PixelFormat.LUMINANCE_ALPHA,
        pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE,
        source: { width: m.w, height: m.h, arrayBufferView: m.data },
        flipY: false,
        sampler: new Cesium.Sampler({
          wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE,
          wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE,
          minificationFilter: Cesium.TextureMinificationFilter.LINEAR,
          magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
        }),
      }),
      maskRect: m.rect,
      normal: texture(normalImage),
      foam: texture(foamImage),
      spFlat: program([]),
      spGrid: program(['GRID']),
      gridVA: gridVA(),
      estuary: estuary ? polygonVA([estuary]) : null,
      still: null,
    };
    res.cmdGrid = command(res.gridVA, res.spGrid, 'tidal', grid.sphere);
    res.cmdEstuary = res.estuary ? command(res.estuary.va, res.spFlat, 'tidal', res.estuary.sphere) : null;
  }

  function rebuildStill() {
    S.stillDirty = false;
    if (res.still) res.still.va.destroy();
    res.still = polygonVA(stillFeatures.filter((f) => f.visible));
    res.cmdStill = res.still ? command(res.still.va, res.spFlat, 'still', res.still.sphere) : null;
  }

  function setOffsetMatrix(cmd, offset) {
    const t = Cesium.Cartesian3.multiplyByScalar(originUp, offset, new Cesium.Cartesian3());
    Cesium.Cartesian3.add(originWC, t, t);
    Cesium.Matrix4.fromTranslation(t, cmd.modelMatrix);
  }

  const scratchCarto = new Cesium.Cartographic();
  const scratchV = new Cesium.Cartesian3();
  function updateGrid(camera) {
    grid.on = false;
    grid.st.w = 0;
    if (!S.estuaryVisible || !estuary) return;
    const carto = ellipsoid.cartesianToCartographic(camera.positionWC, scratchCarto);
    if (!carto) return;
    const hWater = estuary.h + S.tidalOffset;
    const above = carto.height - hWater;
    if (above > GRID_MAX_HEIGHT || above < -50) return;
    const scale = Math.min(4, Math.max(1, above / 70));
    const cut = GRID_BASE_R * scale * 0.97;
    Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, hWater, ellipsoid, grid.centre);
    Cesium.Matrix4.fromRotationTranslation(originRot, grid.centre, grid.model);
    Cesium.Cartesian3.subtract(grid.centre, originWC, scratchV);
    Cesium.Matrix3.multiplyByVector(originRotT, scratchV, scratchV);
    grid.st.x = scratchV.x;
    grid.st.y = scratchV.y;
    grid.st.z = scale;
    grid.st.w = cut;
    Cesium.Cartesian3.clone(grid.centre, grid.sphere.center);
    grid.sphere.radius = cut + 20;
    grid.on = true;
  }

  let lastOpacity = 1;
  const api = {
    get show() {
      return S.show;
    },
    set show(v) {
      S.show = v;
    },
    setOffsets(tidal, still) {
      S.tidalOffset = tidal;
      S.stillOffset = still;
    },
    setOpacity(v) {
      S.opacity = v;
    },
    visibilityChanged() {
      S.estuaryVisible = !!estuary?.visible;
      S.stillDirty = true;
    },
    update(frameState) {
      if (destroyed || !S.show || !frameState.passes.render) return;
      if (!res) {
        createResources(frameState.context);
        setTimeout(() => !destroyed && onReady?.(), 0);
      }
      if (S.stillDirty) rebuildStill();
      if (lastOpacity !== S.opacity) {
        lastOpacity = S.opacity;
        for (const c of [res.cmdGrid, res.cmdEstuary, res.cmdStill]) {
          if (!c) continue;
          c.renderState = renderState();
          c.pass = S.opacity < 0.999 ? Cesium.Pass.TRANSLUCENT : Cesium.Pass.OPAQUE;
        }
      }
      updateGrid(frameState.camera);
      if (S.estuaryVisible && res.cmdEstuary) {
        setOffsetMatrix(res.cmdEstuary, S.tidalOffset);
        frameState.commandList.push(res.cmdEstuary);
      }
      if (grid.on) {
        Cesium.Matrix4.clone(grid.model, res.cmdGrid.modelMatrix);
        res.cmdGrid.boundingVolume = grid.sphere;
        frameState.commandList.push(res.cmdGrid);
      }
      if (res.cmdStill) {
        setOffsetMatrix(res.cmdStill, S.stillOffset);
        frameState.commandList.push(res.cmdStill);
      }
    },
    /** GPU resources (mask and textures), or null before the first frame. */
    resources() {
      return res;
    },
    gridK,
    isDestroyed() {
      return destroyed;
    },
    destroy() {
      destroyed = true;
      if (res) {
        res.mask.destroy();
        res.normal.destroy();
        res.foam.destroy();
        res.spFlat.destroy();
        res.spGrid.destroy();
        res.gridVA.destroy();
        res.estuary?.va.destroy();
        res.still?.va.destroy();
        res = null;
      }
      return undefined;
    },
  };
  api.visibilityChanged();
  return api;
}

// ---- Ocean look: sky, sun and water colours from the sun elevation and cloud ----

// Sky seen in the water (sRGB) by sun elevation (degrees):
// [elevation, zenith, horizon, horizon glow towards the sun]
const SKY_KEYS = [
  [-18, [0.004, 0.006, 0.016], [0.012, 0.016, 0.03], [0, 0, 0]],
  [-9, [0.01, 0.016, 0.04], [0.04, 0.05, 0.085], [0.03, 0.02, 0.03]],
  [-4, [0.04, 0.06, 0.14], [0.22, 0.17, 0.2], [0.42, 0.2, 0.12]],
  [0, [0.12, 0.19, 0.38], [0.62, 0.48, 0.4], [0.9, 0.42, 0.16]],
  [5, [0.17, 0.3, 0.56], [0.75, 0.66, 0.58], [0.85, 0.55, 0.28]],
  [15, [0.2, 0.37, 0.66], [0.68, 0.75, 0.84], [0.4, 0.34, 0.25]],
  [40, [0.17, 0.35, 0.7], [0.62, 0.72, 0.86], [0.12, 0.11, 0.1]],
];
// Sun colour (sRGB) by elevation.
const SUN_KEYS = [
  [-2, [1, 0.32, 0.08]],
  [2, [1, 0.55, 0.25]],
  [8, [1, 0.78, 0.55]],
  [20, [1, 0.93, 0.84]],
  [50, [1, 0.98, 0.95]],
];
// Water (sRGB): the Mersey is a silty green-brown; docks and lakes darker and greener.
const OCEAN_BODY = { tidal: [0.36, 0.335, 0.25], still: [0.22, 0.24, 0.175] };
const OCEAN_SCATTER = [0.32, 0.38, 0.17]; // sun light through thin crests: murky olive
const OCEAN_SHORE = [0.2, 0.2, 0.19]; // far bank (buildings, land) seen at grazing angles

const toLinear = (c) => c.map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const mix3 = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const scale3 = (a, s) => a.map((v) => v * s);
const add3 = (a, b) => a.map((v, i) => v + b[i]);

function keyed(keys, elev, index) {
  if (elev <= keys[0][0]) return keys[0][index];
  for (let i = 1; i < keys.length; i++) {
    if (elev <= keys[i][0]) {
      const t = (elev - keys[i - 1][0]) / (keys[i][0] - keys[i - 1][0]);
      return mix3(keys[i - 1][index], keys[i][index], t);
    }
  }
  return keys[keys.length - 1][index];
}

/** Irradiance on the water (linear) and the sky colours. */
function oceanLight(elev, cloud, rain) {
  let zenith = keyed(SKY_KEYS, elev, 1);
  let horizon = keyed(SKY_KEYS, elev, 2);
  let glow = keyed(SKY_KEYS, elev, 3);
  // Overcast: a flat grey sky, a little darker in rain.
  const grey = lum(horizon) * (1 - 0.3 * rain);
  const overcast = cloud * 0.85;
  zenith = mix3(zenith, [grey * 0.92, grey * 0.95, grey], overcast);
  horizon = mix3(horizon, [grey * 0.97, grey, grey * 1.02], overcast);
  glow = scale3(glow, Math.pow(1 - cloud, 1.5));
  zenith = toLinear(zenith);
  horizon = toLinear(horizon);
  glow = toLinear(glow);
  // City glow on the night sky (orange, stronger under cloud).
  const night = 1 - smooth(-8, -2, elev);
  horizon = add3(horizon, scale3([0.012, 0.008, 0.004], night * (1 + 2 * cloud)));
  zenith = add3(zenith, scale3([0.003, 0.002, 0.001], night * (1 + 3 * cloud)));
  const sun = toLinear(keyed(SUN_KEYS, elev, 1));
  const sunDiffuse = smooth(-1, 3, elev) * (1 - 0.75 * cloud) * Math.max(Math.sin((elev * Math.PI) / 180), 0) * 2.2;
  const E = add3(scale3(sun, sunDiffuse), scale3(add3(zenith, horizon), 0.75));
  return { zenith, horizon, glow, sun, sunDiffuse, E, night };
}

const OCEAN_REF_LUM = lum(oceanLight(50, 0, 0).E);

function oceanLook(elev, cloud, rain) {
  const L = oceanLight(elev, cloud, rain);
  // Light on the water. The photogrammetry has daylight baked in, so by day the
  // water keeps a steady brightness (like the tiles) tinted by the light colour;
  // it only dims through dusk, at night and a little under cloud.
  const eLum = Math.max(lum(L.E), 1e-6);
  const tint = L.E.map((v) => 0.5 + (0.5 * v) / eLum);
  const brightness = (0.06 + 0.94 * smooth(-8, 4, elev)) * (1 - 0.25 * cloud) * (1 - 0.15 * rain);
  const norm = scale3(tint, brightness);
  const sunVis = smooth(-1.5, 1.5, elev) * Math.pow(1 - 0.92 * cloud, 1.5) * (1 - 0.5 * rain);
  return {
    skyZenith: L.zenith,
    skyHorizon: L.horizon,
    skyGlow: L.glow,
    sunColor: scale3(L.sun, sunVis * 1.6),
    moonColor: scale3([0.55, 0.6, 0.75], L.night * (1 - 0.9 * cloud) * 0.8),
    bodyTidal: toLinear(OCEAN_BODY.tidal).map((v, i) => v * norm[i]),
    bodyStill: toLinear(OCEAN_BODY.still).map((v, i) => v * norm[i]),
    scatter: toLinear(OCEAN_SCATTER).map((v, i) => (v * L.sun[i] * L.sunDiffuse * 0.6) / OCEAN_REF_LUM),
    foamColor: scale3(norm, 0.8),
    shoreColor: toLinear(OCEAN_SHORE).map((v, i) => v * norm[i] * 0.6),
    cityLights: scale3([1, 0.55, 0.2], L.night * 1.2),
  };
}

// Water body colours (sRGB): the Mersey is a silty grey-green, the
// impounded docks and park lakes darker and greener.
const RIVER_COLOR = [0.12, 0.17, 0.16];
const STILL_COLOR = [0.08, 0.13, 0.12];

export default {
  id: 'water',
  title: 'Water',

  async init(ctx) {
    const { Cesium, scene, settings, ui, events, render, env } = ctx;

    // ---- settings ----
    settings.define('water.quality', 'off', { off: 'off', resetBefore: 3, presets: { low: 'simple', medium: 'animated', high: 'animated', ultra: 'ocean' } });
    settings.define('water.tide', 0); // metres, tidal (Mersey) water only
    settings.define('water.opacity', 1);
    settings.define('water.waves', 1); // multiplier on the wind-driven wave strength
    settings.define('water.withoutTiles', false);
    settings.define('water.reflections', false, { presets: { low: false, medium: false, high: false, ultra: true } });
    // Offsets found by "Auto-calibrate" (metres).
    settings.define('water.calibRiver', 0);
    settings.define('water.calibStill', 0);

    // ---- UI ----
    const sec = ui.section('water', 'Water', { group: 'environment', icon: '🌊', order: 40 });
    sec.select(
      'Water',
      'water.quality',
      [
        { value: 'off', label: 'Off (photogrammetry only)' },
        { value: 'simple', label: 'Simple (static colour)' },
        { value: 'animated', label: 'Animated waves' },
        { value: 'ocean', label: 'Ocean (real waves, high-end GPU)' },
      ],
      { cost: 'medium', hint: 'Animated and Ocean water redraw the scene every frame while waves are in view. Ocean moves the surface itself and is much heavier.' },
    );
    sec.toggle('Waterfront reflections (Ocean)', 'water.reflections', {
      cost: 'high',
      hint: 'Screen-space reflections of the buildings and lights in the water, distorted by the waves. Ocean quality only.',
    });
    sec.slider('Tide (Mersey level)', 'water.tide', {
      min: -5,
      max: 5,
      step: 0.1,
      format: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} m`,
      hint: 'Raise or lower the river relative to the level in the photogrammetry',
    });
    sec.slider('Wave strength', 'water.waves', { min: 0, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%`, hint: 'On top of the live wind speed' });
    sec.slider('Opacity', 'water.opacity', { min: 0.2, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%`, hint: 'Lower it to see the photogrammetry underneath' });
    sec.toggle('Show without 3D tiles', 'water.withoutTiles', { hint: 'Water normally only appears where a Liverpool tileset is loaded' });
    const calibBtn = sec.button('Auto-calibrate to 3D tiles', () => calibrate(), {
      hint: 'Sample the photogrammetry water level at the Pier Head and the Albert Dock and match it',
      small: true,
    });
    const note = sec.note('');

    // ---- state ----
    let data = null; // parsed GeoJSON features with derived info
    let prims = null; // { tidal, still } Primitives
    let normalTexture = null; // mipmapped waterNormals.jpg
    let normalImage = null;
    const materials = { animated: null, simple: null }; // each { tidal, still }
    let removePreRender = null;
    let removeCameraListeners = null;
    let animating = false;
    let calibrating = false;
    const startTime = performance.now();
    let ocean = null; // Ocean renderer (createOcean), only in 'ocean' quality
    let foamImage = null;
    let waveLift = 0; // extra tidal lift so wave troughs stay above the photographed water
    let lastFrame = performance.now();
    let ssrStage = null; // screen-space reflection PostProcessStage (Ocean + reflections only)
    let tidalWave = { hs: 0, maxTrough: 0 };
    // Ocean uniform values, updated from the environment (see updateOceanUniforms).
    const oceanU = {
      time: 0,
      wind: new Cesium.Cartesian4(1, 0, 3, 0),
      wave: { tidal: new Cesium.Cartesian4(4, 0.01, 0.5, 0.5), still: new Cesium.Cartesian4(1, 0.002, 0.3, 0.25) },
      fx: { tidal: new Cesium.Cartesian4(0, 0, 0.3, 0), still: new Cesium.Cartesian4(0, 0, 0.06, 1) },
      det01: new Cesium.Cartesian4(),
      det2: new Cesium.Cartesian2(),
      detailSpeed: 1,
      skyZenith: new Cesium.Cartesian3(),
      skyHorizon: new Cesium.Cartesian3(),
      skyGlow: new Cesium.Cartesian3(),
      sunColor: new Cesium.Cartesian3(),
      moonColor: new Cesium.Cartesian3(),
      body: { tidal: new Cesium.Cartesian3(), still: new Cesium.Cartesian3() },
      scatter: new Cesium.Cartesian3(),
      foamColor: new Cesium.Cartesian3(),
      shoreColor: new Cesium.Cartesian3(),
      cityLights: new Cesium.Cartesian3(),
    };

    const originUp = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(Cesium.Cartesian3.fromDegrees(ORIGIN.lon, ORIGIN.lat));
    const eastWC = Cesium.Cartesian3.normalize(Cesium.Cartesian3.cross(Cesium.Cartesian3.UNIT_Z, originUp, new Cesium.Cartesian3()), new Cesium.Cartesian3());
    const KX = Cesium.Math.toRadians(1) * 6378137 * Math.cos(Cesium.Math.toRadians(ORIGIN.lat)) / Math.sqrt(1 - 0.00669438 * Math.sin(Cesium.Math.toRadians(ORIGIN.lat)) ** 2);
    const KY = Cesium.Math.toRadians(1) * 6371008.8;
    const toST = ([lon, lat]) => new Cesium.Cartesian2((lon - ORIGIN.lon) * KX, (lat - ORIGIN.lat) * KY);

    const setNote = (text) => (note.firstChild.textContent = text);

    // Origin east/north/up frame for the ocean renderer (exact, double precision on the CPU).
    const originWC = Cesium.Cartesian3.fromDegrees(ORIGIN.lon, ORIGIN.lat, 0);
    const originRot = Cesium.Matrix4.getMatrix3(Cesium.Transforms.eastNorthUpToFixedFrame(originWC), new Cesium.Matrix3());
    const originRotT = Cesium.Matrix3.transpose(originRot, new Cesium.Matrix3());
    const toLocal = (lon, lat, h) => {
      const p = Cesium.Cartesian3.subtract(Cesium.Cartesian3.fromDegrees(lon, lat, h), originWC, new Cesium.Cartesian3());
      Cesium.Matrix3.multiplyByVector(originRotT, p, p);
      return [p.x, p.y, p.z];
    };

    // ---- data ----
    async function loadData() {
      if (data) return data;
      const gj = await fetchJson(DATA_URL);
      data = gj.features.map((f) => {
        const p = f.properties;
        const outer = f.geometry.coordinates[0];
        let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
        for (const [x, y] of outer) (w = Math.min(w, x)), (s = Math.min(s, y)), (e = Math.max(e, x)), (n = Math.max(n, y));
        const height = p.h + (p.tidal ? LIFT.tidal : LIFT.still);
        const sphere = Cesium.BoundingSphere.fromPoints(outer.map(([x, y]) => Cesium.Cartesian3.fromDegrees(x, y, height)));
        return { id: p.id, kind: p.kind, tidal: !!p.tidal, h: p.h, name: p.name, rings: f.geometry.coordinates, center: [(w + e) / 2, (s + n) / 2], sphere, visible: true };
      });
      return data;
    }

    function makeInstance(f) {
      const toHierarchy = (rings, fn) =>
        new Cesium.PolygonHierarchy(
          rings[0].slice(0, -1).map(fn),
          rings.slice(1).map((r) => new Cesium.PolygonHierarchy(r.slice(0, -1).map(fn))),
        );
      return new Cesium.GeometryInstance({
        id: f.id,
        geometry: new Cesium.PolygonGeometry({
          polygonHierarchy: toHierarchy(f.rings, ([x, y]) => Cesium.Cartesian3.fromDegrees(x, y)),
          textureCoordinates: toHierarchy(f.rings, toST),
          height: f.h + (f.tidal ? LIFT.tidal : LIFT.still),
          vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat,
          // Subdivide large polygons (the estuary) so they follow the Earth's curvature.
          granularity: Cesium.Math.toRadians(0.01),
        }),
        attributes: { show: new Cesium.ShowGeometryInstanceAttribute(f.visible) },
      });
    }

    // ---- materials ----
    async function ensureNormalTexture() {
      if (normalTexture) return;
      normalImage ??= await Cesium.Resource.fetchImage({ url: Cesium.buildModuleUrl('Assets/Textures/waterNormals.jpg') });
      // Material image uniforms get no mipmaps and clamp at the edges; build a
      // repeating, mipmapped texture ourselves so distant waves don't shimmer.
      normalTexture = new Cesium.Texture({
        context: scene.context,
        source: normalImage,
        sampler: new Cesium.Sampler({
          wrapS: Cesium.TextureWrap.REPEAT,
          wrapT: Cesium.TextureWrap.REPEAT,
          minificationFilter: Cesium.TextureMinificationFilter.LINEAR_MIPMAP_LINEAR,
          magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
          maximumAnisotropy: Math.min(4, scene.context.maximumTextureFilterAnisotropy || 1),
        }),
      });
      normalTexture.generateMipmap();
    }

    function makeMaterial(mode, rgb) {
      const uniforms = {
        waterColor: new Cesium.Color(rgb[0], rgb[1], rgb[2], 1),
        skyZenith: new Cesium.Color(0.3, 0.45, 0.65, 1),
        skyHorizon: new Cesium.Color(0.7, 0.77, 0.84, 1),
        daylight: 1,
        opacity: 1,
      };
      if (mode === 'animated') {
        Object.assign(uniforms, {
          normalMap: Cesium.Material.DefaultImageId,
          eastWC: Cesium.Cartesian3.clone(eastWC),
          windDir: new Cesium.Cartesian2(1, 0),
          time: 0,
          waveSpeed: 1,
          waveStrength: 1,
          sunGlint: 1,
        });
      }
      const material = new Cesium.Material({
        fabric: { uniforms, source: mode === 'animated' ? ANIMATED_GLSL : SIMPLE_GLSL },
        translucent: (m) => m.uniforms.opacity < 0.999,
      });
      // A Texture can only be assigned after construction (see Material uniform types).
      if (mode === 'animated') material.uniforms.normalMap = normalTexture;
      return material;
    }

    async function getMaterials(mode) {
      if (!materials[mode]) {
        if (mode === 'animated') await ensureNormalTexture();
        materials[mode] = { tidal: makeMaterial(mode, RIVER_COLOR), still: makeMaterial(mode, STILL_COLOR) };
        updateUniforms();
      }
      return materials[mode];
    }

    function makeAppearance(material) {
      return new Cesium.MaterialAppearance({
        material,
        materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
        flat: true, // all shading is done in the material
        translucent: settings.get('water.opacity') < 0.999,
        faceForward: false,
      });
    }

    // ---- environment -> uniforms ----
    function updateUniforms() {
      const weather = env.weather || {};
      const wind = Number.isFinite(weather.windSpeedKmh) ? weather.windSpeedKmh : 10;
      const cloud = Number.isFinite(weather.cloudCover) ? weather.cloudCover : 0.2;
      const elev = Number.isFinite(env.sunElevationDeg) ? env.sunElevationDeg : 45;
      // 0 at night, 1 in daylight, smooth through dusk.
      const day = Cesium.Math.clamp((elev + 6) / 16, 0, 1);
      const daylight = 0.12 + 0.88 * day;
      const strength = Cesium.Math.clamp(0.35 + wind / 25, 0.35, 2.2) * settings.get('water.waves');
      const speed = 0.5 + Math.min(wind, 80) / 30;
      const toDir = Cesium.Math.toRadians(((weather.windDirectionDeg ?? 270) + 180) % 360);
      // Sky colour reflected by the water: blue by day, greyer when overcast, dark at night.
      const lerp = (a, b, t) => a + (b - a) * t;
      const mixc = (dayC, greyC, nightC) => {
        const c = dayC.map((v, i) => lerp(v, greyC[i], cloud * 0.85));
        return c.map((v, i) => lerp(nightC[i], v, day));
      };
      const zenith = mixc([0.24, 0.42, 0.66], [0.5, 0.53, 0.56], [0.015, 0.02, 0.04]);
      const horizon = mixc([0.6, 0.7, 0.8], [0.66, 0.68, 0.7], [0.04, 0.05, 0.07]);
      const opacity = settings.get('water.opacity');
      updateOceanUniforms({ wind, cloud, elev, toDir, rain: weather.type === 'snow' ? 0 : Number(weather.precipitation) || 0, speed });

      for (const set of Object.values(materials)) {
        if (!set) continue;
        for (const m of [set.tidal, set.still]) {
          const u = m.uniforms;
          u.daylight = daylight;
          u.opacity = opacity;
          u.skyZenith = new Cesium.Color(...zenith, 1);
          u.skyHorizon = new Cesium.Color(...horizon, 1);
          if ('waveStrength' in u) {
            u.waveStrength = m === set.still ? strength * 0.55 : strength; // docks are sheltered
            u.waveSpeed = speed;
            u.windDir = new Cesium.Cartesian2(Math.sin(toDir), Math.cos(toDir));
            u.sunGlint = 1 - cloud * 0.85;
          }
        }
      }
      render.request();
    }

    function updateOceanUniforms({ wind, cloud, elev, toDir, rain, speed }) {
      const U = wind / 3.6;
      const mul = settings.get('water.waves');
      const tidal = waveParams(U, mul, false);
      tidalWave = tidal;
      oceanU.rain = rain;
      const still = waveParams(U, mul, true);
      oceanU.wind.x = Math.sin(toDir);
      oceanU.wind.y = Math.cos(toDir);
      oceanU.wind.z = U;
      oceanU.detailSpeed = speed;
      const detail = Math.min(0.55, 0.14 + U / 30) * Math.min(1, mul * 1.5);
      Cesium.Cartesian4.fromElements(tidal.lp, tidal.amp, tidal.q, detail, oceanU.wave.tidal);
      Cesium.Cartesian4.fromElements(still.lp, still.amp, still.q, detail * 0.45, oceanU.wave.still);
      Cesium.Cartesian4.fromElements(smooth(5, 13, U * mul), rain, (0.08 + 0.92 * smooth(3, 12, U)) * Math.min(1, mul), 0, oceanU.fx.tidal);
      Cesium.Cartesian4.fromElements(0, rain, 0.05, 1, oceanU.fx.still);
      const look = oceanLook(elev, cloud, rain);
      for (const k of ['skyZenith', 'skyHorizon', 'skyGlow', 'sunColor', 'moonColor', 'scatter', 'foamColor', 'shoreColor', 'cityLights']) {
        Cesium.Cartesian3.fromArray(look[k], 0, oceanU[k]);
      }
      Cesium.Cartesian3.fromArray(look.bodyTidal, 0, oceanU.body.tidal);
      Cesium.Cartesian3.fromArray(look.bodyStill, 0, oceanU.body.still);
      const lift = Math.round(tidal.maxTrough * 0.6 * 100) / 100;
      if (lift !== waveLift) {
        waveLift = lift;
        applyOffsets();
      }
    }

    // ---- primitives ----
    function applyOffsets() {
      if (ocean) {
        ocean.setOffsets(settings.get('water.calibRiver') + settings.get('water.tide') + waveLift, settings.get('water.calibStill'));
        render.request();
      }
      if (!prims) return;
      const offset = (dz) => Cesium.Matrix4.fromTranslation(Cesium.Cartesian3.multiplyByScalar(originUp, dz, new Cesium.Cartesian3()));
      prims.tidal.modelMatrix = offset(settings.get('water.calibRiver') + settings.get('water.tide'));
      prims.still.modelMatrix = offset(settings.get('water.calibStill'));
      render.request();
    }

    function tilesetRects() {
      // Region of each loaded tileset, from its root bounding region.
      return ctx.tilesets
        .map((ts) => {
          const r = ts.root?.boundingVolume?.rectangle;
          return r ? [r.west, r.south, r.east, r.north].map(Cesium.Math.toDegrees) : null;
        })
        .filter(Boolean);
    }

    // Decide which polygons are visible (only over loaded tilesets).
    function updateVisibility() {
      if (!data) return;
      const all = settings.get('water.withoutTiles');
      const rects = tilesetRects();
      const anyTiles = ctx.tilesets.length > 0;
      for (const f of data) {
        if (all) f.visible = true;
        else if (f.tidal) f.visible = anyTiles;
        else f.visible = rects.some(([w, s, e, n]) => f.center[0] >= w && f.center[0] <= e && f.center[1] >= s && f.center[1] <= n);
      }
      if (ocean) {
        ocean.visibilityChanged();
        ocean.show = !calibrating && data.some((f) => f.visible);
        if (!anyTiles && !all) setNote('Load a 3D City area to see the water (or tick “Show without 3D tiles”).');
        else setNote('');
      }
      if (!prims) {
        updateAnimating();
        render.request();
        return;
      }
      const anyVisible = (tidal) => data.some((f) => f.tidal === tidal && f.visible);
      prims.tidal.show = !calibrating && anyVisible(true);
      prims.still.show = !calibrating && anyVisible(false);
      applyInstanceShow();
      if (!anyTiles && !all) setNote('Load a 3D City area to see the water (or tick “Show without 3D tiles”).');
      else setNote('');
      updateAnimating();
      render.request();
    }

    function applyInstanceShow() {
      if (!prims || !data) return;
      for (const f of data) {
        const p = f.tidal ? prims.tidal : prims.still;
        if (!p.ready) continue; // applied again once ready
        const attrs = p.getGeometryInstanceAttributes(f.id);
        if (attrs) attrs.show = Cesium.ShowGeometryInstanceAttribute.toValue(f.visible, attrs.show);
      }
    }

    async function build(mode) {
      const features = await loadData();
      const mats = await getMaterials(mode);
      if (settings.get('water.quality') !== mode) return; // changed while loading
      destroyPrimitives();
      updateVisibility();
      const make = (list, material) =>
        scene.primitives.add(
          new Cesium.Primitive({
            geometryInstances: list.map(makeInstance),
            appearance: makeAppearance(material),
            // Our texture coordinates are metres, far outside the 0..1 range
            // that vertex compression assumes.
            compressVertices: false,
            allowPicking: false, // clicks go through to the 3D tiles
            asynchronous: true,
            shadows: Cesium.ShadowMode.DISABLED,
          }),
        );
      prims = {
        tidal: make(features.filter((f) => f.tidal), mats.tidal),
        still: make(features.filter((f) => !f.tidal), mats.still),
      };
      applyOffsets();
      updateVisibility();
      // Per-instance show attributes can only be set once the async geometry is ready.
      const removeReady = scene.postRender.addEventListener(() => {
        if (!prims) return removeReady();
        if (prims.tidal.ready && prims.still.ready) {
          removeReady();
          applyInstanceShow();
          render.request();
        }
      });
      watchCamera(true);
    }

    function destroyPrimitives() {
      if (!prims) return;
      scene.primitives.remove(prims.tidal);
      scene.primitives.remove(prims.still);
      prims = null;
    }

    function setAppearance(mode) {
      if (!prims || !materials[mode]) return;
      prims.tidal.appearance = makeAppearance(materials[mode].tidal);
      prims.still.appearance = makeAppearance(materials[mode].still);
      render.request();
    }

    // ---- animation: only while animated water is near and in view ----
    function wavesInView() {
      const mode = settings.get('water.quality');
      if (mode === 'ocean' ? !ocean?.show : !prims || mode !== 'animated') return false;
      const camera = scene.camera;
      if (camera.positionCartographic.height > ANIMATE_MAX_HEIGHT) return false;
      const cull = camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
      for (const f of data) {
        if (!f.visible) continue;
        const show = ocean ? ocean.show : f.tidal ? prims.tidal.show : prims.still.show;
        if (!show) continue;
        const dist = Cesium.Cartesian3.distance(camera.positionWC, f.sphere.center) - f.sphere.radius;
        if (dist > ANIMATE_MAX_DISTANCE) continue;
        if (cull.computeVisibility(f.sphere) !== Cesium.Intersect.OUTSIDE) return true;
      }
      return false;
    }

    function updateAnimating() {
      const on = wavesInView();
      if (on === animating) return syncReflections();
      animating = on;
      render.setAnimating('water', on);
      if (on && !removePreRender) {
        removePreRender = scene.preRender.addEventListener(() => {
          const t = (performance.now() - startTime) / 1000;
          const set = materials.animated;
          if (set) set.tidal.uniforms.time = set.still.uniforms.time = t;
          if (ocean) advanceOcean(t);
        });
      } else if (!on && removePreRender) {
        removePreRender();
        removePreRender = null;
      }
      syncReflections();
    }

    // Ocean time: waves loop every OCEAN_PERIOD seconds; the detail layers
    // scroll by offsets kept here in double precision.
    function advanceOcean(t) {
      const now = performance.now();
      const dt = Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      oceanU.time = t % OCEAN_PERIOD;
      const s = oceanU.detailSpeed * dt;
      const d = oceanU.det01;
      const wrap = (v) => v - Math.floor(v);
      d.x = wrap(d.x - (0.6 * s) / 9.7);
      d.y = wrap(d.y - (0.1 * s) / 9.7);
      d.z = wrap(d.z - (0.9 * s) / 3.1);
      d.w = wrap(d.w + (0.2 * s) / 3.1);
      oceanU.det2.x = wrap(oceanU.det2.x - (1.2 * s) / 23);
      oceanU.det2.y = wrap(oceanU.det2.y - (0.05 * s) / 23);
    }

    // ---- screen-space reflections (post-process) ----
    const originInv = Cesium.Matrix4.inverseTransformation(Cesium.Transforms.eastNorthUpToFixedFrame(originWC), new Cesium.Matrix4());
    const eyeToOrigin = new Cesium.Matrix4();
    const waterInfo = new Cesium.Cartesian4();
    const noGrid = new Cesium.Cartesian4(0, 0, 1, 0);
    const depthFrustum = new Cesium.Cartesian2();

    function createSsrStage(res) {
      const estuary = data.find((f) => f.tidal);
      const u = oceanU;
      return new Cesium.PostProcessStage({
        name: 'water-reflections',
        fragmentShader: OCEAN_SSR,
        uniforms: {
          u_mask: () => res.mask,
          u_maskRect: () => res.maskRect,
          u_normalMap: () => res.normal,
          u_time: () => u.time,
          u_wind: () => u.wind,
          u_wave: () => u.wave.tidal,
          u_waveStill: () => u.wave.still,
          u_gridC: () => noGrid,
          u_det01: () => u.det01,
          u_det2: () => u.det2,
          u_skyZenith: () => u.skyZenith,
          u_skyHorizon: () => u.skyHorizon,
          u_skyGlow: () => u.skyGlow,
          u_shoreColor: () => u.shoreColor,
          u_cityLights: () => u.cityLights,
          u_rain: () => u.rain || 0,
          u_strength: () => 1,
          u_eyeToOrigin: () => Cesium.Matrix4.multiply(originInv, scene.camera.inverseViewMatrix, eyeToOrigin),
          u_depthFrustum: () => {
            const s = scene.frameState.frustumSplits;
            const f = scene.camera.frustum;
            return Cesium.Cartesian2.fromElements(s && s.length > 1 ? s[0] : f.near, s && s.length > 1 ? s[1] : f.far, depthFrustum);
          },
          u_waterBelow: () => 1.0 + LIFT.tidal + waveLift + 1.5 * tidalWave.maxTrough,
          u_water: () => {
            const h = (estuary ? estuary.h + LIFT.tidal : 54) + settings.get('water.calibRiver') + settings.get('water.tide') + waveLift;
            return Cesium.Cartesian4.fromElements(h, ocean.gridK.x, ocean.gridK.y, 0.5 + 1.5 * tidalWave.maxTrough + tidalWave.hs, waterInfo);
          },
        },
      });
    }

    function syncReflections() {
      const res = ocean?.resources();
      const want = !!res && ocean.show && animating && settings.get('water.reflections') && settings.get('water.opacity') >= 0.999;
      if (want && !ssrStage) {
        ssrStage = scene.postProcessStages.add(createSsrStage(res));
        render.request();
      } else if (!want && ssrStage) {
        scene.postProcessStages.remove(ssrStage); // destroys it
        ssrStage = null;
        render.request();
      }
    }

    async function buildOcean() {
      const features = await loadData();
      normalImage ??= await Cesium.Resource.fetchImage({ url: Cesium.buildModuleUrl('Assets/Textures/waterNormals.jpg') });
      foamImage ??= await Cesium.Resource.fetchImage({ url: 'assets/water/foam.png' });
      if (settings.get('water.quality') !== 'ocean' || ocean) return; // changed while loading
      destroyPrimitives();
      const view = features.map((f) => ({
        rings: f.rings,
        tidal: f.tidal,
        h: f.h + (f.tidal ? LIFT.tidal : LIFT.still),
        get visible() {
          return f.visible;
        },
      }));
      ocean = scene.primitives.add(
        createOcean(Cesium, { features: view, toLocal, originWC, originRot, originUp, normalImage, foamImage, uniforms: oceanU, onReady: syncReflections }),
      );
      ocean.setOpacity(settings.get('water.opacity'));
      updateUniforms();
      applyOffsets();
      updateVisibility();
      watchCamera(true);
    }

    function destroyOcean() {
      if (!ocean) return;
      if (ssrStage) {
        scene.postProcessStages.remove(ssrStage);
        ssrStage = null;
      }
      scene.primitives.remove(ocean); // destroys it (and its GPU resources)
      ocean = null;
    }

    function watchCamera(on) {
      if (on && !removeCameraListeners) {
        const a = scene.camera.changed.addEventListener(updateAnimating);
        const b = scene.camera.moveEnd.addEventListener(updateAnimating);
        removeCameraListeners = () => (a(), b());
      } else if (!on && removeCameraListeners) {
        removeCameraListeners();
        removeCameraListeners = null;
      }
    }

    // ---- quality switching ----
    let applying = Promise.resolve();
    function applyQuality(mode) {
      applying = applying.then(async () => {
        try {
          if (mode === 'off') {
            watchCamera(false);
            destroyPrimitives();
            destroyOcean();
            animating = true; // force the update below to switch everything off
            updateAnimating();
            // Free the GPU texture too: "off" must cost nothing.
            materials.animated = materials.simple = null;
            normalTexture?.destroy();
            normalTexture = null;
            setNote('');
            render.request();
          } else if (mode === 'ocean') {
            await buildOcean();
            updateAnimating();
          } else if (ocean) {
            destroyOcean();
            await build(mode);
          } else if (prims && materials[mode]) {
            setAppearance(mode);
            updateAnimating();
          } else if (prims) {
            await getMaterials(mode);
            if (settings.get('water.quality') === mode) setAppearance(mode);
            updateAnimating();
          } else {
            await build(mode);
          }
        } catch (err) {
          console.error('[water] failed', err);
          ui.toast(`Water could not be shown: ${err.message}`, { kind: 'error' });
          setNote('Water data could not be loaded (data/water.geojson).');
        }
      });
      return applying;
    }

    // ---- calibration ----
    function featureAt([lon, lat], tidal) {
      const inRing = (ring) => {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, yi] = ring[i];
          const [xj, yj] = ring[j];
          if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
      };
      return data?.find((f) => f.tidal === tidal && inRing(f.rings[0]));
    }

    async function calibrate() {
      if (!ctx.tilesets.length) {
        ui.toast('Load the Liverpool 3D tiles first (3D City section).', { kind: 'warn' });
        return;
      }
      await loadData();
      calibBtn.disabled = true;
      ui.status('Calibrating water level…');
      try {
        // Hide our water while sampling: the primitives are not pickable, so
        // sampleHeight's objectsToExclude cannot skip them.
        calibrating = true;
        updateVisibility();
        const offsetFor = async (points, tidal) => {
          const carto = points.map(([lon, lat]) => Cesium.Cartographic.fromDegrees(lon, lat));
          const res = await scene.sampleHeightMostDetailed(carto);
          const deltas = [];
          res.forEach((c, i) => {
            const f = featureAt(points[i], tidal);
            if (f && Number.isFinite(c.height) && Math.abs(c.height - f.h) < 6) deltas.push(c.height - f.h);
          });
          if (!deltas.length) return null;
          deltas.sort((a, b) => a - b);
          return Math.round(deltas[Math.floor(deltas.length / 2)] * 100) / 100;
        };
        const river = await offsetFor(CALIBRATION_POINTS.river, true);
        const still = await offsetFor(CALIBRATION_POINTS.still, false);
        if (river !== null) settings.set('water.calibRiver', river);
        if (still !== null) settings.set('water.calibStill', still);
        if (river === null && still === null) {
          ui.toast('No water found in the loaded tiles at the calibration points (Pier Head / Albert Dock). Load North Liverpool.', { kind: 'warn', timeout: 6000 });
        } else {
          const fmt = (v) => (v === null ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(2)} m`);
          ui.toast(`Water calibrated: river ${fmt(river)}, docks ${fmt(still)}`, { kind: 'success' });
        }
      } catch (err) {
        console.error('[water] calibration failed', err);
        ui.toast('Water calibration failed (see console).', { kind: 'error' });
      } finally {
        calibrating = false;
        updateVisibility();
        calibBtn.disabled = false;
        ui.status('Ready.');
      }
    }

    // ---- wiring ----
    settings.onChange('water.quality', applyQuality);
    for (const k of ['water.tide', 'water.calibRiver', 'water.calibStill']) settings.onChange(k, applyOffsets);
    settings.onChange('water.waves', updateUniforms);
    settings.onChange('water.withoutTiles', updateVisibility);
    settings.onChange('water.reflections', syncReflections);
    let wasTranslucent = settings.get('water.opacity') < 0.999;
    settings.onChange('water.opacity', (v) => {
      updateUniforms();
      ocean?.setOpacity(v);
      syncReflections();
      // Opaque water is cheaper and sorts correctly; switch render state only when crossing 1.
      if (v < 0.999 !== wasTranslucent) {
        wasTranslucent = v < 0.999;
        const mode = settings.get('water.quality');
        if (mode !== 'off' && mode !== 'ocean') setAppearance(mode);
      }
    });
    events.on('env:weather', updateUniforms);
    events.on('env:time', updateUniforms);
    events.on('tileset:added', updateVisibility);
    events.on('tileset:removed', updateVisibility);

    applyQuality(settings.get('water.quality'));
  },
};
