// How a building model is lit.
//
// The photogrammetry is unlit: its textures are photographs with the capture
// day's sunlight baked in (a summer midday sun from the SSE, about 55 degrees
// up: the shadows on the tiles point NNW), and lighting.js only tints them
// (u_tint, u_brightness, u_saturation, u_dir in the shared tile shader). A
// PBR model lit by Cesium's sun and sky next to them looks flat and dim, and
// its sky reflections turn dark roofs navy.
//
// "Match the scan" (default): the model is drawn unlit too, with the same
// baked light the scan has (a fixed sun from the capture direction plus sky
// light), its stone pulled towards the pale granite of the scanned Pier Head
// buildings, and then the same time-of-day tint as the tiles, so it changes
// with them at dusk and night. Faint darkening at street level and a floor on
// roof brightness help it sit in.
// "Scene sun": Cesium's own PBR lighting (for shadow and time-of-day studies).
// Both add a warm floodlight at night.

import { bakedSunEcef } from './geom.js';

export const LIGHTING = [
  { value: 'scan', label: 'Match the scan' },
  { value: 'sun', label: 'Scene sun (PBR)' },
];

// Defaults, in linear colour. The GLB's ashlar averages (0.41, 0.36, 0.30):
// warm tan; the scanned Liver Building is a near-neutral grey in shade and
// golden where the capture sun hits it. Sky and sun strengths were fitted to
// screenshots of the scan from the same cameras (shaded WSW / NNW faces and
// the sunlit SSE face).
const LOOK = {
  albedoSat: 0.2, // keep this much of the texture's own saturation
  albedoTint: [0.95, 1.0, 1.04], // the scan's shaded granite is a cool grey
  albedoGain: 1.3,
  roofFloor: 0.22, // up-facing surfaces are at least this bright (the dark membrane reads black otherwise)
  sky: 0.1, // ambient from the sky (vertical walls get 0.75 of it, roofs all of it)
  sun: 1.75, // baked direct sun: the photographs have strong sun / shade contrast
  sunColor: [1.0, 0.92, 0.7], // warm, like the sunlit stone in the scan
  baseShade: 0.22, // darker by this much at street level, fading out by 12 m
};

// Night floodlights: warm, strongest at street level, a soft glow by the clocks.
const FLOOD_GLSL = `
vec3 md_flood(float h) {
    return u_flood * 0.22 * (1.0 - 0.55 * smoothstep(8.0, 90.0, h)) * vec3(1.0, 0.8, 0.58);
}`;

const SCAN_FS = FLOOD_GLSL + `
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
    vec3 alb = material.diffuse;
    float lum = dot(alb, vec3(0.2126, 0.7152, 0.0722));
    alb = mix(vec3(lum), alb, u_albSat) * u_albTint * u_albGain;
    vec3 n = normalize(material.normalEC);
    vec3 up = normalize(czm_viewRotation * u_upWC);
    vec3 sunDir = normalize(czm_viewRotation * u_sunWC);
    float nUp = dot(n, up);
    float roof = smoothstep(0.6, 0.9, nUp);
    float l2 = dot(alb, vec3(0.2126, 0.7152, 0.0722));
    alb *= mix(1.0, max(1.0, u_roofFloor / max(l2, 0.02)), roof);
    // baked light: sky (more on up-facing surfaces) + the capture day's sun
    vec3 baked = vec3(u_sky * (0.75 + 0.25 * nUp)) + u_sunColor * (u_sun * max(dot(n, sunDir), 0.0));
    // street-level darkening (glTF Y is up, origin at the base)
    baked *= 1.0 - u_baseShade * (1.0 - smoothstep(0.0, 12.0, fsInput.attributes.positionMC.y));
    vec3 c = alb * baked;
    // the tiles' time-of-day tint (copied from the tile shader each frame)
    float cl = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = mix(vec3(cl), c, u_tileSat);
    c *= u_tileTint * (u_tileBright * (1.0 + u_tileDir * dot(n, czm_lightDirectionEC)));
    c += alb * md_flood(fsInput.attributes.positionMC.y);
    material.diffuse = c;
}`;

const SUN_FS = FLOOD_GLSL + `
void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
    material.emissive += material.diffuse * md_flood(fsInput.attributes.positionMC.y);
}`;

/**
 * createShading(ctx) -> { shaderFor(def, mode), setFlood(v), syncTiles(), release(def) }
 * shaderFor returns the CustomShader a model should use; one "scan" shader per
 * model (its baked sun is in world coordinates), one shared "sun" shader.
 */
export function createShading(ctx) {
  const { Cesium } = ctx;
  const U = Cesium.UniformType;
  const C3 = (a) => new Cesium.Cartesian3(a[0], a[1], a[2]);
  let flood = 0;
  const sunShader = new Cesium.CustomShader({
    uniforms: { u_flood: { type: U.FLOAT, value: 0 } },
    fragmentShaderText: SUN_FS,
  });
  const scanShaders = new Map(); // model id -> CustomShader

  function scanShader(def) {
    let s = scanShaders.get(def.id);
    if (s) return s;
    const look = { ...LOOK, ...(def.look || {}) };
    const { sun, up } = bakedSunEcef(def.lon, def.lat, def.bakedSun);
    s = new Cesium.CustomShader({
      lightingModel: Cesium.LightingModel.UNLIT,
      uniforms: {
        u_flood: { type: U.FLOAT, value: flood },
        u_sunWC: { type: U.VEC3, value: C3(sun) },
        u_upWC: { type: U.VEC3, value: C3(up) },
        u_albSat: { type: U.FLOAT, value: look.albedoSat },
        u_albTint: { type: U.VEC3, value: C3(look.albedoTint) },
        u_albGain: { type: U.FLOAT, value: look.albedoGain },
        u_roofFloor: { type: U.FLOAT, value: look.roofFloor },
        u_sky: { type: U.FLOAT, value: look.sky },
        u_sun: { type: U.FLOAT, value: look.sun },
        u_sunColor: { type: U.VEC3, value: C3(look.sunColor) },
        u_baseShade: { type: U.FLOAT, value: look.baseShade },
        u_tileTint: { type: U.VEC3, value: new Cesium.Cartesian3(1, 1, 1) },
        u_tileBright: { type: U.FLOAT, value: 1 },
        u_tileSat: { type: U.FLOAT, value: 1 },
        u_tileDir: { type: U.FLOAT, value: 0 },
      },
      fragmentShaderText: SCAN_FS,
    });
    scanShaders.set(def.id, s);
    syncOne(s);
    return s;
  }

  // The tiles' tint, as lighting.js last set it (identity if the tint is off).
  const last = { tint: new Cesium.Cartesian3(1, 1, 1), bright: 1, sat: 1, dir: 0 };
  function readTiles() {
    const u = ctx.tileShader.current?.uniforms;
    last.tint = u?.u_tint?.value ?? new Cesium.Cartesian3(1, 1, 1);
    last.bright = u?.u_brightness?.value ?? 1;
    last.sat = u?.u_saturation?.value ?? 1;
    last.dir = u?.u_dir?.value ?? 0;
  }
  function syncOne(s) {
    s.setUniform('u_tileTint', last.tint);
    s.setUniform('u_tileBright', last.bright);
    s.setUniform('u_tileSat', last.sat);
    s.setUniform('u_tileDir', last.dir);
  }

  return {
    shaderFor: (def, mode) => (mode === 'sun' ? sunShader : scanShader(def)),
    /** Copy the tiles' current tint into the scan shaders (cheap; call before frames). */
    syncTiles() {
      if (!scanShaders.size) return;
      readTiles();
      for (const s of scanShaders.values()) syncOne(s);
    },
    setFlood(v) {
      flood = v;
      sunShader.setUniform('u_flood', v);
      for (const s of scanShaders.values()) s.setUniform('u_flood', v);
    },
    /** Free a model's scan shader (when its model goes). */
    release(id) {
      const s = scanShaders.get(id);
      if (s) {
        scanShaders.delete(id);
        s.destroy?.();
      }
    },
  };
}
