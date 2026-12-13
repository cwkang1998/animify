import type { Calibration, FaceMeasure } from './faceSolver';

/** At most one sample per this many milliseconds, so the window spans real time. */
const SAMPLE_INTERVAL_MS = 200;
/** 150 samples at 5 per second: the last 30 seconds. */
const WINDOW = 150;
/** Frames where the head turns faster than this (radians per second) are not resting. */
const MAX_REST_SPEED = 0.5;

/**
 * Where in each value's spread the resting value sits. Most values use the median.
 * Blinks are brief, so the resting eye sits a little below the median; the mouth
 * is open much of the time while talking, so its rest is lower still. Smiles come
 * and go far more often than frowns, so the resting mouth form sits below the median.
 */
const PERCENTILE: Record<keyof Calibration, number> = {
  yaw: 0.5,
  pitch: 0.5,
  roll: 0.5,
  blinkL: 0.4,
  blinkR: 0.4,
  jaw: 0.2,
  mouthWide: 0.5,
  mouthForm: 0.35,
  mouthShiftX: 0.5,
  brow: 0.5,
  gazeX: 0.5,
  gazeY: 0.5,
};
const KEYS = Object.keys(PERCENTILE) as Array<keyof Calibration>;

/** The resting-face values of one frame. */
export function restOf(m: FaceMeasure): Calibration {
  const out = {} as Calibration;
  for (const key of KEYS) out[key] = m[key];
  return out;
}

/**
 * Learns the performer's resting face from how they hold it most of the time: the
 * typical pose over the last half minute of steady frames. A look away, a nod or
 * a laugh is outvoted, and if they shift in their chair the rest follows.
 */
export class RestPoseLearner {
  private samples: Calibration[] = [];
  private lastSampleMs = -Infinity;
  private prev: { m: FaceMeasure; timeMs: number } | null = null;

  public get count(): number {
    return this.samples.length;
  }

  public clear(): void {
    this.samples = [];
    this.prev = null;
    this.lastSampleMs = -Infinity;
  }

  /** Counts `pose` as `n` resting samples (a manual calibration outweighs the next few seconds). */
  public seed(pose: Calibration, n: number): void {
    for (let i = 0; i < n; i++) this.push({ ...pose });
  }

  /** Offers one tracked frame. Only steady frames, a few per second, are kept. */
  public add(m: FaceMeasure, timeMs: number): void {
    const prev = this.prev;
    this.prev = { m, timeMs };
    if (!prev || timeMs - this.lastSampleMs < SAMPLE_INTERVAL_MS) return;
    const dt = Math.max((timeMs - prev.timeMs) / 1000, 1e-3);
    const speed = (Math.abs(m.yaw - prev.m.yaw) + Math.abs(m.pitch - prev.m.pitch) + Math.abs(m.roll - prev.m.roll)) / dt;
    if (speed > MAX_REST_SPEED) return;
    this.lastSampleMs = timeMs;
    this.push(restOf(m));
  }

  /** The resting face the samples so far point to, or null before the first one. */
  public estimate(): Calibration | null {
    if (this.samples.length === 0) return null;
    const out = {} as Calibration;
    const values = new Array<number>(this.samples.length);
    for (const key of KEYS) {
      for (let i = 0; i < this.samples.length; i++) values[i] = this.samples[i][key];
      values.sort((a, b) => a - b);
      out[key] = values[Math.min(values.length - 1, Math.floor(PERCENTILE[key] * values.length))];
    }
    return out;
  }

  private push(sample: Calibration): void {
    this.samples.push(sample);
    if (this.samples.length > WINDOW) this.samples.shift();
  }
}
