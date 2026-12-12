# Animify character format

This is the format Animify loads characters from, version 2. It is written for
anyone producing characters from another tool: a converter from layered art,
a Spine or Inochi2D project, or a script.

A character is a **package**: a manifest, `character.json`, plus one PNG per
layer. The manifest is the file the runtime reads from
`public/characters/<id>/character.json`, so a package needs no conversion to
install. Its types are defined in [`src/rig/schema.ts`](../src/rig/schema.ts)
(`CharacterManifest`); the JSON Schema
[`public/schemas/character.schema.json`](../public/schemas/character.schema.json)
is generated from them and gives every field's type.

## Package layout

A package is a folder, or a `.zip` or `.animify` file (a zip under another
name), holding:

- `character.json` at its root, or inside one top-level folder (as a zip of a
  folder has it);
- every file the manifest references, at the path the manifest gives,
  relative to `character.json`.

```text
mia.zip
└── mia/
    ├── character.json
    └── layers/
        ├── torso.png
        ├── head_base.png
        ├── eye_sclera_left.png
        └── iris_left.png
```

Other files are ignored. Install a package with:

```bash
npm run import -- path/to/mia.zip            # installs public/characters/mia/
npm run import -- path/to/mia --id mia_2     # a folder, under another id
npm run import -- path/to/mia.zip --force    # replace an installed mia
```

The id defaults to the package's file or folder name without its extension. It
may contain only `a-z`, `0-9`, `_` and `-`; pass `--id` otherwise. The importer
checks the package (see [Validation](#validation)), then copies `character.json`
and the files it references into `public/characters/<id>/`, keeping their paths.
It sets `$schema` in the installed manifest and changes nothing else. The
install is built in a temporary folder and moved into place, so a failed import
leaves no partial character. Open the character with `?character=<id>`.

## Coordinate system

All positions in the manifest are in **master pixels**: the pixels of one
full-body drawing of the character (the master canvas), `masterWidth` wide and
`masterHeight` tall. The origin is the top-left corner; x grows to the right, y
grows down.

- **bbox** `[x0, y0, x1, y1]` places a layer: its texture is stretched to fill
  that rectangle exactly, so the texture may have any resolution (2-4 times the
  box size gives sharp small face parts), but its aspect ratio should match the
  box's. A box may extend past the canvas.
- **Size on stage.** The canvas is `worldHeight` world units tall (default
  1.84). The stage camera frames a character about 1.7 units tall; Koharu's
  1152 px canvas, with a little space above her head, is 1.84.
- **Ground line.** The canvas is centred horizontally on the stage, and its
  bottom edge is the ground the character stands on. Crop the canvas just
  below the feet.
- **z** orders the layers: they are drawn from the lowest `z` to the highest,
  and layers with equal `z` in manifest order. `z` is also a small depth
  (0.14 world units per unit of `z`) that gives parallax when the camera
  moves, and the Layers view fans the layers out in this order. Koharu's
  values run from -0.22 (back hair) to 0.24 (hair bow).
- **pivot** `[u, v]` is a point inside the layer's box as fractions of its
  width and height, top-left origin: `[0.5, 0]` is the middle of the top edge.
  Rotations (hinges, the role's `rotation`) turn about it. Default: the role's
  `pivot`, else `[0.5, 0.5]`.
- **grid** `[columns, rows]` is how finely the layer's mesh is subdivided for
  deformation. Default: the role's `grid`, else `[16, 16]`.
- **headPivot** `[x, y]` is the point the head rolls about, in master pixels,
  usually the chin or the top of the neck.
- **headEllipse** is the rounded surface the head turns on: when the head yaws
  or pitches, each point of a head layer slides by its depth on this ellipsoid,
  so the middle of the face travels further than its outline. Default: the box
  of the `head_base` layer (the layer with id `head_base`, else the first with
  role `head_base`), with its radii enlarged by 8%. Without either, the head
  turns flat and the runtime logs a warning.

## Manifest fields

Types are in the JSON Schema; this section gives meaning and defaults. A
manifest may carry `"$schema": "../../schemas/character.schema.json"`, the path
from `public/characters/<id>/` to the schema, so editors that read JSON Schema
check and complete it. The importer sets it on install.

| Field | Required | Meaning |
| --- | --- | --- |
| `version` | yes | Always `2`. See [Versioning](#versioning). |
| `name` | yes | Display name. |
| `template` | yes | Rig template: `public/rig_templates/<template>.json`. Only `a-z`, `0-9`, `_` and `-`. |
| `masterWidth`, `masterHeight` | yes | Size of the master canvas, in pixels. |
| `worldHeight` | no | Height of the master canvas in world units. Default 1.84. |
| `headPivot` | yes | `[x, y]`: the point the head rolls about. |
| `headEllipse` | no | `{ "center": [x, y], "radius": [rx, ry] }`: the surface the head turns on. Default: from `head_base`, see above. |
| `layers` | yes | The layers, in any order (`z` decides the drawing order). |
| `rig` | no | Overrides of the template for this character. See [Rig overrides](#rig-overrides). |

Each layer:

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | Unique within the character. Other layers refer to it (`clipMask`). |
| `role` | yes | Key into the template's `roles`: what the layer is and how it moves. See [Roles](#roles). |
| `file` | yes | PNG texture, relative to `character.json`, separated by `/`. |
| `bbox` | yes | `[x0, y0, x1, y1]` with `x0 < x1` and `y0 < y1`. |
| `z` | yes | Drawing order and depth. |
| `pivot` | no | `[u, v]` in the box. Default: the role's, else `[0.5, 0.5]`. |
| `grid` | no | `[columns, rows]`. Default: the role's, else `[16, 16]`. |
| `clipMask` | no | Id of the layer whose alpha clips this one. See [Pairs and shared boxes](#pairs-and-shared-boxes). |
| `rig` | no | Overrides of this layer's role. See [Rig overrides](#rig-overrides). |

Textures are PNGs with straight (not premultiplied) alpha, in sRGB. Pixels
where alpha is 0 should carry the colour of the nearest opaque pixel rather
than black, or scaled edges show dark fringes; the importer's own pipeline
fills them this way.

Draw each part complete, including what other parts cover (the neck under the
chin, the forehead under the bangs): turning and swaying reveal it.

## Roles

The runtime never refers to a layer by its id. A layer's `role` selects an
entry of the template's `roles`, which says how layers of that role move:

- `attach`: `head` layers turn, roll and pitch with the head; `body` layers do
  not.
- `depthBias`: for head layers, how far in front of (+) or behind (-) the face
  surface the layer sits, in head radii, so front hair leads the face when it
  turns and back hair trails it.
- `followHead`: for body layers, a mask (like a deformer's) of how much each
  point rides with the head, 0 to 1. The template's neck uses it so the part
  tucked under the chin moves with the head and the shoulders stay put, which
  keeps the chin joined to the neck at any turn, nod or tilt.
- `turnRigid`: for head layers that hang off the head (side locks, ears, a
  bow, back hair), turn the whole layer by the head turn at its pivot instead
  of point by point on the head's surface, so the far end follows its root;
  the layer's springs give the lag.
- `pivot`, `grid`: defaults for layers of the role.
- `offset`, `rotation`, `opacity`: movement, rotation and opacity driven by
  signals (see [Rig templates](#rig-templates)).
- `eye`: the layer moves with the gaze inside its clip mask (iris, highlight).
- `deformers`: mesh deformations (sway, hinge, ripple).

Several layers may share a role; they move alike. A character may leave roles
out (no ears, no scarf): their motion is simply absent. A layer whose role the
template does not define is drawn static, in place; the importer and the
runtime warn about it, and the character still loads.

Sides are the **character's own**: `eye_sclera_left` is her left eye, which is
on the viewer's right when she faces the viewer.

### anime_humanoid roles

`public/rig_templates/anime_humanoid.json` defines these roles. Face parts that
come in pairs (eye white, iris, highlight, lashes) have one role for both
sides; the layer id carries the side (`iris_left`, `iris_right`). Parts that
move differently per side have a role per side (`arm_left`, `arm_right`).

| Role | The part | How it moves |
| --- | --- | --- |
| `back_hair` | Hair behind the head and shoulders | Head; sways with wind, walking and head turns. |
| `leg_left`, `leg_right` | A leg, hip to foot | Body; swings at the hip and bends at the knee while walking. |
| `arm_left`, `arm_right` | An arm, shoulder to hand | Body; swings at the shoulder and bends at the elbow; `arm_left` waves in the Wave expression. |
| `skirt` | Skirt | Body; flutters with wind and walking. |
| `torso` | Upper body | Body; breathes and leans. |
| `neck` | Neck | Body; moves with the torso. |
| `scarf_wrap` | Scarf around the neck | Body; follows the torso. |
| `scarf_tail` | Hanging end of a scarf | Body; swings on a spring and flutters. |
| `ear_left`, `ear_right` | Ear on top of the head (animal ears) | Head; bends on springs, twitches, perks up or droops with the expression. |
| `head_base` | Face and head, without hair in front | Head; the surface everything on the face turns on. |
| `blush` | Cheek blush | Head; opacity follows the `blush` param (55% at rest). |
| `eye_sclera` | Eye white | Head; closes when blinking; the clip mask of the iris and highlight. |
| `iris` | Iris and pupil, drawn whole | Head; follows the gaze inside the eye white. |
| `catchlight` | Highlight on the iris | Head; follows the gaze a little less than the iris, shimmers and grows in some expressions. |
| `eyelash_open` | Upper lash line of the open eye | Head; closes with the eye white when blinking. |
| `eyelash_happy` | Closed, upward-curved eye (`^ ^`) | Head; shown in happy-eye expressions and at the bottom of a blink. |
| `eyebrow_left`, `eyebrow_right` | An eyebrow | Head; raises and tilts with the expression. |
| `mouth_neutral` | Closed mouth | Head; shown at rest. |
| `mouth_open` | Open mouth | Head; shown in open-mouth expressions and while talking. |
| `mouth_cat` | Closed cat mouth (`:3`) | Head; shown in the Cozy, Curious and Shy expressions. |
| `side_lock_left`, `side_lock_right` | Lock of hair hanging beside the face | Head; sways on springs. |
| `front_bangs` | Fringe over the forehead | Head; in front of the face, sways. |
| `hair_bow` | Ornament on the head | Head; bobs on a spring. |

`npm run import -- --list-roles` prints the roles of a template.

### Pairs and shared boxes

Pivots and deformer masks are fractions of a layer's box, so parts that must
move as one need the **same bbox**:

- **Eyes.** The iris and highlight of an eye are drawn through the eye white:
  give `iris_left` and `catchlight_left` `"clipMask": "eye_sclera_left"`, and
  the same `bbox` as `eye_sclera_left`. The mask is sampled at the clipped
  layer's own texture coordinates, so a different box misaligns it. Make the
  box larger than the eye white (the importer uses a square 1.3 times its
  longer side) so the iris has room to move with the gaze. A layer of a role
  with `eye` behaviour moves with the gaze only when it has a `clipMask`.
- **Lashes.** `eyelash_open_left` shares the box of `eye_sclera_left`, so the
  lid closes exactly over the eye white when blinking.
- **Extras.** A part that should move with another, such as a bracelet on the
  left arm, gets the same role (`arm_left`) and the same box as that part.

### Mouths and expressions

The template's expressions (Neutral, Sparkle, Cozy, Curious, Shy, Wave) set
params that fade layers in and out. Every layer an expression relies on should
exist:

- `mouth_neutral`, `mouth_open` and `mouth_cat` are shown by the `mouthNeutral`,
  `mouthOpen` and `mouthCat` params; an expression sets which mouth shows.
- Talking and a tracked face drive the mouth through the template's `mouth`
  section: `openParam` is `mouthOpen`, `closedParams` are `mouthNeutral` and
  `mouthCat`, and `smileParam` is `mouthCat`. While the character talks (the
  Talk button or **T**, or `?talk=1`; the button shows only when the template
  has a `mouth` section), `mouth_open` fades in and out
  once per syllable over the expression's mouth, with the `talk.open` signal,
  and stretches down as it opens. The closed mouths share the rest, in the
  expression's proportions; when the expression's mouth is open,
  `mouth_neutral` takes it. So a closed mouth shows between syllables whatever
  the expression. A tracked face opens the mouth the same way, and its smile
  shows `mouth_cat` as that share of the closed mouth (or the expression's own
  cat smile, when larger). Give a talking character `mouth_open` and `mouth_neutral`,
  and `mouth_cat` for the expressions that use it. Mouth layers need neither a
  shared box nor a clip mask.
- `eyelash_happy_left` and `_right` replace the open eyes (eye white, iris,
  highlight) in the Cozy expression.
- A role whose opacity at rest is below 1 shows the layer partly transparent at
  rest: `blush` at 55%. To have the blush look as drawn at rest, store its
  alpha divided by 0.55 (the importer does this for PSD and PNG input).

## Rig overrides

A character can change its template without editing it:

- `rig` on the manifest has the sections `params`, `expressions`,
  `oscillators`, `springs` and `roles`. Each section is merged over the
  template's by key; an entry given here replaces the template's entry
  **whole**. A role under `rig.roles` replaces the template's role of that
  name, it is not merged with it, and it may define a new role.
- `rig` on a layer overrides that layer's role, field by field: each field
  given (`deformers`, `opacity`, `pivot`, ...) replaces the role's field whole.
  Giving `deformers` replaces the role's entire deformer list.

```json
"rig": {
  "params": { "blush": 0.3 },
  "roles": { "tail": { "attach": "body", "pivot": [0.1, 0.5], "deformers": [
    { "type": "wave", "axis": "y", "speed": 3, "ku": 4, "amp": 0.01, "mask": "u" }
  ] } }
}
```

## Rig templates

A rig template (`public/rig_templates/<name>.json`, type `RigTemplate`, schema
[`public/schemas/rig-template.schema.json`](../public/schemas/rig-template.schema.json))
defines:

- `params` and `expressions`: named values such as `eyeOpen` or `blush` with
  their resting values, and the expressions that set them. The expression
  buttons are built from `expressions`.
- `oscillators`, `springs`, `twitches`: the moving signals.
- `head`, `eyes`, `root`: how pointer and walk input become head pose and gaze.
  The head turns each point on a rounded head (the middle of the face travels
  furthest and the side turning away bunches up) and eases into the ends of
  its range rather than stopping dead.
- `body` (optional): the upper body following the head, like Live2D's
  BodyAngle params. `roll` leans it about the hips (radians), `yaw` turns it
  (the shoulders shift by `turn` world units at 1). The bend fades in from the
  bottom of the `torso` layer to its top, by height alone, so every layer it
  crosses bends the same way and nothing tears; the head rides the top of it.
  The template drives both from springs on the head's pose, so the body
  follows a beat after the head at about a third of its range.
- `mouth` (optional): the mouth that talking and a tracked face drive; without
  it neither moves the mouth params. `openParam` and `closedParams` name the
  mouth params; `talk` gives the timing as [min, max] ranges: seconds
  per `syllable` (one open-close flap), the `gap` between syllables, syllables
  per `phrase`, the `pause` between phrases, and how far each syllable `open`s
  the mouth (0..1). Talking and the face set the open param, and the closed
  params share the rest (the first one when the expression's mouth is open),
  so the mouth shuts between syllables whatever the expression. Talking goes
  over the expression, and a tracked face over both (fully once the face is in
  view; it fades in and out). `smileParam` (optional, one of `closedParams`
  and not the only one) is the smiling closed mouth: the face's smile, or the
  expression's own value of it when larger, is the share of the closed mouth
  it takes, and the other closed params share the remainder in the
  expression's proportions. Without it a smile leaves the closed mouth in the
  expression's proportions.
- `roles`: what each role does (see [Roles](#roles)). Deformers are `field`
  (displace by a mask), `wave` (travelling ripple) and `hinge` (rotate about
  the pivot, with an optional second joint for elbows and knees).

Every number that drives motion is a weighted sum of named signals, for example
`{ "wind.force": 0.1, "walk.vel": -0.14, "const": 0.5 }`. The signals are
`pointer.x/y`, `wind.force/gust/turbulence`,
`walk.vel/bob/sway/stride/activity`, `head.yaw/pitch/roll/yawVel/pitchVel/rollVel`,
`body.roll`,
`eye.open/blink/openLid/happyLid`, `talk.open` (how open the talking mouth is,
0 when not talking), `talk.active` (eases from 0 to 1 as talking starts),
`osc.<name>`, `spring.<name>`, `twitch.<name>`, and every param. Prefix a
signal with `abs:`, `pos:` or `neg:` for its absolute value, positive part or
negative part. An unknown signal counts as 0.

## Validation

The importer rejects a package, listing every problem at once, when:

- there is no `character.json` at its root or inside a single top-level folder,
  or it is not valid JSON or not a JSON object;
- the manifest does not validate against
  [`public/schemas/character.schema.json`](../public/schemas/character.schema.json):
  a wrong `version`, a missing or mistyped field, an empty `layers`, a size not
  above 0, or a key the schema does not define (all such problems are listed
  together);
- two layers share an `id`;
- a `file` is absolute, contains `..`, uses `\`, is missing from the package,
  or is not a readable PNG;
- a `bbox` does not have `x0 < x1` and `y0 < y1`;
- a `clipMask` is not the id of a layer;
- the template does not exist in `public/rig_templates`;
- a zip entry is absolute or contains `..` (a "zip slip" entry), even one the
  manifest does not reference.

It installs but warns when:

- a layer's role is in neither the template nor the manifest's `rig.roles`
  (the layer is drawn static);
- a texture's aspect ratio differs from its box's by more than 5% and by more
  than one pixel of the box (the texture is stretched to the box).

Shape problems are reported first; content problems (files, ids, references)
are reported once the shape is right. Validate converter output against the
schema in the converter's own tests to catch shape problems early.

## Versioning

`version` is 2. It changes only for a breaking change: a field removed or
renamed, a field's meaning changed, or a new required field. New optional
fields and new roles do not change it. The runtime and the importer refuse a
version other than the one they read.

## Writing a converter

### From a Live2D Cubism model

A Cubism model's runtime files (`.moc3`, `.model3.json`) store art meshes and
parameter curves in a format Animify does not read. Its **source PSD**, the
layered drawing the model was built from, imports directly:

1. Flatten each part to one pixel layer: merge groups, apply masks, clipping
   and effects, and save as an 8-bit RGB `.psd` (not `.psb`).
2. Name each layer after a role (`npm run import -- --list-roles`), with a
   side suffix for paired face parts (`iris_left`). A finer split works with
   a role plus a suffix: `front_bangs_2` moves as `front_bangs` and shares its
   box. Hidden layers with a role (alternate mouths) are kept.
3. `npm run import -- model.psd --id mia`.

The PSD importer computes the boxes, `z`, clip masks, shared boxes and head
pivot; Cubism's own deformers and parameters are not carried over, the motion
comes from the template.

### From any other tool

Emit a package:

1. Choose the master canvas: the character's full-body drawing, cropped just
   below the feet. Set `masterWidth`, `masterHeight`, and `worldHeight` for her
   size on stage.
2. For every part, crop its pixels to their extent plus a few pixels of
   padding; that rectangle, in master pixels, is the `bbox`. Save the crop (at
   any scale) as the layer's PNG.
3. Give each layer a unique `id`, a `role` from the template, and a `z` that
   puts it in front of the parts it covers.
4. Pair the eye parts: same `bbox` as the eye white, and `clipMask` on the iris
   and highlight (see [Pairs and shared boxes](#pairs-and-shared-boxes)).
5. Set `headPivot` near the chin. The PSD importer uses the middle of the
   `head_base` box, 77% of the way down.
6. Write `character.json`, zip the folder, and install it with
   `npm run import -- mia.zip`.

### Minimal example

A torso, a head and one eye, with the iris clipped by the eye white:

```json
{
 "$schema": "../../schemas/character.schema.json",
 "version": 2,
 "name": "Mia",
 "template": "anime_humanoid",
 "masterWidth": 400,
 "masterHeight": 600,
 "worldHeight": 1.72,
 "headPivot": [200, 217],
 "layers": [
  { "id": "torso", "role": "torso", "file": "layers/torso.png", "bbox": [120, 230, 280, 592], "z": 0 },
  { "id": "head_base", "role": "head_base", "file": "layers/head_base.png", "bbox": [110, 40, 290, 270], "z": 0.1 },
  { "id": "eye_sclera_left", "role": "eye_sclera", "file": "layers/eye_sclera_left.png",
    "bbox": [210, 130, 260, 180], "z": 0.12 },
  { "id": "iris_left", "role": "iris", "file": "layers/iris_left.png",
    "bbox": [210, 130, 260, 180], "z": 0.13, "clipMask": "eye_sclera_left" }
 ]
}
```

With `layers/torso.png` (for example 320 x 724 pixels, twice its 160 x 362
box), `layers/head_base.png` (360 x 460), `layers/eye_sclera_left.png` and
`layers/iris_left.png` (100 x 100 each) beside it, this is a complete package.
The head turns and rolls about the chin, the eye blinks, and the iris follows
the pointer; the torso breathes.
