import type { PhysicsPreset } from './schema';
import type { Skeleton, SkeletonFrame } from './skeleton';

/** Physics steps at a fixed rate whatever the frame rate, and at most this many per frame. */
const STEP_RATE = 120;
const MAX_STEPS = 8;
/** Drag is given per 1/60 s. */
const DRAG_FRAME_RATE = 60;

function wrapAngle(a: number): number {
  return a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
}

/**
 * Swinging bones (as VRM spring bones), simulated on their tips in stage space so
 * walking drags them. Each tip is pulled toward its rest direction as its parent
 * holds it (stiffness) and as drawn on the canvas (gravity), pushed by the air
 * (wind minus the walking speed), and slowed by drag on its speed relative to its
 * joint; then it is put back at the bone's length, within maxAngle of where its
 * parent holds it. A chain root's joint and turn are interpolated across each
 * frame's fixed steps, so the motion does not depend on the frame rate.
 */
export class BonePhysics {
  private readonly n: number;
  /** Physics bones in skeleton order (parents first). */
  private readonly bones: Int32Array;
  /** Slot of the bone's parent when it is a physics bone, else -1 (a chain root). */
  private readonly parentSlot: Int32Array;
  /** Rest direction (unit, group space) and length. */
  private readonly dirX: Float64Array;
  private readonly dirY: Float64Array;
  private readonly len: Float64Array;
  private readonly stiffness: Float64Array;
  private readonly gravity: Float64Array;
  private readonly drag: Float64Array;
  private readonly windPush: Float64Array;
  private readonly maxAngle: Float64Array;

  /** Tip position and velocity, stage space. */
  private readonly tipX: Float64Array;
  private readonly tipY: Float64Array;
  private readonly velX: Float64Array;
  private readonly velY: Float64Array;
  /** Joint (stage space) and world rotation after the latest step. */
  private readonly jointX: Float64Array;
  private readonly jointY: Float64Array;
  private readonly angle: Float64Array;
  /** Chain roots: the joint and the parent's rotation at the last frame and this one. */
  private readonly prevX: Float64Array;
  private readonly prevY: Float64Array;
  private readonly prevAngle: Float64Array;
  private readonly nowX: Float64Array;
  private readonly nowY: Float64Array;
  private readonly nowAngle: Float64Array;
  /** This frame: each non-root joint's offset in its parent's frame, and each bone's own `rotate`. */
  private readonly offX: Float64Array;
  private readonly offY: Float64Array;
  private readonly rho: Float64Array;
  private needsReset = true;
  private readonly anchorOut = { x: 0, y: 0, angle: 0 };

  constructor(
    private readonly sk: Skeleton,
    bones: number[],
    presets: Record<string, PhysicsPreset>
  ) {
    const n = bones.length;
    this.n = n;
    this.bones = Int32Array.from(bones);
    this.parentSlot = new Int32Array(n);
    const f = () => new Float64Array(n);
    this.dirX = f();
    this.dirY = f();
    this.len = f();
    this.stiffness = f();
    this.gravity = f();
    this.drag = f();
    this.windPush = f();
    this.maxAngle = f();
    this.tipX = f();
    this.tipY = f();
    this.velX = f();
    this.velY = f();
    this.jointX = f();
    this.jointY = f();
    this.angle = f();
    this.prevX = f();
    this.prevY = f();
    this.prevAngle = f();
    this.nowX = f();
    this.nowY = f();
    this.nowAngle = f();
    this.offX = f();
    this.offY = f();
    this.rho = f();
    bones.forEach((b, k) => {
      this.parentSlot[k] = bones.indexOf(sk.parent[b]);
      const L = sk.length[b];
      this.len[k] = L;
      this.dirX[k] = (sk.tipX[b] - sk.restX[b]) / L;
      this.dirY[k] = (sk.tipY[b] - sk.restY[b]) / L;
      const preset = presets[sk.physicsName[b]!];
      this.stiffness[k] = Math.max(0, preset.stiffness);
      this.gravity[k] = Math.max(0, preset.gravity);
      this.drag[k] = Math.min(1, Math.max(0, preset.drag));
      this.windPush[k] = preset.wind;
      this.maxAngle[k] = Math.max(0, preset.maxAngle);
    });
  }

  /** Puts every bone back at rest (as its parent holds it) on the next step. */
  public reset(): void {
    this.needsReset = true;
  }

  public translate(dx: number, dy: number): void {
    for (let k = 0; k < this.n; k++) {
      this.tipX[k] += dx;
      this.tipY[k] += dy;
      this.jointX[k] += dx;
      this.jointY[k] += dy;
      this.prevX[k] += dx;
      this.prevY[k] += dy;
    }
  }

  public step(frame: SkeletonFrame): void {
    const sk = this.sk;
    const n = this.n;
    for (let k = 0; k < n; k++) {
      const b = this.bones[k];
      this.rho[k] = sk.channelRotate(b);
      if (this.parentSlot[k] < 0) {
        sk.anchor(b, this.anchorOut);
        this.nowX[k] = this.anchorOut.x + frame.offsetX;
        this.nowY[k] = this.anchorOut.y + frame.offsetY;
        this.nowAngle[k] = this.anchorOut.angle;
      } else {
        sk.offsetInParent(b, this.anchorOut);
        this.offX[k] = this.anchorOut.x;
        this.offY[k] = this.anchorOut.y;
      }
    }

    if (this.needsReset) {
      this.needsReset = false;
      this.prevX.set(this.nowX);
      this.prevY.set(this.nowY);
      this.prevAngle.set(this.nowAngle);
      this.restAll();
    }

    const dt = Math.min(Math.max(frame.dt, 0), MAX_STEPS / STEP_RATE);
    const steps = Math.ceil(dt * STEP_RATE - 1e-9);
    if (steps > 0) {
      const h = dt / steps;
      for (let s = 1; s <= steps; s++) this.substep(s / steps, h, frame.air);
    } else {
      this.placeJoints();
    }

    let broken = false;
    for (let k = 0; k < n; k++) {
      if (!Number.isFinite(this.tipX[k] + this.tipY[k] + this.velX[k] + this.velY[k] + this.angle[k])) broken = true;
    }
    this.prevX.set(this.nowX);
    this.prevY.set(this.nowY);
    this.prevAngle.set(this.nowAngle);
    if (broken) this.restAll();

    for (let k = 0; k < n; k++) {
      sk.setRigid(this.bones[k], this.jointX[k] - frame.offsetX, this.jointY[k] - frame.offsetY, this.angle[k]);
    }
  }

  /** Every bone at its posed direction as this frame's anchors hold it, still. */
  private restAll(): void {
    for (let k = 0; k < this.n; k++) {
      const p = this.parentSlot[k];
      const phi = p < 0 ? this.nowAngle[k] : this.angle[p];
      this.placeJoint(k, p < 0 ? this.nowX[k] : 0, p < 0 ? this.nowY[k] : 0);
      const a = phi + this.rho[k];
      const c = Math.cos(a);
      const s = Math.sin(a);
      this.angle[k] = a;
      this.tipX[k] = this.jointX[k] + (c * this.dirX[k] - s * this.dirY[k]) * this.len[k];
      this.tipY[k] = this.jointY[k] + (s * this.dirX[k] + c * this.dirY[k]) * this.len[k];
      this.velX[k] = 0;
      this.velY[k] = 0;
    }
  }

  /** Joints for this frame without simulating (a frame of no time). */
  private placeJoints(): void {
    for (let k = 0; k < this.n; k++) {
      const p = this.parentSlot[k];
      this.placeJoint(k, p < 0 ? this.nowX[k] : 0, p < 0 ? this.nowY[k] : 0);
    }
  }

  /** Sets bone k's joint: (x, y) for a chain root, else where its parent's turn puts it. */
  private placeJoint(k: number, x: number, y: number): void {
    const p = this.parentSlot[k];
    if (p < 0) {
      this.jointX[k] = x;
      this.jointY[k] = y;
      return;
    }
    const c = Math.cos(this.angle[p]);
    const s = Math.sin(this.angle[p]);
    this.jointX[k] = this.jointX[p] + c * this.offX[k] - s * this.offY[k];
    this.jointY[k] = this.jointY[p] + s * this.offX[k] + c * this.offY[k];
  }

  private substep(alpha: number, h: number, air: number): void {
    for (let k = 0; k < this.n; k++) {
      const p = this.parentSlot[k];
      // The joint, and the turn of the parent (phi) that the rest direction rides on.
      const lastX = this.jointX[k];
      const lastY = this.jointY[k];
      let phi: number;
      if (p < 0) {
        this.placeJoint(
          k,
          this.prevX[k] + (this.nowX[k] - this.prevX[k]) * alpha,
          this.prevY[k] + (this.nowY[k] - this.prevY[k]) * alpha
        );
        phi = this.prevAngle[k] + wrapAngle(this.nowAngle[k] - this.prevAngle[k]) * alpha;
      } else {
        this.placeJoint(k, 0, 0);
        phi = this.angle[p];
      }
      const jx = this.jointX[k];
      const jy = this.jointY[k];
      const jointVX = (jx - lastX) / h;
      const jointVY = (jy - lastY) / h;

      const L = this.len[k];
      const dx0 = this.dirX[k];
      const dy0 = this.dirY[k];
      const posed = phi + this.rho[k];
      const pc = Math.cos(posed);
      const ps = Math.sin(posed);
      const px = pc * dx0 - ps * dy0;
      const py = ps * dx0 + pc * dy0;
      const x = this.tipX[k];
      const y = this.tipY[k];
      const K = this.stiffness[k];
      const G = this.gravity[k];
      const ax = K * (jx + px * L - x) + G * (jx + dx0 * L - x) + this.windPush[k] * L * air;
      const ay = K * (jy + py * L - y) + G * (jy + dy0 * L - y);
      const keep = Math.pow(1 - this.drag[k], h * DRAG_FRAME_RATE);
      const vx = jointVX + (this.velX[k] - jointVX) * keep + ax * h;
      const vy = jointVY + (this.velY[k] - jointVY) * keep + ay * h;
      const rx = x + vx * h - jx;
      const ry = y + vy * h - jy;

      // Back to the bone's length, within maxAngle of where the parent holds it.
      const limit = this.maxAngle[k];
      const delta = Math.max(-limit, Math.min(limit, Math.atan2(px * ry - py * rx, px * rx + py * ry)));
      const a = posed + delta;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const nx = jx + (c * dx0 - s * dy0) * L;
      const ny = jy + (s * dx0 + c * dy0) * L;
      this.velX[k] = (nx - x) / h;
      this.velY[k] = (ny - y) / h;
      this.tipX[k] = nx;
      this.tipY[k] = ny;
      this.angle[k] = a;
    }
  }
}
