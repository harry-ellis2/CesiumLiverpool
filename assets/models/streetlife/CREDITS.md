# Street life models: credits

Every model here is public domain (CC0 1.0, https://creativecommons.org/publicdomain/zero/1.0/).
The licence of each was checked on its source page when it was downloaded (December 2026).

The files were converted for the viewer. Static models were flattened into one mesh, re-oriented
(+X forward, +Y up, base at 0) and scaled to real-world sizes in metres, sometimes non-uniformly
(for example the toy-proportioned Kenney hulls were stretched to ship proportions). Materials were
made non-metallic and textures embedded. Animated characters keep only their walk and idle
animations, with quantised normals, joints and weights (KHR_mesh_quantization). Their skinned mesh
nodes were then flattened with `tools/flatten-skins.mjs` (transform baked into the vertices and
inverse bind matrices): CesiumJS mis-skins a mesh node whose transform has scale, and the
characters exploded into huge polygons. Re-run it on any re-converted character.

| File | Source model | Author | Source | Licence |
|---|---|---|---|---|
| ferry.glb | Cruise Ship | Quaternius | https://poly.pizza/m/yq9EKmEmfC | CC0 1.0 |
| rowboat.glb | Boat | Quaternius | https://poly.pizza/m/5UEl54KsuC | CC0 1.0 |
| rib.glb | Lifeboat | Quaternius | https://poly.pizza/m/Bkd4KKQA4O | CC0 1.0 |
| lamp.glb | Street Light | Quaternius | https://poly.pizza/m/nFwrlcLvM5 | CC0 1.0 |
| bench.glb | Bench | Quaternius | https://poly.pizza/m/jLxjFxFRpw | CC0 1.0 |
| man.glb | Man (animated) | Quaternius | https://poly.pizza/m/HMnuH5geEG | CC0 1.0 |
| woman.glb | Woman Casual (animated) | Quaternius | https://poly.pizza/m/jpKRgGDxhk | CC0 1.0 |
| casual.glb | Casual Character (animated) | Quaternius | https://poly.pizza/m/kZ3DmIoGip | CC0 1.0 |
| business.glb | Business Man (animated) | Quaternius | https://poly.pizza/m/JFrLIKqvCH | CC0 1.0 |
| woman-b.glb | Animated Woman | Quaternius | https://poly.pizza/m/qJ2gsTUBHL | CC0 1.0 |
| woman-c.glb | Animated Woman | Quaternius | https://poly.pizza/m/nIItLV9nxS | CC0 1.0 |
| cargo.glb | ship-cargo-a (Watercraft Kit 2.1) | Kenney | https://kenney.nl/assets/watercraft-kit | CC0 1.0 |
| tug.glb | boat-tug-a (Watercraft Kit 2.1) | Kenney | https://kenney.nl/assets/watercraft-kit | CC0 1.0 |
| yacht-a.glb | boat-sail-a (Watercraft Kit 2.1) | Kenney | https://kenney.nl/assets/watercraft-kit | CC0 1.0 |
| yacht-b.glb | boat-sail-b (Watercraft Kit 2.1) | Kenney | https://kenney.nl/assets/watercraft-kit | CC0 1.0 |
| motorboat-a.glb | boat-speed-a (Watercraft Kit 2.1) | Kenney | https://kenney.nl/assets/watercraft-kit | CC0 1.0 |
| motorboat-b.glb | boat-speed-d (Watercraft Kit 2.1) | Kenney | https://kenney.nl/assets/watercraft-kit | CC0 1.0 |
| motorboat-c.glb | boat-speed-j (Watercraft Kit 2.1) | Kenney | https://kenney.nl/assets/watercraft-kit | CC0 1.0 |
| narrowboat.glb | boat-house-b (Watercraft Kit 2.1) | Kenney | https://kenney.nl/assets/watercraft-kit | CC0 1.0 |
| postbox.glb | Royal Mail pillar box | made for this project (procedural geometry) | - | CC0 1.0 |

Kenney and Quaternius don't require attribution, but thank you to both: https://kenney.nl and https://quaternius.com.

Placement data (data/streetlife.json) is derived from OpenStreetMap (© OpenStreetMap contributors, ODbL).
