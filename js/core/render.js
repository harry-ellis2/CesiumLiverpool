// Render-loop management.
//
// To save GPU/CPU on weak machines the scene uses Cesium's requestRenderMode:
// it only redraws when the camera moves, tiles load, or something asks for it.
// Features that animate every frame (water ripples, birds, rain, moving
// vehicles, a running clock...) must say so with setAnimating(id, true) while
// they are visible, and setAnimating(id, false) when hidden. While at least one
// feature is animating the scene renders continuously; when none are, it goes
// back to on-demand rendering and an idle viewer costs almost nothing.
//
// The max frame-rate cap (settings "render.maxFps") also lives here.

import { settings } from './settings.js';

let viewer = null;
const animating = new Set();

function apply() {
  if (!viewer) return;
  const continuous = animating.size > 0;
  viewer.scene.requestRenderMode = !continuous;
  // With an animated clock Cesium would re-render whenever simulation time
  // changes; Infinity stops that when nothing needs it.
  viewer.scene.maximumRenderTimeChange = continuous ? 0.0 : Infinity;
  viewer.scene.requestRender();
}

export const render = {
  init(v) {
    viewer = v;
    settings.define('render.maxFps', 60, { presets: { low: 30, medium: 60, high: 0 } });
    const applyFps = (fps) => {
      // 0 = uncapped (vsync).
      viewer.targetFrameRate = fps > 0 ? fps : undefined;
    };
    applyFps(settings.get('render.maxFps'));
    settings.onChange('render.maxFps', applyFps);
    apply();
  },

  /** Declare whether feature `id` needs the scene redrawn every frame. */
  setAnimating(id, on) {
    const had = animating.has(id);
    if (on) animating.add(id);
    else animating.delete(id);
    if (had !== on) apply();
  },

  /** isAnimating() = anything animating; isAnimating(id) = that feature. */
  isAnimating(id) {
    return id === undefined ? animating.size > 0 : animating.has(id);
  },

  /** Ids of features currently forcing continuous rendering (for the HUD / tests). */
  animatingIds() {
    return [...animating];
  },

  /** Ask for one redraw (use after changing anything visible while idle). */
  request() {
    if (viewer) viewer.scene.requestRender();
  },
};
