# Tree models: credits and licence

The tree meshes are generated for this project by `tools/build-tree-models.mjs`. Each tree is a procedural
branch skeleton grown inside a crown envelope for its species, with bark tubes and leafy-twig cards.
The textures are made by `tools/build-tree-textures.py` from photographic sets on **ambientCG**.

- Source: https://ambientcg.com
- Licence: **CC0 1.0 Universal (Public Domain Dedication)**, https://creativecommons.org/publicdomain/zero/1.0/
  (ambientCG: "all assets are provided under the Creative Commons CC0 1.0 Universal License")

| file | source |
|---|---|
| leaves_plane.png | LeafSet029 |
| leaves_lime.png | LeafSet024 |
| leaves_sycamore.png | LeafSet022 |
| leaves_oak.png | LeafSet016 |
| leaves_birch.png | LeafSet004 |
| leaves_cherry.png | LeafSet005 |
| leaves_pine.png | LeafSet019 |
| bark_plane.jpg | Bark009 |
| bark_lime.jpg | Bark004 (lime and sycamore) |
| bark_oak.jpg | Bark001 |
| bark_cherry.jpg | Bark014 |
| bark_birch.jpg | Bark007 |
| bark_pine.jpg | Bark012 (spruce and Scots pine) |

How the leaf atlases are made: single leaves are cut out of the ambientCG leaf sheets, and only the green ones are
kept. They are painted along drawn twigs into four 512 px clusters per species, with back leaves darker, then graded
to a common summer green. Barks are downscaled to 512 px.

| model | species |
|---|---|
| broadleaf_1 / _2 / _3 | London plane / common lime / sycamore |
| street_1 / _2 | cherry / silver birch |
| conifer_1 / _2 | Norway spruce / Scots pine |
| oak_1 / _2 | English oak / old English oak |

Each model has three levels of detail sharing one `.bin`:

- `name.gltf`: full detail
- `name_lod1.gltf`: about a third of the triangles
- `name_lod2.gltf`: about a tenth

`extras` holds `{ height, crownRadius, crownBase, triangles, species }`.

`COLOR_0` carries baked crown occlusion and per-card variation. `_SWAY` (0 at the trunk base, 1 at the crown top)
drives the wind; leaf-card vertices add 2 to it so the shader can tell them from bark.

To rebuild:

```
python tools/build-tree-textures.py <folder with the unpacked ambientCG sets>
node tools/build-tree-models.mjs
```

`tools/tree-preview.html` (served at http://localhost:8000/tools/tree-preview.html) shows the models on plain grass
with the viewer's tree shader.
