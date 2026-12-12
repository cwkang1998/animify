# Animify

Turns flat character art into a live, interactive 2.5D puppet in the browser.
Each character is a stack of cut-out layers drawn as deformable meshes in
Three.js; a rig template says how every layer moves (head turn, gaze, blink,
breathing, hair and cloth springs, wind, expressions).

## Run

```bash
npm install
npm run dev        # http://127.0.0.1:5173
```

Move the pointer and she follows it. Keys: **A/D** or **←/→** walk, **1/2/3**
switch between the Stage, Closeup and Layers views, **W** shows the meshes,
**G** sends a gust of wind. On touch screens, walk buttons sit beside the
expressions.

Pick a character and scene with `?character=<id>&scene=<id>` (defaults:
`koharu`, `sakura_street`). Other query parameters, used for screenshots:
`preset=stage|closeup|exploded`, `expr=<expression>`, `gaze=x,y` (locks the
gaze, -1..1), `walk=x` (starting position), `autowalk=1|-1`, `wireframe=1`,
`hideui=1`.

## Layout

| Path | What it holds |
| --- | --- |
| `public/characters/<id>/` | `character.json` plus `layers/*.png` |
| `public/scenes/<id>/` | `scene.json` plus `planes/*.png` |
| `public/rig_templates/` | Rig templates: how each layer role moves |
| `src/rig/` | The rig engine (schema, signals, deformers, character rig) |
| `src/stage.ts` | Scene, camera, input, background and particles |
| `raw_plates/` | Source art the pipeline cuts up |
| `scripts/` | Asset pipeline and screenshot capture (Python) |

## How a character is described

`character.json` lists layers. Each layer has an image, a bounding box in the
master drawing, a depth `z`, a pivot, a mesh grid and a **role** such as
`back_hair`, `iris` or `arm_left`. The runtime never refers to a layer by name:
the rig template maps each role to its behaviour. A character can leave roles
out (no ears, no scarf); a role the template does not know is drawn static.

A rig template (`public/rig_templates/anime_humanoid.json`) defines:

- `params` and `expressions`: named values such as `eyeOpen` or `blush`, and
  the expressions that set them. The expression buttons are built from this.
- `oscillators`, `springs`, `twitches`: the moving signals.
- `head`, `eyes`, `root`: how pointer and walk input become head pose and gaze.
- `roles`: per role, where the layer attaches (`head` or `body`), its offsets,
  opacity, and a list of deformers: `field` (displace by a mask), `wave`
  (travelling ripple) and `hinge` (rotate about the pivot, with an optional
  second joint for elbows and knees).

Head layers turn on a rounded surface: each mesh point slides with yaw and pitch
by its depth on an ellipsoid fitted to the `head_base` layer (or the manifest's
`headEllipse`), so the middle of the face travels further than its outline and
everything on the face moves together. A role's `depthBias` lifts the layer in
front of that surface (front hair) or sinks it behind (back hair, ears).

Every number that drives motion is a weighted sum of named signals, for example
`{ "wind.force": 0.1, "walk.vel": -0.14 }`. The available signals are:
`pointer.x/y`, `wind.force/gust/turbulence`, `walk.vel/bob/sway/stride/activity`,
`head.yaw/pitch/roll/yawVel/rollVel`, `eye.open/blink/openLid/happyLid`,
`osc.<name>`, `spring.<name>`, `twitch.<name>`, and every expression param.
Prefix a signal with `abs:`, `pos:` or `neg:` to rectify it. The full schema is
in `src/rig/schema.ts`.

A character can override the template under `rig` in its manifest (new
expressions, retuned springs, different role behaviour), and a single layer can
override its role under `rig` on the layer. Overrides replace whole entries: a
role given under `rig.roles` replaces the template's role, it is not merged.

## Asset pipeline

```bash
pip install -r requirements.txt
npm run assets     # rebuilds Koharu's layers and the Sakura Street planes
npm run qa         # builds, then captures screenshots into qa_output/
```

`scripts/extract_and_register_character.py` builds the character in three steps:

1. **Plates.** Each part is keyed from its own plate image and aligned to the
   master drawing. A plate includes what other parts hide.
2. **Projection** (`scripts/layer_projection.py`). Every pixel of the master is
   given to the layer that shows there. A layer keeps the master's pixels where
   it is visible and its colour-matched plate where it is hidden, so at rest the
   stack reproduces the drawing (the eyes are rebuilt, so they match closely
   rather than exactly), and turning or swaying reveals painted
   parts, never holes. Edges between layers are un-mixed so neither side carries
   the other's outline, and hair strands drawn across the face go to the hair.
3. **Face parts.** The eyes are split into eye white, a complete iris, highlights
   and lash line; the mouth and blush are lifted off the skin, and the skin under
   them is filled in, so blinking and expressions never show the drawn originals.

Shared image helpers live in `scripts/imaging.py`. The scripts are still specific
to Koharu and Sakura Street: plate regions, split lines, face-part boxes and
background polygons are hand-set in them.
`npm run qa` needs Google Chrome (set `CHROME_BIN` to use another binary).
