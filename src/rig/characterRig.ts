import * as THREE from 'three';
import { DeformableLayer } from '../deformableMesh';
import type { WindSample } from '../physics';
import { Spring1D } from '../physics';
import { createClippedIrisMaterial, createDeformableLayerMaterial } from '../shaders';
import { bakeMask, compileDeformer, type CompiledDeformer } from './deformers';
import { applyFaceToBrows, blendBlink, publishFaceSignals, softLimit, type FaceDrive } from './faceDrive';
import type { CharacterManifest, ExpressionSpec, RigTemplate, RoleRig } from './schema';
import { CompiledLinear, SignalTable } from './signals';
import { Talker } from './talk';

const { clamp, lerp } = THREE.MathUtils;

const DEFAULT_WORLD_HEIGHT = 1.84;
const DEFAULT_WIRE_COLOR = 0x88d8ff;
const DEFAULT_PIVOT: [number, number] = [0.5, 0.5];
const DEFAULT_GRID: [number, number] = [16, 16];
/** Character layers draw after the background planes. */
const RENDER_ORDER_BASE = 20;
/** Manifest z units to world units: layers sit almost coplanar in the normal view. */
const LAYER_Z_SCALE = 0.14;
/** In the Layers view the stack fans out evenly over this z range. */
const EXPLODE_Z_START = -0.28;
const EXPLODE_Z_SPAN = 1.6;

/** Expression parameters (and the talk weight) ease toward their targets at this rate (per second). */
const EXPRESSION_RATE = 9;
/** Once talking stops and its weight eases below this, the mouth is the expression's alone again. */
const TALK_SETTLED = 1e-3;
/**
 * When talking or a face drives the mouth, closed mouth params whose sum is below
 * this hand the rest of it to the first one, so an open-mouth expression still
 * closes between syllables.
 */
const CLOSED_MOUTH_FLOOR = 0.05;

const WALK_MAX_SPEED = 0.62;
const WALK_LIMIT = 0.52;
const WALK_ACCEL_RATE = 10;
/** Stride cadence: steps per second at a standstill-to-walk transition, and per unit speed. */
const STRIDE_RATE = 7.2;
const STRIDE_RATE_PER_SPEED = 3.5;
/** At rest the stride phase keeps drifting slowly so the pose settles gently. */
const STRIDE_IDLE_RATE = 0.4;
/** Walking speed at which the gait reaches full strength. */
const FULL_GAIT_SPEED = 0.45;
const WALK_BOB = 0.036;
const WALK_SWAY = 0.014;

/** Eye openness can overshoot 1 a little (surprised, sparkle). */
const MAX_EYE_OPEN = 1.15;
/** Past this much blink closure the happy (closed-arc) lid fades in... */
const BLINK_HAPPY_LID_FROM = 0.72;
/** ...and past this the open lid fades out, so mid-blink shows a closed eye. */
const BLINK_OPEN_LID_FROM = 0.75;
const DOUBLE_BLINK_GAP = 0.14;

/**
 * How far the front of the head travels at full yaw / pitch, as a fraction of the
 * head's radius (the sine of the turn on its ellipsoid). Each point turns on the
 * ellipsoid rather than sliding: the middle of the face travels furthest, the
 * side turning away bunches up and the side turning in spreads out.
 */
const HEAD_TURN = { x: 0.28, y: 0.17 };
/**
 * Anime faces narrow on the side turning away more than a round head would: at
 * full yaw the far half of the outline draws in by this fraction of the radius.
 */
const HEAD_FAR_PULL = 0.05;
/** The head ellipse defaults to the head_base layer's box, enlarged by this. */
const HEAD_ELLIPSE_MARGIN = 1.08;
/** Softens the head surface's rim so layers that cross the outline bend smoothly. */
const HEAD_RIM_SOFTNESS = 0.1;

/** Twitch strengths are tuned as one 60 fps frame of impulse. */
const TWITCH_FRAME = 1 / 60;

export interface RigFrameInput {
  dt: number;
  time: number;
  /** Smoothed pointer position, -1..1 on both axes. */
  pointerX: number;
  pointerY: number;
  /** -1 (walk left), 0 or 1 (walk right). */
  moveInput: number;
  wind: WindSample;
  /** 0 = normal layering, 1 = layers fanned out along z. */
  explodeAmount: number;
  showWire: boolean;
  wireOpacity: number;
  /**
   * A tracked performer's face. While its weight is above 0 it drives the head,
   * eyes and brows, and the mouth when the template has a `mouth`.
   */
  face?: FaceDrive | null;
}

interface RigLayer {
  layer: DeformableLayer;
  /** Head layers follow the head's roll and shift and turn on its surface. */
  isHead: boolean;
  /** The layer's pivot at rest, in the rig group's space. */
  pivotX: number;
  pivotY: number;
  /**
   * Head layers: per vertex, where it sits on the head ellipse (x, y in radii)
   * and its depth there plus the role's depthBias. Null for body layers.
   */
  turn: HeadPoints | null;
  rollFactor: number;
  /**
   * Body layers with `followHead`: per vertex, how much it rides with the head,
   * and its depth on the head surface for the turn. Null for every other layer.
   */
  follow: { weight: Float32Array; points: HeadPoints } | null;
  /** Per vertex: how much the upper body's lean and turn move it (1 for head layers). */
  spine: Float32Array;
  explodeZ: number;
  offsetX: CompiledLinear;
  offsetY: CompiledLinear;
  offsetZ: CompiledLinear;
  rotation: CompiledLinear;
  opacity: CompiledLinear | null;
  eye: {
    gaze: number;
    scale: CompiledLinear | null;
    shimmer: CompiledLinear;
    bright: CompiledLinear;
  } | null;
  deformers: CompiledDeformer[];
}

/** Points of a layer placed on the head ellipse, for the head turn. */
interface HeadPoints {
  nx: Float32Array;
  ny: Float32Array;
  depth: Float32Array;
}

/** A template's `mouth`, resolved to signal slots. */
interface MouthRig {
  talker: Talker;
  openSlot: number;
  closedSlots: number[];
  /** The smiling closed param, or -1 when the template names none. */
  smileSlot: number;
  /** The closed params other than the smiling one. */
  plainSlots: number[];
  talkOpenSlot: number;
  talkActiveSlot: number;
}

type HeadEllipse = NonNullable<CharacterManifest['headEllipse']>;

/** The head_base layer's box, slightly enlarged, as the surface the head turns on. */
function headEllipseFromLayer(manifest: CharacterManifest): HeadEllipse {
  const head =
    manifest.layers.find((l) => l.id === 'head_base') ?? manifest.layers.find((l) => l.role === 'head_base');
  if (!head) {
    console.warn('No head_base layer and no headEllipse in the manifest: the head will turn flat.');
  }
  const [x0, y0, x1, y1] = head?.bbox ?? [0, 0, manifest.masterWidth, manifest.masterHeight];
  return {
    center: [(x0 + x1) / 2, (y0 + y1) / 2],
    radius: [((x1 - x0) / 2) * HEAD_ELLIPSE_MARGIN, ((y1 - y0) / 2) * HEAD_ELLIPSE_MARGIN],
  };
}

/**
 * The head turn at one frame's yaw and pitch: where a point on the head ellipse
 * moves to, in the head's own frame (before roll). The point turns on the
 * ellipsoid, so it moves by its depth times the sine of the turn and draws in by
 * one minus the cosine; the half of the outline turning away draws in further.
 */
class HeadTurn {
  public dx = 0;
  public dy = 0;
  private readonly sinX: number;
  private readonly cosX1: number;
  private readonly sinY: number;
  private readonly cosY1: number;
  private readonly far: number;
  private readonly farSign: number;

  constructor(
    yaw: number,
    pitch: number,
    private readonly radiusX: number,
    private readonly radiusY: number
  ) {
    const ax = yaw * Math.asin(HEAD_TURN.x);
    const ay = pitch * Math.asin(HEAD_TURN.y);
    this.sinX = Math.sin(ax);
    this.cosX1 = Math.cos(ax) - 1;
    this.sinY = Math.sin(ay);
    this.cosY1 = Math.cos(ay) - 1;
    this.far = HEAD_FAR_PULL * Math.abs(yaw);
    this.farSign = Math.sign(yaw);
  }

  /** Sets dx, dy for the point at (nx, ny) radii from the head's centre, at this depth. */
  public at(nx: number, ny: number, depth: number): void {
    const farSide = Math.max(0, nx * this.farSign);
    this.dx = this.radiusX * (depth * this.sinX + nx * this.cosX1 - this.far * farSide * this.farSign);
    this.dy = this.radiusY * (depth * this.sinY + ny * this.cosY1);
  }
}

/**
 * Depth of a point on a rounded head, from its position in head radii: 1 at the
 * centre, falling to about 0.2 at the outline and fading to 0 beyond it. It is
 * sqrt(1 - r²) with the rim softened, so the warp has no crease at the outline.
 */
function headSurfaceDepth(nx: number, ny: number): number {
  const s = 1 - nx * nx - ny * ny;
  const softS = (s + Math.sqrt(s * s + HEAD_RIM_SOFTNESS * HEAD_RIM_SOFTNESS)) / 2;
  return Math.sqrt(softS);
}

function randomBetween(range: [number, number]): number {
  return range[0] + Math.random() * (range[1] - range[0]);
}

/**
 * Moves the mouth params by `weight` toward a mouth that is `open` (0..1) open:
 * the open param takes `open` and the closed params share the rest. Given a
 * `smile` (0..1) and a template smileParam, the smiling param takes that fraction
 * of the closed share and the other closed params the remainder; otherwise all
 * of them share it in proportion to their current values. Talking and a tracked
 * face both move the mouth through this.
 */
function mixMouth(values: Float64Array, mouth: MouthRig, open: number, weight: number, smile?: number): void {
  if (weight <= 0) return;
  const closed = 1 - open;
  if (smile === undefined || mouth.smileSlot < 0) {
    shareClosedMouth(values, mouth.closedSlots, closed, weight);
  } else {
    values[mouth.smileSlot] = lerp(values[mouth.smileSlot], closed * smile, weight);
    shareClosedMouth(values, mouth.plainSlots, closed * (1 - smile), weight);
  }
  values[mouth.openSlot] = lerp(values[mouth.openSlot], open, weight);
}

/**
 * Moves the closed mouth params in `slots` by `weight` toward sharing `total` in
 * proportion to their current values. Below the floor the first one makes up the
 * difference.
 */
function shareClosedMouth(values: Float64Array, slots: number[], total: number, weight: number): void {
  let sum = 0;
  for (const slot of slots) sum += values[slot];
  const firstExtra = Math.max(0, CLOSED_MOUTH_FLOOR - sum);
  const scale = total / (sum + firstExtra);
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const target = (values[slot] + (i === 0 ? firstExtra : 0)) * scale;
    values[slot] = lerp(values[slot], target, weight);
  }
}

/**
 * Lays a character's overrides over its template. Each section merges by key, and
 * an overridden entry (a role, an expression, a spring) replaces the template's whole.
 */
export function resolveRig(template: RigTemplate, manifest: CharacterManifest): RigTemplate {
  const over = manifest.rig ?? {};
  return {
    ...template,
    params: { ...template.params, ...over.params },
    expressions: { ...template.expressions, ...over.expressions },
    oscillators: { ...template.oscillators, ...over.oscillators },
    springs: { ...template.springs, ...over.springs },
    roles: { ...template.roles, ...over.roles },
  };
}

/**
 * One character: its layer meshes plus everything that moves them. What each layer
 * does comes from the rig template; walking, blinking, talking and the head turn are
 * built in.
 */
export class CharacterRig {
  public readonly group = new THREE.Group();
  /** The head's rotation pivot at rest, in the rig group's space (add walkX / rootY for world). */
  public readonly headPivot = new THREE.Vector2();
  /** The middle of the head ellipse at rest, in the rig group's space: what the camera frames. */
  public readonly headCenter = new THREE.Vector2();
  /** Height of the bottom of the drawing (her feet) at rest, in world units. */
  public groundY = 0;
  public readonly name: string;
  public walkX = 0;
  public rootY = 0;

  private readonly rig: RigTemplate;
  private readonly signals = new SignalTable();
  private readonly layers: RigLayer[] = [];

  private readonly paramNames: string[];
  private readonly paramSlots: number[];
  private readonly paramState: Float64Array;
  private readonly paramTarget: Float64Array;
  private currentExpression: string;

  private readonly oscillators: Array<{ slot: number; speed: number; amp: number; gateSlot: number }> = [];
  private readonly springs: Array<{
    slot: number;
    spring: Spring1D;
    target: CompiledLinear;
    impulse: CompiledLinear;
  }> = [];
  private readonly twitches: Array<{
    timer: number;
    interval: [number, number];
    slots: number[];
    strengths: number[];
  }> = [];

  private readonly headYaw: CompiledLinear;
  private readonly headPitch: CompiledLinear;
  private readonly headRoll: CompiledLinear;
  private readonly headShiftX: CompiledLinear;
  private readonly headShiftY: CompiledLinear;
  private readonly gazeX: CompiledLinear;
  private readonly gazeY: CompiledLinear;
  private readonly rootYLinear: CompiledLinear;
  private prevHeadYaw = 0;
  private prevHeadPitch = 0;
  private prevHeadRoll = 0;
  /** Head turn travel at full yaw / pitch, in world units. */
  private headRadiusX = 0;
  private headRadiusY = 0;
  private readonly bodyRoll: CompiledLinear | null;
  private readonly bodyYaw: CompiledLinear | null;
  /** The hips (what the upper body leans about) and the top of the torso, in group space; null without a torso. */
  private spineBase: { x: number; y: number; top: number } | null = null;

  private walkVel = 0;
  private walkPhase = 0;

  private blinkTimer: number;
  private blinkProgress = 0;
  private isBlinking = false;
  private pendingDoubleBlink = false;

  private readonly mouth: MouthRig | null = null;
  private talking = false;
  /** 0 = the expression's mouth, 1 = fully talking. */
  private talkWeight = 0;

  constructor(
    manifest: CharacterManifest,
    template: RigTemplate,
    textures: Map<string, THREE.Texture>,
    opts: { groundOffsetY?: number } = {}
  ) {
    this.name = manifest.name;
    this.rig = resolveRig(template, manifest);
    const rig = this.rig;
    const sig = this.signals;

    // Expression parameters are plain signals, registered before anything reads them.
    this.paramNames = Object.keys(rig.params);
    this.paramSlots = this.paramNames.map((n) => sig.slot(n));
    this.paramState = new Float64Array(this.paramNames.length);
    this.paramTarget = new Float64Array(this.paramNames.length);
    const expressionNames = Object.keys(rig.expressions);
    if (expressionNames.length === 0) throw new Error('Rig has no expressions');
    this.currentExpression = expressionNames[0];
    this.setExpression(this.currentExpression, true);

    for (const [name, spec] of Object.entries(rig.oscillators)) {
      this.oscillators.push({
        slot: sig.slot(`osc.${name}`),
        speed: spec.speed,
        amp: spec.amp ?? 1,
        gateSlot: spec.gate ? sig.slot(spec.gate) : -1,
      });
    }
    for (const [name, spec] of Object.entries(rig.springs)) {
      this.springs.push({
        slot: sig.slot(`spring.${name}`),
        spring: new Spring1D(spec.stiffness, spec.damping),
        target: new CompiledLinear(sig, spec.target),
        impulse: new CompiledLinear(sig, spec.impulse),
      });
    }
    for (const spec of rig.twitches ?? []) {
      if (spec.strengths.length !== spec.signals.length) {
        throw new Error(`Twitch ${spec.signals.join(', ')}: needs one strength per signal`);
      }
      this.twitches.push({
        timer: spec.first ?? randomBetween(spec.interval),
        interval: spec.interval,
        slots: spec.signals.map((n) => sig.slot(n)),
        strengths: spec.strengths,
      });
    }

    this.headYaw = new CompiledLinear(sig, rig.head.yaw);
    this.headPitch = new CompiledLinear(sig, rig.head.pitch);
    this.headRoll = new CompiledLinear(sig, rig.head.roll);
    this.headShiftX = new CompiledLinear(sig, rig.head.shift.x);
    this.bodyRoll = rig.body ? new CompiledLinear(sig, rig.body.roll) : null;
    this.bodyYaw = rig.body ? new CompiledLinear(sig, rig.body.yaw) : null;
    this.headShiftY = new CompiledLinear(sig, rig.head.shift.y);
    this.gazeX = new CompiledLinear(sig, rig.eyes.gaze.x);
    this.gazeY = new CompiledLinear(sig, rig.eyes.gaze.y);
    this.rootYLinear = new CompiledLinear(sig, rig.root.y);
    this.blinkTimer = rig.eyes.blink.first;

    if (rig.mouth) {
      const { openParam, closedParams, smileParam, talk } = rig.mouth;
      if (closedParams.length === 0) throw new Error('Rig mouth: closedParams is empty');
      const missing = [openParam, ...closedParams].filter((p) => !(p in rig.params));
      if (missing.length > 0) throw new Error(`Rig mouth: ${missing.join(', ')} not in params`);
      if (smileParam !== undefined && !closedParams.includes(smileParam)) {
        throw new Error(`Rig mouth: smileParam ${smileParam} is not one of closedParams`);
      }
      if (smileParam !== undefined && closedParams.length < 2) {
        throw new Error('Rig mouth: smileParam needs another closed param for the plain closed mouth');
      }
      this.mouth = {
        talker: new Talker(talk),
        openSlot: sig.slot(openParam),
        closedSlots: closedParams.map((n) => sig.slot(n)),
        smileSlot: smileParam === undefined ? -1 : sig.slot(smileParam),
        plainSlots: closedParams.filter((n) => n !== smileParam).map((n) => sig.slot(n)),
        talkOpenSlot: sig.slot('talk.open'),
        talkActiveSlot: sig.slot('talk.active'),
      };
    }

    this.buildLayers(manifest, textures, opts.groundOffsetY ?? 0);
  }

  public get expressions(): Array<{ name: string; label: string }> {
    return Object.entries(this.rig.expressions).map(([name, spec]) => ({ name, label: spec.label }));
  }

  public setExpression(name: string, instant = false): void {
    const spec: ExpressionSpec | undefined = this.rig.expressions[name];
    if (!spec) return;
    this.currentExpression = name;
    this.paramNames.forEach((param, i) => {
      this.paramTarget[i] = spec.params[param] ?? this.rig.params[param];
    });
    if (instant) this.paramState.set(this.paramTarget);
  }

  public setWalkPosition(x: number): void {
    this.walkX = clamp(x, -WALK_LIMIT, WALK_LIMIT);
  }

  /** True when the rig template has a `mouth` to talk with. */
  public get canTalk(): boolean {
    return this.mouth !== null;
  }

  /** Starts or stops talking; a rig that cannot talk ignores it. */
  public setTalking(on: boolean): void {
    this.talking = on;
  }

  public readSignal(name: string): number { return this.signals.get(name); }

  private buildLayers(manifest: CharacterManifest, textures: Map<string, THREE.Texture>, groundOffsetY: number): void {
    const mw = manifest.masterWidth;
    const mh = manifest.masterHeight;
    const pxToWorld = (manifest.worldHeight ?? DEFAULT_WORLD_HEIGHT) / mh;
    const worldX = (px: number): number => (px - mw * 0.5) * pxToWorld;
    const worldY = (py: number): number => (mh * 0.5 - py) * pxToWorld + groundOffsetY;

    this.headPivot.set(worldX(manifest.headPivot[0]), worldY(manifest.headPivot[1]));
    this.groundY = worldY(mh);
    const ellipse = manifest.headEllipse ?? headEllipseFromLayer(manifest);
    const headX = worldX(ellipse.center[0]);
    const headY = worldY(ellipse.center[1]);
    const radiusX = ellipse.radius[0] * pxToWorld;
    const radiusY = ellipse.radius[1] * pxToWorld;
    this.headCenter.set(headX, headY);
    this.headRadiusX = radiusX;
    this.headRadiusY = radiusY;
    const torso = manifest.layers.find((l) => l.role === 'torso');
    if (torso) {
      const [tx0, ty0, tx1, ty1] = torso.bbox;
      this.spineBase = { x: worldX((tx0 + tx1) / 2), y: worldY(ty1), top: worldY(ty0) };
    }
    const spineBase = this.spineBase;
    /** Points of a layer on the head ellipse; a rigid layer's all take its pivot's. */
    const headPoints = (layer: DeformableLayer, bias: number, rigid: boolean): HeadPoints => {
      const n = layer.vertexCount;
      const pts: HeadPoints = { nx: new Float32Array(n), ny: new Float32Array(n), depth: new Float32Array(n) };
      for (let i = 0; i < n; i++) {
        const lx = rigid ? layer.pivotLocalX : (layer.uNorm[i] - 0.5) * layer.width;
        const ly = rigid ? layer.pivotLocalY : (0.5 - layer.vNorm[i]) * layer.height;
        const nx = (layer.restX + lx - headX) / radiusX;
        const ny = (layer.restY + ly - headY) / radiusY;
        pts.nx[i] = nx;
        pts.ny[i] = ny;
        pts.depth[i] = headSurfaceDepth(nx, ny) + bias;
      }
      return pts;
    };

    const sorted = [...manifest.layers].sort((a, b) => a.z - b.z);
    const unknownRoles = new Set<string>();

    sorted.forEach((meta, idx) => {
      const tex = textures.get(meta.id);
      if (!tex) throw new Error(`Missing texture for layer "${meta.id}"`);

      const baseRole: RoleRig | undefined = this.rig.roles[meta.role];
      if (!baseRole) unknownRoles.add(meta.role);
      const role: RoleRig = { ...baseRole, ...meta.rig };

      let maskTex: THREE.Texture | undefined;
      if (meta.clipMask) {
        maskTex = textures.get(meta.clipMask);
        if (!maskTex) console.warn(`Layer "${meta.id}": clip mask "${meta.clipMask}" not found, drawn unclipped.`);
      }
      const material = maskTex ? createClippedIrisMaterial(tex, maskTex) : createDeformableLayerMaterial(tex);

      const [x0, y0, x1, y1] = meta.bbox;
      const pivot = meta.pivot ?? role.pivot ?? DEFAULT_PIVOT;
      const grid = meta.grid ?? role.grid ?? DEFAULT_GRID;
      const layer = new DeformableLayer({
        id: meta.id,
        width: (x1 - x0) * pxToWorld,
        height: (y1 - y0) * pxToWorld,
        restX: worldX((x0 + x1) * 0.5),
        restY: worldY((y0 + y1) * 0.5),
        restZ: meta.z * LAYER_Z_SCALE,
        pivotNormX: pivot[0],
        pivotNormY: pivot[1],
        segX: grid[0],
        segY: grid[1],
        material,
        wireColor: role.wireColor ? new THREE.Color(role.wireColor).getHex() : DEFAULT_WIRE_COLOR,
        renderOrder: RENDER_ORDER_BASE + idx,
      });
      this.group.add(layer.mesh);

      const isHead = role.attach === 'head';
      const turn = isHead ? headPoints(layer, role.depthBias ?? 0, role.turnRigid === true) : null;

      let follow: RigLayer['follow'] = null;
      if (!isHead && role.followHead !== undefined) {
        const weight = bakeMask(layer, role.followHead);
        for (let i = 0; i < layer.vertexCount; i++) weight[i] = clamp(weight[i], 0, 1);
        follow = { weight, points: headPoints(layer, 0, false) };
      }

      // The upper body bends from the hips: nothing below them, all of it from
      // the top of the torso up. A function of rest height alone, so layers that
      // meet keep meeting. Head layers ride the top of it whole.
      const spine = new Float32Array(layer.vertexCount);
      for (let i = 0; i < layer.vertexCount; i++) {
        const y = layer.restY + (0.5 - layer.vNorm[i]) * layer.height;
        spine[i] = isHead ? 1 : spineBase ? THREE.MathUtils.smoothstep(y, spineBase.y, spineBase.top) : 0;
      }

      const sig = this.signals;
      this.layers.push({
        layer,
        isHead,
        pivotX: layer.restX + layer.pivotLocalX,
        pivotY: layer.restY + layer.pivotLocalY,
        turn,
        spine,
        rollFactor: role.rollFactor ?? 1,
        follow,
        explodeZ: EXPLODE_Z_START + (idx / Math.max(sorted.length - 1, 1)) * EXPLODE_Z_SPAN,
        offsetX: new CompiledLinear(sig, role.offset?.x),
        offsetY: new CompiledLinear(sig, role.offset?.y),
        offsetZ: new CompiledLinear(sig, role.offset?.z),
        rotation: new CompiledLinear(sig, role.rotation),
        opacity: role.opacity ? new CompiledLinear(sig, role.opacity) : null,
        eye:
          role.eye && maskTex
            ? {
                gaze: role.eye.gaze ?? 1,
                scale: role.eye.scale ? new CompiledLinear(sig, role.eye.scale) : null,
                shimmer: new CompiledLinear(sig, role.eye.shimmer),
                bright: new CompiledLinear(sig, role.eye.bright),
              }
            : null,
        deformers: (role.deformers ?? []).map((spec) => compileDeformer(spec, layer, sig)),
      });
    });

    if (unknownRoles.size > 0) {
      console.warn(`Rig template has no role for: ${[...unknownRoles].join(', ')}. Those layers are drawn static.`);
    }
  }

  /** Advances every signal by one frame, then poses the layers from them. */
  public step(input: RigFrameInput): void {
    this.stepSignals(input);
    this.poseLayers(input);
  }

  private stepSignals(input: RigFrameInput): void {
    const { dt, time } = input;
    const sig = this.signals;
    const rig = this.rig;

    sig.set('pointer.x', input.pointerX);
    sig.set('pointer.y', input.pointerY);
    sig.set('wind.force', input.wind.force);
    sig.set('wind.turbulence', input.wind.turbulence);
    sig.set('wind.gust', input.wind.gust);

    // Expression parameters ease toward the selected expression.
    const exprRate = 1 - Math.exp(-EXPRESSION_RATE * dt);
    for (let i = 0; i < this.paramState.length; i++) {
      this.paramState[i] = lerp(this.paramState[i], this.paramTarget[i], exprRate);
      sig.values[this.paramSlots[i]] = this.paramState[i];
    }
    // Talking goes over the expression's mouth, and a tracked face over both, by its weight.
    if (this.mouth) this.stepTalk(dt, exprRate, this.mouth);
    publishFaceSignals(sig, input.face);
    if (this.mouth && input.face) this.faceMouth(input.face, this.mouth);
    applyFaceToBrows(sig, input.face);

    this.stepWalk(dt, input.moveInput);
    this.stepEyes(blendBlink(this.stepBlink(dt), input.face));

    // A twitch fires one of its signals for a single frame, as an impulse.
    for (const tw of this.twitches) {
      for (const slot of tw.slots) sig.values[slot] = 0;
      tw.timer -= dt;
      if (tw.timer <= 0) {
        const pick = Math.floor(Math.random() * tw.slots.length);
        sig.values[tw.slots[pick]] = (tw.strengths[pick] * TWITCH_FRAME) / Math.max(dt, 1e-3);
        tw.timer = randomBetween(tw.interval);
      }
    }

    for (const osc of this.oscillators) {
      const gate = osc.gateSlot >= 0 ? sig.values[osc.gateSlot] : 1;
      sig.values[osc.slot] = Math.sin(time * osc.speed) * osc.amp * gate;
    }

    // Head pose, and its velocity (which kicks hair and ear springs).
    const faceWeight = clamp(input.face?.weight ?? 0, 0, 1);
    const face = input.face;
    // Past the range the head eases into its limit instead of stopping dead.
    const headYaw = softLimit(this.headYaw.eval() + (face ? face.yaw * faceWeight : 0), 1);
    const headPitch = softLimit(this.headPitch.eval() + (face ? face.pitch * faceWeight : 0), 1);
    const headRoll = softLimit(this.headRoll.eval() + (face ? face.roll * faceWeight : 0), rig.head.rollLimit);
    const velDt = Math.max(dt, 1e-3);
    sig.set('head.yaw', headYaw);
    sig.set('head.pitch', headPitch);
    sig.set('head.roll', headRoll);
    sig.set('head.yawVel', (headYaw - this.prevHeadYaw) / velDt);
    sig.set('head.pitchVel', (headPitch - this.prevHeadPitch) / velDt);
    sig.set('head.rollVel', (headRoll - this.prevHeadRoll) / velDt);
    this.prevHeadYaw = headYaw;
    this.prevHeadPitch = headPitch;
    this.prevHeadRoll = headRoll;

    for (const s of this.springs) {
      sig.values[s.slot] = s.spring.step(s.target.eval(), dt, s.impulse.eval());
    }

    this.rootY = this.rootYLinear.eval();
    this.group.position.set(this.walkX, this.rootY, 0);
  }

  private stepWalk(dt: number, moveInput: number): void {
    const sig = this.signals;
    this.walkVel = lerp(this.walkVel, moveInput * WALK_MAX_SPEED, 1 - Math.exp(-WALK_ACCEL_RATE * dt));
    this.walkX = clamp(this.walkX + this.walkVel * dt, -WALK_LIMIT, WALK_LIMIT);
    const speed = Math.abs(this.walkVel);
    this.walkPhase += dt * (speed > 0.02 ? STRIDE_RATE + speed * STRIDE_RATE_PER_SPEED : STRIDE_IDLE_RATE);
    const activity = clamp(speed / FULL_GAIT_SPEED, 0, 1);
    const stride = Math.sin(this.walkPhase);
    sig.set('walk.vel', this.walkVel);
    sig.set('walk.activity', activity);
    sig.set('walk.bob', Math.abs(stride) * WALK_BOB * activity);
    sig.set('walk.sway', stride * WALK_SWAY * activity);
    sig.set('walk.stride', stride * activity);
  }

  /**
   * Talking mixes the mouth flaps over the expression's mouth params, weighted by
   * how far talking has eased in. At weight 0 the params are left untouched.
   */
  private stepTalk(dt: number, rate: number, mouth: MouthRig): void {
    const values = this.signals.values;
    const envelope = mouth.talker.step(dt, this.talking);
    this.talkWeight = lerp(this.talkWeight, this.talking ? 1 : 0, rate);
    if (!this.talking && this.talkWeight < TALK_SETTLED) this.talkWeight = 0;
    values[mouth.talkOpenSlot] = envelope * this.talkWeight;
    values[mouth.talkActiveSlot] = this.talkWeight;
    mixMouth(values, mouth, envelope, this.talkWeight);
  }

  /**
   * The performer's mouth, by the face's weight. The smile is the face's or the
   * mouth's own (an expression's cat smile still shows), whichever is larger.
   */
  private faceMouth(face: FaceDrive, mouth: MouthRig): void {
    const values = this.signals.values;
    const ownSmile = mouth.smileSlot >= 0 ? values[mouth.smileSlot] : 0;
    const smile = clamp(Math.max(face.smile, ownSmile), 0, 1);
    mixMouth(values, mouth, clamp(face.mouthOpen, 0, 1), clamp(face.weight, 0, 1), smile);
  }

  /** Returns how closed the eyes are from the automatic blink alone, 0..1. */
  private stepBlink(dt: number): number {
    const blink = this.rig.eyes.blink;
    this.blinkTimer -= dt;
    if (this.blinkTimer <= 0 && !this.isBlinking) {
      this.isBlinking = true;
      this.blinkProgress = 0;
      this.pendingDoubleBlink = Math.random() < blink.doubleChance;
    }
    if (!this.isBlinking) return 0;

    this.blinkProgress += dt / blink.duration;
    if (this.blinkProgress >= 1) {
      this.isBlinking = false;
      this.blinkProgress = 0;
      this.blinkTimer = this.pendingDoubleBlink ? DOUBLE_BLINK_GAP : randomBetween(blink.interval);
      this.pendingDoubleBlink = false;
      return 0;
    }
    const close = Math.sin(this.blinkProgress * Math.PI);
    return close * close;
  }

  /**
   * Eye signals: openness combines the expression with the blink (below 0 when a
   * tracked face opens its eyes wide), and the happy
   * (closed-arc) lid takes over from the open lid for the expression and for the
   * deepest part of a blink.
   */
  private stepEyes(blinkClose: number): void {
    const sig = this.signals;
    const eyes = this.rig.eyes;
    const happy = sig.get(eyes.happyParam);
    const happyFromBlink = Math.max(0, (blinkClose - BLINK_HAPPY_LID_FROM) / (1 - BLINK_HAPPY_LID_FROM));
    const openFadeFromBlink = Math.max(0, (blinkClose - BLINK_OPEN_LID_FROM) / (1 - BLINK_OPEN_LID_FROM));
    sig.set('eye.open', clamp(sig.get(eyes.openParam) * (1 - blinkClose), 0, MAX_EYE_OPEN));
    sig.set('eye.blink', Math.max(0, blinkClose));
    sig.set('eye.happyLid', clamp(Math.max(happy, happyFromBlink), 0, 1));
    sig.set('eye.openLid', clamp(1 - happy * MAX_EYE_OPEN - openFadeFromBlink, 0, 1));
  }

  /**
   * Places every layer. Head layers ride the head: their pivot turns rigidly about
   * the head pivot by the full roll, the mesh itself rotates by roll x rollFactor
   * about that pivot, and the yaw / pitch turn is a per-vertex warp on the head's
   * rounded surface.
   */
  private poseLayers(input: RigFrameInput): void {
    const sig = this.signals;
    const rig = this.rig;

    const [gazeLimitX, gazeLimitY] = rig.eyes.gaze.limit;
    const face = input.face;
    const faceWeight = clamp(face?.weight ?? 0, 0, 1);
    const gazeX = clamp(this.gazeX.eval() + (face ? face.gazeX * gazeLimitX * faceWeight : 0), -gazeLimitX, gazeLimitX);
    const gazeY = clamp(this.gazeY.eval() + (face ? face.gazeY * gazeLimitY * faceWeight : 0), -gazeLimitY, gazeLimitY);
    const eyeOpen = sig.get('eye.open');

    const headRoll = sig.get('head.roll');
    const rollCos = Math.cos(headRoll);
    const rollSin = Math.sin(headRoll);
    const yaw = sig.get('head.yaw');
    const pitch = sig.get('head.pitch');
    const turn = new HeadTurn(yaw, pitch, this.headRadiusX, this.headRadiusY);
    const hx = this.headPivot.x;
    const hy = this.headPivot.y;
    const headShiftX = this.headShiftX.eval();
    const headShiftY = this.headShiftY.eval();

    // The upper body's lean and turn (Live2D's BodyAngle Z and X).
    const spineBase = this.spineBase;
    const bodyRoll = spineBase && this.bodyRoll ? this.bodyRoll.eval() : 0;
    const bodyShift = spineBase && this.bodyYaw ? this.bodyYaw.eval() * (rig.body?.turn ?? 0) : 0;
    sig.set('body.roll', bodyRoll);
    const bendBody = spineBase !== null && (bodyRoll !== 0 || bodyShift !== 0);
    const baseX = spineBase?.x ?? 0;
    const baseY = spineBase?.y ?? 0;

    for (const rl of this.layers) {
      const layer = rl.layer;
      layer.setWireframeVisible(input.showWire, input.wireOpacity);

      // Where the pivot goes, and how the mesh turns about it.
      let pivotX = rl.pivotX;
      let pivotY = rl.pivotY;
      let angle = rl.rotation.eval();
      if (rl.isHead) {
        const relX = pivotX - hx;
        const relY = pivotY - hy;
        pivotX = hx + relX * rollCos - relY * rollSin + headShiftX;
        pivotY = hy + relX * rollSin + relY * rollCos + headShiftY;
        angle += headRoll * rl.rollFactor;
      }
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const px = layer.pivotLocalX;
      const py = layer.pivotLocalY;
      const meshX = pivotX - (px * cos - py * sin) + rl.offsetX.eval();
      const meshY = pivotY - (px * sin + py * cos) + rl.offsetY.eval();
      layer.mesh.position.set(meshX, meshY, lerp(layer.restZ, rl.explodeZ, input.explodeAmount) + rl.offsetZ.eval());
      layer.mesh.rotation.z = angle;

      if (rl.opacity) layer.setOpacity(clamp(rl.opacity.eval(), 0, 1));

      if (rl.eye) {
        const u = layer.material.uniforms;
        u.uGazeOffset.value.set(gazeX * rl.eye.gaze, gazeY * rl.eye.gaze);
        u.uOpenness.value = eyeOpen;
        u.uBrightBoost.value = rl.eye.bright.eval();
        u.uScale.value = (rl.eye.scale?.eval() ?? 1) * (1 + rl.eye.shimmer.eval());
      }

      const headPts = rl.turn;
      const follow = rl.follow;
      const spine = rl.spine;
      if (rl.deformers.length === 0 && !headPts && !follow && !bendBody) continue;
      const deformers = rl.deformers;
      for (const d of deformers) d.prepare(input.time);
      // The turn is in the head's frame (rolled with it); deform() works in the
      // mesh's own frame, which is rotated by `angle`.
      const toMesh = headRoll - angle;
      const toMeshCos = Math.cos(toMesh);
      const toMeshSin = Math.sin(toMesh);
      layer.deform((ctx, out) => {
        const i = ctx.index;
        for (let k = 0; k < deformers.length; k++) deformers[k].apply(ctx, out);
        if (headPts) {
          turn.at(headPts.nx[i], headPts.ny[i], headPts.depth[i]);
          out.dx += turn.dx * toMeshCos - turn.dy * toMeshSin;
          out.dy += turn.dx * toMeshSin + turn.dy * toMeshCos;
        }
        const w = follow ? follow.weight[i] : 0;
        const s = spine[i];
        if (w <= 0 && !(bendBody && s > 0)) return;
        // Where the vertex is now, in the rig group.
        const lx = ctx.x + out.dx;
        const ly = ctx.y + out.dy;
        const nowX = meshX + lx * cos - ly * sin;
        const nowY = meshY + lx * sin + ly * cos;
        let toX = nowX;
        let toY = nowY;
        if (follow && w > 0) {
          // Where it would be riding the head: rolled about the head pivot,
          // shifted, and turned on the head ellipse.
          const relX = layer.restX + ctx.x - hx;
          const relY = layer.restY + ctx.y - hy;
          const fp = follow.points;
          turn.at(fp.nx[i], fp.ny[i], fp.depth[i]);
          const headX = hx + relX * rollCos - relY * rollSin + headShiftX + turn.dx * rollCos - turn.dy * rollSin;
          const headY = hy + relX * rollSin + relY * rollCos + headShiftY + turn.dx * rollSin + turn.dy * rollCos;
          toX += (headX - nowX) * w;
          toY += (headY - nowY) * w;
        }
        if (bendBody && s > 0) {
          // Lean about the hips by the share of the body above them, and shift
          // with the body's turn.
          const a = bodyRoll * s;
          const ac = Math.cos(a);
          const as = Math.sin(a);
          const rx = toX - baseX;
          const ry = toY - baseY;
          toX = baseX + rx * ac - ry * as + bodyShift * s;
          toY = baseY + rx * as + ry * ac;
        }
        const gx = toX - nowX;
        const gy = toY - nowY;
        out.dx += gx * cos + gy * sin;
        out.dy += -gx * sin + gy * cos;
      });
    }
  }
}
