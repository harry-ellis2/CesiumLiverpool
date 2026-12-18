// Hides the scanned building under each model that is showing, with a
// ctx.tileShader part ('models'): photogrammetry fragments inside a model's cut
// polygon and more than `cutAbove` metres above its base are discarded.
//
// Why a shader part and not Cesium's ClippingPolygonCollection:
//  - a clipping polygon removes the whole column, street included, so the
//    margin around the building would become a hole to fill with a fake
//    plinth. Cutting only above street level keeps the scanned pavement, kerbs
//    and railings right up to the model's walls;
//  - lighting.js already puts the shared tile shader on every tileset,
//    including ones loaded later, so nothing here touches the tilesets
//    (tileset.clippingPolygons stays free for anyone else, and the x-ray
//    style, trees and planner parts all keep working side by side);
//  - no WebGL 2 requirement.
// Same technique as the planner's cleared sites (js/features/planner/render.js):
// the position is rebuilt from eye space plus the camera offset in a local
// frame, because world coordinates in 32-bit floats are only good to ~0.5 m.

import { edgeTexels } from './geom.js';

export const PART_ID = 'models';
const EDGE_W = 64;

// u_mdEdges: per polygon a header texel (edges, cut height, 0, 1), then its edges.
const CUT_GLSL = `
    vec3 mdP = u_mdCam + u_mdRot * (czm_inverseViewRotation * fsInput.attributes.positionEC);
    if (mdP.x > u_mdBox.x && mdP.y > u_mdBox.y && mdP.x < u_mdBox.z && mdP.y < u_mdBox.w) {
        int mdCount = int(u_mdCount);
        int mdAt = 0;
        for (int poly = 0; poly < 32; poly++) {
            if (mdAt >= mdCount) break;
            vec4 head = texelFetch(u_mdEdges, ivec2(mdAt % ${EDGE_W}, mdAt / ${EDGE_W}), 0);
            int mdN = int(head.x);
            if (mdP.z > head.y) {
                bool mdIn = false;
                for (int k = 1; k <= 512; k++) {
                    if (k > mdN) break;
                    int t = mdAt + k;
                    vec4 e = texelFetch(u_mdEdges, ivec2(t % ${EDGE_W}, t / ${EDGE_W}), 0);
                    if ((e.y > mdP.y) != (e.w > mdP.y) && mdP.x < (e.z - e.x) * (mdP.y - e.y) / (e.w - e.y) + e.x) mdIn = !mdIn;
                }
                if (mdIn) discard;
            }
            mdAt += mdN + 1;
        }
    }`;

/**
 * createCut(ctx).set(list): list = [{ lon, lat, ground, cutAbove, cutLonLat }]
 * (an empty list removes the part). Costs one camera uniform per rendered
 * frame while something is cut, nothing otherwise.
 */
export function createCut(ctx) {
  const { Cesium, scene } = ctx;
  const { Cartesian3, Matrix3, Matrix4, Transforms } = Cesium;
  let live = null; // { off, uniforms, key }

  function clear() {
    if (!live) return;
    live.off();
    live = null;
    ctx.tileShader.remove(PART_ID);
  }

  function set(list) {
    if (!list.length) return clear();
    const key = JSON.stringify(list.map((m) => [m.lon, m.lat, m.ground, m.cutAbove, m.cutLonLat]));
    if (live?.key === key) return;
    const o = list[0];
    const enu = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(o.lon, o.lat, o.ground));
    const origin = Matrix4.getTranslation(enu, new Cartesian3());
    const rot = Matrix3.transpose(Matrix4.getMatrix3(enu, new Matrix3()), new Matrix3());
    const local = (lon, lat, h) => Matrix3.multiplyByVector(rot, Cartesian3.subtract(Cartesian3.fromDegrees(lon, lat, h), origin, new Cartesian3()), new Cartesian3());
    const polys = list.map((m) => ({
      ring: m.cutLonLat.map(([lon, lat]) => {
        const p = local(lon, lat, m.ground);
        return [p.x, p.y];
      }),
      cut: local(m.lon, m.lat, m.ground + m.cutAbove).z,
    }));
    const { texels, count, box } = edgeTexels(polys);
    const h = Math.ceil(count / EDGE_W);
    const data = new Float32Array(EDGE_W * h * 4);
    data.set(texels);
    const camera = () => Matrix3.multiplyByVector(rot, Cartesian3.subtract(scene.camera.positionWC, origin, new Cartesian3()), new Cartesian3());
    const U = Cesium.UniformType;
    const uniforms = {
      u_mdEdges: {
        type: U.SAMPLER_2D,
        value: new Cesium.TextureUniform({
          typedArray: data,
          width: EDGE_W,
          height: h,
          pixelFormat: Cesium.PixelFormat.RGBA,
          pixelDatatype: Cesium.PixelDatatype.FLOAT,
          repeat: false,
          minificationFilter: Cesium.TextureMinificationFilter.NEAREST,
          magnificationFilter: Cesium.TextureMagnificationFilter.NEAREST,
        }),
      },
      u_mdCount: { type: U.FLOAT, value: count },
      u_mdBox: { type: U.VEC4, value: new Cesium.Cartesian4(...box) },
      u_mdRot: { type: U.MAT3, value: rot },
      u_mdCam: { type: U.VEC3, value: camera() },
    };
    live?.off();
    ctx.tileShader.set(PART_ID, { uniforms, glsl: CUT_GLSL });
    // Straight to the live shader: ctx.tileShader.setUniform would request another frame, for ever.
    const off = scene.preRender.addEventListener(() => {
      const c = camera();
      uniforms.u_mdCam.value = c;
      ctx.tileShader.current?.setUniform('u_mdCam', c);
    });
    live = { off, uniforms, key };
  }

  return {
    set,
    clear,
    get active() {
      return !!live;
    },
  };
}
