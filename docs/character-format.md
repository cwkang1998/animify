# Animify character format

This is the format Animify loads characters from, version 3. It is written for
anyone producing characters from another tool: a converter from layered art,
a Spine or Inochi2D project, or a script.

A character is a **package**: a manifest, `character.json`, plus one PNG per
layer. The manifest lists the layers and a **skeleton** of bones drawn on the
same canvas; a **rig template** (shared by many characters) says which bones
each kind of layer binds to and how the bones move. The manifest is the file the
runtime reads from `public/characters/<id>/character.json`, so a package needs
no conversion to install. Its types are defined in
[`src/rig/schema.ts`](../src/rig/schema.ts) (`CharacterManifest`,
`RigTemplate`); the JSON Schemas
[`public/schemas/character.schema.json`](../public/schemas/character.schema.json)
and [`rig-template.schema.json`](../public/schemas/rig-template.schema.json)
are generated from them (`npm run schema`) and give every field's type.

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
grows down. Layer boxes and bone joints share these coordinates, so a joint is
read straight off the art.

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
- **grid** `[columns, rows]` is how finely the layer's mesh is subdivided for
  deformation (at least 16 each way). Vertex `i` sits at row
  `floor(i / (columns + 1))`, column `i % (columns + 1)`, row 0 at the top;
  explicit skin weights name vertices this way. Default: the role's `grid`,
  else `[16, 16]`.
- **headEllipse** is the rounded surface the head turns on: when the head yaws
  or pitches, each point bound to the `head` bone slides by its depth on this
  ellipsoid, so the middle of the face travels further than its outline.
  Default: the box of the `head_base` layer (the layer with id `head_base`,
  else the first with role `head_base`), with its radii enlarged by 8%. Without
  either, the head turns flat and the runtime logs a warning.
- **Angles** in the rig are radians, counter-clockwise on screen. Rig offsets
  (`bones.<name>.x`, deformers) are in world units with y up.

## Manifest fields

Types are in the JSON Schema; this section gives meaning and defaults. A
manifest may carry `"$schema": "../../schemas/character.schema.json"`, the path
from `public/characters/<id>/` to the schema, so editors that read JSON Schema
check and complete it. The importer sets it on install.

| Field | Required | Meaning |
| --- | --- | --- |
| `version` | yes | Always `3`. See [Versioning](#versioning). |
| `name` | yes | Display name. |
| `template` | yes | Rig template: `public/rig_templates/<template>.json`. Only `a-z`, `0-9`, `_` and `-`. |
| `masterWidth`, `masterHeight` | yes | Size of the master canvas, in pixels. |
| `worldHeight` | no | Height of the master canvas in world units. Default 1.84. |
| `headEllipse` | no | `{ "center": [x, y], "radius": [rx, ry] }`: the surface the head turns on. Default: from `head_base`, see above. |
| `skeleton` | yes | The bones, parents before children, exactly one root. See [Skeleton](#skeleton). |
| `layers` | yes | The layers, in any order (`z` decides the drawing order). |
| `rig` | no | Overrides of the template for this character. See [Rig overrides](#rig-overrides). |

Each layer:

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | Unique within the character. Other layers refer to it (`clipMask`). |
| `role` | yes | Key into the template's `roles`: what the layer is, which bones it binds to, how it is reshaped. See [Roles](#roles). |
| `file` | yes | PNG texture, relative to `character.json`, separated by `/`. |
| `bbox` | yes | `[x0, y0, x1, y1]` with `x0 < x1` and `y0 < y1`. |
| `z` | yes | Drawing order and depth. |
| `grid` | no | `[columns, rows]`. Default: the role's, else `[16, 16]`. |
| `clipMask` | no | Id of the layer whose alpha clips this one. See [Pairs and shared boxes](#pairs-and-shared-boxes). |
| `skin` | no | `{ "bones"?: [...], "weights"?: { "<bone>": { "v": [...], "w": [...] } } }`: bones replacing the role's `skin`, and explicit weights. See [Skinning](#skinning). |
| `rig` | no | Overrides of this layer's role. See [Rig overrides](#rig-overrides). |

Textures are PNGs with straight (not premultiplied) alpha, in sRGB. Pixels
where alpha is 0 should carry the colour of the nearest opaque pixel rather
than black, or scaled edges show dark fringes; the importer's own pipeline
fills them this way.

Draw each part complete, including what other parts cover (the neck under the
chin, the forehead under the bangs, the top of a side lock under the fringe):
turning and swaying reveal it.

## Skeleton

The skeleton is a list of bones drawn on the master canvas. Its **rest pose is
the drawing**: with every input at rest, every layer is drawn exactly where its
box puts it.

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Unique. Role `skin` lists, template `bones` and explicit weights refer to it. The bone named `head` carries the head turn. |
| `parent` | all but the root | A bone listed earlier. |
| `at` | yes | The joint `[x, y]`: where the bone turns about. |
| `tip` | no | The bone's end `[x, y]`: its direction and length. Without it the bone is a point (weighted by distance to its joint; it cannot have physics). |
| `depth` | no | For bones whose parent is `head`: how far in front of (+) or behind (-) the face surface the joint sits, in head radii, like a role's `depthBias`. Give it the `depthBias` of the layers it carries. Default 0. |
| `physics` | no | Name of a template [physics preset](#physics): the bone swings. Needs a `tip`. |

Each bone's rest frame sits at its joint with axes along the canvas; the runtime
derives the rest transforms and their inverses from the joints (a vertex moves
by `S = W · B⁻¹`, the bone's world transform times its inverse rest transform),
so no matrices are stored.

**Sides** in bone names are the character's own, as in layer ids: `.L` is her
left (on the viewer's right when she faces the viewer).

**Bones hanging off the head.** A bone whose parent is `head` (hair, ears, a
bow) moves its joint by the head turn at the joint's rest point and `depth`,
and carries its layers along whole: the far end of a side lock follows its
root instead of staying pinned while the root slides.

### anime_humanoid bones

The `anime_humanoid` template binds its roles to these bones. A character may
leave bones out: a role's missing bones are dropped, and a layer left with none
binds to the root (with a warning).

| Bones | Parent | What they carry and how they move |
| --- | --- | --- |
| `root` | | Everything. Bobs with the walk; sinks with the Shy hunch. |
| `hips` | `root` | Legs, skirt top. Shifts a little with the body's tilt, and over the standing leg while walking. |
| `spine`, `chest` | `hips`, `spine` | Torso. Lean with the head's roll after a beat (20% at the waist, 80% at the chest); the chest turns with the head's yaw and rises with the breath. |
| `neck` | `chest` | Lower neck, scarf wrap, scarf tail. |
| `head` | `neck` | Face, eyes, mouth, brows, bangs, the top of the neck and of the back hair. Turns on the head ellipse; its `rotate` is the head's roll. |
| `thigh.L/R`, `shin.L/R` | `hips`, thigh | Legs: while walking each foot lifts in turn (the shin shortens, as a knee bending toward the viewer) about two steps a second, and the legs lean with the hips' sway; they never cross. |
| `upperArm.L/R`, `foreArm.L/R` | `chest`, upper arm | Arms: swing at the shoulder, bend at the elbow; `upperArm.L` waves in the Wave expression. |
| `hair.back.0..2` | `head`, then each other | Back hair below the jaw (physics `hair`). |
| `lock.L/R.0..1` | `head`, then each other | Side locks below the fringe (physics `lock`). |
| `ear.L/R` | `head` | Ears (physics `ear`); twitch now and then. |
| `bow` | `head` | Hair ornament (physics `bow`). |
| `scarf.0..1` | `neck`, then each other | Hanging end of the scarf (physics `scarf`). |
| `skirt.L/R.0..1` | `hips`, then each other | Skirt, left and right halves (physics `skirt`); swish with the stride. |

### Building a skeleton

`node scripts/autorig.ts public/characters/<id>/character.json` drafts a
skeleton for a character whose layers use the `anime_humanoid` roles, from the
layers' boxes and the alpha of their PNGs: the body column from the leg, torso,
neck and head shapes (the head joint just under the chin), two-bone limbs
along each limb's middle line, and the physics chains along the hanging parts
(a side lock's root where it comes out from under the fringe). It prints the
bones; `--write` stores them and makes the manifest version 3; `--preview
out.png` draws them over the layers at rest so you can check each joint against
the art. Edit `at`/`tip` by hand where the draft is off, or in the app's Rig mode.

### Rig mode

The app's **Rig** tab is for checking and fixing a character's rig on the
character itself, live:

- **Bones.** The skeleton is drawn over her as it moves, physics included: each
  bone a wedge from its joint to its tip, blue for posed bones, pink for physics
  bones, gold for the selected one. `B` hides and shows it.
- **Select** a bone by clicking it on her or in the bone tree; `Esc` deselects.
- **Weights.** With a bone selected, the Weights overlay tints every part of the
  layers it moves by its skin weight, blue (little) to red (all).
- **Pose.** A slider per signal (`head.yaw`, `head.pitch`, `head.roll`,
  `eye.openL/R`, `gaze.x/y` (the eyes alone), `pointer.x/y` (where she looks,
  head and eyes), `mouth.open/wide/smile/shiftX`, and every expression param)
  holds that signal where you put it; everything else
  (tracking, idle motion, physics) keeps running, so turning her head shows the
  hair swing through. Click a held value to let it go; **Release all**, or
  leaving the tab, lets every one go.
- **Edit.** Drag a joint (or the free end of a bone nothing hangs from) to move
  its `at` (or `tip`); a parent bone whose tip sat on the joint keeps ending
  there. She is rebuilt from the edited manifest as you drag. **Undo**
  (`Ctrl+Z` / `⌘Z`) steps back through the edits; **Auto-rig** redraws the whole
  skeleton as `scripts/autorig.ts` does.
- **Save** writes `public/characters/<id>/character.json` when the desktop app
  runs from source, formatted like the autorig writes it (one bone per line); a
  browser downloads the file instead. Only a version 3 manifest with a skeleton
  is written. The open app keeps the edited character; `npm run app`, which
  builds first, starts with the saved one.

## Skinning

Each layer binds to bones by linear blend skinning: every vertex follows up to
four bones by weights that sum to 1.

- **Which bones.** The role's `skin` (or the layer's own `skin.bones`). One bone
  makes the layer rigid on it.
- **Automatic weights.** For each vertex the distance to every candidate bone's
  rest segment is measured as the distance beyond its ends plus a quarter of the
  distance from its line, so along a chain the bones hand over in bands across
  the part. The nearest bone gets 1; another bone gets
  `1 - smoothstep(0, band, its distance - the nearest's)`, where `band` is 30%
  of the shorter of the two bones (at least 4 px); the heaviest four are kept
  and normalised. A point bone is measured from its joint.
- **Explicit weights.** `"skin": { "weights": { "head": { "v": [0, 1, 17], "w": [1, 1, 0.5] } } }`
  gives vertices 0, 1 and 17 (numbered as in [grid](#coordinate-system)) a
  `head` weight. A vertex listed in any bone's explicit weights takes only its
  explicit weights, its automatic ones dropped; then the four heaviest are kept
  and normalised, so `w: 1` on one bone alone pins the vertex to that bone. A
  bone named only here joins the layer's bones for those vertices. Meshes are
  never coarser than 16 × 16, so a layer with explicit weights needs a grid of
  at least that (a coarser one would be raised, renumbering the vertices, and is
  refused).
- **The head turn.** For the `head` bone, a vertex first slides on the head
  ellipse by its depth there plus the role's `depthBias` (in head radii: front
  hair +0.2, back hair -0.25), then follows the head bone. A layer bound to
  `neck` and `head` keeps its top on the chin, wherever the head turns.
- **Deformers** (`field`, `wave`) reshape a layer in its rest space first, so a
  blink or a mouth shape moves with the bones.

## Physics

A bone with `physics` swings from its joint: the template's preset of that name
sets how. Physics steps at a fixed 1/120 s: each frame runs the whole steps
that fit in its time plus what the last frame left over (at most 8), and draws
a blend of the last two steps by the time left over, so it moves the same at
30, 60, 100, 144 or 240 fps, even with uneven frame times, and stays smooth
above 120 fps. A bone whose state stops being finite (a non-finite input) is
put back at rest, with one warning in the console. A preset needs all five
fields below; since a character's `rig.physics` entry replaces the template's
whole, give all five there too. A missing one is refused at load, naming the
preset and the field.

| Field | Meaning |
| --- | --- |
| `stiffness` | Pull (1/s²) of the tip toward its rest direction as the parent holds it. |
| `gravity` | Pull (1/s²) toward its rest direction on the canvas. With the parent turned by an angle the bone settles at `angle × stiffness / (stiffness + gravity)`: a tilted head's hair hangs closer to straight down. The drawn pose is always the resting pose. |
| `drag` | Fraction of the tip's speed relative to its joint lost per 1/60 s. |
| `wind` | Push toward screen right per unit of air speed (`wind.force` less `walk.vel`), in bone lengths per s²: hair streams in the wind and trails a walk. |
| `maxAngle` | Furthest the bone turns from where its parent holds it, radians. |

What moves a physics bone: its joint moving (head turn, roll, walk, body lean,
the walking bob), the wind, walking speed, and the bone's own `rotate` channel,
which turns where it is pulled to (an ear twitch). A bone below a physics bone
hangs from its swinging tip.

`anime_humanoid`'s presets, and why:

| Preset | stiffness | gravity | drag | wind | maxAngle | Why |
| --- | --- | --- | --- | --- | --- | --- |
| `hair` | 80 | 50 | 0.25 | 8 | 0.3 | A 3-bone chain: after a quick head turn the tip peaks about 0.25 s after the head stops, swings past by about half its travel once and settles, each bone after the one above; hangs about 60% of the head's tilt per bone. |
| `lock` | 140 | 50 | 0.28 | 25 | 0.35 | Shorter strands swing faster and stay close to the face; one overshoot, no ringing. |
| `ear` | 160 | 0 | 0.25 | 2 | 0.3 | Ears are stiff and stand with the head (no gravity); twitches and quick turns wobble them. |
| `bow` | 120 | 30 | 0.26 | 25 | 0.4 | A light ribbon on one bone: jiggles, lifts in a gust. |
| `scarf` | 70 | 40 | 0.26 | 20 | 0.45 | A heavy cloth end: swings slowly, streams in the wind. |
| `skirt` | 120 | 30 | 0.28 | 9 | 0.2 | Stiff pleats: small, well-damped swish that stops with the walk. |

The drags follow research §6's feel (Inochi2D's and the example rigs' damping
ratio 0.5). With drag 0.2 the hair tip swung past by three quarters of its
travel after a quick turn and came back past rest by a quarter; at these values
it swings past by about half and comes back by a few percent, and the locks,
scarf and skirt swing past once and settle.

## Roles

A layer's `role` selects an entry of the template's `roles`; the runtime reads
a layer's id only twice: an id ending in `_left` or `_right` gives the layer
its eye's own signals (below), and the default head ellipse is the box of the
layer with id `head_base` (else the first layer with that role). A layer's
`role` selects:

- `skin`: the bones its layers bind to (see [Skinning](#skinning)).
- `depthBias`: for layers bound to `head`, how far in front of (+) or behind
  (-) the face surface the layer sits, in head radii.
- `opacity`: a weighted sum of signals, clamped to 0..1.
- `eye`: the layer moves with the gaze inside its clip mask (iris, highlight).
- `grid`: default mesh subdivision for layers of the role.
- `deformers`: `field` (displace by a mask) and `wave` (travelling ripple),
  applied in the layer's rest space before skinning.
- `boxWith`: an importer hint for shared boxes; the runtime ignores it.

Several layers may share a role; they move alike. A character may leave roles
out (no ears, no scarf): their motion is simply absent. A layer whose role the
template does not define binds to the root; the importer and the runtime warn
about it, and the character still loads.

**Per-eye signals.** In layers whose id ends in `_left` or `_right`, the role's
`eye.open`, `eye.blink`, `eye.openLid`, `eye.happyLid` and `eye.blinkLid` read
that eye's own signal (`eye.openR` for `_left`, which is on the viewer's
right), so a tracked wink closes one eye.

Sides in layer ids and bone names are the **character's own**:
`eye_sclera_left` and `upperArm.L` are on her left, which is the viewer's right
when she faces the viewer. Sides in signal names are the **viewer's**:
`eye.openL` is the eye on the screen's left, her right eye.

### anime_humanoid roles

`public/rig_templates/anime_humanoid.json` defines these roles. Face parts that
come in pairs (eye white, iris, highlight, lashes) have one role for both
sides; the layer id carries the side (`iris_left`, `iris_right`). Parts that
move differently per side have a role per side (`arm_left`, `arm_right`).

| Role | The part | Bones | How it moves |
| --- | --- | --- | --- |
| `back_hair` | Hair behind the head and shoulders | `head`, `hair.back.*` | Rides the head at the top; below the jaw it swings on its chain, hangs when she tilts, streams in wind; ripples in gusts. |
| `leg_left`, `leg_right` | A leg, hip to foot | `thigh.*`, `shin.*` | Lifts its foot in turn while walking. |
| `arm_left`, `arm_right` | An arm, shoulder to hand | `upperArm.*`, `foreArm.*` | Swings at the shoulder and bends at the elbow; `arm_left` waves in the Wave expression. |
| `skirt` | Skirt | `hips`, `skirt.*` | Swishes with the stride and the wind; flares while walking. |
| `torso` | Upper body | `spine`, `chest` | Breathes, leans and turns after the head. |
| `neck` | Neck | `neck`, `head` | Its top stays on the chin; its base on the shoulders. |
| `scarf_wrap` | Scarf around the neck | `neck` | Follows the shoulders. |
| `scarf_tail` | Hanging end of a scarf | `neck`, `scarf.*` | Swings and flutters. |
| `ear_left`, `ear_right` | Ear on top of the head (animal ears) | `head`, `ear.*` | Wobbles with head moves, twitches, perks up or droops with the expression. |
| `head_base` | Face and head, without hair in front | `head` | The surface everything on the face turns on. |
| `blush` | Cheek blush | `head` | Opacity follows the `blush` param (55% at rest). |
| `eye_sclera` | Eye white | `head` | Closes when blinking, per eye; the clip mask of the iris and highlight. |
| `iris` | Iris and pupil, drawn whole | `head` | Follows the gaze inside the eye white. |
| `catchlight` | Highlight on the iris | `head` | Follows the gaze a little less than the iris, shimmers and grows in some expressions. |
| `eyelash_open` | Upper lash line of the open eye | `head` | Closes with the eye white. |
| `eyelash_happy` | Closed, upward-curved eye (`^ ^`) | `head` | Shown in happy-eye expressions, and at the bottom of a blink flattened (by `eye.blinkLid`) into a plain closed lid. |
| `eyebrow_left`, `eyebrow_right` | An eyebrow | `head` | Raises and tilts with the expression and the performer's brows. |
| `mouth_neutral` | Closed mouth | `head` | The closed line; widens, purses, lifts or drops its corners and shifts with the [mouth](#the-mouth). |
| `mouth_open` | Open mouth | `head` | Opens from a slit, widens or rounds, lifts its corners and shifts. |
| `mouth_cat` | Closed cat mouth (`:3`) | `head` | Shown in the Cozy, Curious and Shy expressions and by a tracked smile; widens and shifts. |
| `side_lock_left`, `side_lock_right` | Lock of hair hanging beside the face | `head`, `lock.*` | Rides the head under the fringe; below it swings. |
| `front_bangs` | Fringe over the forehead | `head` | In front of the face, leads it when turning; sways on a spring. |
| `hair_bow` | Ornament on the head | `head`, `bow` | Swings on its bone. |

`npm run import -- --list-roles` prints the roles of a template.

### Pairs and shared boxes

Deformer masks are fractions of a layer's box, so parts that must move as one
need the **same bbox**:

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

## The mouth

The template's `mouth` section makes the mouth follow the performer's: its
shape, not only how open it is. Every frame the rig computes four signals:

| Signal | Range | Meaning |
| --- | --- | --- |
| `mouth.open` | 0..1 | How open. |
| `mouth.wide` | -1..1 | Rounded and narrow (O, U) .. stretched wide (E, I). |
| `mouth.smile` | -1..1 | Corners down (frown) .. corners up (smile). |
| `mouth.shiftX` | -1..1 | The whole mouth shifted toward screen left .. right. |

They start from the expression's params (`openParam`, and `wideParam`,
`formParam` when the template names them), then talking goes over them by how
far it has eased in (`talk.open`, and `talk.wide` from the vowel of each
syllable: A, I, U, E, O), then a tracked face over both by its weight
(`face.mouthOpen`, `face.mouthWide`, `face.mouthForm`, `face.mouthShiftX`).
`mouth.openFade` rises from 0 to 1 over the first `fade` (default 0.12) of
opening, and the `closedParams` (`mouthNeutral`, `mouthCat`) are rescaled to
share `1 - mouth.openFade` in the expression's proportions (the first one takes
it when they are all near 0, so a closed mouth shows between syllables of an
open-mouth expression). `smileParam` (`mouthCat`) takes the tracked face's
smile as its share when that is larger than its own.

The `anime_humanoid` mouth layers read these signals through deformers:

- `mouth_open`: shown by `mouth.openFade`; below its top lip line (18% down its
  box) its height grows from a tenth at `mouth.open` 0 to the drawing at 1, so
  it opens from a thin slit and the change from the closed line happens while
  it is still thin.
- All three: `mouth.wide` widens them up to 20% or narrows them 25% about their
  centre; `mouth.shiftX` moves them 5 px; `mouth_neutral` and `mouth_open` lift
  their corners by `mouth.smile`, falling off as the square of the distance
  from the centre: on Koharu up to 6 px at the ends for a smile, and down 11 px
  (`mouth_neutral`) or 8 px (`mouth_open`) for a frown, so a frown turns the
  drawn smile line over instead of only flattening it.

Give a talking character `mouth_open` and `mouth_neutral`, and `mouth_cat` for
the expressions that use it. Mouth layers need neither a shared box nor a clip
mask. While the character talks (the Talk button or **T**, or `?talk=1`; the
button shows only when the template has a `mouth` section), the mouth cycles
through vowel shapes. Without a `mouth` section neither talking nor a face moves
the mouth.

## Rig overrides

A character can change its template without editing it:

- `rig` on the manifest has the sections `params`, `expressions`,
  `oscillators`, `springs`, `roles`, `bones` and `physics`. Each section is
  merged over the template's by key; an entry given here replaces the
  template's entry **whole** (a role, a bone's channels, a physics preset).
- `rig` on a layer overrides that layer's role, field by field: each field
  given (`deformers`, `opacity`, `skin`, ...) replaces the role's field whole.

```json
"rig": {
  "physics": { "hair": { "stiffness": 60, "gravity": 50, "drag": 0.2, "wind": 10, "maxAngle": 0.4 } },
  "bones": { "tail.0": { "rotate": { "walk.stride": 0.2 } } },
  "roles": { "tail": { "skin": ["hips", "tail.0", "tail.1"], "deformers": [
    { "type": "wave", "axis": "y", "speed": 3, "ku": 4, "amp": 0.01, "mask": "u" }
  ] } }
}
```

## Rig templates

A rig template (`public/rig_templates/<name>.json`, type `RigTemplate`)
defines:

- `params` and `expressions`: named values such as `eyeOpen` or `blush` with
  their resting values, and the expressions that set them. The expression
  buttons are built from `expressions`.
- `oscillators`, `springs`, `twitches`: the moving signals. Springs are 1D
  follow-through (the body leaning after the head, the fringe's sway).
- `head`: `yaw` and `pitch` (-1..1; a tracked face adds its own) turn the
  `head` bone's layers on the head ellipse; the head's roll is
  `bones.head.rotate`, eased into ±`rollLimit` radians. All three ease into the
  ends of their range rather than stopping dead. `follow` (rad/s) makes the
  head follow its own yaw, pitch and roll on a critically damped spring, half
  way through a sudden turn after `1.68 / follow` s; a tracked face's turn is
  taken at once. Without it the head turns at once.
- `eyes`: `openParam` and `happyParam`, the gaze and the blink (see
  [Natural motion](#natural-motion)).
- `bones`: by bone name, how each moves on top of its rest pose: `rotate`
  (radians about its joint), `x`, `y` (world units in its parent's frame),
  `scaleX`, `scaleY` (added to 1). Bones the character lacks are ignored.
- `physics`: the presets bones name (see [Physics](#physics)).
- `mouth` (optional): see [The mouth](#the-mouth). `talk` gives the talking
  timing as [min, max] ranges: seconds per `syllable` (one open-close flap),
  the `gap` between syllables, syllables per `phrase`, the `pause` between
  phrases, and how far each syllable `open`s the mouth (0..1).
- `roles`: see [Roles](#roles).

Every number that drives motion is a weighted sum of named signals, for example
`{ "wind.force": 0.1, "walk.vel": -0.14, "const": 0.5 }`. The signals are
`pointer.x/y`, `wind.force/gust/turbulence`,
`walk.vel/bob/sway/stride/activity`, `head.yaw/pitch/roll/yawVel/pitchVel/rollVel`,
`gaze.x/y` (where the eyes look, in gaze units), `idle.weight` (1 less
`face.weight`: how much of the rig's own idle motion shows),
`eye.open/blink/openLid/happyLid/blinkLid` (both eyes; `eye.openL`, `eye.openR`,
... per eye, as the viewer sees them), `talk.open`, `talk.wide`, `talk.active` (eases
from 0 to 1 as talking starts), `mouth.open/wide/smile/shiftX/openFade`, the
tracked face's `face.*` (`face.yaw`, `face.mouthWide`, `face.eyeOpenL`, ...),
`osc.<name>`, `spring.<name>`, `twitch.<name>`, and every param. Prefix a
signal with `abs:`, `pos:` or `neg:` for its absolute value, positive part or
negative part. An unknown signal counts as 0.

## Natural motion

The template's `eyes` section and its idle oscillators make her look alive
while nobody drives her, and the eyes, blinks and head follow the pointer the
way people's do. Each number of `anime_humanoid` comes from
[rigging-research.md §9](rigging-research.md#9-natural-motion):

| Field | anime_humanoid | Meaning and source |
| --- | --- | --- |
| `eyes.blink.interval` | 3.5 | Mean seconds from one blink's start to the next at rest; intervals are log-normal about it (17/min at rest, log-normal: Bentivoglio). |
| `eyes.blink.talkInterval` | 2.3 | The mean while talking (26/min in conversation: Bentivoglio). Optional, default `interval`. |
| `eyes.blink.spread` | 0.6 | The intervals' log-normal sigma: most between half and twice the median, now and then a long stare. |
| `eyes.blink.first` | 2.6 | Seconds before the first blink. |
| `eyes.blink.close`, `hold`, `open` | 0.07, 0.02, 0.15 | Seconds to close, stay shut, and open again with an ease-out: closing about twice as fast as opening (Ruhland; Trutoiu). `hold` is optional, default 0. |
| `eyes.blink.doubleChance` | 0.05 | Chance that a second blink follows at once (OpenSeeFace's driver: 5%). |
| `eyes.blink.turn` | 0.4 | A head turn this large (`head.yaw`/`head.pitch` units, aimed faster than about a third of a second) fires a blink as it starts: a gaze-evoked blink (Evinger: lid activity in 97% of gaze shifts over 33°). With the tracker's 32° per unit and the eyes' lead it is a gaze shift of about 30°. Optional. |
| `eyes.gaze.lead` | [0.12, 0.1] | Gaze per unit of head turn the head still has to make while it follows (`head.follow`): the eyes get there first and come back toward the middle as the head arrives (Ruhland: reactive shifts, eyes first). Optional, default [0, 0]. |
| `eyes.gaze.saccade.fixation` | [0.5, 2.5] | Seconds the eyes rest on a point at idle; short rests are likelier (fixations are about exponential: Ruhland). |
| `eyes.gaze.saccade.amplitude` | [0.1, 0.4] | Each idle jump, as a share of the gaze limit (about 3-12° on a 30° range; Ruhland: 2-10°). The eyes wander at most the max from where they look. |
| `head.follow` | 18.85 | 3 Hz, critically damped: the head is half way through a sudden pointer turn about 90 ms after the eyes (research §9's overlap chain). |
| `oscillators.breath` | speed 1.5708 | 0.25 Hz, a 4 s breath (12-20 breaths/min: StatPearls); lifts the chest and the shoulders. |
| `oscillators.idleRoll/idleRoll2/idleYaw/idleYaw2/idleNod` | speeds 1.15, 0.71, 0.43, 0.97, 0.59 | Incommensurate slow sines on the head, under 1° in all, gated by `idle.weight` so a tracked face has none. |
| `oscillators.talkNod/talkSway/talkTilt` | gated by `talk.active` | The head moves while she talks. |

How the eyes move: a saccade jumps in 25-60 ms (2-3 frames at 60 fps for an
idle jump; Ruhland, Bahill), never sooner than 0.15 s after the last; between
saccades the eyes follow a slowly moving target smoothly (up to about 1.5 gaze
limits a second) and catch a faster one with a saccade. A tracked face's eyes
replace all of this by its weight, and its own blinks replace the automatic
blink.

## Validation

The importer rejects a package, listing every problem at once, when:

- there is no `character.json` at its root or inside a single top-level folder,
  or it is not valid JSON or not a JSON object;
- the manifest does not validate against
  [`public/schemas/character.schema.json`](../public/schemas/character.schema.json):
  a wrong `version`, a missing or mistyped field, an empty `layers` or
  `skeleton`, a size not above 0, or a key the schema does not define (all such
  problems are listed together);
- two layers share an `id`;
- a `file` is absolute, contains `..`, uses `\`, is missing from the package,
  or is not a readable PNG;
- a `bbox` does not have `x0 < x1` and `y0 < y1`;
- a `clipMask` is not the id of a layer;
- the template does not exist in `public/rig_templates`;
- a zip entry is absolute or contains `..` (a "zip slip" entry), even one the
  manifest does not reference.

The runtime refuses a skeleton with no root or two roots, a parent listed after
its child (or a bone that is its own parent), two bones of one name, a physics
bone without a `tip`, a `physics` preset the template lacks or one missing a
field, a `headEllipse` radius that is not above 0, explicit weights for a vertex
the layer does not have, and explicit weights on a grid coarser than 16 × 16.

It installs but warns when:

- a layer's role is in neither the template nor the manifest's `rig.roles`
  (the layer binds to the root);
- a texture's aspect ratio differs from its box's by more than 5% and by more
  than one pixel of the box (the texture is stretched to the box).

## Versioning

`version` is 3. It changes only for a breaking change: a field removed or
renamed, a field's meaning changed, or a new required field. New optional
fields, roles and bones do not change it. The runtime and the importer refuse a
version other than the one they read.

From version 2: the required `skeleton` replaces the manifest's head pivot (the
head bone's joint is the pivot now) and the layers' pivots; roles bind to bones
with `skin` instead of being head or body layers, and their per-role offsets,
rotations and joint-bending deformers are now bone channels in the template's
`bones`.
`node scripts/autorig.ts <character.json> --write` migrates a version 2
character of the `anime_humanoid` roles.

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
3. `npm run import -- model.psd --id mia`, then
   `node scripts/autorig.ts public/characters/mia/character.json --write --preview mia_bones.png`
   and check the bones.

Cubism's own deformers and parameters are not carried over; the motion comes
from the template and the skeleton.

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
5. Write the skeleton: the bones the template's roles bind to, joints on the
   art (a Spine or DragonBones skeleton maps directly: convert each bone's
   world position at setup pose to master pixels), or run `scripts/autorig.ts`.
6. Write `character.json`, zip the folder, and install it with
   `npm run import -- mia.zip`.

### Worked example

A torso, a head with one eye, and a lock of hair that swings. The skeleton has
a root at her feet, a chest, a head pivoting under the chin and a two-bone lock
hanging off the head at the depth of the lock's layer:

```json
{
 "$schema": "../../schemas/character.schema.json",
 "version": 3,
 "name": "Mia",
 "template": "anime_humanoid",
 "masterWidth": 400,
 "masterHeight": 600,
 "worldHeight": 1.72,
 "skeleton": [
  { "name": "root", "at": [200, 595] },
  { "name": "chest", "parent": "root", "at": [200, 420], "tip": [200, 262] },
  { "name": "head", "parent": "chest", "at": [200, 262], "tip": [200, 45] },
  { "name": "lock.L.0", "parent": "head", "at": [262, 150], "tip": [266, 210], "depth": 0.14, "physics": "lock" },
  { "name": "lock.L.1", "parent": "lock.L.0", "at": [266, 210], "tip": [262, 268], "physics": "lock" }
 ],
 "layers": [
  { "id": "torso", "role": "torso", "file": "layers/torso.png", "bbox": [120, 230, 280, 592], "z": 0 },
  { "id": "head_base", "role": "head_base", "file": "layers/head_base.png", "bbox": [110, 40, 290, 270], "z": 0.1 },
  { "id": "eye_sclera_left", "role": "eye_sclera", "file": "layers/eye_sclera_left.png",
    "bbox": [210, 130, 260, 180], "z": 0.12 },
  { "id": "iris_left", "role": "iris", "file": "layers/iris_left.png",
    "bbox": [210, 130, 260, 180], "z": 0.13, "clipMask": "eye_sclera_left" },
  { "id": "side_lock_left", "role": "side_lock_left", "file": "layers/side_lock_left.png",
    "bbox": [245, 120, 285, 275], "z": 0.2 }
 ]
}
```

With the five PNGs beside it this is a complete package. `torso` binds to
`spine` and `chest`; Mia has no `spine`, so it binds to `chest` alone and
breathes, leans and turns with it. The head turns and rolls about `[200, 262]`,
the eye blinks and the iris follows the pointer. `side_lock_left` binds to
`head` and the lock bones: its top rides the head, and below `[262, 150]` it
swings on the `lock` preset, hanging when she tilts her head and streaming in
the wind. To make Mia's hair heavier than the template's, add to the manifest:

```json
"rig": { "physics": { "lock": { "stiffness": 90, "gravity": 60, "drag": 0.25, "wind": 25, "maxAngle": 0.35 } } }
```
