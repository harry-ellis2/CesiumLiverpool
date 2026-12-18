// The route planner's worker: holds the street graph and answers questions
// about it, so the map never stutters. routing.js creates it the first time a
// route or a travel-time area is asked for.
//
//   in:  { id, do: 'load' | 'terrain' | 'plan' | 'area' | 'streets' | 'name', ... }
//   out: { id, ok, ... } or { id, error, friendly }

import { createTerrain } from '../../core/terrain.js';
import { decodeGraph } from './format.js';
import { findStreets } from './find.js';
import { buildNetwork, distance, edgePoints } from './graph.js';
import { createPlanner, RouteError } from './planner.js';
import { areaWithin, bandsFor, paint, peopleWithin, timeGrid, zonesOf } from './areas.js';

const data = (name) => new URL(`../../../data/${name}`, import.meta.url);

let network = null, planner = null, heightAt = null, zones = null;

async function load() {
  network ??= (async () => {
    const res = await fetch(data('routes.bin.gz'));
    if (!res.ok) throw new Error(`data/routes.bin.gz: HTTP ${res.status}`);
    const raw = new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    return buildNetwork(decodeGraph(raw));
  })();
  try {
    planner ??= createPlanner(await network, heightAt);
  } catch (err) {
    network = null; // let a later request try again
    throw err;
  }
  return { source: planner.G.header.source };
}

const JOBS = {
  load,
  /** The ground heights from ctx.terrain, for the elevation profile. */
  async terrain({ buffers }) {
    const t = createTerrain({ ...buffers, kind: new Uint8Array(0) });
    heightAt = (lon, lat) => {
      const [x, y] = t.frame.toLocal(lon, lat);
      return t.aboveXY(x, y) >= 0 ? t.odn(t.groundXY(x, y)) : NaN; // where there are no tiles the ground is padding, not a measurement
    };
    if (planner) planner = createPlanner(planner.G, heightAt);
    return {};
  },
  async plan(msg) {
    await load();
    return planner.plan(msg);
  },
  async streets({ q, near }) {
    await load();
    return { streets: findStreets(planner.G, q, near, 6, { edgePoints, distance }) };
  },
  async name({ lon, lat }) {
    await load();
    return { name: planner.nameAt(lon, lat) };
  },
  async area({ point, mode, max, ferry }) {
    await load();
    const at = planner.snapStop(point, mode, ferry);
    const minutes = bandsFor(max);
    const grid = timeGrid(planner.G, planner.profile(mode, 'fast', ferry), at, max * 60);
    const { w, h, west, south, east, north, cell } = grid;
    const out = { minutes, w, h, west, south, east, north, cell, area: areaWithin(grid, minutes), pixels: paint(grid, minutes).buffer, offset: at.offset };
    try {
      if (!zones) {
        const res = await fetch(data('lsoa_imd.geojson'));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        zones = zonesOf(await res.json());
      }
      Object.assign(out, peopleWithin(grid, minutes, zones));
    } catch (err) {
      console.warn('[routing] no population figures:', err.message);
    }
    return out;
  },
};

self.onmessage = async ({ data: msg }) => {
  try {
    const t0 = performance.now();
    const out = await JOBS[msg.do](msg);
    self.postMessage({ ...out, id: msg.id, ok: true, ms: performance.now() - t0 }, out.pixels ? [out.pixels] : []);
  } catch (err) {
    self.postMessage({ id: msg.id, error: err.message, friendly: err instanceof RouteError });
  }
};
