# Rigging a 2D VTuber puppet: research notes

What the v3 character format and its runtime are built on. Sources are open: Inochi2D, Godot, DragonBones, glTF, VRM, three-vrm, MediaPipe, OpenSeeFace, Kalidokit and published papers. No Live2D Cubism or Spine material was read or used. **INFERENCE** marks a derivation or design choice; **UNVERIFIED** marks a claim without a primary source.

Animify adopts a subset; see [character-format.md](character-format.md) for what ships and each section's "For Animify" list for the recommendations, some deferred.

## 1. Bone hierarchy

**Math.** A 2D bone's local transform is a 3×3 affine matrix built from x, y, rotation r, skew k and scale sx, sy. DragonBones builds it as a = sx·cos r, b = sx·sin r, c = −sy·sin(r+k), d = sy·cos(r+k), tx = x, ty = y ([DB-xform] `toMatrix` L230). Its JSON stores the same values as `transform{x,y,skX,skY,scX,scY}` ([DB-fmt]).

The world transform is W_i = W_parent · L_i, computed parents first. The rest (bind) pose B_i is the world transform when the art was bound. The skinning matrix is S_i = W_i · B_i⁻¹:
- Godot computes `rest_inverse = get_skeleton_rest().affine_inverse()` and `final_xform = accum_transform * rest_inverse`, with `accum = parent.accum * local` ([GD-skel] L563, L601–611).
- glTF expresses the same rule as M_j·B_j, where B_j is the stored inverse bind matrix ([glTF] §Skins).

**Bone length and tail.**
- Godot's `Bone2D` stores `length` and `bone_angle`. Auto mode derives both from the first child bone's position in local space ([GD-skel] L435).
- DragonBones bones carry `length` plus `inheritTranslation/Rotation/Scale/Reflection` flags ([DB-parse] L486–490).

**Inochi2D 0.8.7 (what Creator and Session ship).** It has no bones. Every node has a T·R(euler)·S transform ([I2D-xform] L87). Parameters push offsets where translation and rotation add and scale multiplies (`calcOffset`, [I2D-xform] L52; `setValue`, [I2D-node] L621). World = (local ⊕ offset)·parent ([I2D-node] L360).

**Inochi2D main (0.9 dev, commit 08aa172).** It adds an abstract `Bone` node that holds per-target `float[] weights` ([I2D-bone] L27, L72). It is marked `@TypeIdAbstract` and looks unfinished (INFERENCE).

**For Animify**
- Add `bones[]` entries of the form `{id, parent, x, y, rot (deg), sx, sy, length}` in master pixels, relative to the parent. List parents before children.
- Compute B_i and B_i⁻¹ at load from the file's rest values; don't store inverse bind matrices.
- Use the Godot pattern internally: `S_i = W_i·B_i⁻¹`, with DragonBones-style a,b,c,d,tx,ty matrices. Leave skew out of v1.
- The existing `headPivot` becomes the origin of the `head` bone.
- `role.attach: head|body` becomes a rigid weight of 1 to one bone.

## 2. Skinning

**Linear blend skinning.** v′ = Σᵢ wᵢ·Sᵢ·v with wᵢ ≥ 0 and Σwᵢ = 1 ([Pinocchio] §4; [glTF] "weighted linear sum… Σ W_i·M_Ji·B_Ji").

**Max influences and normalization.**

| Source | Influences per vertex | Normalization |
|---|---|---|
| glTF | 4 per JOINTS_n/WEIGHTS_n set, more via extra sets; clients may support only one set | Sum within 2·10⁻⁷ × number of non-zero weights |
| Godot `Polygon2D` | Keeps the top 4 by weight (insertion sort) | Divides by the total ([GD-poly] L277–305) |
| DragonBones | Any count, prefixed per vertex: `weights: [n, boneIdx, w, …]` | n/a |
| Kavan et al. | Typical hardware bound is 4 ([Kavan] §2.2) | n/a |

DragonBones pre-transforms each vertex into each bone's bind space at load (`bonePose` inverted) and blends at runtime as Σ w·(boneGlobal·local) ([DB-parse] L2106–2160; [DB-pixi] L309).

**Artifacts.**
- The "candy-wrapper" is a twist artifact: a 180° twist about the bone axis collapses the skin to the joint ([Kavan] Fig. 4). Pure in-plane 2D rotation has no axial twist.
- What 2D does suffer is joint collapse. Blending a +90° and a −90° rotation at 0.5 each gives the zero matrix ([libigl] DQS section; [Kavan] Fig. 2 shows "averaging points vs. angles" in 2D).

**2D mitigations.**
- Blend rotations as angles or anti-commutative dual complex numbers ([DCN]).
- Drive corrective keyforms from the joint angle (pose-space deformation, [PSD]).
- Keep the weight-transition band roughly as wide as the joint-to-surface distance ([Pinocchio] §4).
- Use cutout overlap at joints (INFERENCE).

**Automatic weights.**
- **Distance-to-segment falloff.** Cheap, but it ignores the shape; Pinocchio notes it attaches "part of the torso… to an arm" ([Pinocchio] §2, §4).
- **Heat diffusion** ([Pinocchio] eq. 1). Solve (−Δ + H)·wᵢ = H·pᵢ, where Δ is the cotangent Laplacian and H_jj = c/d(j)² if the segment to the nearest bone stays inside the shape (otherwise 0), with c = 1. Every bone shares one sparse factorization, and the weights sum to 1 automatically. Blender's "With Automatic Weights" is this "bone heat" method ([Blender]).
- **Bounded biharmonic weights (BBW).** Minimize Σ∫(Δwᵢ)² subject to interpolating the handles, 0 ≤ w ≤ 1 and Σw = 1. This is a quadratic program (QP), solved by an active-set method or MOSEK ([libigl]). It is demonstrated on 2D shapes ([BBW]).

**What engines actually use.**
- Inochi2D 0.8: no bones, no weights.
- Inochi2D main: stores weights; the SDK has no weight generator.
- Inochi Creator `v0_8`: no bone or weight source files (file-tree search).
- Godot: manual paint and clear weight tools only ([GD-polyed]; no auto-weight code found).
- DragonBones: runtime consumes weights; how its editor generates them is UNVERIFIED (not open source).

**For Animify**
- Run LBS on the CPU per layer (the Aka rig totals 3,427 vertices, §3) or in a vertex shader, with at most 4 influences, pruned and renormalized.
- Generate weights with heat diffusion on each layer's triangle mesh. Restrict candidate bones to the layer's `skin.bones` list. Test visibility with the PNG's alpha. A dense solve of ≤600 vertices is fine in-browser (INFERENCE).
- Fallback weights: distance-to-segment with a smoothstep band about the limb's half-width.
- Postpone BBW, since it needs a QP solver.
- Add a per-layer `blend: "linear"|"angle"` option (angle/dual-complex blending) and parameter-driven correctives (§4).

## 3. Mesh generation for cutouts

**How Inochi Creator's contour auto-mesher works** ([IC-contour]):
1. Threshold alpha at `maskThreshold = 15`.
2. Label connected parts (`bwlabel`) and run `findContours`.
3. Resample each contour every `SAMPLING_STEP` px (presets 12–80).
4. Place vertices on copies of the contour scaled about its centroid (`SCALES = [1, 1.1, 0.9, 0.7, 0.4, 0.2, 0.1, 0]`), dropping points closer than `MIN_DISTANCE` (16).
5. Call `autoTriangulate()` ([IC-mesh] L601).

`autoTriangulate()` does incremental Delaunay insertion with in-circle edge flips inside a padded bounding quad, then removes the four corners (L714, L920). There are no constraint edges and no alpha test, so the triangles cover the convex hull of the points, concavities included. A separate grid auto-mesher exists ([IC-tree]).

**Better open options.**
- Constrained Delaunay: `cdt2d(points, edges, {exterior:false})` drops triangles outside the outline (MIT, [cdt2d]).
- `earcut` is fast but adds no interior points and doesn't guarantee correctness on bad input ([earcut]).
- Ramer–Douglas–Peucker contour simplification: [simplify] (BSD-2).

**Vertex density in the official example rigs.** I parsed Aka and Midori ([examples], CC-BY 4.0):

| | Aka | Midori |
|---|---|---|
| Canvas | about 2.8k × 5.1k px | similar |
| Parts | 76 | — |
| Vertices | 3,427 total; median 22 per part; max 239 (skirt) | 6,038 total |
| Face | 135 vertices over 745×888 px, median edge 63 px | coarse 3×3 MeshGroups over face and skirt |
| Median edge length | 66 px; eyelids about 28 px | 47 px |

**For Animify**
- Pipeline: alpha ≥ 15 → marching squares → RDP (ε ≈ 1.5 px) → resample the boundary every *s* px → jittered interior grid at spacing *s* → `cdt2d` with `exterior:false`.
- Defaults: *s* ≈ figure height / 80 (about 60 px at 5k px tall) for body and hair, about 25 px for eyes and mouth (Aka medians). Cap at about 600 vertices per layer.
- Add at least 3 vertex rows across each joint's transition band.
- Store `mesh: {vertices, triangles}` in layer pixels; UVs come from the bbox.
- Keep `mesh: {grid:[nx,ny]}` for lattice-like layers and legacy templates.

## 4. Parameters, keyforms and warps

**Inochi2D Parameter** ([I2D-param]).
- Fields: `min/max/defaults`, `is_vec2`, and `axis_points` in 0..1 per axis.
- The value is normalized to u = (v − min)/(max − min).
- `findOffset` (L351) finds the segment i with pᵢ ≤ u < pᵢ₊₁ (or the last segment) and t = (u − pᵢ)/(pᵢ₊₁ − pᵢ).
- **Linear** ([I2D-bind] L748), exactly:
  P = lerp( lerp(V[i][j], V[i][j+1], t_y), lerp(V[i+1][j], V[i+1][j+1], t_y), t_x ).
  A 1D parameter uses lerp(V[i], V[i+1], t_x).
- **Cubic** (L766): separable Catmull-Rom with neighbor indices clamped at the edges, c(t) = a·t³ + b·t² + c·t + d, where:
  - a = −½p₀ + 3/2·p₁ − 3/2·p₂ + ½p₃
  - b = p₀ − 5/2·p₁ + 2p₂ − ½p₃
  - c = −½p₀ + ½p₂
  - d = p₁

  Source: [inmath] v1.3.2, matching `dub.sdl ~>1.3.0`.

**Unset keys** are filled by `reInterpolate` (L443), repeated until every key has a value:
1. 1D lerp along rows, then columns, averaging where they intersect.
2. Parallelogram corners: V₁₁ = V₁₀ + V₀₁ − V₀₀ (L599).
3. Constant extension outward.

**Bindings.**
- `ValueParameterBinding` targets `transform.t.x/y/z`, `r.x/y/z`, `s.x/y`, `zSort`, and physics fields.
- `DeformationParameterBinding` holds `vec2[]` per-vertex offsets per key and pushes them into the deform stack, which sums them (`deformation[i] += …`, [I2D-defstack] L226).
- All parameters therefore add: x = x_rest + Σₚ Δₚ(valueₚ).
- Input merge modes: Additive, Weighted, Multiplicative, Forced, Passthrough (L21).

**Warps.**
- **Free-form deformation (FFD, [FFD])**, 2D bilinear lattice. For local (s,t) in cell (i,j):
  p = (1−s)(1−t)P_ij + s(1−t)P_i+1,j + (1−s)t·P_i,j+1 + st·P_i+1,j+1.
- **Inochi2D `MeshGroup`** ([I2D-mg]) is piecewise affine. Each triangle maps rest→deformed through `transformMatrix = [p2−p1, p3−p1, p1]·offsetMatrices` (L130), where offsetMatrices acts as the inverse rest basis (INFERENCE: algebraically equivalent). Child vertices find their triangle through a rasterized ID bitmask (`filterChildren`, L75).
- **DragonBones `surface` bones** are `segmentX×segmentY` lattices split into two triangles per cell, each with its own affine (`isDown`, [DB-surface] L193). Surfaces can parent surfaces, which gives nesting.
- Inochi2D main's `LatticeDeformer` is still unfinished ([I2D-lattice]).
- **Order:** DragonBones adds deform offsets in bone-local rest space before skinning ([DB-pixi] L265–309).

**For Animify**
- Parameters: `{id, axes:[{min,max,keys:[…]}], default}`, with key positions in real units.
- Bindings: `{param, target:{bone}|{layer}|{warp}, interp:"linear"|"cubic", keys:[{at:[…], …}]}`.
- Missing keys are filled with Inochi2D's algorithm; the rest key is an implicit zero.
- Apply order per frame:
  1. Vertex keyforms (rest space).
  2. Warps, nested, parent first, bilinear.
  3. Skinning.
  4. Bone key deltas are added to local TRS before the world pass.

## 5. Faking 3D head turns

**Evidence from Aka/Midori** ([examples]).
- Both rigs use `Head:: Yaw-Pitch` with 9 yaw × 3 pitch keys.
- Aka's head-turn bindings are mostly translations: 36 on `t.x`, 36 on `t.y`, 15 `deform`, 15 `s.x`, 1 `zSort`. Midori leans more on its 3×3 face MeshGroup.
- Aka at yaw = +1, as a fraction of the 745 px face width:

| Layer | Shift |
|---|---|
| Front hair | +0.23 (+172 px) |
| Nose | +0.17 |
| Near eyebrow | +0.18 |
| Face | +0.04 |
| Ears | −0.05 to −0.08 |
| Back hair | −0.09 |

- The far eyelid and brow shrink to `s.x` 0.6 and shift less (47 vs 122 px).
- `zSort` keys swap occlusion order at extreme turns.

This is parallax by depth: Δx ≈ r·sin(yaw)·depth, with layers behind the pivot moving the opposite way, plus foreshortening (INFERENCE: the geometric reading).

**For Animify**
- Turn the current ellipsoid head warp into a generator that bakes keyforms at yaw ∈ {−1, −0.5, 0, 0.5, 1} × pitch ∈ {−1, 0, 1}, so artists can hand-fix any key.
- Seed per-layer parallax from `depthBias` using the Aka fractions above.
- Add far-side `sx` keys of 0.6–0.8.
- Add `zSort`/`opacity` keys for ears and side locks.

## 6. Secondary motion and physics

**Inochi2D `SimplePhysics`** ([I2D-phys]).
- Gravity g = gravity × 9.8 × `pixelsPerMeter` (1000) px/s² (L629; [I2D-puppet] defaults).
- **Pendulum** (L47): θ̈ = −(g/L)·sin θ − ζₐ·2√(g/L)·θ̇.
- **SpringPendulum** (L111):
  - k = (2πf)²; rest length L − g/k.
  - Force = (0, g) − k(|d| − L₀)·d̂.
  - Tangential damping ζₐ·2√(g/L); radial damping ζₗ·2·(2πf).
- Integrated with RK4 in fixed substeps of 0.01 s; a non-finite result reverts the step ([I2D-rk4] L89; L380).
- Output: anchor-relative bob → `xy` (direction × |d|/L − (0,1), y flipped) or angle/length, × `output_scale`. It is pushed with Forced merge into a 2D parameter whose 3×3 keyed deforms move the mesh (L445).
- Defaults: length 100 px, f = 1 Hz, both damping ratios 0.5.

**What Aka/Midori use.** All SpringPendulum, f = 1 Hz, damping 0.5/0.5.

| Part | Length (px) | output_scale |
|---|---|---|
| Front hair | 100 | 0.2 |
| Side/back hair | 200 | — |
| Ears | 200 | 0.05 |
| Ribbon | 300–450 | 0.5 |
| Sleeves | 600 | — |
| Skirt | 900 | 0.5 |

Small-angle swing frequency √(g/L)/2π gives 1.58 Hz at L = 100 and 0.53 Hz at L = 900 (computed), so longer parts swing slower.

**VRM spring bone** ([VRM-spring] L496–503):
- next = cur + (cur − prev)(1 − drag) + dt·stiffness·restDir + dt·gravityPower·gravityDir.
- Then reproject to bone length, push out of sphere/capsule colliders (joint `hitRadius`), reproject again, and rotate the bone from `boneAxis` to the new tail.
- Schema defaults: stiffness 1.0, dragForce 0.5, gravityPower 0, hitRadius 0 ([VRM-joint]). three-vrm defaults dragForce to 0.4 and uses the same per-call formula ([three-vrm] L201, L286–294).

**Godot `Jiggle`** ([GD-jiggle] L185–194):
- force = (target − pos)·stiffness·dt (+ gravity·dt); v += (force/mass)·(1 − damping); pos += v + force.
- Defaults: stiffness 3, mass 0.75, damping 0.75 ([GD-jiggle-h]). The class is marked experimental ([GD-jiggle-doc]).

**Frame rate.** VRM and Godot apply drag per frame and scale stiffness by dt, not dt², so behavior depends on frame rate (INFERENCE from the formulas). Ways to stay frame-rate independent:
- Fixed substeps (Inochi2D RK4; Animify's `Spring1D` at 120 Hz).
- Exact critically damped springs, e.g. Holden's `damper_exact`: lerp(x, g, 1 − 2^(−dt/halflife)) ([Holden]).
- Verlet with a fixed step: x += x − x_old + a·dt² ([Jakobsen]).

**For Animify**
- Offer `type: "pendulum"` (Inochi2D-style, output to a 2D parameter) and `type: "chain"` (VRM-style Verlet on bones, `drag` normalized per 1/60 s, circle colliders). Both run at a fixed 120 Hz.
- Defaults: f = 1 Hz, ζ = 0.5, length = strand length, `output.scale` 0.2 for hair, 0.05 for ears, 0.5 for skirt.
- The current back-hair spring (ω = √28 → 0.84 Hz, ζ ≈ 0.40) already falls in this range.
- Anchor physics on the head bone's world transform *after* parallax, so hair lags the turn.

## 7. IK in 2D

**Two-bone analytic.** With d = |target − root| clamped to the reachable range:
- θ₁ = atan2(target) ∓ acos((d² + L₁² − L₂²)/(2dL₁))
- elbow angle = acos((L₁² + L₂² − d²)/(2L₁L₂))

Godot implements this with a bend flip and leaves NaN cases untouched ([GD-2bik] L152–194). DragonBones uses circle intersection, h = (lPP − lLL + lTT)/(2lTT) and r = √(lPP − h²·lTT)/lT, plus `bendPositive` and a blend `weight` ([DB-ik] L107–142; [DB-fmt] `ik`).

**FABRIK** ([FABRIK]). Backward pass: set the tip to the target, then pᵢ = pᵢ₊₁ + Lᵢ·normalize(pᵢ − pᵢ₊₁). Forward pass from the root. Iterate until within tolerance (Godot: `chain_tolarance`, max iterations, [GD-fabrik] L169).

**CCD** ([CCD]). From tip to root, rotate each joint so (end − joint) points at (target − joint), with optional angle limits ([GD-ccd]).

**When a VTuber puppet needs it.** Pinning hands on a desk while the torso sways, and aim constraints for head and eyes. VRM applies yaw and pitch through range maps: `min(|v|, inputMax)/inputMax × outputScale` ([VRM-lookat] L161).

**For Animify**
- `constraints[]` entries: `{type:"ik2", bones:[upper, lower], target, bendPositive, weight}` and `{type:"aim", bone, target, limit}`.
- Ship two-bone IK only; FABRIK can come later for tails.

## 8. Tracking → parameters

**What MediaPipe Face Landmarker gives** ([MP-doc]):
- 478 landmarks.
- 52 blendshape scores: `_neutral` plus 51 ARKit names, without `tongueOut` ([MP-bs] L64). ARKit's list does include `tongueOut` ([ARKit]).
- `*Left/*Right` refer to the subject; mirroring the input swaps them.
- A canonical→observed pose matrix containing only uniform scale, rotation and translation ([MP-geom]). It lives in a right-handed metric space in centimeters, with the camera at the origin looking down −Z ([MP-legacy]).

**Head pose** (derivation, INFERENCE). Let R = M₃ₓ₃/|col₀|, then R_rel = R_restᵀ·R. For Y·X·Z order:
- yaw = atan2(R₀₂, R₂₂)
- pitch = asin(−R₁₂)
- roll = atan2(R₁₀, R₁₁)

**Other channels** (INFERENCE):
- Eye open = 1 − remap(eyeBlink, rest, closed).
- Gaze X from eyeLookIn/Out, gaze Y = lookUp − lookDown.
- Mouth open = jawOpen − mouthClose.
- Mouth form = smile − frown.
- Brow = browOuterUp/innerUp − browDown.

**Vowels.** No primary-source mapping from blendshapes to A/I/U/E/O exists (UNVERIFIED). Kalidokit (MIT) derives them from landmark ratios, e.g. I = clamp(remap(mouthX)·2·remap(mouthY, 0.2, 0.7)) and A = 0.4·mouthY + 0.6·mouthY·(1 − I) ([Kalido] L50). VSeeFace's example driver gets visemes from OVRLipSync, which is not open source ([OSF-driver]).

**OpenSeeFace** ([OSF-tracker] L150).
- Each feature is normalized against a running median, with adaptive min/max: threshold 0.15, hard_factor 0.15, decay 0.001.
- Then an exponential moving average: `last·0.2 + new·0.8`.
- Driver defaults ([OSF-driver]): eye closed ≤ 0.2 / open ≥ 0.55, blink smoothing 0.75, gaze 0.6, mouth 0.6, eyebrow 0.65, visemeFactor 0.6.
- VSeeFace itself is closed source ([VSF-FAQ]).

**facetrack-d** maps OSF output to: `ftEyeBlink = 1 − eyeOpen`, `ftMouthX = (1 + inOutL − inOutR)/2` ([FTD-osf] L272).

**Inochi Session** `RatioBinding` ([IS-track] L324–336):
- t = map(src, inRange), optionally inverted.
- `dampen(x, t, dt, 11 − level)`, where dampen = (x − t)·0.001^(dt·speed) + t ([I2D-math]). That gives τ = 1/(6.91·speed): 14.5 ms at level 1, 145 ms at level 10 (computed).
- Output → outRange. When tracking is lost, values decay to the default.
- Session auto-creates one unassigned binding per non-physics parameter axis; it does no name matching ([IS-scene]).
- `ExpressionBinding`s are Lua using `BLEND`, `YAW`, `PITCH`, `ROLL`, `sin`, `time` ([IS-expr]).

**One Euro filter** ([Euro]). α = 1/(1 + τ/Tₑ), τ = 1/(2π·f_c), f_c = f_cmin + β·|ẋ̂|. Tuning: start with β = 0 and f_cmin ≈ 1 Hz, lower f_cmin until a still face stops jittering, then raise β until fast moves stop lagging.

**For Animify**
- Use the pose matrix for yaw, pitch and roll, relative to the learned rest pose.
- One Euro per channel: head f_cmin ≈ 1–1.5 Hz; mouth higher, at about 3 Hz (INFERENCE).
- Blink with hysteresis at OSF's 0.2/0.55, keeping the existing look-down compensation.
- Mirror mode swaps L/R names and negates yaw, roll and gaze X.
- Write the mapping as data using Animify's existing `Linear` weighted-sum type (§JSON).

## 9. Natural motion

| Behaviour | Value | Source |
|---|---|---|
| Blink rate | Rest 17/min, conversation 26/min, reading 4.5/min; log-normal distribution | [Bentivoglio] |
| Blink-rate ranges | Primary gaze 8–21/min, conversation 10.5–32.5/min; model as a Poisson process | [Ruhland] §3.2 |
| Blink shape | Closing (down-phase) about 2× faster than opening; asymmetric profiles rated more natural than textbook symmetric ones | [Ruhland]; [Trutoiu] |
| Gaze-evoked blink | Lid-muscle activity in 97% of gaze shifts > 33°; with eyes closed, head turns > 17° show it 39.3 ms before the head moves | [Evinger] |
| Saccades | 5–10° take 30–40 ms; 30° reach ≈ 500°/s in < 0.1 s; latency ≈ 200 ms; min gap between saccades ≈ 150 ms; fixations ~exponential | [Ruhland] §3.1; [Bahill] |
| Eye–head | Eyes-only below about 15–20° (graphics cutoff 10–15°); reactive shifts: head starts 20–50 ms after the eyes; predictable targets: head leads by about 100 ms; VOR latency 7–15 ms | [Ruhland] §3.3 |
| Breathing | 12–20 breaths/min at rest (3–5 s period) | [StatPearls] |
| OSF auto-blink | Interval U[1.2, 5.1] s, duration U[0.1, 0.2] s, symmetric thirds, 5% double blinks | [OSF-driver] L1673 |

Lasseter's principles ([Lasseter]) that matter for procedural motion:
- Follow-through and overlapping action.
- Slow in / slow out.
- Arcs.
- Secondary action.

Inochi2D supplies a sine "automation" for idle loops ([I2D-sine]), and both example rigs have a `Breath` parameter.

**For Animify** (timings are INFERENCE consistent with the table)
- **Blinks.** Exponential intervals, mean 3.5 s idle and 2.3 s while talking. Close in 60–80 ms, open in 120–180 ms with an ease-out, 5% double blinks.
- **Gaze-evoked blinks.** Fire a blink when a head or gaze shift exceeds 30°.
- **Idle saccades.** 2–10°, snapping in 2 frames. Eyes lead the head; the head joins only past 15°. Counter-rotate the eyes when the gaze target is fixed.
- **Breathing.** 0.25 Hz default.
- **Overlap chain.** Head spring about 3 Hz, critically damped → body about 1.5 Hz → hair physics. Add micro-motion of at most 1° from incommensurate sines.

## 10. Open formats compared

| Format | What it is |
|---|---|
| **INP1 `.inp` / `.inx`** ([I2D-bin], [I2D-fmt] L75, L267) | Big-endian. `TRNSRTS\0` + u32 length + JSON, then `TEX_SECT` (count, then per texture: u32 length, u8 type 0 PNG / 1 TGA / 2 BC7, bytes; the writer emits TGA), then an optional `EXT_SECT` of named blobs. JSON root: `meta, physics, nodes, param, automation, animations`. Parameters carry `axis_points`, `merge_mode`, and `bindings{node, param_name, values, isSet, interpolate_mode}`. `.inx` is the Creator project ([IC-save] L21); `.inp` is the export with a packed texture atlas, default 2048 px ([IC-export] L93). |
| **INP2** (0.9 dev) | Little-endian tagged binary, magic `TRNSRTS2`; texture blobs carry a CRC-32; `EXT_SECT` keys use reverse-DNS names ([INP2], [INP2-puppet]). |
| **DragonBones 5.5** ([DB-fmt]) | Readable JSON. Bones in TRS, slots handle draw order and sprite swaps, meshes with sparse count-prefixed weights plus `slotPose`/`bonePose`, `ik{bendPositive, chain, weight}`, surfaces. |
| **glTF** | Skins (`joints`, `inverseBindMatrices`), 4-weight sets, morph targets A′ = A + Σ ΔA·W ([glTF]). Binary buffers, not hand-editable. |
| **VRM 1.0** | Expression presets (aa/ih/ou/ee/oh, blink L/R, look ×4, emotions) with `isBinary` and `override*` set to `none/block/blend`, where blend uses factor = 1 − saturate(Σ weights) ([VRM-expr] L264). Also look-at range maps and spring joints with colliders. |

**What to borrow for a JSON + PNG format.**

| From | Borrow |
|---|---|
| Inochi2D | Keyed parameter grids, sparse-key fill, additive deltas, physics output into parameters |
| DragonBones | Bone TRS, `length`, inherit flags, sparse weights, IK fields, slots for sprite swaps |
| glTF | The S = W·B⁻¹ skinning rule, the weight-sum rule, the morph formula |
| VRM | Expression and override semantics, look-at range maps, spring parameters |

Avoid binary containers and texture atlases in the source format.

---

## Proposed minimal JSON shape

```json
{
  "format": "animify.rig", "version": 3,
  "canvas": { "width": 2048, "height": 4096, "worldHeight": 1.84 },
  "bones": [
    { "id": "root",  "x": 1024, "y": 4000 },
    { "id": "chest", "parent": "root",  "x": 0,   "y": -1900, "rot": -90, "length": 520 },
    { "id": "head",  "parent": "chest", "x": 680, "y": 0, "length": 700 },
    { "id": "armL.up",  "parent": "chest", "x": 430, "y": -260, "rot": 165, "length": 420 },
    { "id": "armL.low", "parent": "armL.up", "x": 420, "y": 0, "length": 380 },
    { "id": "hairB.0", "parent": "head", "x": 300, "y": 0, "rot": 180, "length": 300 },
    { "id": "hairB.1", "parent": "hairB.0", "x": 300, "y": 0, "length": 300 }
  ],
  "layers": [
    { "id": "arm_left", "file": "layers/arm_left.png", "bbox": [1300,1500,1800,2400], "z": 12,
      "mesh": { "vertices": [12,4, 60,3, 40,90], "triangles": [0,1,2] },
      "skin": { "bones": ["armL.up", "armL.low"], "maxInfluences": 4, "blend": "linear",
        "weights": { "armL.up":  { "v": [0,1,2], "w": [1, 0.8, 0.3] },
                     "armL.low": { "v": [1,2],   "w": [0.2, 0.7] } } } },
    { "id": "face", "file": "layers/face.png", "bbox": [700,300,1450,1200], "z": 40,
      "bone": "head", "depth": 0.0, "mesh": { "grid": [12, 12] } }
  ],
  "warps": [ { "id": "faceWarp", "bone": "head", "grid": [3, 3], "children": ["face"] } ],
  "parameters": [
    { "id": "HeadTurn", "axes": [ { "name": "yaw",   "min": -1, "max": 1, "keys": [-1,-0.5,0,0.5,1] },
                                  { "name": "pitch", "min": -1, "max": 1, "keys": [-1,0,1] } ] },
    { "id": "EyeOpenL", "axes": [ { "min": 0, "max": 1, "keys": [0, 1] } ], "default": 1 },
    { "id": "HairBSway", "axes": [ { "min": -1, "max": 1, "keys": [-1,0,1] },
                                   { "min": -1, "max": 1, "keys": [-1,0,1] } ] }
  ],
  "bindings": [
    { "param": "HeadTurn", "target": { "bone": "head" }, "interp": "linear",
      "keys": [ { "at": [1, 0], "rot": 3, "x": 12 }, { "at": [-1, 0], "rot": -3, "x": -12 } ] },
    { "param": "HeadTurn", "target": { "warp": "faceWarp" }, "interp": "linear",
      "keys": [ { "at": [1, 0], "v": [2, 5, 8], "d": [40,0, 25,0, 10,0] } ] },
    { "param": "HeadTurn", "target": { "layer": "face" }, "value": "zSort",
      "keys": [ { "at": [1, 0], "value": 0.5 } ] }
  ],
  "physics": [
    { "id": "hairBack", "type": "pendulum", "anchor": "head", "length": 300,
      "frequency": 1.0, "angleDamping": 0.5, "lengthDamping": 0.5, "gravity": 1,
      "output": { "param": "HairBSway", "map": "xy", "scale": [0.2, 0.2] } },
    { "id": "hairChain", "type": "chain", "bones": ["hairB.0", "hairB.1"], "rate": 120,
      "stiffness": 1.0, "drag": 0.4, "gravityDir": [0, 1], "gravityPower": 0.2,
      "radius": 20, "colliders": [ { "bone": "head", "offset": [350, 0], "radius": 330 } ] }
  ],
  "constraints": [
    { "type": "ik2", "bones": ["armL.up", "armL.low"], "target": "handL.pin", "bendPositive": true, "weight": 1 }
  ],
  "tracking": {
    "source": "mediapipe-face-landmarker", "mirror": true,
    "map": [
      { "param": "HeadTurn", "axis": 0, "from": { "pose.yaw": 1 },   "in": [-32, 32], "out": [-1, 1], "oneEuro": [1.2, 0.4] },
      { "param": "HeadTurn", "axis": 1, "from": { "pose.pitch": 1 }, "in": [-22, 22], "out": [-1, 1], "oneEuro": [1.2, 0.4] },
      { "param": "HeadRoll", "from": { "pose.roll": 1 }, "in": [-30, 30], "out": [-1, 1] },
      { "param": "EyeOpenL", "from": { "bs.eyeBlinkLeft": 1 }, "in": [0.15, 0.55], "out": [1, 0],
        "hysteresis": [0.2, 0.55] },
      { "param": "GazeX", "from": { "bs.eyeLookOutLeft": 0.5, "bs.eyeLookInLeft": -0.5,
                                    "bs.eyeLookInRight": 0.5, "bs.eyeLookOutRight": -0.5 }, "out": [-1, 1] },
      { "param": "MouthOpen", "from": { "bs.jawOpen": 1, "bs.mouthClose": -1 }, "in": [0.05, 0.6], "out": [0, 1] },
      { "param": "MouthForm", "from": { "bs.mouthSmileLeft": 0.5, "bs.mouthSmileRight": 0.5,
                                        "bs.mouthFrownLeft": -0.5, "bs.mouthFrownRight": -0.5 }, "out": [-1, 1] },
      { "param": "VowelU", "from": { "bs.mouthPucker": 1 }, "in": [0.1, 0.7], "out": [0, 1] },
      { "param": "BrowL", "from": { "bs.browOuterUpLeft": 0.5, "bs.browInnerUp": 0.5, "bs.browDownLeft": -1 }, "out": [-1, 1] }
    ],
    "lost": { "holdSeconds": 0.35, "decay": "exp", "tau": 0.15 }
  }
}
```

How the shape is meant to be read:
- **Skin weights** are per-bone sparse `v`/`w` lists, which Blender users know as vertex groups. They are pruned to 4 per vertex and normalized at load.
- **Binding keys** are sparse. The rest key is implicitly zero, and missing keys use Inochi2D's fill.
- **Vertex keyforms** use sparse `v` (indices) and `d` (dx, dy pairs) in rest space.
- **Tracking `from`** reuses Animify's `Linear` weighted-sum convention.

---

**Version notes.**

| Source | Version read |
|---|---|
| Inochi2D | v0.8.7 (stable); main at `08aa172` for Bone, INP2 and the lattice deformer |
| Inochi Creator | `v0_8` @`dba6081` |
| Inochi Session | v0.8.7 |
| Godot | 4.8-stable |
| DragonBonesJS | @`0761591`; format doc @`4bdafe9` |
| VRM spec | @`94e82dd` |
| three-vrm | dev @`52e0060` |
| MediaPipe | source/docs at master @`d947198` |

Animify pins `@mediapipe/tasks-vision` 1.4.0. The blendshape names come from the runtime model, so the pinned version's list is UNVERIFIED but likely the same.

**Unresolved.**
- Trutoiu's exact blink-phase durations: the PDF figures didn't extract cleanly, so they're UNVERIFIED.
- How the DragonBones editor generates auto-weights (closed source).
- An open-source audio viseme detector to replace OVRLipSync.
- Whether Inochi2D 0.9 will ship weight generation.

[I2D-bind]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/core/param/binding.d
[I2D-param]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/core/param/package.d
[I2D-node]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/core/nodes/package.d
[I2D-xform]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/math/transform.d
[I2D-math]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/math/package.d
[I2D-defstack]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/core/nodes/defstack.d
[I2D-mg]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/core/nodes/meshgroup/package.d
[I2D-phys]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/core/nodes/drivers/simplephysics.d
[I2D-rk4]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/phys/system.d
[I2D-puppet]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/core/puppet.d
[I2D-sine]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/core/automation/sine.d
[I2D-fmt]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/fmt/package.d
[I2D-bin]: https://github.com/Inochi2D/inochi2d/blob/v0.8.7/source/inochi2d/fmt/binfmt.d
[inmath]: https://github.com/Inochi2D/inmath/blob/v1.3.2/inmath/interpolate.d
[I2D-bone]: https://github.com/Inochi2D/inochi2d/blob/08aa172c65b2f908aa8393301ce6fa85415da4d7/source/inochi2d/nodes/bone/bone.d
[I2D-lattice]: https://github.com/Inochi2D/inochi2d/blob/08aa172c65b2f908aa8393301ce6fa85415da4d7/source/inochi2d/nodes/deformer/latticedeformer.d
[INP2]: https://github.com/Inochi2D/inochi2d/blob/08aa172c65b2f908aa8393301ce6fa85415da4d7/tech-docs/inp2.md
[INP2-puppet]: https://github.com/Inochi2D/inochi2d/blob/08aa172c65b2f908aa8393301ce6fa85415da4d7/tech-docs/inp2-puppet.md
[IC-contour]: https://github.com/Inochi2D/inochi-creator/blob/dba60811cff224f8cc9ce367b1d9291bfa5f7640/source/creator/viewport/common/automesh/contours.d
[IC-mesh]: https://github.com/Inochi2D/inochi-creator/blob/dba60811cff224f8cc9ce367b1d9291bfa5f7640/source/creator/viewport/common/mesh.d
[IC-tree]: https://github.com/Inochi2D/inochi-creator/tree/dba60811cff224f8cc9ce367b1d9291bfa5f7640/source/creator/viewport/common/automesh
[IC-save]: https://github.com/Inochi2D/inochi-creator/blob/dba60811cff224f8cc9ce367b1d9291bfa5f7640/source/creator/io/save.d
[IC-export]: https://github.com/Inochi2D/inochi-creator/blob/dba60811cff224f8cc9ce367b1d9291bfa5f7640/source/creator/io/inpexport.d
[IS-track]: https://github.com/Inochi2D/inochi-session/blob/v0.8.7/source/session/tracking/package.d
[IS-expr]: https://github.com/Inochi2D/inochi-session/blob/v0.8.7/source/session/tracking/expr.d
[IS-scene]: https://github.com/Inochi2D/inochi-session/blob/v0.8.7/source/session/scene/package.d
[FTD-osf]: https://github.com/Inochi2D/facetrack-d/blob/a98484316fdce1bc845e8340907d1d8c5eb5453e/source/ft/adaptors/openseeface.d
[examples]: https://github.com/Inochi2D/example-models/tree/cd95dd00ddff63b1f7d2b84a19914c3c70d05945
[OSF-tracker]: https://github.com/emilianavt/OpenSeeFace/blob/50c09741897010faad721a218b2bbe14ecad6251/tracker.py
[OSF-driver]: https://github.com/emilianavt/OpenSeeFace/blob/50c09741897010faad721a218b2bbe14ecad6251/Examples/OpenSeeVRMDriver.cs
[VSF-FAQ]: https://www.vseeface.icu/?page=faq
[GD-skel]: https://github.com/godotengine/godot/blob/4.8-stable/scene/2d/skeleton_2d.cpp
[GD-poly]: https://github.com/godotengine/godot/blob/4.8-stable/scene/2d/polygon_2d.cpp
[GD-polyed]: https://github.com/godotengine/godot/blob/4.8-stable/editor/scene/2d/polygon_2d_editor_plugin.cpp
[GD-jiggle]: https://github.com/godotengine/godot/blob/4.8-stable/scene/resources/2d/skeleton/skeleton_modification_2d_jiggle.cpp
[GD-jiggle-h]: https://github.com/godotengine/godot/blob/4.8-stable/scene/resources/2d/skeleton/skeleton_modification_2d_jiggle.h
[GD-jiggle-doc]: https://github.com/godotengine/godot/blob/4.8-stable/doc/classes/SkeletonModification2DJiggle.xml
[GD-2bik]: https://github.com/godotengine/godot/blob/4.8-stable/scene/resources/2d/skeleton/skeleton_modification_2d_twoboneik.cpp
[GD-fabrik]: https://github.com/godotengine/godot/blob/4.8-stable/scene/resources/2d/skeleton/skeleton_modification_2d_fabrik.cpp
[GD-ccd]: https://github.com/godotengine/godot/blob/4.8-stable/scene/resources/2d/skeleton/skeleton_modification_2d_ccdik.cpp
[DB-fmt]: https://github.com/DragonBones/Tools/blob/4bdafe9a36362eb3b623d999e18fcab5364c871c/doc/dragonbones_json_format_5.5.md
[DB-parse]: https://github.com/DragonBones/DragonBonesJS/blob/07615912ecb360437bc2eb7506cce46f49347094/DragonBones/src/dragonBones/parser/ObjectDataParser.ts
[DB-xform]: https://github.com/DragonBones/DragonBonesJS/blob/07615912ecb360437bc2eb7506cce46f49347094/DragonBones/src/dragonBones/geom/Transform.ts
[DB-surface]: https://github.com/DragonBones/DragonBonesJS/blob/07615912ecb360437bc2eb7506cce46f49347094/DragonBones/src/dragonBones/armature/Surface.ts
[DB-ik]: https://github.com/DragonBones/DragonBonesJS/blob/07615912ecb360437bc2eb7506cce46f49347094/DragonBones/src/dragonBones/armature/Constraint.ts
[DB-pixi]: https://github.com/DragonBones/DragonBonesJS/blob/07615912ecb360437bc2eb7506cce46f49347094/Pixi/5.x/src/dragonBones/pixi/PixiSlot.ts
[glTF]: https://github.com/KhronosGroup/glTF/blob/5fee79829eb718a9a62c5913de82ef0b02f81f05/specification/2.0/Specification.adoc
[VRM-spring]: https://github.com/vrm-c/vrm-specification/blob/94e82dd346fa6cf0337c4421728640e5252dd38e/specification/VRMC_springBone-1.0/README.md
[VRM-joint]: https://github.com/vrm-c/vrm-specification/blob/94e82dd346fa6cf0337c4421728640e5252dd38e/specification/VRMC_springBone-1.0/schema/VRMC_springBone.joint.schema.json
[VRM-expr]: https://github.com/vrm-c/vrm-specification/blob/94e82dd346fa6cf0337c4421728640e5252dd38e/specification/VRMC_vrm-1.0/expressions.md
[VRM-lookat]: https://github.com/vrm-c/vrm-specification/blob/94e82dd346fa6cf0337c4421728640e5252dd38e/specification/VRMC_vrm-1.0/lookAt.md
[three-vrm]: https://github.com/pixiv/three-vrm/blob/52e006029a3180f004a3fcbcdbfe2cb8ee193d89/packages/three-vrm-springbone/src/VRMSpringBoneJoint.ts
[MP-doc]: https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker
[MP-bs]: https://github.com/google-ai-edge/mediapipe/blob/d94719827cf7103eea9af86968f8112acfba0251/mediapipe/tasks/cc/vision/face_landmarker/face_blendshapes_graph.cc
[MP-geom]: https://github.com/google-ai-edge/mediapipe/blob/d94719827cf7103eea9af86968f8112acfba0251/mediapipe/tasks/cc/vision/face_geometry/proto/face_geometry.proto
[MP-legacy]: https://mediapipe.readthedocs.io/en/latest/solutions/face_mesh.html
[ARKit]: https://developer.apple.com/documentation/arkit/arfaceanchor/blendshapelocation
[Kalido]: https://github.com/yeemachine/kalidokit/blob/6437947da2f889fdf241b84745b53082f9e881a8/src/FaceSolver/calcMouth.ts
[Pinocchio]: https://people.csail.mit.edu/ibaran/papers/2007-SIGGRAPH-Pinocchio.pdf
[BBW]: https://igl.ethz.ch/projects/bbw/
[libigl]: https://libigl.github.io/tutorial/#bounded-biharmonic-weights
[Kavan]: https://dcgi.fel.cvut.cz/home/zara/papers/KavanEtAll-TOG08.pdf
[DCN]: https://arxiv.org/abs/1601.01754
[PSD]: https://doi.org/10.1145/344779.344862
[FFD]: https://doi.org/10.1145/15886.15903
[FABRIK]: https://doi.org/10.1016/j.gmod.2011.05.003
[CCD]: https://doi.org/10.1109/70.86079
[Jakobsen]: http://graphics.cs.cmu.edu/nsp/course/15-869/2006/papers/jakobsen.htm
[Holden]: https://theorangeduck.com/page/spring-roll-call
[Euro]: https://gery.casiez.net/1euro/
[Lasseter]: https://doi.org/10.1145/37402.37407
[Bentivoglio]: https://pubmed.ncbi.nlm.nih.gov/9399231
[Evinger]: https://pubmed.ncbi.nlm.nih.gov/7813670
[Trutoiu]: https://la.disneyresearch.com/wp-content/uploads/Modeling-and-Animating-Eye-Blinks-Paper.pdf
[Ruhland]: https://graphics.cs.wisc.edu/Papers/2015/RPABBGMM15/Ruhland_et_al-2015-Computer_Graphics_Forum.pdf
[Bahill]: https://doi.org/10.1016/0025-5564(75)90075-9
[StatPearls]: https://www.ncbi.nlm.nih.gov/books/NBK537306/
[Blender]: https://docs.blender.org/manual/en/latest/animation/armatures/skinning/parenting.html
[cdt2d]: https://github.com/mikolalysenko/cdt2d
[earcut]: https://github.com/mapbox/earcut
[simplify]: https://github.com/mourner/simplify-js