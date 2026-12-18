// What the planner can place. `box` is [back, right, bottom, front, left, top] in
// metres with +x forward, +y left and +z up: used to click and frame an object.
// `zUp` marks the traffic vehicles, which are already stored that way round; the
// rest are ordinary glTF files (y up). No Cesium in here.

const M = 'assets/models/';
const tree = (label, file, height, r) => ({ group: 'Trees', label, file: `${M}trees/${file}`, box: [-r, -r, 0, r, r, height], tree: true, face: 'random', gap: 10, vary: 0.12 });
const car = (label, file, box, paint) => ({ group: 'Vehicles', label, file: `${M}vehicles/${file}`, box, zUp: true, face: 'along', gap: Math.ceil(box[3] - box[0] + 1), paint });
const boat = (label, file, box, sink) => ({ group: 'Boats', label, file: `${M}streetlife/${file}`, box, face: 'along', gap: Math.ceil((box[3] - box[0]) * 1.3), sink });
const street = (label, dir, file, box, gap, face = 'left') => ({ group: 'Street furniture', label, file: `${M}${dir}/${file}`, box, face, gap });
const site = (label, file, box, gap) => ({ group: 'Building site', label, file: `${M}planner/${file}`, box, face: 'along', gap });
const person = (label, file, h) => ({ group: 'People', label, file: `${M}planner/${file}`, box: [-0.35, -0.35, 0, 0.35, 0.35, h], face: 'random', gap: 3, vary: 0.05 });

/** id -> { group, label, file, box, ... }. Ids are saved in schemes: never rename one. */
export const ASSETS = {
  'tree-plane': tree('London plane', 'broadleaf_1', 19.6, 4.6),
  'tree-lime': tree('Common lime', 'broadleaf_2', 17.4, 4.3),
  'tree-sycamore': tree('Sycamore', 'broadleaf_3', 13.9, 4.4),
  'tree-cherry': tree('Cherry', 'street_1', 9.1, 2.3),
  'tree-birch': tree('Silver birch', 'street_2', 13.5, 3.5),
  'tree-oak': tree('English oak', 'oak_1', 14.8, 6.1),
  'tree-old-oak': tree('Old English oak', 'oak_2', 11.7, 5.9),
  'tree-spruce': tree('Norway spruce', 'conifer_1', 15.5, 2.8),
  'tree-pine': tree('Scots pine', 'conifer_2', 17.8, 5),

  hatchback: car('Hatchback', 'car-hatchback.glb', [-2, -1, 0, 2, 1, 1.4], '#2f6db5'),
  saloon: car('Saloon', 'car-saloon.glb', [-2.3, -1, 0, 2.3, 1, 1.3], '#8b9097'),
  suv: car('SUV', 'car-suv.glb', [-2.3, -1.2, 0, 2.3, 1.2, 1.7], '#23272e'),
  cab: car('Hackney cab', 'taxi-black-cab.glb', [-2.4, -0.9, 0, 2.4, 0.9, 1.9], '#101215'),
  'private-hire': car('Private hire car', 'taxi-private-hire.glb', [-2.4, -1, 0, 2.4, 1, 1.5], '#d9dadb'),
  van: car('Van', 'van.glb', [-2.9, -1, 0, 2.9, 1, 2.5], '#eceeef'),
  hgv: car('Articulated lorry', 'hgv.glb', [-6.5, -1.3, 0, 6.6, 1.3, 4], '#b3261e'),
  'bus-dd': car('Double-decker bus', 'bus-double-decker.glb', [-5.5, -1.3, 0, 5.5, 1.3, 4.3], '#f2c400'),
  'bus-sd': car('Single-decker bus', 'bus-single-decker.glb', [-6, -1.3, 0, 6.1, 1.3, 3.1], '#f2c400'),
  ambulance: car('Ambulance', 'ambulance.glb', [-3, -1.1, 0, 3, 1.1, 3], '#e7e84a'),
  police: car('Police car', 'police-car.glb', [-2.3, -1, 0, 2.3, 1, 1.4], '#f3f4f5'),

  lamp: street('Street lamp', 'streetlife', 'lamp.glb', [-0.4, -0.4, 0, 3.3, 0.4, 10], 30),
  bench: street('Bench', 'streetlife', 'bench.glb', [-0.3, -0.9, 0, 0.3, 0.9, 0.9], 8),
  postbox: street('Post box', 'streetlife', 'postbox.glb', [-0.3, -0.3, 0, 0.3, 0.3, 1.5], 50),
  bin: street('Litter bin', 'planner', 'bin.glb', [-0.3, -0.3, 0, 0.3, 0.3, 1.2], 20),
  bollard: street('Bollard', 'planner', 'bollard.glb', [-0.1, -0.1, 0, 0.1, 0.1, 1.1], 1.8),
  planter: street('Planter', 'planner', 'planter.glb', [-1, -0.4, 0, 1, 0.4, 1.1], 5, 'along'),
  'cycle-stand': street('Cycle stands', 'planner', 'cycle-stand.glb', [-1, -0.4, 0, 1, 0.4, 0.8], 3, 'along'),
  'bus-shelter': street('Bus shelter', 'planner', 'bus-shelter.glb', [-0.8, -2.1, 0, 0.8, 2.1, 2.6], 15),
  'picnic-table': street('Picnic table', 'planner', 'picnic-table.glb', [-0.9, -0.8, 0, 0.9, 0.8, 0.8], 6, 'along'),

  cone: site('Traffic cone', 'cone.glb', [-0.2, -0.2, 0, 0.2, 0.2, 0.75], 2),
  barrier: site('Barrier', 'barrier.glb', [-1, -0.3, 0, 1, 0.3, 1.2], 2.1),
  hoarding: site('Hoarding panel', 'hoarding.glb', [-2.4, 0, 0, 2.4, 1, 2.4], 4.8),
  crane: site('Tower crane', 'tower-crane.glb', [-12, -3, 0, 40, 3, 52], 60),

  'person-a': person('Man standing', 'person-a.glb', 1.8),
  'person-b': person('Woman walking', 'person-b.glb', 1.6),
  'person-c': person('Man walking', 'person-c.glb', 1.7),
  'person-d': person('Man in a suit', 'person-d.glb', 1.8),
  'person-e': person('Woman standing', 'person-e.glb', 1.65),
  'person-f': person('Woman walking (2)', 'person-f.glb', 1.6),

  ferry: boat('Mersey ferry', 'ferry.glb', [-24, -5.8, 0, 24, 5.8, 13], 2.2),
  yacht: boat('Yacht', 'yacht-a.glb', [-5, -1.7, 0, 5, 1.7, 13], 0.55),
  'yacht-b': boat('Yacht (large)', 'yacht-b.glb', [-5.5, -1.8, 0, 5.5, 1.8, 12], 0.55),
  cruiser: boat('Motor cruiser', 'motorboat-a.glb', [-4, -1.4, 0, 4, 1.4, 2.6], 0.45),
  narrowboat: boat('Narrowboat', 'narrowboat.glb', [-9, -1, 0, 9, 1, 2.3], 0.45),
  rowboat: boat('Rowing boat', 'rowboat.glb', [-2.1, -0.8, 0, 2.1, 0.8, 0.8], 0.22),
  rib: boat('RIB', 'rib.glb', [-3.3, -1.3, 0, 3.3, 1.3, 1.1], 0.3),
  tug: boat('Tug', 'tug.glb', [-14, -5, 0, 14, 5, 11], 2.4),
  cargo: boat('Container ship', 'cargo.glb', [-75, -11.5, 0, 75, 11.5, 30], 6.5),
};
export const GROUPS = ['Trees', 'Street furniture', 'Vehicles', 'People', 'Boats', 'Building site'];
