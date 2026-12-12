import * as THREE from 'three';
import { softLimit, type FaceDrive } from '../rig/faceDrive';
import type { RawFace } from './faceTracker';
import { OneEuroFilter } from './oneEuro';
import { RestPoseLearner } from './restPose';

const { clamp, lerp, smoothstep, radToDeg, degToRad } = THREE.MathUtils;

/** What the performer can tune. Saved with the rest of the studio settings. */
export interface TrackingSettings {
  /** Mirror the performer, like a mirror (the usual VTuber setup). */
  mirror: boolean;
  /** Degrees of head turn that turn her head all the way. */
  yawRange: number;
  /** Degrees of nod that tilt her head all the way up or down. */
  pitchRange: number;
  /** Multiplies the head tilt. */
  rollGain: number;
  /** Blink score (0..1) at which an eye counts as fully shut. */
  eyeCloseAt: number;
  /** Multiplies how far the mouth opens. */
  mouthGain: number;
  /** Multiplies how far the eyes look around. */
  gazeGain: number;
  /** 0 = raw and twitchy, 1 = very smooth but laggy. */
  smoothing: number;
  /** Learn the resting face from how the performer sits, instead of only from Calibrate. */
  autoCalibrate: boolean;
}

export const DEFAULT_TRACKING: TrackingSettings = {
  mirror: true,
  yawRange: 32,
  pitchRange: 22,
  rollGain: 1,
  eyeCloseAt: 0.55,
  mouthGain: 1,
  gazeGain: 1,
  smoothing: 0.5,
  autoCalibrate: true,
};

/** The performer's resting face, learned or captured by Calibrate. Angles in radians, unmirrored. */
export interface Calibration {
  yaw: number;
  pitch: number;
  roll: number;
  blink: number;
  jaw: number;
  brow: number;
  gazeX: number;
  gazeY: number;
}

export const NO_CALIBRATION: Calibration = { yaw: 0, pitch: 0, roll: 0, blink: 0.08, jaw: 0, brow: 0, gazeX: 0, gazeY: 0 };

/** One frame of measurements, in camera image terms (unmirrored, +x image right, +y up). */
export interface FaceMeasure {
  /** Radians the nose points toward image right. */
  yaw: number;
  /** Radians the nose points up. */
  pitch: number;
  /** Radians the head is tilted counter-clockwise in the image. */
  roll: number;
  /** Mean eyeBlink score. */
  blink: number;
  /** Mean eyeWide score. */
  wide: number;
  jaw: number;
  smile: number;
  brow: number;
  /** Where the eyes look, toward image right / up. */
  gazeX: number;
  gazeY: number;
}

/** Readout for the studio's meters: the solved puppet values, plus head angles in degrees. */
export interface SolverReadout {
  found: boolean;
  drive: FaceDrive;
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  /** Still learning the resting face (the first second or so of tracking). */
  learning: boolean;
}

/** Seconds a lost face holds its last pose before easing back to idle. */
const LOST_HOLD = 0.35;
const WEIGHT_IN_RATE = 8;
const WEIGHT_OUT_RATE = 2.5;
/** An eye counts as open up to this much above its resting blink score. */
const EYE_OPEN_MARGIN = 0.1;
/**
 * Looking down lowers the eyelids and MediaPipe scores it as a blink (on real
 * footage the two correlate at 0.95). Per degree of head tilt down past a few
 * degrees, both eye thresholds rise this much, up to the cap, so reading notes
 * shows lowered lids instead of shut eyes while a real blink still closes them.
 */
const LOOK_DOWN_FREE_DEG = 4;
const LOOK_DOWN_LIFT_PER_DEG = 0.03;
const LOOK_DOWN_LIFT_MAX = 0.35;
const GAZE_GAIN = 1.8;
const BROW_GAIN = 2.6;
/**
 * How quickly the resting face follows what the learner sees, in seconds: fast
 * while it has only a few samples and nothing saved, slow once it is settled.
 */
const REST_FOLLOW_FIRST = 0.25;
const REST_FOLLOW_SETTLED = 2.5;
/** Samples before the learned rest counts as settled. */
const REST_SETTLED_AFTER = 8;
/** A manual calibration counts as this many samples (about 10 seconds' worth). */
const MANUAL_WEIGHT = 50;

/**
 * Turns raw tracker frames into a FaceDrive: removes the resting pose, maps the
 * performer's ranges onto the puppet's, mirrors, and filters out jitter.
 */
export class FaceSolver {
  public settings: TrackingSettings = { ...DEFAULT_TRACKING };
  public calibration: Calibration = { ...NO_CALIBRATION };
  /** True once the calibration came from somewhere real (saved, manual or learned). */
  public hasCalibration = false;

  private readonly rest = new RestPoseLearner();
  private lastMeasure: FaceMeasure | null = null;
  private lastTime = 0;
  private lostFor = Infinity;
  private readonly out: FaceDrive = {
    weight: 0,
    yaw: 0,
    pitch: 0,
    roll: 0,
    eyeOpen: 1,
    mouthOpen: 0,
    smile: 0,
    browRaise: 0,
    gazeX: 0,
    gazeY: 0,
  };
  private readonly head = { yaw: new OneEuroFilter(), pitch: new OneEuroFilter(), roll: new OneEuroFilter() };
  private readonly features = {
    eye: new OneEuroFilter(),
    mouth: new OneEuroFilter(),
    smile: new OneEuroFilter(),
    brow: new OneEuroFilter(),
    gazeX: new OneEuroFilter(),
    gazeY: new OneEuroFilter(),
  };

  /** Feeds one tracker frame (null = no face) and returns the puppet's face for it. */
  public update(raw: RawFace | null, timeMs: number): SolverReadout {
    const dt = this.lastTime > 0 ? clamp((timeMs - this.lastTime) / 1000, 1e-3, 0.25) : 1 / 30;
    this.lastTime = timeMs;
    this.tuneFilters();

    const measure = raw ? measureFace(raw) : null;
    if (measure) {
      this.lastMeasure = measure;
      this.lostFor = 0;
      if (this.settings.autoCalibrate) this.learnRest(measure, timeMs, dt);
      this.solve(measure, dt);
      this.out.weight = lerp(this.out.weight, 1, 1 - Math.exp(-WEIGHT_IN_RATE * dt));
    } else {
      this.lostFor += dt;
      if (this.lostFor > LOST_HOLD) {
        this.out.weight = lerp(this.out.weight, 0, 1 - Math.exp(-WEIGHT_OUT_RATE * dt));
        if (this.out.weight < 0.01) {
          this.out.weight = 0;
          this.resetFilters();
        }
      }
    }
    const c = this.calibration;
    const m = this.lastMeasure;
    return {
      found: measure !== null,
      drive: { ...this.out },
      yawDeg: m ? radToDeg(m.yaw - c.yaw) : 0,
      pitchDeg: m ? radToDeg(m.pitch - c.pitch) : 0,
      rollDeg: m ? radToDeg(m.roll - c.roll) : 0,
      learning: this.settings.autoCalibrate && measure !== null && this.rest.count < REST_SETTLED_AFTER && !this.hasCalibration,
    };
  }

  /** Uses a saved calibration as the starting point. */
  public setCalibration(calibration: Calibration, trusted: boolean): void {
    this.calibration = { ...calibration };
    this.hasCalibration = trusted;
  }

  /** Eases the resting face toward what the performer has been doing lately. */
  private learnRest(m: FaceMeasure, timeMs: number, dt: number): void {
    this.rest.add(m, timeMs);
    const target = this.rest.estimate();
    if (!target) return;
    const settled = this.hasCalibration || this.rest.count >= REST_SETTLED_AFTER;
    const k = 1 - Math.exp(-dt / (settled ? REST_FOLLOW_SETTLED : REST_FOLLOW_FIRST));
    const c = this.calibration;
    for (const key of Object.keys(target) as Array<keyof Calibration>) c[key] = lerp(c[key], target[key], k);
    c.blink = clamp(c.blink, 0, 0.45);
    c.jaw = clamp(c.jaw, 0, 0.2);
    if (this.rest.count >= REST_SETTLED_AFTER) this.hasCalibration = true;
  }

  /** Takes the face as it is now as the resting face. Returns false if no face is in view. */
  public calibrate(): boolean {
    if (!this.lastMeasure || this.lostFor > 0.2) return false;
    const m = this.lastMeasure;
    this.calibration = {
      yaw: m.yaw,
      pitch: m.pitch,
      roll: m.roll,
      blink: clamp(m.blink, 0, 0.45),
      jaw: clamp(m.jaw, 0, 0.2),
      brow: m.brow,
      gazeX: m.gazeX,
      gazeY: m.gazeY,
    };
    this.hasCalibration = true;
    // The learner keeps adjusting from here, but this pose outweighs the last few seconds.
    this.rest.clear();
    this.rest.seed(this.calibration, MANUAL_WEIGHT);
    this.resetFilters();
    return true;
  }

  private solve(m: FaceMeasure, dt: number): void {
    const s = this.settings;
    const c = this.calibration;
    const flip = s.mirror ? -1 : 1;
    const out = this.out;

    // Head. In the mirror, turning to your right turns her toward screen right,
    // which is image left in the unmirrored camera.
    // Past the range the head eases into its limit rather than stopping dead.
    out.yaw = clamp(this.head.yaw.filter(softLimit(((m.yaw - c.yaw) * flip) / degToRad(s.yawRange), 1), dt), -1, 1);
    out.pitch = clamp(this.head.pitch.filter(softLimit((m.pitch - c.pitch) / degToRad(s.pitchRange), 1), dt), -1, 1);
    out.roll = this.head.roll.filter((m.roll - c.roll) * flip * s.rollGain, dt);

    // Eyes: open at rest, shut at eyeCloseAt, a little wider than rest on eyeWide.
    const downDeg = Math.max(0, -radToDeg(m.pitch - c.pitch) - LOOK_DOWN_FREE_DEG);
    const lift = Math.min(LOOK_DOWN_LIFT_MAX, downDeg * LOOK_DOWN_LIFT_PER_DEG);
    const openAt = c.blink + EYE_OPEN_MARGIN + lift;
    const closeAt = Math.min(0.95, Math.max(s.eyeCloseAt + lift, openAt + 0.12));
    const shut = smoothstep(m.blink, openAt, closeAt);
    const wide = smoothstep(m.wide, 0.15, 0.6) * 0.15;
    out.eyeOpen = clamp(this.features.eye.filter(1 - shut + wide, dt), 0, 1.15);

    const jaw = Math.max(0, m.jaw - c.jaw) * s.mouthGain;
    out.mouthOpen = clamp(this.features.mouth.filter(smoothstep(jaw, 0.03, 0.38), dt), 0, 1);
    out.smile = clamp(this.features.smile.filter(smoothstep(m.smile, 0.15, 0.6), dt), 0, 1);
    out.browRaise = clamp(this.features.brow.filter((m.brow - c.brow) * BROW_GAIN, dt), -1, 1);

    const gazeGain = GAZE_GAIN * s.gazeGain;
    out.gazeX = clamp(this.features.gazeX.filter((m.gazeX - c.gazeX) * flip * gazeGain, dt), -1, 1);
    out.gazeY = clamp(this.features.gazeY.filter((m.gazeY - c.gazeY) * gazeGain, dt), -1, 1);
  }

  /**
   * Smoothing moves the filters' resting cutoff. A low resting cutoff holds a
   * still face steady; a high beta opens the filter up as soon as the face moves,
   * so turns do not lag (One Euro's intended tuning). Betas are per unit of each
   * channel: yaw and pitch run -1..1, roll is in radians (about a third of that).
   */
  private tuneFilters(): void {
    const sm = clamp(this.settings.smoothing, 0, 1);
    const tune = (f: OneEuroFilter, fast: number, smooth: number, beta: number) => {
      f.minCutoff = lerp(fast, smooth, sm);
      f.beta = beta;
    };
    tune(this.head.yaw, 2.5, 0.5, 4);
    tune(this.head.pitch, 2.5, 0.5, 4);
    tune(this.head.roll, 2.5, 0.5, 12);
    const f = this.features;
    tune(f.eye, 14, 4, 3);
    tune(f.mouth, 8, 2, 3);
    // Brows and smile pick up crosstalk from blinks and talking: hold them steadier.
    tune(f.smile, 3, 0.8, 1);
    tune(f.brow, 3, 0.8, 1);
    tune(f.gazeX, 3, 0.8, 2);
    tune(f.gazeY, 3, 0.8, 2);
  }

  private resetFilters(): void {
    for (const f of [...Object.values(this.head), ...Object.values(this.features)]) f.reset();
  }
}

/** Reads head angles and facial features from one raw frame. */
export function measureFace(raw: RawFace): FaceMeasure {
  const b = raw.blendshapes;
  const v = (name: string) => b[name] ?? 0;
  const pose = raw.matrix ? poseFromMatrix(raw.matrix) : poseFromLandmarks(raw.landmarks);
  return {
    ...pose,
    blink: (v('eyeBlinkLeft') + v('eyeBlinkRight')) / 2,
    wide: (v('eyeWideLeft') + v('eyeWideRight')) / 2,
    jaw: v('jawOpen'),
    smile: (v('mouthSmileLeft') + v('mouthSmileRight')) / 2,
    brow: v('browInnerUp') * 0.5 + (v('browOuterUpLeft') + v('browOuterUpRight')) * 0.25 - (v('browDownLeft') + v('browDownRight')) * 0.5,
    // Blendshape Left/Right are the performer's own sides; their left is image right.
    gazeX: (v('eyeLookOutLeft') + v('eyeLookInRight') - v('eyeLookInLeft') - v('eyeLookOutRight')) / 2,
    gazeY: (v('eyeLookUpLeft') + v('eyeLookUpRight') - v('eyeLookDownLeft') - v('eyeLookDownRight')) / 2,
  };
}

/**
 * Head angles from MediaPipe's facial transformation matrix (canonical face to
 * camera; camera space has x toward image right, y up and z toward the camera).
 * The face's forward axis is the matrix's third column and its up axis the second.
 */
export function poseFromMatrix(data: number[]): Pick<FaceMeasure, 'yaw' | 'pitch' | 'roll'> {
  // MediaPipe packs column-major; the translation (mostly a large -z) shows which.
  const m = Math.abs(data[14]) >= Math.abs(data[11]) ? data : transpose4(data);
  const [fx, fy, fz] = [m[8], m[9], m[10]];
  const [ux, uy] = [m[4], m[5]];
  return {
    yaw: Math.atan2(fx, fz),
    pitch: Math.atan2(fy, Math.hypot(fx, fz)),
    roll: Math.atan2(-ux, uy),
  };
}

/** Rougher head angles from landmarks, used if the matrix is missing. Indices are MediaPipe's mesh. */
export function poseFromLandmarks(lm: RawFace['landmarks']): Pick<FaceMeasure, 'yaw' | 'pitch' | 'roll'> {
  const nose = lm[1];
  const cheekL = lm[234]; // image left
  const cheekR = lm[454]; // image right
  const eyeL = lm[33];
  const eyeR = lm[263];
  const chin = lm[152];
  const brow = lm[168];
  if (!nose || !cheekL || !cheekR || !eyeL || !eyeR || !chin || !brow) return { yaw: 0, pitch: 0, roll: 0 };
  const half = Math.max(1e-4, (cheekR.x - cheekL.x) / 2);
  const yaw = Math.asin(clamp((nose.x - (cheekL.x + cheekR.x) / 2) / half, -1, 1));
  const faceH = Math.max(1e-4, chin.y - brow.y);
  // At rest the nose tip sits about 45% of the way from the brow to the chin.
  const pitch = Math.asin(clamp(((0.45 - (nose.y - brow.y) / faceH) / 0.45) * 0.9, -1, 1));
  // Image y points down, so a tilt that raises the right eye is counter-clockwise.
  const roll = Math.atan2(-(eyeR.y - eyeL.y), eyeR.x - eyeL.x);
  return { yaw, pitch, roll };
}

function transpose4(d: number[]): number[] {
  const t = new Array<number>(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) t[c * 4 + r] = d[r * 4 + c];
  return t;
}
