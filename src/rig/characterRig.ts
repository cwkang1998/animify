import * as THREE from 'three';
import { DeformableLayer } from '../deformableMesh';
import type { WindSample } from '../physics';
import { Spring1D } from '../physics';
import { createClippedIrisMaterial, createDeformableLayerMaterial } from '../shaders';
import { compileDeformer, type CompiledDeformer } from './deformers';
import { Blinker, EyeMotion } from './eyes';
import { applyFaceToBrows, blendBlink, publishFaceSignals, softLimit, type FaceDrive } from './faceDrive';
import { HeadTurn, headEllipseOf } from './headTurn';
import { MouthRig } from './mouth';
import type { CharacterManifest, ExpressionSpec, RigTemplate, RoleRig } from './schema';
import { CompiledLinear, SignalTable } from './signals';
import { HEAD_BONE, Skeleton, type HeadFrame, type SkeletonFrame } from './skeleton';
import { buildSkin, MAX_INFLUENCES, skinLayer, type Skin } from './skinning';

const { clamp, lerp } = THREE.MathUtils;

const DEFAULT_WORLD_HEIGHT = 1.84;
const DEFAULT_WIRE_COLOR = 0x88d8ff;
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

const WALK_MAX_SPEED = 0.62;
const WALK_LIMIT = 0.52;
const WALK_ACCEL_RATE = 10;
/**
 * Stride phase rate (rad/s) as she starts to walk, and added per unit of speed:
 * at full speed one stride (two steps) a second, a walking cadence of about 2
 * steps/s.
 */
const STRIDE_RATE = 4.6;
const STRIDE_RATE_PER_SPEED = 2.7;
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

/** Twitch strengths are tuned as one 60 fps frame of impulse. */
const TWITCH_FRAME = 1 / 60;

/**
 * Eye signals the rig keeps per eye, as the viewer sees them: `eye.openL` is the
 * eye on the screen's left. A layer whose id ends in `_left` (the character's own
 * left eye, on the viewer's right) reads the `R` one where its role says `eye.open`.
 */
const EYE_SIGNALS = ['eye.open', 'eye.blink', 'eye.openLid', 'eye.happyLid', 'eye.blinkLid'] as const;
const SIDES = ['L', 'R'] as const;
type Side = (typeof SIDES)[number];

/** Signals the rig writes every frame, registered up front so signalNames() lists them from the start. */
const FRAME_SIGNALS = [
  'pointer.x',
  'pointer.y',
  'wind.force',
  'wind.turbulence',
  'wind.gust',
  'walk.vel',
  'walk.activity',
  'walk.bob',
  'walk.sway',
  'walk.stride',
  'head.yaw',
  'head.pitch',
  'head.roll',
  'head.yawVel',
  'head.pitchVel',
  'head.rollVel',
  'gaze.x',
  'gaze.y',
  'idle.weight',
  ...EYE_SIGNALS,
  ...SIDES.flatMap((side) => EYE_SIGNALS.map((name) => `${name}${side}`)),
];

function screenSide(layerId: string): Side | null {
  if (layerId.endsWith('_left')) return 'R';
  if (layerId.endsWith('_right')) return 'L';
  return null;
}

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

/** A bone as it stands this frame, in the rig group's space. */
export interface BonePose {
  name: string;
  parent: string | null;
  at: THREE.Vector2;
  /** The bone's end; its joint for a point bone. */
  tip: THREE.Vector2;
  physics: string | null;
}

interface RigLayer {
  layer: DeformableLayer;
  skin: Skin;
  explodeZ: number;
  opacity: CompiledLinear | null;
  eye: {
    gaze: number;
    openSlot: number;
    scale: CompiledLinear | null;
    shimmer: CompiledLinear;
    bright: CompiledLinear;
  } | null;
  deformers: CompiledDeformer[];
}

function randomBetween(range: [number, number]): number {
  return range[0] + Math.random() * (range[1] - range[0]);
}

/**
 * Lays a character's overrides over its template. Each section merges by key, and
 * an overridden entry (a role, an expression, a spring, a bone) replaces the template's whole.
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
    bones: { ...template.bones, ...over.bones },
    physics: { ...template.physics, ...over.physics },
  };
}

/**
 * One character: its layer meshes, its skeleton, and everything that moves them.
 * Signals (expressions, talking, a tracked face, walking, blinks, springs) drive
 * bone channels and layer deformers; bones pose parents first, physics bones
 * swing, and each layer is skinned to its bones.
 */
export class CharacterRig {
  public readonly group = new THREE.Group();
  /** The middle of the head ellipse at rest, in the rig group's space: what the camera frames. */
  public readonly headCenter = new THREE.Vector2();
  /** Height of the bottom of the drawing (her feet) at rest, in world units. */
  public groundY = 0;
  public readonly name: string;
  public walkX = 0;
  public readonly skeleton: Skeleton;

  private readonly rig: RigTemplate;
  private readonly signals = new SignalTable();
  private readonly layers: RigLayer[] = [];
  private readonly head: HeadFrame;
  private readonly pxToWorld: number;
  private readonly originX: number;
  private readonly originY: number;
  private readonly pins = new Map<number, number>();

  private readonly paramNames: string[];
  private readonly paramSlots: number[];
  private readonly paramState: Float64Array;
  private readonly paramTarget: Float64Array;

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

  /** The template's head yaw, pitch and roll. */
  private readonly headTurn: CompiledLinear[];
  /** Per axis (yaw, pitch, roll): where the template aims the head, and where it is and how fast it moves on the follow spring. */
  private readonly headAim = new Float64Array(3);
  private readonly headNow = new Float64Array(3);
  private readonly headVel = new Float64Array(3);
  private headStarted = false;
  private readonly gazeX: CompiledLinear;
  private readonly gazeY: CompiledLinear;
  private prevHeadYaw = 0;
  private prevHeadPitch = 0;
  private prevHeadRoll = 0;

  private walkVel = 0;
  private walkPhase = 0;

  private readonly blinker: Blinker;
  private readonly eyeMotion: EyeMotion;
  /** Slots of the eye signals: per side (SIDES order), then both eyes, EYE_SIGNALS.length each. */
  private readonly eyeSlots: Int32Array;
  private readonly eyeValues = new Float64Array(EYE_SIGNALS.length);
  private readonly eyeMean = new Float64Array(EYE_SIGNALS.length);
  private readonly skeletonFrame: SkeletonFrame = { dt: 0, headRoll: 0, air: 0, offsetX: 0, offsetY: 0 };

  private readonly mouth: MouthRig | null = null;
  private talking = false;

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
    this.setExpression(expressionNames[0], true);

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

    this.headTurn = [rig.head.yaw, rig.head.pitch, rig.bones[HEAD_BONE]?.rotate].map((l) => new CompiledLinear(sig, l));
    this.gazeX = new CompiledLinear(sig, rig.eyes.gaze.x);
    this.gazeY = new CompiledLinear(sig, rig.eyes.gaze.y);
    this.blinker = new Blinker(rig.eyes.blink);
    this.eyeMotion = new EyeMotion(rig.eyes.gaze.saccade, rig.eyes.gaze.limit);
    if (rig.mouth) this.mouth = new MouthRig(rig.mouth, rig.params, sig);
    for (const name of FRAME_SIGNALS) sig.slot(name);
    this.eyeSlots = Int32Array.from([
      ...SIDES.flatMap((side) => EYE_SIGNALS.map((name) => sig.slot(`${name}${side}`))),
      ...EYE_SIGNALS.map((name) => sig.slot(name)),
    ]);
    publishFaceSignals(sig, null);

    const mw = manifest.masterWidth;
    const mh = manifest.masterHeight;
    this.pxToWorld = (manifest.worldHeight ?? DEFAULT_WORLD_HEIGHT) / mh;
    this.originX = mw * 0.5;
    this.originY = mh * 0.5 + (opts.groundOffsetY ?? 0) / this.pxToWorld;
    this.groundY = this.masterToGroup([0, mh])[1];
    const ellipse = headEllipseOf(manifest);
    const [hx, hy] = this.masterToGroup(ellipse.center);
    this.headCenter.set(hx, hy);
    this.head = {
      centerX: hx,
      centerY: hy,
      radiusX: ellipse.radius[0] * this.pxToWorld,
      radiusY: ellipse.radius[1] * this.pxToWorld,
      turn: new HeadTurn(),
    };
    this.skeleton = new Skeleton(
      manifest.skeleton,
      (p) => this.masterToGroup(p),
      rig.bones,
      rig.physics,
      sig,
      this.head
    );
    this.buildLayers(manifest, textures);
  }

  public get expressions(): Array<{ name: string; label: string }> {
    return Object.entries(this.rig.expressions).map(([name, spec]) => ({ name, label: spec.label }));
  }

  public setExpression(name: string, instant = false): void {
    const spec: ExpressionSpec | undefined = this.rig.expressions[name];
    if (!spec) return;
    this.paramNames.forEach((param, i) => {
      this.paramTarget[i] = spec.params[param] ?? this.rig.params[param];
    });
    if (instant) this.paramState.set(this.paramTarget);
  }

  public setWalkPosition(x: number): void {
    const to = clamp(x, -WALK_LIMIT, WALK_LIMIT);
    this.skeleton.translatePhysics(to - this.walkX, 0);
    this.walkX = to;
  }

  /** How far the root bone has moved up from rest (walking bob, a hunch), world units. */
  public get rootY(): number {
    const root = this.skeleton.rootIndex;
    return this.skeleton.world[root * 6 + 5] - this.skeleton.restY[root];
  }

  /** True when the rig template has a `mouth` to talk with. */
  public get canTalk(): boolean {
    return this.mouth !== null;
  }

  /** Starts or stops talking; a rig that cannot talk ignores it. */
  public setTalking(on: boolean): void {
    this.talking = on;
  }

  public readSignal(name: string): number {
    return this.signals.get(name);
  }

  /** Every signal the rig knows (params, inputs, springs, oscillators, ...), for parameter sliders. */
  public signalNames(): string[] {
    return this.signals.names();
  }

  /**
   * Holds a signal at `value` after each frame computes it, so everything that
   * reads it (bones, deformers, opacity) follows; null releases it.
   */
  public pinSignal(name: string, value: number | null): void {
    const slot = this.signals.slot(name);
    if (value === null) this.pins.delete(slot);
    else this.pins.set(slot, value);
  }

  /** Every bone's joint and tip this frame, in the rig group's space. */
  public bonePoses(): BonePose[] {
    const sk = this.skeleton;
    return sk.names.map((name, i) => {
      const [tx, ty] = sk.tipNow(i);
      const p = sk.parent[i];
      return {
        name,
        parent: p < 0 ? null : sk.names[p],
        at: new THREE.Vector2(sk.world[i * 6 + 4], sk.world[i * 6 + 5]),
        tip: new THREE.Vector2(tx, ty),
        physics: sk.physicsName[i],
      };
    });
  }

  /** How much `bone` moves each vertex of each layer it moves (0..1 per vertex). */
  public boneWeights(bone: string): Array<{ layer: DeformableLayer; weights: Float32Array }> {
    const b = this.skeleton.index(bone);
    if (b < 0) return [];
    const out: Array<{ layer: DeformableLayer; weights: Float32Array }> = [];
    for (const rl of this.layers) {
      const { bones, weights } = rl.skin;
      if (!bones.includes(b)) continue;
      const w = new Float32Array(rl.layer.vertexCount);
      for (let k = 0; k < bones.length; k++) if (bones[k] === b) w[Math.floor(k / MAX_INFLUENCES)] = weights[k];
      out.push({ layer: rl.layer, weights: w });
    }
    return out;
  }

  /** Master pixels (x right, y down) to the rig group's space (world units, y up). */
  public masterToGroup([x, y]: readonly [number, number]): [number, number] {
    return [(x - this.originX) * this.pxToWorld, (this.originY - y) * this.pxToWorld];
  }

  public groupToMaster([x, y]: readonly [number, number]): [number, number] {
    return [x / this.pxToWorld + this.originX, this.originY - y / this.pxToWorld];
  }

  /** Frees the meshes' GPU resources (not the textures, which the caller owns). */
  public dispose(): void {
    for (const { layer } of this.layers) {
      layer.geometry.dispose();
      layer.material.dispose();
      (layer.wireMesh.material as THREE.Material).dispose();
    }
  }

  private buildLayers(manifest: CharacterManifest, textures: Map<string, THREE.Texture>): void {
    const sk = this.skeleton;
    const rootName = sk.names[sk.rootIndex];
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
      const grid = meta.grid ?? role.grid ?? DEFAULT_GRID;
      const [cx, cy] = this.masterToGroup([(x0 + x1) * 0.5, (y0 + y1) * 0.5]);
      const layer = new DeformableLayer({
        id: meta.id,
        width: (x1 - x0) * this.pxToWorld,
        height: (y1 - y0) * this.pxToWorld,
        restX: cx,
        restY: cy,
        restZ: meta.z * LAYER_Z_SCALE,
        segX: grid[0],
        segY: grid[1],
        material,
        wireColor: role.wireColor ? new THREE.Color(role.wireColor).getHex() : DEFAULT_WIRE_COLOR,
        renderOrder: RENDER_ORDER_BASE + idx,
      });
      this.group.add(layer.mesh);
      if (meta.skin?.weights && (layer.segX !== grid[0] || layer.segY !== grid[1])) {
        throw new Error(
          `Layer "${meta.id}": explicit skin weights need a grid of at least 16 x 16; ` +
            `its ${grid[0]} x ${grid[1]} grid is raised to ${layer.segX} x ${layer.segY}, which would renumber the vertices`
        );
      }

      const wanted = meta.skin?.bones ?? role.skin ?? [rootName];
      let bones = wanted.map((name) => sk.index(name)).filter((i) => i >= 0);
      if (bones.length === 0) {
        if (baseRole) console.warn(`Layer "${meta.id}": none of its bones (${wanted.join(', ')}) exist, bound to "${rootName}".`);
        bones = [sk.rootIndex];
      }
      const skin = buildSkin(layer, bones, meta.skin?.weights, sk, this.pxToWorld, this.head, role.depthBias ?? 0);

      const sig = this.signals;
      const side = screenSide(meta.id);
      const sided = new Set<string>(EYE_SIGNALS);
      const rename = side ? (name: string) => (sided.has(name) ? `${name}${side}` : name) : undefined;
      this.layers.push({
        layer,
        skin,
        explodeZ: EXPLODE_Z_START + (idx / Math.max(sorted.length - 1, 1)) * EXPLODE_Z_SPAN,
        opacity: role.opacity ? new CompiledLinear(sig, role.opacity, rename) : null,
        eye:
          role.eye && maskTex
            ? {
                gaze: role.eye.gaze ?? 1,
                openSlot: sig.slot(side ? `eye.open${side}` : 'eye.open'),
                scale: role.eye.scale ? new CompiledLinear(sig, role.eye.scale, rename) : null,
                shimmer: new CompiledLinear(sig, role.eye.shimmer, rename),
                bright: new CompiledLinear(sig, role.eye.bright, rename),
              }
            : null,
        deformers: (role.deformers ?? []).map((spec) => compileDeformer(spec, layer, sig, rename)),
      });
    });

    if (unknownRoles.size > 0) {
      console.warn(`Rig template has no role for: ${[...unknownRoles].join(', ')}. Those layers move with the root.`);
    }
  }

  /** Advances every signal by one frame, then poses the bones and the layers from them. */
  public step(input: RigFrameInput): void {
    this.stepSignals(input);
    this.poseLayers(input);
  }

  private stepSignals(input: RigFrameInput): void {
    const { dt, time, face } = input;
    const sig = this.signals;
    const faceWeight = clamp(face?.weight ?? 0, 0, 1);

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
    publishFaceSignals(sig, face);
    sig.set('idle.weight', 1 - faceWeight);
    // Pins apply after each stage, so the stages after it read the pinned value.
    this.applyPins();
    // Talking goes over the expression's mouth, and a tracked face over both, by its weight.
    this.mouth?.step(dt, exprRate, this.talking, face);
    applyFaceToBrows(sig, face);
    this.applyPins();

    this.stepWalk(dt, input.moveInput);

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

    this.stepHead(dt, face, faceWeight);
    // A fast turn of the head (where it is aimed, so the blink starts with the turn) fires a blink.
    const faceYaw = face ? face.yaw * faceWeight : 0;
    const facePitch = face ? face.pitch * faceWeight : 0;
    this.blinker.watchTurn(this.headAim[0] + faceYaw, this.headAim[1] + facePitch, dt);
    this.stepEyes(this.blinker.step(dt, this.talking), face);
    this.stepGaze(dt, face, faceWeight);
    this.applyPins();

    for (const s of this.springs) {
      sig.values[s.slot] = s.spring.step(s.target.eval(), dt, s.impulse.eval());
    }
    this.applyPins();
  }

  /**
   * Head pose and its velocity. The template's own turn follows its aim on the
   * follow spring and a tracked face's adds at once; past the range the head
   * eases into its limit instead of stopping dead.
   */
  private stepHead(dt: number, face: FaceDrive | null | undefined, faceWeight: number): void {
    const sig = this.signals;
    const follow = this.rig.head.follow;
    for (let k = 0; k < 3; k++) {
      const aim = this.headTurn[k].eval();
      this.headAim[k] = aim;
      if (follow === undefined || !this.headStarted) {
        this.headNow[k] = aim;
        this.headVel[k] = 0;
      } else {
        // One exact step of a critically damped spring (as physics.ts criticalSpring), without a tuple.
        const d = this.headNow[k] - aim;
        const e = Math.exp(-follow * dt);
        const j = (this.headVel[k] + follow * d) * dt;
        this.headNow[k] = aim + (d + j) * e;
        this.headVel[k] = (this.headVel[k] - follow * j) * e;
      }
    }
    this.headStarted = true;
    const now = this.headNow;
    sig.set('head.yaw', softLimit(now[0] + (face ? face.yaw * faceWeight : 0), 1));
    sig.set('head.pitch', softLimit(now[1] + (face ? face.pitch * faceWeight : 0), 1));
    sig.set('head.roll', softLimit(now[2] + (face ? face.roll * faceWeight : 0), this.rig.head.rollLimit));
    this.applyPins();
    const headYaw = sig.get('head.yaw');
    const headPitch = sig.get('head.pitch');
    const headRoll = sig.get('head.roll');
    const velDt = Math.max(dt, 1e-3);
    sig.set('head.yawVel', (headYaw - this.prevHeadYaw) / velDt);
    sig.set('head.pitchVel', (headPitch - this.prevHeadPitch) / velDt);
    sig.set('head.rollVel', (headRoll - this.prevHeadRoll) / velDt);
    this.prevHeadYaw = headYaw;
    this.prevHeadPitch = headPitch;
    this.prevHeadRoll = headRoll;
  }

  /**
   * Where the eyes look (`gaze.x`, `gaze.y`): the template's aim, plus the turn
   * the head has still to make (so the eyes lead it), moved by saccades and
   * smooth pursuit with the idle wander; then a tracked face's gaze by its weight.
   */
  private stepGaze(dt: number, face: FaceDrive | null | undefined, faceWeight: number): void {
    const gaze = this.rig.eyes.gaze;
    const [limitX, limitY] = gaze.limit;
    const [leadX, leadY] = gaze.lead ?? [0, 0];
    const aimX = clamp(this.gazeX.eval() + leadX * (this.headAim[0] - this.headNow[0]), -limitX, limitX);
    const aimY = clamp(this.gazeY.eval() + leadY * (this.headAim[1] - this.headNow[1]), -limitY, limitY);
    this.eyeMotion.step(dt, aimX, aimY, 1 - faceWeight);
    const sig = this.signals;
    sig.set('gaze.x', clamp(this.eyeMotion.x + (face ? face.gazeX * limitX * faceWeight : 0), -limitX, limitX));
    sig.set('gaze.y', clamp(this.eyeMotion.y + (face ? face.gazeY * limitY * faceWeight : 0), -limitY, limitY));
  }

  private applyPins(): void {
    for (const [slot, value] of this.pins) this.signals.values[slot] = value;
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
   * Eye signals, per eye and for both (the mean): openness combines the
   * expression with the blink or the performer's own eye (below 0 when they open
   * it wide), and the happy (closed-arc) lid takes over from the open lid for the
   * expression and for the deepest part of a blink; `eye.blinkLid` is how much of
   * the closed lid is there for the blink rather than the expression.
   */
  private stepEyes(autoClose: number, face: FaceDrive | null | undefined): void {
    const sig = this.signals;
    const eyes = this.rig.eyes;
    const happy = sig.get(eyes.happyParam);
    const open = sig.get(eyes.openParam);
    const v = sig.values;
    const n = EYE_SIGNALS.length;
    const values = this.eyeValues;
    const mean = this.eyeMean;
    mean.fill(0);
    for (let s = 0; s < SIDES.length; s++) {
      const close = blendBlink(autoClose, face, SIDES[s]);
      const happyFromBlink = Math.max(0, (close - BLINK_HAPPY_LID_FROM) / (1 - BLINK_HAPPY_LID_FROM));
      const openFadeFromBlink = Math.max(0, (close - BLINK_OPEN_LID_FROM) / (1 - BLINK_OPEN_LID_FROM));
      // In EYE_SIGNALS order.
      values[0] = clamp(open * (1 - close), 0, MAX_EYE_OPEN);
      values[1] = Math.max(0, close);
      values[2] = clamp(1 - happy * MAX_EYE_OPEN - openFadeFromBlink, 0, 1);
      values[3] = clamp(Math.max(happy, happyFromBlink), 0, 1);
      values[4] = clamp(happyFromBlink - happy, 0, 1);
      for (let k = 0; k < n; k++) {
        v[this.eyeSlots[s * n + k]] = values[k];
        mean[k] += values[k] / SIDES.length;
      }
    }
    for (let k = 0; k < n; k++) v[this.eyeSlots[SIDES.length * n + k]] = mean[k];
  }

  /** Poses the skeleton, then each layer: opacity, eye uniforms, deformers and skinning. */
  private poseLayers(input: RigFrameInput): void {
    const sig = this.signals;
    const gazeX = sig.get('gaze.x');
    const gazeY = sig.get('gaze.y');

    const head = this.head;
    head.turn.set(sig.get('head.yaw'), sig.get('head.pitch'), head.radiusX, head.radiusY);
    this.group.position.set(this.walkX, 0, 0);
    const frame = this.skeletonFrame;
    frame.dt = input.dt;
    frame.headRoll = sig.get('head.roll');
    frame.air = sig.get('wind.force') - sig.get('walk.vel');
    frame.offsetX = this.walkX;
    this.skeleton.pose(frame);

    for (const rl of this.layers) {
      const layer = rl.layer;
      layer.setWireframeVisible(input.showWire, input.wireOpacity);
      layer.mesh.position.z = lerp(layer.restZ, rl.explodeZ, input.explodeAmount);
      if (rl.opacity) layer.setOpacity(clamp(rl.opacity.eval(), 0, 1));
      if (rl.eye) {
        const u = layer.material.uniforms;
        u.uGazeOffset.value.set(gazeX * rl.eye.gaze, gazeY * rl.eye.gaze);
        u.uOpenness.value = sig.values[rl.eye.openSlot];
        u.uBrightBoost.value = rl.eye.bright.eval();
        u.uScale.value = (rl.eye.scale?.eval() ?? 1) * (1 + rl.eye.shimmer.eval());
      }
      for (const d of rl.deformers) d.prepare(input.time);
      skinLayer(layer, rl.skin, this.skeleton, head, rl.deformers);
    }
  }
}
