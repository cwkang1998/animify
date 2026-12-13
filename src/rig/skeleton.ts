import { BonePhysics, checkPhysicsPreset } from './bonePhysics';
import { HeadTurn, headSurfaceDepth } from './headTurn';
import type { BoneChannels, BoneSpec, PhysicsPreset } from './schema';
import { CompiledLinear, type SignalTable } from './signals';

/** The bone that carries the head turn. */
export const HEAD_BONE = 'head';

/** Matrix layout in the pose arrays: [a, b, c, d, tx, ty], x' = a x + c y + tx, y' = b x + d y + ty. */
const M = 6;

/** The head turn's frame: the ellipse in group space and the turn set for this frame. */
export interface HeadFrame {
  centerX: number;
  centerY: number;
  radiusX: number;
  radiusY: number;
  turn: HeadTurn;
}

interface CompiledChannels {
  rotate: CompiledLinear;
  x: CompiledLinear;
  y: CompiledLinear;
  scaleX: CompiledLinear;
  scaleY: CompiledLinear;
}

/** Per-frame input to the skeleton. */
export interface SkeletonFrame {
  dt: number;
  /** The head's roll this frame (radians), which replaces the head bone's `rotate`. */
  headRoll: number;
  /** The air's speed past the character toward screen right: the wind less her walking speed. */
  air: number;
  /** Where the rig group is on stage; physics runs on stage, so walking drags hair. */
  offsetX: number;
  offsetY: number;
}

/**
 * The bones of one character, in the rig group's space (world units, y up). Each
 * bone's rest frame sits at its joint with axes along the canvas, so its rest
 * world transform B is a translation, and its skinning matrix is S = W * B^-1.
 * Bones are kept parents first.
 */
export class Skeleton {
  public readonly count: number;
  public readonly names: string[];
  public readonly parent: Int32Array;
  /** Rest joint and rest tip (the joint for point bones), group space. */
  public readonly restX: Float64Array;
  public readonly restY: Float64Array;
  public readonly tipX: Float64Array;
  public readonly tipY: Float64Array;
  /** Rest length; 0 for point bones. */
  public readonly length: Float64Array;
  public readonly physicsName: (string | null)[];
  public readonly headIndex: number;
  public readonly rootIndex: number;
  /** World transform W per bone, M numbers each. */
  public readonly world: Float64Array;
  /** Skinning transform S = W * B^-1 per bone. */
  public readonly skin: Float64Array;

  private readonly byName = new Map<string, number>();
  private readonly channels: (CompiledChannels | null)[];
  /** Bones whose parent is the head: their joint's place on the head ellipse and depth. */
  private readonly headChild: Uint8Array;
  private readonly jointNx: Float64Array;
  private readonly jointNy: Float64Array;
  private readonly jointDepth: Float64Array;
  /** 0 = posed from its parent, 1 = a physics bone, 2 = below a physics bone. */
  private readonly kind: Uint8Array;
  private readonly physics: BonePhysics | null;
  private readonly offset = { x: 0, y: 0 };

  constructor(
    specs: BoneSpec[],
    toGroup: (p: [number, number]) => [number, number],
    channels: Record<string, BoneChannels>,
    presets: Record<string, PhysicsPreset>,
    signals: SignalTable,
    private readonly head: HeadFrame
  ) {
    const n = specs.length;
    if (n === 0) throw new Error('The skeleton has no bones');
    this.count = n;
    this.names = specs.map((b) => b.name);
    this.parent = new Int32Array(n);
    this.restX = new Float64Array(n);
    this.restY = new Float64Array(n);
    this.tipX = new Float64Array(n);
    this.tipY = new Float64Array(n);
    this.length = new Float64Array(n);
    this.physicsName = [];
    this.headChild = new Uint8Array(n);
    this.jointNx = new Float64Array(n);
    this.jointNy = new Float64Array(n);
    this.jointDepth = new Float64Array(n);
    this.kind = new Uint8Array(n);
    this.world = new Float64Array(n * M);
    this.skin = new Float64Array(n * M);
    this.channels = [];

    let root = -1;
    specs.forEach((spec, i) => {
      if (this.byName.has(spec.name)) throw new Error(`Skeleton: two bones are named "${spec.name}"`);
      // The parent is looked up before the bone is named, so a bone cannot be its own parent (and
      // the first bone, having no bone before it to hang from, is the root).
      if (spec.parent === undefined) {
        if (root >= 0) throw new Error(`Skeleton: "${spec.name}" and "${specs[root].name}" both have no parent`);
        root = i;
        this.parent[i] = -1;
      } else {
        const p = this.byName.get(spec.parent);
        if (p === undefined) throw new Error(`Skeleton: "${spec.name}" has parent "${spec.parent}", which is not listed before it`);
        this.parent[i] = p;
      }
      this.byName.set(spec.name, i);
      const [x, y] = toGroup(spec.at);
      const [tx, ty] = spec.tip ? toGroup(spec.tip) : [x, y];
      this.restX[i] = x;
      this.restY[i] = y;
      this.tipX[i] = tx;
      this.tipY[i] = ty;
      this.length[i] = Math.hypot(tx - x, ty - y);
      this.physicsName.push(spec.physics ?? null);
      if (spec.physics !== undefined) {
        if (!presets[spec.physics]) throw new Error(`Bone "${spec.name}": no physics preset "${spec.physics}" in the template`);
        checkPhysicsPreset(spec.physics, presets[spec.physics]);
        if (!(this.length[i] > 0)) throw new Error(`Bone "${spec.name}": a physics bone needs a tip away from its joint`);
      }
      const ch = channels[spec.name];
      this.channels.push(
        ch
          ? {
              rotate: new CompiledLinear(signals, ch.rotate),
              x: new CompiledLinear(signals, ch.x),
              y: new CompiledLinear(signals, ch.y),
              scaleX: new CompiledLinear(signals, ch.scaleX),
              scaleY: new CompiledLinear(signals, ch.scaleY),
            }
          : null
      );
    });
    this.rootIndex = root;
    this.headIndex = this.byName.get(HEAD_BONE) ?? -1;

    for (let i = 0; i < n; i++) {
      const p = this.parent[i];
      if (specs[i].physics !== undefined) {
        if (p >= 0 && this.kind[p] === 2) {
          throw new Error(`Bone "${specs[i].name}": a physics bone cannot hang below a bone that hangs from a physics bone`);
        }
        this.kind[i] = 1;
      } else if (p >= 0 && this.kind[p] !== 0) {
        this.kind[i] = 2;
      }
      if (p >= 0 && p === this.headIndex) {
        this.headChild[i] = 1;
        const nx = (this.restX[i] - head.centerX) / head.radiusX;
        const ny = (this.restY[i] - head.centerY) / head.radiusY;
        this.jointNx[i] = nx;
        this.jointNy[i] = ny;
        this.jointDepth[i] = headSurfaceDepth(nx, ny) + (specs[i].depth ?? 0);
      }
    }

    const physicsBones: number[] = [];
    for (let i = 0; i < n; i++) if (this.kind[i] === 1) physicsBones.push(i);
    this.physics = physicsBones.length > 0 ? new BonePhysics(this, physicsBones, presets) : null;
    this.restPose();
  }

  /** Index of the bone named `name`, or -1. */
  public index(name: string): number {
    return this.byName.get(name) ?? -1;
  }

  /** The bone's `rotate` channel this frame (0 without one). */
  public channelRotate(i: number): number {
    return this.channels[i]?.rotate.eval() ?? 0;
  }

  /** Poses every bone for this frame: channels, the head turn, then physics. */
  public pose(frame: SkeletonFrame): void {
    const n = this.count;
    for (let i = 0; i < n; i++) if (this.kind[i] === 0) this.poseFromParent(i, frame.headRoll);
    if (this.physics) {
      this.physics.step(frame);
      for (let i = 0; i < n; i++) if (this.kind[i] === 2) this.poseFromParent(i, frame.headRoll);
    }
  }

  /**
   * Where bone i's joint goes and how its parent frame is turned, for physics:
   * writes the joint (group space) and the parent's world rotation into `out`.
   */
  public anchor(i: number, out: { x: number; y: number; angle: number }): void {
    const p = this.parent[i];
    this.offsetInParent(i, out);
    if (p < 0) {
      out.angle = 0;
      return;
    }
    const ox = out.x;
    const oy = out.y;
    const w = this.world;
    const o = p * M;
    out.x = w[o] * ox + w[o + 2] * oy + w[o + 4];
    out.y = w[o + 1] * ox + w[o + 3] * oy + w[o + 5];
    out.angle = Math.atan2(w[o + 1], w[o]);
  }

  /** Sets bone i's world transform to a rotation by `angle` about a joint at (x, y), and its skin from it. */
  public setRigid(i: number, x: number, y: number, angle: number): void {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const o = i * M;
    const w = this.world;
    w[o] = c;
    w[o + 1] = s;
    w[o + 2] = -s;
    w[o + 3] = c;
    w[o + 4] = x;
    w[o + 5] = y;
    this.updateSkin(i);
  }

  /** Moves the physics state with the group, so a jump of the whole character does not whip its hair. */
  public translatePhysics(dx: number, dy: number): void {
    this.physics?.translate(dx, dy);
  }

  /** Bone i's tip now, group space (its joint for point bones). */
  public tipNow(i: number): [number, number] {
    const o = i * M;
    const w = this.world;
    const lx = this.tipX[i] - this.restX[i];
    const ly = this.tipY[i] - this.restY[i];
    return [w[o] * lx + w[o + 2] * ly + w[o + 4], w[o + 1] * lx + w[o + 3] * ly + w[o + 5]];
  }

  private restPose(): void {
    for (let i = 0; i < this.count; i++) {
      const o = i * M;
      this.world.set([1, 0, 0, 1, this.restX[i], this.restY[i]], o);
      this.updateSkin(i);
    }
    this.physics?.reset();
  }

  /** Writes bone i's joint in its parent's frame: the rest offset, the head turn for the head's children, and x / y. */
  public offsetInParent(i: number, out: { x: number; y: number }): void {
    const p = this.parent[i];
    let ox = p < 0 ? this.restX[i] : this.restX[i] - this.restX[p];
    let oy = p < 0 ? this.restY[i] : this.restY[i] - this.restY[p];
    if (this.headChild[i]) {
      const turn = this.head.turn;
      turn.at(this.jointNx[i], this.jointNy[i], this.jointDepth[i]);
      ox += turn.dx;
      oy += turn.dy;
    }
    const ch = this.channels[i];
    if (ch) {
      ox += ch.x.eval();
      oy += ch.y.eval();
    }
    out.x = ox;
    out.y = oy;
  }

  private poseFromParent(i: number, headRoll: number): void {
    const offset = this.offset;
    this.offsetInParent(i, offset);
    const ox = offset.x;
    const oy = offset.y;
    const ch = this.channels[i];
    const angle = i === this.headIndex ? headRoll : (ch?.rotate.eval() ?? 0);
    const sx = 1 + (ch ? ch.scaleX.eval() : 0);
    const sy = 1 + (ch ? ch.scaleY.eval() : 0);
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    // Local = T(ox, oy) R(angle) S(sx, sy).
    const la = cos * sx;
    const lb = sin * sx;
    const lc = -sin * sy;
    const ld = cos * sy;
    const w = this.world;
    const o = i * M;
    const p = this.parent[i];
    if (p < 0) {
      w[o] = la;
      w[o + 1] = lb;
      w[o + 2] = lc;
      w[o + 3] = ld;
      w[o + 4] = ox;
      w[o + 5] = oy;
    } else {
      const q = p * M;
      const pa = w[q];
      const pb = w[q + 1];
      const pc = w[q + 2];
      const pd = w[q + 3];
      w[o] = pa * la + pc * lb;
      w[o + 1] = pb * la + pd * lb;
      w[o + 2] = pa * lc + pc * ld;
      w[o + 3] = pb * lc + pd * ld;
      w[o + 4] = pa * ox + pc * oy + w[q + 4];
      w[o + 5] = pb * ox + pd * oy + w[q + 5];
    }
    this.updateSkin(i);
  }

  /** S = W * T(-rest joint). */
  private updateSkin(i: number): void {
    const o = i * M;
    const w = this.world;
    const s = this.skin;
    const x = this.restX[i];
    const y = this.restY[i];
    s[o] = w[o];
    s[o + 1] = w[o + 1];
    s[o + 2] = w[o + 2];
    s[o + 3] = w[o + 3];
    s[o + 4] = w[o + 4] - w[o] * x - w[o + 2] * y;
    s[o + 5] = w[o + 5] - w[o + 1] * x - w[o + 3] * y;
  }
}
