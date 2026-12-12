/**
 * Data schema for characters, rig templates and scenes.
 *
 * A character package (public/characters/<id>/character.json) lists layers with
 * geometry and a `role`. A rig template (public/rig_templates/<name>.json) says
 * how each role moves. Nothing in the runtime refers to a layer or role by name.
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
  offset?: { x?: Linear; y?: Linear; z?: Linear };
  rotation?: Linear;
  /** Clamped to 0..1. Omitted means always opaque. */
  opacity?: Linear;
  /**
   * Layers drawn through an eye-white clip mask (the layer needs `clipMask`, with
   * the same box and depthBias as the mask layer).
   */
  eye?: { gaze?: number; scale?: Linear; shimmer?: Linear; bright?: Linear };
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
  roles: Record<string, RoleRig>;
}

export interface LayerMeta {
  id: string;
  /** Key into the template's `roles`. A layer with an unknown role is drawn static. */
  role: string;
  /** Path relative to the character folder. */
  file: string;
  /** [x0, y0, x1, y1] in master pixel coordinates. */
  bbox: [number, number, number, number];
  z: number;
  /** Normalized [0..1] inside the bbox, top-left origin. */
  pivot: [number, number];
  /** [segX, segY] mesh subdivision. */
  grid: [number, number];
  /** Id of the layer whose alpha clips this one. */
  clipMask?: string;
  /** Per-layer overrides; each field given replaces the role's field whole. */
  rig?: Partial<RoleRig>;
}

export interface CharacterManifest {
  version: 2;
  name: string;
  template: string;
  masterWidth: number;
  masterHeight: number;
  /** Height of the master canvas in world units. Default 1.84. */
  worldHeight?: number;
  /** The point the head rolls about, in master pixels. */
  headPivot: [number, number];
  /**
   * The rounded surface the head turns on, in master pixels: centre and radii.
   * Default: the `head_base` layer's box, enlarged slightly.
   */
  headEllipse?: { center: [number, number]; radius: [number, number] };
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
