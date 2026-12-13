import type { BlinkSpec, SaccadeSpec } from './schema';

/** Seconds from the end of a blink to the start of the second blink of a double blink. */
const DOUBLE_BLINK_GAP = 0.14;
/** The time left for a blink is never set below this, so blinks do not run into each other. */
const MIN_WAIT = 0.05;
/**
 * A turn counts toward a blink by how far the head aims from an exponential trail
 * of where it aimed, with this time constant: a slow turn drags the trail along
 * and never gets far from it, a fast one does.
 */
const TURN_TRAIL = 0.3;

/**
 * Saccade timing [Ruhland 2015 §3.1; Bahill 1975]: a jump of 5-10 degrees takes
 * 30-40 ms and one of 30 degrees under 100 ms; the eyes' gaze limit is taken as
 * about 30 degrees, so a jump lasts SACCADE_BASE plus SACCADE_PER_LIMIT per limit
 * it covers. A new saccade waits at least SACCADE_REFRACTORY after the last.
 */
const SACCADE_BASE = 0.025;
const SACCADE_PER_LIMIT = 0.035;
const SACCADE_REFRACTORY = 0.15;
/**
 * Between saccades the eyes pursue a moving target smoothly up to this speed, in
 * gaze limits per second (about 45 degrees/s); a target that runs further ahead
 * than CATCH_UP (in limits, about 4.5 degrees) gets a catch-up saccade.
 */
const PURSUIT_SPEED = 1.5;
const CATCH_UP = 0.15;
/** Idle saccades are mostly sideways: their vertical reach is this share of the horizontal. */
const VERTICAL_SHARE = 0.5;

type BlinkPhase = 'wait' | 'close' | 'hold' | 'open';

/** A standard normal sample from two uniform ones (Box-Muller). */
function normal(random: () => number): number {
  const u = 1 - random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}

/**
 * The automatic blink. Blinks start at log-normal intervals (start to start, as
 * blink rates are counted) about a mean that is shorter while talking; each
 * closes quickly, holds, and opens about twice as slowly, easing out. Some are
 * followed at once by a second, and a fast head turn larger than `turn` fires
 * one as it starts (a gaze-evoked blink).
 */
export class Blinker {
  private phase: BlinkPhase = 'wait';
  /** Seconds into the current phase. */
  private elapsed = 0;
  /** Seconds until the next blink starts, counted through the blink under way. */
  private untilNext: number;
  private talking = false;
  /** The blink under way, or the next, is the second of a double blink. */
  private second = false;
  private trailYaw = Number.NaN;
  private trailPitch = Number.NaN;
  private readonly hold: number;

  constructor(
    private readonly spec: BlinkSpec,
    private readonly random: () => number = Math.random
  ) {
    this.untilNext = spec.first;
    this.hold = spec.hold ?? 0;
  }

  /** How closed the eyes are now, 0..1. */
  public get closure(): number {
    const u = this.elapsed;
    switch (this.phase) {
      case 'close': {
        const t = Math.min(1, u / this.spec.close);
        return t * t * (3 - 2 * t);
      }
      case 'hold':
        return 1;
      case 'open': {
        const t = 1 - Math.min(1, u / this.spec.open);
        return t * t;
      }
      default:
        return 0;
    }
  }

  /** Starts a blink now, unless one is under way, and picks when the next one starts. */
  public trigger(): void {
    if (this.phase !== 'wait') return;
    this.phase = 'close';
    this.elapsed = 0;
    this.second = !this.second && this.random() < this.spec.doubleChance;
    const length = this.spec.close + this.hold + this.spec.open;
    this.untilNext = length + (this.second ? DOUBLE_BLINK_GAP : Math.max(MIN_WAIT, this.nextInterval() - length));
  }

  /**
   * Feeds where the head aims this frame (head.yaw, head.pitch units). A turn
   * that gets further than `turn` from the trail of where it aimed fires a blink.
   */
  public watchTurn(yaw: number, pitch: number, dt: number): void {
    const limit = this.spec.turn;
    if (limit === undefined) return;
    if (Number.isNaN(this.trailYaw)) {
      this.trailYaw = yaw;
      this.trailPitch = pitch;
      return;
    }
    if (Math.hypot(yaw - this.trailYaw, pitch - this.trailPitch) > limit) {
      this.trigger();
      this.trailYaw = yaw;
      this.trailPitch = pitch;
      return;
    }
    const k = 1 - Math.exp(-Math.max(dt, 0) / TURN_TRAIL);
    this.trailYaw += (yaw - this.trailYaw) * k;
    this.trailPitch += (pitch - this.trailPitch) * k;
  }

  /** Advances by `dt` seconds and returns how closed the eyes are, 0..1. */
  public step(dt: number, talking: boolean): number {
    if (talking !== this.talking) {
      // What is left of the wait scales to the new rate (a double blink's second keeps its time).
      if (this.phase === 'wait' && !this.second) {
        this.untilNext *= this.meanInterval(talking) / this.meanInterval(this.talking);
      }
      this.talking = talking;
    }
    let left = Math.max(dt, 0);
    while (left > 0) {
      if (this.phase === 'wait') {
        if (this.untilNext > left) {
          this.untilNext -= left;
          break;
        }
        left -= Math.max(0, this.untilNext);
        this.trigger();
        continue;
      }
      const length = this.phase === 'close' ? this.spec.close : this.phase === 'hold' ? this.hold : this.spec.open;
      const used = Math.min(left, length - this.elapsed);
      this.elapsed += used;
      this.untilNext -= used;
      left -= used;
      if (this.elapsed < length) break;
      this.elapsed = 0;
      this.phase = this.phase === 'close' ? 'hold' : this.phase === 'hold' ? 'open' : 'wait';
    }
    return this.closure;
  }

  private meanInterval(talking: boolean): number {
    return talking ? (this.spec.talkInterval ?? this.spec.interval) : this.spec.interval;
  }

  /** A log-normal interval with the current mean: median = mean / exp(spread^2 / 2). */
  private nextInterval(): number {
    const s = Math.max(0, this.spec.spread);
    return this.meanInterval(this.talking) * Math.exp(s * normal(this.random) - (s * s) / 2);
  }
}

/**
 * Where the eyes look inside the head, in gaze units (the iris offset). They
 * follow a target smoothly while it moves slowly and jump to it (a saccade) when
 * it gets ahead; at idle they also wander in small saccades between fixations.
 */
export class EyeMotion {
  public x = 0;
  public y = 0;

  private readonly limitX: number;
  private readonly limitY: number;
  /** The idle wander point, in limits, and seconds until the next one. */
  private wanderX = 0;
  private wanderY = 0;
  private fixation: number;
  /** A new wander point waits for its saccade until the last one is far enough behind. */
  private jumpPending = false;
  /** The saccade under way: where it started (limits), how far through, how long it takes. */
  private saccading = false;
  private fromX = 0;
  private fromY = 0;
  private progress = 0;
  private duration = 0;
  private sinceSaccade = SACCADE_REFRACTORY;
  private started = false;

  constructor(
    private readonly spec: SaccadeSpec | undefined,
    limit: [number, number],
    private readonly random: () => number = Math.random
  ) {
    this.limitX = Math.max(limit[0], 1e-9);
    this.limitY = Math.max(limit[1], 1e-9);
    this.fixation = spec ? this.drawFixation() : Infinity;
  }

  /**
   * Advances by `dt` toward the target (tx, ty), gaze units. `idle` (0..1) is how
   * much of the idle wander shows: 0 while a tracked face drives the eyes.
   */
  public step(dt: number, tx: number, ty: number, idle: number): void {
    const step = Math.max(dt, 0);
    if (this.spec && idle > 0) {
      this.fixation -= step;
      if (this.fixation <= 0) {
        this.wander();
        this.fixation = this.drawFixation();
        this.jumpPending = true;
      }
    }
    const goalX = tx / this.limitX + this.wanderX * idle;
    const goalY = ty / this.limitY + this.wanderY * idle;
    let nx = this.x / this.limitX;
    let ny = this.y / this.limitY;
    if (!this.started) {
      this.started = true;
      nx = goalX;
      ny = goalY;
    } else if (this.saccading) {
      this.progress += step / this.duration;
    } else {
      this.sinceSaccade += step;
      const gap = Math.hypot(goalX - nx, goalY - ny);
      if ((this.jumpPending || gap > CATCH_UP) && this.sinceSaccade >= SACCADE_REFRACTORY && gap > 0) {
        this.saccading = true;
        this.jumpPending = false;
        this.fromX = nx;
        this.fromY = ny;
        this.duration = SACCADE_BASE + SACCADE_PER_LIMIT * gap;
        this.progress = step / this.duration;
      } else if (gap > 0) {
        const k = Math.min(1, (PURSUIT_SPEED * step) / gap);
        nx += (goalX - nx) * k;
        ny += (goalY - ny) * k;
      }
    }
    if (this.saccading) {
      // The jump lands on the target as it is now, even if it moved meanwhile.
      const t = Math.min(1, this.progress);
      const e = t * t * (3 - 2 * t);
      nx = this.fromX + (goalX - this.fromX) * e;
      ny = this.fromY + (goalY - this.fromY) * e;
      if (this.progress >= 1) {
        this.saccading = false;
        this.sinceSaccade = 0;
      }
    }
    this.x = nx * this.limitX;
    this.y = ny * this.limitY;
  }

  /** Picks the next idle fixation point: a jump within `amplitude`, staying within its max of the middle. */
  private wander(): void {
    const [min, max] = this.spec!.amplitude;
    const a = min + this.random() * (max - min);
    const angle = 2 * Math.PI * this.random();
    const dx = Math.cos(angle) * a;
    const dy = Math.sin(angle) * a * VERTICAL_SHARE;
    let x = this.wanderX + dx;
    let y = this.wanderY + dy;
    if (Math.hypot(x, y) > max) {
      // Jump back toward the middle instead.
      x = this.wanderX - dx;
      y = this.wanderY - dy;
      const r = Math.hypot(x, y);
      if (r > max) {
        x *= max / r;
        y *= max / r;
      }
    }
    this.wanderX = x;
    this.wanderY = y;
  }

  /** Fixation length: exponential above the shortest (mean a third of the way to the longest), cut at the longest. */
  private drawFixation(): number {
    const [min, max] = this.spec!.fixation;
    const span = Math.max(0, max - min);
    if (span === 0) return min;
    const mean = span / 3;
    return min - mean * Math.log(1 - this.random() * (1 - Math.exp(-span / mean)));
  }
}
