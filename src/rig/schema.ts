/**
 * Data schema for characters, rig templates and scenes.
 *
 * A character package (public/characters/<id>/character.json) lists layers with
 * geometry and a `role`, plus a skeleton of bones drawn on the art. A rig
 * template (public/rig_templates/<name>.json) says how each role binds to the
 * bones and how the bones move. Nothing in the runtime refers to a layer or role
 * by name. The character format is specified in docs/character-format.md;
 * `npm run schema` generates the JSON Schemas in public/schemas/ from these types.
 */

/**
 * A weighted sum of signals: `{ "wind.force": 0.1, "walk.vel": -0.14, "const": 0.5 }`.
 * A key may carry a modifier prefix: `abs:` (absolute value), `pos:` (max(0, s)),
 * `neg:` (max(0, -s)). Unknown signal names evaluate to 0.
 */
export type Linear = Record<string, number>;

/** A scalar function of a vertex's normalized (u, v); an array is a product. */
export type MaskSpec =
  | 'one'
  | 'arch' // sin(u * PI)
  | 'archV' // sin(v * PI)
  | 'bell' // sin(u * PI) * sin(v * PI)
  | 'u' // u - 0.5
  | 'v' // 0.5 - v
  | 'cup' // -(u - 0.5)^2
  | { fn: 'ramp'; axis: 'u' | 'v'; from: number; to: number; power?: number }
  | { fn: 'dome'; radius: number } // max(0, radius - r^2) around the centre
  | { fn: 'outer'; base: number; gain: number } // base + gain * |u - 0.5| * 2
  | MaskSpec[];

/** Displaces vertices by mask(u, v) * (x, y, z). */
export interface FieldDeformer {
  type: 'field';
  mask?: MaskSpec;
  x?: Linear;
  y?: Linear;
  z?: Linear;
  /** Multiply the displacement by the layer's own width or height. */
  scale?: 'width' | 'height';
}

/** Travelling sine wave: sin(t*speed + u*ku + v*kv + phase) * (amp + gust*gustAmp) * mask. */
export interface WaveDeformer {
  type: 'wave';
  axis: 'x' | 'y' | 'z';
  speed: number;
  ku?: number;
  kv?: number;
  phase?: number;
  amp?: number;
  gustAmp?: number;
  mask?: MaskSpec;
}

/** Deformers reshape a layer in its own rest space, before the bones move it. */
export type DeformerSpec = FieldDeformer | WaveDeformer;

export interface RoleRig {
  /**
   * Bones the role's layers bind to (one bone = rigid). Bones the character lacks
   * are dropped; a layer left with none binds to the skeleton's root, with a warning.
   * Default: the root.
   */
  skin?: string[];
  /**
   * Layers bound to the `head` bone: how far in front of (+) or behind (-) the face
   * surface the layer sits, in head radii. The head turn moves each point by its
   * depth on a rounded head plus this, so front hair leads the face.
   */
  depthBias?: number;
  /** Clamped to 0..1. Omitted means always opaque. */
  opacity?: Linear;
  /**
   * Layers drawn through an eye-white clip mask (the layer needs `clipMask`, with
   * the same box and depthBias as the mask layer). `clipRole` names the mask's
   * role, so the importer can pair iris_left with eye_sclera_left.
   */
  eye?: { gaze?: number; scale?: Linear; shimmer?: Linear; bright?: Linear; clipRole?: string };
  /** Default mesh subdivision for layers of this role. */
  grid?: [number, number];
  /**
   * Importer hint: layers of this role share the box of the layer with this role
   * and the same suffix (eyelash_open_left shares eye_sclera_left's), so they
   * squash and move together. The runtime ignores it.
   */
  boxWith?: string;
  deformers?: DeformerSpec[];
  wireColor?: string;
}

/**
 * How a bone moves on top of its rest pose, each a weighted sum of signals:
 * `rotate` in radians, counter-clockwise on screen, about the bone's joint;
 * `x`, `y` in world units (y up) in the parent's frame; `scaleX`, `scaleY` added
 * to 1, along the screen axes at rest. The `head` bone's `rotate` is the head's
 * roll: the rig adds a tracked face's roll and eases it into `head.rollLimit`.
 */
export interface BoneChannels {
  rotate?: Linear;
  x?: Linear;
  y?: Linear;
  scaleX?: Linear;
  scaleY?: Linear;
}

/**
 * A physics bone swings from its joint: its tip is pulled toward its rest
 * direction as its parent holds it (`stiffness`) and toward its rest direction
 * on the canvas (`gravity`), so the drawn pose is the resting pose and a tilted
 * head still lets the hair hang. Its parent moving, the wind and walking swing
 * it. Simulated at a fixed 120 Hz, so it moves alike at any frame rate.
 */
export interface PhysicsPreset {
  /**
   * Pull toward the parent-relative rest direction, 1/s^2. Alone, the bone
   * swings at sqrt(stiffness) / 2pi Hz.
   * @minimum 0
   */
  stiffness: number;
  /**
   * Fraction of the tip's speed (relative to its joint) lost per 1/60 s.
   * @minimum 0
   * @maximum 1
   */
  drag: number;
  /**
   * Pull toward the rest direction on the canvas, 1/s^2. With the parent turned
   * by an angle, the bone settles turned by angle * stiffness / (stiffness + gravity).
   * @minimum 0
   */
  gravity: number;
  /**
   * Push toward screen right per unit of air speed (`wind.force` less `walk.vel`,
   * so walking right blows the bone left), in bone lengths / s^2.
   */
  wind: number;
  /**
   * Furthest the bone turns from its parent-relative rest direction, radians.
   * @exclusiveMinimum 0
   */
  maxAngle: number;
}

export interface SpringSpec {
  stiffness: number;
  damping: number;
  target?: Linear;
  impulse?: Linear;
}

export interface OscillatorSpec {
  speed: number;
  amp?: number;
  /** Name of a signal that scales the oscillator (for example an expression param). */
  gate?: string;
}

export interface TwitchSpec {
  /** Seconds between twitches, picked uniformly from [min, max]. */
  interval: [number, number];
  first?: number;
  /** One of these fires per twitch, chosen at random. */
  signals: string[];
  strengths: number[];
}

export interface ExpressionSpec {
  label: string;
  params: Record<string, number>;
}

/**
 * How talking flaps the mouth: phrases of syllables, each one smooth open-close
 * bump. Every range is [min, max], picked uniformly per syllable, gap or phrase.
 */
export interface TalkSpec {
  /** Seconds one syllable (one open-close bump) lasts. */
  syllable: [number, number];
  /** Seconds the mouth stays shut between syllables of a phrase. */
  gap: [number, number];
  /** Syllables per phrase (whole numbers, at least 1). */
  phrase: [number, number];
  /** Seconds the mouth stays shut between phrases. */
  pause: [number, number];
  /** How far each syllable opens the mouth at its peak, 0..1. */
  open: [number, number];
}

/**
 * The mouth that the expression, talking and a tracked face shape together. The
 * rig computes `mouth.open` (0..1), `mouth.wide` (-1 rounded .. 1 stretched),
 * `mouth.smile` (-1 corners down .. 1 corners up) and `mouth.shiftX` (-1..1,
 * screen right +): the expression's params, then talking over them by how far it
 * has eased in, then a tracked face over both by its weight. Mouth layers read
 * these signals. All params named here must be in the template's `params`.
 */
export interface MouthSpec {
  /** Expression param: how open the mouth is, 0..1. */
  openParam: string;
  /** Expression param for `mouth.wide`; 0 without it. */
  wideParam?: string;
  /** Expression param for `mouth.smile`; 0 without it. */
  formParam?: string;
  /**
   * Params of the closed-mouth layers (a plain line, a cat smile). The rig scales
   * them to share 1 - `mouth.openFade` in the expression's proportions; when they
   * are all near 0 (an open-mouth expression) the first takes it, so a closed
   * mouth shows whenever talking or a face closes the mouth.
   * @minItems 1
   */
  closedParams: string[];
  /**
   * A closed param drawn as a smile (a cat mouth), not the only one: a tracked
   * face's smile (0..1) is the share of the closed mouth it takes, or the
   * expression's own share when larger; the others share the rest.
   */
  smileParam?: string;
  /**
   * How far the mouth opens before the open mouth has fully replaced the closed
   * one; `mouth.openFade` rises from 0 to 1 over it. Default 0.12.
   * @exclusiveMinimum 0
   */
  fade?: number;
  talk: TalkSpec;
}

/**
 * The automatic blink, which shows while no tracked face drives the eyes. Blinks
 * come at log-normal intervals (as measured spontaneous blinks do), more often
 * while talking; each closes quickly, holds and opens about half as fast, easing
 * out. A fast head turn larger than `turn` fires one as it starts.
 */
export interface BlinkSpec {
  /**
   * Mean seconds between blinks at rest.
   * @exclusiveMinimum 0
   */
  interval: number;
  /**
   * Mean seconds between blinks while talking. Default: `interval`.
   * @exclusiveMinimum 0
   */
  talkInterval?: number;
  /**
   * How much the intervals vary: the sigma of their log-normal distribution
   * (0 = every interval the mean, 0.6 = most between half and twice the median).
   * @minimum 0
   */
  spread: number;
  /** Seconds before the first blink. */
  first: number;
  /**
   * Seconds the lids take to close.
   * @exclusiveMinimum 0
   */
  close: number;
  /**
   * Seconds the eyes stay shut. Default 0.
   * @minimum 0
   */
  hold?: number;
  /**
   * Seconds the lids take to open again, easing out.
   * @exclusiveMinimum 0
   */
  open: number;
  /**
   * Chance that a blink is followed at once by a second.
   * @minimum 0
   * @maximum 1
   */
  doubleChance: number;
  /**
   * A head turn larger than this, in `head.yaw` / `head.pitch` units, made
   * faster than about a third of a second, fires a blink as it starts. Default:
   * turns fire none.
   * @exclusiveMinimum 0
   */
  turn?: number;
}

/**
 * Idle eye movement: the eyes rest on a point for a while (a fixation), then
 * jump to the next (a saccade) in a few hundredths of a second.
 */
export interface SaccadeSpec {
  /**
   * Seconds each fixation lasts, [shortest, longest]. Short ones are likelier:
   * the time past the shortest is exponential, cut at the longest.
   */
  fixation: [number, number];
  /**
   * How far each jump goes, [min, max], as a share of the gaze `limit`. The eyes
   * wander at most the max from where `x` and `y` point them.
   */
  amplitude: [number, number];
}

/**
 * Where the eyes look inside the head (the iris offset in its clip mask), each a
 * weighted sum of signals clamped to +-`limit`. A tracked face's gaze adds its
 * own by its weight. The rig publishes the result as `gaze.x`, `gaze.y`.
 */
export interface GazeSpec {
  x: Linear;
  y: Linear;
  limit: [number, number];
  /**
   * Gaze per unit of `head.yaw` / `head.pitch` the head still has to turn while
   * it follows its own turn (`head.follow`): the eyes get there first and come
   * back toward the middle as the head arrives. Default [0, 0].
   */
  lead?: [number, number];
  /** Idle saccades. The eyes move between fixations by their weight 1 - `face.weight` (`idle.weight`). */
  saccade?: SaccadeSpec;
}

export interface RigTemplate {
  /** Every expression parameter with its resting value. */
  params: Record<string, number>;
  expressions: Record<string, ExpressionSpec>;
  oscillators: Record<string, OscillatorSpec>;
  springs: Record<string, SpringSpec>;
  twitches?: TwitchSpec[];
  /**
   * The head turn: `yaw` and `pitch` (-1..1, a tracked face adds its own) turn the
   * `head` bone's layers on a rounded head; the roll is `bones.head.rotate`,
   * eased into +-`rollLimit` radians.
   */
  head: {
    yaw: Linear;
    pitch: Linear;
    rollLimit: number;
    /**
     * How quickly the head follows its own yaw, pitch and roll (a tracked face's
     * it takes at once): the angular frequency of a critically damped spring,
     * rad/s. Half of a sudden turn is done after 1.68 / follow seconds. Default:
     * at once.
     * @exclusiveMinimum 0
     */
    follow?: number;
  };
  eyes: {
    openParam: string;
    happyParam: string;
    gaze: GazeSpec;
    blink: BlinkSpec;
  };
  /** Bone motion by bone name; bones the character lacks are ignored. */
  bones: Record<string, BoneChannels>;
  /** Physics presets, by the name a bone's `physics` gives. */
  physics: Record<string, PhysicsPreset>;
  mouth?: MouthSpec;
  roles: Record<string, RoleRig>;
}

/**
 * One bone, drawn on the master canvas. The rest pose is the drawing: each bone's
 * rest frame sits at its joint, axes along the canvas (x right, y up).
 */
export interface BoneSpec {
  /**
   * Unique; role `skin` lists, template `bones` and layer `skin.weights` refer to it.
   * The bone named `head` carries the head turn.
   * @minLength 1
   */
  name: string;
  /** The parent bone, listed earlier. Every bone but the one root has one. */
  parent?: string;
  /** Rest joint (where the bone turns about), master pixels. */
  at: [number, number];
  /**
   * Rest end, master pixels: the bone's direction and length. Absent: a point bone
   * (no physics; weighted by distance to its joint).
   */
  tip?: [number, number];
  /**
   * Bones whose parent is `head`: how far in front of (+) or behind (-) the face
   * surface the joint sits, in head radii. The head turn moves the joint like a
   * point of a layer with this depthBias, and the bone carries its layers along
   * whole. Default 0.
   */
  depth?: number;
  /** Name of a template physics preset: the bone swings. Needs a `tip`. */
  physics?: string;
}

/**
 * Explicit skin weights of one bone for some vertices of a layer, merged over the
 * automatic ones. Vertex index = row * (columns + 1) + column, row 0 at the top.
 */
export interface SkinWeights {
  v: number[];
  w: number[];
}

export interface LayerMeta {
  /**
   * Unique within the character; `clipMask` refers to layers by it.
   * @minLength 1
   */
  id: string;
  /** Key into the template's `roles`. A layer with an unknown role is drawn bound to the root. */
  role: string;
  /** PNG texture, relative to the character folder, separated by `/`. */
  file: string;
  /** [x0, y0, x1, y1] in master pixels, x0 < x1 and y0 < y1. The texture is stretched to fill it. */
  bbox: [number, number, number, number];
  /** Drawing order, lowest first (ties keep manifest order), and depth. */
  z: number;
  /** [segX, segY] mesh subdivision. Default: the role's, else 16 x 16. */
  grid?: [number, number];
  /** Id of the layer whose alpha clips this one. */
  clipMask?: string;
  /**
   * The bones this layer binds to, replacing its role's `skin`, and explicit
   * weights by bone name merged over the automatic ones.
   */
  skin?: { bones?: string[]; weights?: Record<string, SkinWeights> };
  /** Per-layer overrides; each field given replaces the role's field whole. */
  rig?: Partial<RoleRig>;
}

export interface CharacterManifest {
  /** This JSON Schema, for editors: `../../schemas/character.schema.json`. The runtime ignores it. */
  $schema?: string;
  /** Format version; it changes only on a breaking change. */
  version: 3;
  /** Display name. */
  name: string;
  /**
   * Rig template: public/rig_templates/<template>.json.
   * @pattern ^[a-z0-9_-]+$
   */
  template: string;
  /**
   * Width of the master canvas, in pixels.
   * @exclusiveMinimum 0
   */
  masterWidth: number;
  /**
   * Height of the master canvas, in pixels. Its bottom edge is the ground line.
   * @exclusiveMinimum 0
   */
  masterHeight: number;
  /**
   * Height of the master canvas in world units.
   * @exclusiveMinimum 0
   * @default 1.84
   */
  worldHeight?: number;
  /**
   * The rounded surface the head turns on, in master pixels: centre and radii.
   * Default: the `head_base` layer's box, enlarged slightly.
   */
  headEllipse?: { center: [number, number]; radius: [number, number] };
  /**
   * The bones, parents before children, with exactly one root.
   * @minItems 1
   */
  skeleton: BoneSpec[];
  /**
   * The layers, in any order: `z` decides the drawing order.
   * @minItems 1
   */
  layers: LayerMeta[];
  /**
   * Overrides merged over the template. Each section merges by key; an entry given
   * here (a role, an expression, a bone's channels) replaces the template's entry whole.
   */
  rig?: {
    params?: RigTemplate['params'];
    expressions?: RigTemplate['expressions'];
    oscillators?: RigTemplate['oscillators'];
    springs?: RigTemplate['springs'];
    roles?: RigTemplate['roles'];
    bones?: RigTemplate['bones'];
    physics?: RigTemplate['physics'];
  };
}

export interface ScenePlaneMeta {
  id: string;
  label: string;
  /** Path relative to the scene folder. */
  file: string;
  z: number;
  sway: number;
  /** Which part of the plane moves in the wind. */
  swayMask?: 'top' | 'edges';
  grid: [number, number];
}

export interface SceneManifest {
  version: 2;
  name: string;
  width: number;
  height: number;
  refZ: number;
  /** Vertical nudge that stands the character on the scene's ground. */
  groundOffsetY?: number;
  planes: ScenePlaneMeta[];
  particles?: { kind: 'petals'; count: number; colors: string[] };
}
