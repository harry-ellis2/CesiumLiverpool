// The looks of photo mode as one post-process stage: depth of field,
// tilt-shift ("miniature") blur, exposure, contrast, saturation, warmth, black
// and white, vignette.
//
// The stage comes after the ones lighting.js adds (haze, colour grade, grain)
// and before FXAA, so both work together. Its shader holds only the parts in
// use, and there's no stage at all while every look is neutral or photo mode
// is closed.

export const LOOKS = {
  'photo.dof': false,
  'photo.aperture': 0.5,
  'photo.tilt': false,
  'photo.tiltBlur': 0.6,
  'photo.tiltCentre': 0.45, // of the picture's height, from the bottom
  'photo.tiltWidth': 0.18,
  'photo.exposure': 0, // stops
  'photo.contrast': 0,
  'photo.saturation': 1,
  'photo.warmth': 0,
  'photo.bw': false,
  'photo.vignette': 0,
};

const MAX_BLUR = 0.03; // of the picture's height, with the sliders at 1

const GLSL = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform vec2 u_half;        // half the picture's size, in texture coordinates
uniform float u_focus;      // m
uniform float u_dof;        // blur at infinity, share of the picture's height
uniform vec3 u_tilt;        // blur, centre, half-width of the sharp band
uniform vec3 u_gain;        // exposure and warmth
uniform float u_contrast;
uniform float u_saturation;
uniform float u_vignette;
in vec2 v_textureCoordinates;

// -1..1 inside the picture
vec2 photo_pos(vec2 uv) { return (uv - 0.5) / u_half; }

#ifdef BLUR
float photo_depth(vec2 uv) {
  float raw = texture(depthTexture, uv).r;
  if (raw >= 1.0) return 1.0e7;
  vec4 eye = czm_windowToEyeCoordinates(uv * czm_viewport.zw, raw);
  return max(-eye.z / eye.w, 0.1);
}
// Blur radius at a point, in pixels.
float photo_radius(vec2 uv, float depth) {
  float r = 0.0;
#ifdef DOF
  r = min(1.0, abs(1.0 - u_focus / depth)) * u_dof;
#endif
#ifdef TILT
  float y = abs(0.5 + 0.5 * photo_pos(uv).y - u_tilt.y);
  r = max(r, u_tilt.x * smoothstep(0.0, 1.0, (y - u_tilt.z) / 0.35));
#endif
  return r * 2.0 * u_half.y * czm_viewport.w;
}
// Scatter-as-gather: a sample spreads over us only if its own blur reaches
// this far, and something behind us can't spread further than we are blurred,
// so sharp edges stay sharp against a soft background.
vec3 photo_blur(vec2 uv) {
  vec3 sum = texture(colorTexture, uv).rgb;
  float depth = photo_depth(uv);
  float own = photo_radius(uv, depth);
  float reach = max(u_dof, u_tilt.x) * 2.0 * u_half.y * czm_viewport.w;
  if (reach < 0.5) return sum;
  float total = 1.0;
  for (int i = 0; i < TAPS; i++) {
    float r = sqrt((float(i) + 0.5) / float(TAPS)) * reach;
    float a = float(i) * 2.39996323;
    vec2 at = uv + vec2(cos(a), sin(a)) * r / czm_viewport.zw;
    float d = photo_depth(at);
    float size = photo_radius(at, d);
    if (d > depth) size = min(size, own * 1.5);
    float w = smoothstep(r - 0.75, r + 0.75, size);
    sum += mix(sum / total, texture(colorTexture, at).rgb, w);
    total += 1.0;
  }
  return sum / total;
}
#endif

void main() {
#ifdef BLUR
  vec3 c = photo_blur(v_textureCoordinates);
#else
  vec3 c = texture(colorTexture, v_textureCoordinates).rgb;
#endif
#ifdef GRADE
  c = pow(pow(max(c, 0.0), vec3(2.2)) * u_gain, vec3(1.0 / 2.2));
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, u_saturation);
  c = (c - 0.5) * (1.0 + u_contrast) + 0.5;
  vec2 q = photo_pos(v_textureCoordinates);
  q *= vec2(u_half.x * czm_viewport.z, u_half.y * czm_viewport.w) / length(u_half * czm_viewport.zw); // 1 at the corners
  c *= 1.0 - u_vignette * smoothstep(0.3, 1.05, length(q));
#endif
  out_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

export function createLooks(ctx) {
  const { Cesium, scene, settings, render } = ctx;
  const { Cartesian2, Cartesian3 } = Cesium;
  const get = (k) => settings.get(`photo.${k}`);
  let stage = null;
  let key = '';
  let taps = 48;
  let focus = null; // Cartesian3 in the city, or null: 300 m away
  const half = new Cartesian2(0.5, 0.5);
  const gain = new Cartesian3();
  const tilt = new Cartesian3();
  const to = new Cartesian3();

  /** Distance to the focal plane: along the view direction, as a lens has it. */
  function focusDistance() {
    if (!focus) return 300;
    const { camera } = scene;
    return Math.max(1, Cartesian3.dot(Cartesian3.subtract(focus, camera.positionWC, to), camera.directionWC));
  }

  const uniforms = {
    u_half: () => half,
    u_focus: focusDistance,
    u_dof: () => (get('dof') ? get('aperture') * MAX_BLUR : 0),
    u_tilt: () => Cartesian3.fromElements(get('tilt') ? get('tiltBlur') * MAX_BLUR : 0, get('tiltCentre'), get('tiltWidth') / 2, tilt),
    u_gain: () => {
      const e = 2 ** get('exposure'), w = get('warmth');
      return Cartesian3.fromElements(e * (1 + 0.35 * w), e * (1 + 0.04 * w), e * (1 - 0.35 * w), gain);
    },
    // Toy-town colours go with the toy-town blur.
    u_contrast: () => get('contrast') * 0.6 + (get('tilt') ? 0.1 : 0),
    u_saturation: () => (get('bw') ? 0 : get('saturation') * (get('tilt') ? 1.3 : 1)),
    u_vignette: () => get('vignette'),
  };

  function remove() {
    if (stage) scene.postProcessStages.remove(stage); // also destroys it
    stage = null;
    key = '';
  }

  function sync() {
    const defs = [];
    if (get('dof')) defs.push('DOF');
    if (get('tilt')) defs.push('TILT');
    if (defs.length) defs.push('BLUR', `TAPS ${taps}`);
    if (get('tilt') || get('bw') || get('exposure') || get('contrast') || get('warmth') || get('vignette') || get('saturation') !== 1) defs.push('GRADE');
    const next = defs.join('|');
    if (next !== key) {
      remove();
      key = next;
      if (defs.length) {
        stage = scene.postProcessStages.add(
          new Cesium.PostProcessStage({ name: 'photo-looks', fragmentShader: defs.map((d) => `#define ${d}\n`).join('') + GLSL, uniforms }),
        );
      }
    }
    render.request();
  }

  return {
    sync,
    remove,
    /** Which part of the canvas is the picture: width and height as shares of it. */
    setPicture(w, h) {
      half.x = w / 2;
      half.y = h / 2;
      render.request();
    },
    /** More samples for the finished picture, where a preview's would show as dots. */
    setQuality(n) {
      taps = n;
      sync();
    },
    setFocus(position) {
      focus = position ? Cartesian3.clone(position) : null;
      render.request();
    },
    get active() {
      return !!stage;
    },
    get ready() {
      return !stage || stage.ready;
    },
    get stage() {
      return stage;
    },
    focusDistance,
  };
}
