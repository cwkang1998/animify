/**
 * Data schema for characters, rig templates and scenes.
 *
 * A character package (public/characters/<id>/character.json) lists layers with
 * geometry and a `role`. A rig template (public/rig_templates/<name>.json) says
 * how each role moves. Nothing in the runtime refers to a layer or role by name.
 * The character format is specified in docs/character-format.md; `npm run schema`
 * generates the JSON Schemas in public/schemas/ from these types.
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

/**
 * Rotates vertices about the layer pivot by `angle`. `bend` adds a second rotation
 * weighted by `bendMask`: about `bendPivot` ([u, v] in the layer) when given, which
 * makes a two-bone limb (shoulder + elbow, hip + knee); about the layer pivot otherwise.
 */
export interface HingeDeformer {
  type: 'hinge';
  angle?: Linear;
  bend?: Linear;
  bendMask?: MaskSpec;
  bendPivot?: [number, number];
}

export type DeformerSpec = FieldDeformer | WaveDeformer | HingeDeformer;

export interface RoleRig {
  /** `head` layers follow head yaw, pitch and roll; `body` layers stay at rest. */
  attach?: 'head' | 'body';
  /**
   * Head layers only: how far the layer sits in front of (+) or behind (-) the face
   * surface, in head radii. The head turn moves each point by its depth on a
   * rounded head plus this, so front hair leads the face and back hair trails it.
   */
  depthBias?: number;
  /**
   * Head layers only: fraction of head roll the mesh turns by, about its own pivot
   * (the pivot itself always rides the head). Default 1.
   */
  rollFactor?: number;
  /**
   * Body layers only: how much each point rides with the head, 0..1, as a mask.
   * A neck whose top is tucked under the chin uses it, so the chin never comes
   * away from the neck however far the head turns, nods or tilts.
   */
  followHead?: MaskSpec;
  /**
   * Head layers only: turn the whole layer by the head turn at its pivot rather
   * than point by point on the head's surface. For parts that hang off the head
   * (side locks, ears, a bow, back hair), whose far ends would otherwise stay
   * pinned while their roots slide; their springs supply the lag instead.
   */
  turnRigid?: boolean;
  offset?: { x?: Linear; y?: Linear; z?: Linear };
  rotation?: Linear;
  /** Clamped to 0..1. Omitted means always opaque. */
  opacity?: Linear;
  /**
   * Layers drawn through an eye-white clip mask (the layer needs `clipMask`, with
   * the same box and depthBias as the mask layer). `clipRole` names the mask's
   * role, so the importer can pair iris_left with eye_sclera_left.
   */
  eye?: { gaze?: number; scale?: Linear; shimmer?: Linear; bright?: Linear; clipRole?: string };
  /** Default pivot for layers of this role, [0..1] inside the layer's box, top-left origin. */
  pivot?: [number, number];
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

export interface RigTemplate {
  /** Every expression parameter with its resting value. */
  params: Record<string, number>;
  expressions: Record<string, ExpressionSpec>;
  oscillators: Record<string, OscillatorSpec>;
  springs: Record<string, SpringSpec>;
  twitches?: TwitchSpec[];
  head: {
    yaw: Linear;
    pitch: Linear;
    roll: Linear;
    rollLimit: number;
    shift: { x: Linear; y: Linear };
  };
  eyes: {
    openParam: string;
    happyParam: string;
    gaze: { x: Linear; y: Linear; limit: [number, number] };
    blink: { interval: [number, number]; first: number; duration: number; doubleChance: number };
  };
  root: { y: Linear };
  /**
   * The upper body following the head, as in Live2D's BodyAngle params: above
   * the hips the body leans by `roll` radians (about the hips) and turns by
   * `yaw` (the shoulders shift sideways by `turn` world units at yaw 1), both
   * fading in from the hips up to the top of the torso, so the head, neck,
   * shoulders and arms bend as one. Drive them from springs on the head's pose
   * so the body follows a little later than the head. Needs a `torso` layer to
   * find the hips; without the section (or the layer) the body stays put.
   */
  body?: { roll: Linear; yaw: Linear; turn: number };
  /**
   * The mouth that talking and a tracked face drive. Both set how open it is: the
   * open param takes that, and the closed params share what is left in proportion
   * to the expression's values; when they are all near 0 (an open-mouth
   * expression) the first one takes it, so a closed mouth always shows. While
   * talking, the open mouth follows `talk` (signals `talk.open` and
   * `talk.active`). Without this section neither moves the mouth params. All of
   * them must be in `params`.
   */
  mouth?: {
    openParam: string;
    closedParams: string[];
    /**
     * The smiling closed mouth, one of `closedParams`, and not the only one. A
     * tracked face's smile (0..1) is the fraction of the closed mouth it takes,
     * or the expression's own value when that is larger; the other closed params
     * share the rest. Without it the closed params keep the expression's
     * proportions under a tracked face too.
     */
    smileParam?: string;
    talk: TalkSpec;
  };
  roles: Record<string, RoleRig>;
}

export interface LayerMeta {
  /**
   * Unique within the character; `clipMask` refers to layers by it.
   * @minLength 1
   */
  id: string;
  /** Key into the template's `roles`. A layer with an unknown role is drawn static. */
  role: string;
  /** PNG texture, relative to the character folder, separated by `/`. */
  file: string;
  /** [x0, y0, x1, y1] in master pixels, x0 < x1 and y0 < y1. The texture is stretched to fill it. */
  bbox: [number, number, number, number];
  /** Drawing order, lowest first (ties keep manifest order), and depth. */
  z: number;
  /** Normalized [0..1] inside the bbox, top-left origin. Default: the role's, else the centre. */
  pivot?: [number, number];
  /** [segX, segY] mesh subdivision. Default: the role's, else 16 x 16. */
  grid?: [number, number];
  /** Id of the layer whose alpha clips this one. */
  clipMask?: string;
  /** Per-layer overrides; each field given replaces the role's field whole. */
  rig?: Partial<RoleRig>;
}

export interface CharacterManifest {
  /** This JSON Schema, for editors: `../../schemas/character.schema.json`. The runtime ignores it. */
  $schema?: string;
  /** Format version; it changes only on a breaking change. */
  version: 2;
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
  /** The point the head rolls about, in master pixels. */
  headPivot: [number, number];
  /**
   * The rounded surface the head turns on, in master pixels: centre and radii.
   * Default: the `head_base` layer's box, enlarged slightly.
   */
  headEllipse?: { center: [number, number]; radius: [number, number] };
  /**
   * The layers, in any order: `z` decides the drawing order.
   * @minItems 1
   */
  layers: LayerMeta[];
  /**
   * Overrides merged over the template. Each section merges by key; an entry given
   * here (a role, an expression) replaces the template's entry whole.
   */
  rig?: {
    params?: RigTemplate['params'];
    expressions?: RigTemplate['expressions'];
    oscillators?: RigTemplate['oscillators'];
    springs?: RigTemplate['springs'];
    roles?: RigTemplate['roles'];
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
