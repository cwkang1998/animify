import { describe, expect, it } from 'vitest';
import type { FaceDrive } from '../rig/faceDrive';
import { FaceSolver, NO_CALIBRATION, poseFromMatrix, type Calibration, type SolverReadout } from './faceSolver';
import type { RawFace } from './faceTracker';

const FPS = 30;
const DEG = Math.PI / 180;

/** Head pose in camera image terms, degrees: nose toward image right, nose up, counter-clockwise tilt. */
interface Pose {
  yaw?: number;
  pitch?: number;
  roll?: number;
}

/**
 * MediaPipe's facial transformation matrix (column-major, camera x right, y up,
 * z toward the camera) for a head turned, nodded and tilted by `pose`.
 */
function headMatrix({ yaw = 0, pitch = 0, roll = 0 }: Pose): number[] {
  const [y, p, r] = [yaw * DEG, pitch * DEG, roll * DEG];
  const ry = [Math.cos(y), 0, Math.sin(y), 0, 1, 0, -Math.sin(y), 0, Math.cos(y)];
  const rx = [1, 0, 0, 0, Math.cos(p), Math.sin(p), 0, -Math.sin(p), Math.cos(p)]; // nose up for p > 0
  const rz = [Math.cos(r), -Math.sin(r), 0, Math.sin(r), Math.cos(r), 0, 0, 0, 1];
  const rot = mul3(ry, mul3(rx, rz));
  const out = new Array<number>(16).fill(0);
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) out[col * 4 + row] = rot[row * 3 + col];
  out[12] = 1.5;
  out[13] = -2;
  out[14] = -45;
  out[15] = 1;
  return out;
}

function mul3(a: number[], b: number[]): number[] {
  const out = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) out[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
  return out;
}

/** A relaxed face: eyes open (blink score a little above zero, as MediaPipe gives), mouth closed. */
const RELAXED: Record<string, number> = { eyeBlinkLeft: 0.18, eyeBlinkRight: 0.22, jawOpen: 0.04, browInnerUp: 0.05 };

/** The performer's resting head: camera mounted a bit to the side and above the face. */
const REST_POSE: Pose = { yaw: 6, pitch: -8, roll: 2 };

function face(pose: Pose = REST_POSE, shapes: Record<string, number> = {}): RawFace {
  return { matrix: headMatrix(pose), blendshapes: { ...RELAXED, ...shapes }, landmarks: [] };
}

/** Drives a solver through simulated time at 30 fps. */
class Session {
  public readonly solver = new FaceSolver();
  public timeMs = 1000;
  public last!: SolverReadout;

  public frame(raw: RawFace | null): SolverReadout {
    this.timeMs += 1000 / FPS;
    this.last = this.solver.update(raw, this.timeMs);
    return this.last;
  }

  /** Feeds `seconds` of `raw` (or `raw(t)`), returning every readout. */
  public hold(seconds: number, raw: RawFace | null | ((t: number) => RawFace | null)): SolverReadout[] {
    const out: SolverReadout[] = [];
    const n = Math.round(seconds * FPS);
    for (let i = 0; i < n; i++) out.push(this.frame(typeof raw === 'function' ? raw(i / FPS) : raw));
    return out;
  }
}

function settled(): Session {
  const s = new Session();
  s.hold(5, face());
  return s;
}

function expectNeutral(d: FaceDrive): void {
  expect(Math.abs(d.yaw), 'yaw').toBeLessThan(0.03);
  expect(Math.abs(d.pitch), 'pitch').toBeLessThan(0.03);
  expect(Math.abs(d.roll), 'roll').toBeLessThan(0.02);
  for (const key of ['eyeOpen', 'eyeOpenL', 'eyeOpenR'] as const) {
    expect(d[key], key).toBeGreaterThan(0.95);
    expect(d[key], key).toBeLessThan(1.05);
  }
  expect(d.mouthOpen, 'mouthOpen').toBeLessThan(0.03);
  for (const key of ['mouthWide', 'mouthForm', 'mouthShiftX', 'smile'] as const) expect(Math.abs(d[key]), key).toBeLessThan(0.05);
  expect(Math.abs(d.browRaise), 'browRaise').toBeLessThan(0.05);
  expect(Math.abs(d.gazeX), 'gazeX').toBeLessThan(0.05);
  expect(Math.abs(d.gazeY), 'gazeY').toBeLessThan(0.05);
}

function expectInRange(d: FaceDrive): void {
  for (const value of Object.values(d)) expect(Number.isFinite(value)).toBe(true);
  expect(d.weight).toBeGreaterThanOrEqual(0);
  expect(d.weight).toBeLessThanOrEqual(1);
  for (const key of ['yaw', 'pitch', 'browRaise', 'gazeX', 'gazeY', 'mouthWide', 'mouthForm', 'mouthShiftX'] as const) {
    expect(d[key], key).toBeGreaterThanOrEqual(-1);
    expect(d[key], key).toBeLessThanOrEqual(1);
  }
  for (const key of ['mouthOpen', 'smile'] as const) {
    expect(d[key], key).toBeGreaterThanOrEqual(0);
    expect(d[key], key).toBeLessThanOrEqual(1);
  }
  // 0 = closed, 1 = open, "a little above 1" = wide.
  for (const key of ['eyeOpen', 'eyeOpenL', 'eyeOpenR'] as const) {
    expect(d[key], key).toBeGreaterThanOrEqual(0);
    expect(d[key], key).toBeLessThanOrEqual(1.2);
  }
}

describe('poseFromMatrix', () => {
  it('reads turn, nod and tilt in camera image terms', () => {
    const turned = poseFromMatrix(headMatrix({ yaw: 20 }));
    expect(turned.yaw).toBeCloseTo(20 * DEG, 6);
    expect(turned.pitch).toBeCloseTo(0, 6);
    expect(poseFromMatrix(headMatrix({ pitch: 15 })).pitch).toBeCloseTo(15 * DEG, 6);
    expect(poseFromMatrix(headMatrix({ roll: 10 })).roll).toBeCloseTo(10 * DEG, 6);
  });

  it('gives the same angles for a row-major matrix', () => {
    const m = headMatrix({ yaw: -12, pitch: 7, roll: 3 });
    const rowMajor = new Array<number>(16);
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) rowMajor[r * 4 + c] = m[c * 4 + r];
    const a = poseFromMatrix(m);
    const b = poseFromMatrix(rowMajor);
    expect(b.yaw).toBeCloseTo(a.yaw, 9);
    expect(b.pitch).toBeCloseTo(a.pitch, 9);
    expect(b.roll).toBeCloseTo(a.roll, 9);
  });
});

describe('FaceSolver', () => {
  it('learns the resting face within a couple of seconds and then drives a neutral puppet', () => {
    const s = new Session();
    const first = s.frame(face());
    expect(first.found).toBe(true);
    expect(first.learning).toBe(true);
    s.hold(2.5, face());
    expect(s.last.learning).toBe(false);
    expect(s.solver.hasCalibration).toBe(true);
    expectNeutral(s.last.drive);
    expect(s.last.drive.weight).toBeGreaterThan(0.99);
    expect(Math.abs(s.last.yawDeg)).toBeLessThan(0.5);
  });

  it('is neutral at once for a face that matches the default calibration', () => {
    const s = new Session();
    s.hold(0.3, face({}, { eyeBlinkLeft: 0.08, eyeBlinkRight: 0.08, jawOpen: 0, browInnerUp: 0 }));
    expectNeutral(s.last.drive);
  });

  it('mirrored (default): turning to your own right turns her toward screen right', () => {
    const s = settled();
    // Your right is image left in the unmirrored camera.
    s.hold(0.6, face({ ...REST_POSE, yaw: REST_POSE.yaw! - 20 }));
    expect(s.last.drive.yaw).toBeGreaterThan(0.5);
    expect(s.last.drive.yaw).toBeLessThan(0.75);
    expect(s.last.yawDeg).toBeCloseTo(-20, 0);
  });

  it('unmirrored: the nose toward image right turns her toward screen right', () => {
    const s = new Session();
    s.solver.settings.mirror = false;
    s.hold(5, face());
    s.hold(0.6, face({ ...REST_POSE, yaw: REST_POSE.yaw! + 20 }));
    expect(s.last.drive.yaw).toBeGreaterThan(0.5);
  });

  it('nodding up raises her head; tilting follows the mirror', () => {
    const up = settled();
    up.hold(0.6, face({ ...REST_POSE, pitch: REST_POSE.pitch! + 12 }));
    expect(up.last.drive.pitch).toBeGreaterThan(0.4);

    // A counter-clockwise tilt in the camera is clockwise in the mirror.
    const tilt = settled();
    tilt.hold(0.6, face({ ...REST_POSE, roll: REST_POSE.roll! + 15 }));
    expect(tilt.last.drive.roll).toBeLessThan(-12 * DEG);
    expect(tilt.last.drive.roll).toBeGreaterThan(-18 * DEG);
  });

  it('a turn past the configured range is a full turn, not more', () => {
    const s = settled();
    s.hold(0.6, face({ ...REST_POSE, yaw: REST_POSE.yaw! - 70 }));
    expect(s.last.drive.yaw).toBeCloseTo(1, 3);
    expect(s.last.drive.yaw).toBeLessThanOrEqual(1);
  });

  it('keeps up with a brisk turn', () => {
    // A steady 60 degrees a second (from rest, toward image left so the mirrored
    // puppet turns right): the drive should trail the head by about one frame.
    const s = settled();
    const readouts = s.hold(0.4, (t) => face({ ...REST_POSE, yaw: REST_POSE.yaw! - 60 * t }));
    const t = 0.4 - 1 / FPS;
    const actual = (60 * t) / 32;
    const lagSeconds = (actual - readouts[readouts.length - 1].drive.yaw) / (60 / 32);
    expect(lagSeconds).toBeLessThan(0.04);
    expect(lagSeconds).toBeGreaterThan(-0.01);
  });

  it('eases into the end of the range instead of stopping dead', () => {
    // The default range is 32 degrees: 24 is three quarters, 32 the whole range.
    const at = (deg: number) => {
      const s = settled();
      s.hold(0.6, face({ ...REST_POSE, yaw: REST_POSE.yaw! - deg }));
      return s.last.drive.yaw;
    };
    expect(at(16)).toBeCloseTo(0.5, 2);
    const threeQuarters = at(24);
    const whole = at(32);
    const past = at(40);
    expect(threeQuarters).toBeGreaterThan(0.72);
    expect(whole).toBeGreaterThan(threeQuarters);
    expect(whole).toBeLessThan(0.97);
    expect(past).toBeGreaterThan(whole);
    expect(past).toBeLessThan(1);
  });

  it('looking toward image right moves her eyes toward screen left when mirrored', () => {
    const s = settled();
    s.hold(0.4, face(REST_POSE, { eyeLookOutLeft: 0.6, eyeLookInRight: 0.6 }));
    expect(s.last.drive.gazeX).toBeLessThan(-0.5);
  });

  it('closes her eyes on a blink and opens her mouth when you talk', () => {
    const s = settled();
    const blink = s.hold(0.15, face(REST_POSE, { eyeBlinkLeft: 0.9, eyeBlinkRight: 0.9 }));
    expect(Math.min(...blink.map((r) => r.drive.eyeOpen))).toBeLessThan(0.2);
    s.hold(0.3, face());
    expect(s.last.drive.eyeOpen).toBeGreaterThan(0.95);
    s.hold(0.3, face(REST_POSE, { jawOpen: 0.45 }));
    expect(s.last.drive.mouthOpen).toBeGreaterThan(0.9);
    s.hold(0.3, face());
    expect(s.last.drive.mouthOpen).toBeLessThan(0.05);
  });

  it('looking down at notes lowers the lids without shutting them, but a real blink still closes them', () => {
    const s = settled();
    const down = { ...REST_POSE, pitch: REST_POSE.pitch! - 15 };
    // MediaPipe scores lowered lids as a partial blink.
    s.hold(0.5, face(down, { eyeBlinkLeft: 0.45, eyeBlinkRight: 0.45 }));
    expect(s.last.drive.eyeOpen).toBeGreaterThan(0.8);
    const blink = s.hold(0.15, face(down, { eyeBlinkLeft: 0.97, eyeBlinkRight: 0.97 }));
    expect(Math.min(...blink.map((r) => r.drive.eyeOpen))).toBeLessThan(0.2);
  });

  it('keeps every output within its documented range for extreme input', () => {
    const s = new Session();
    const all = (v: number) => Object.fromEntries(
      ['eyeBlinkLeft', 'eyeBlinkRight', 'eyeWideLeft', 'eyeWideRight', 'jawOpen', 'mouthSmileLeft', 'mouthSmileRight', 'mouthFrownLeft', 'mouthFrownRight', 'mouthStretchLeft', 'mouthStretchRight', 'mouthPucker', 'mouthFunnel', 'mouthLeft', 'mouthRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight', 'browDownLeft', 'browDownRight', 'eyeLookOutLeft', 'eyeLookInRight', 'eyeLookInLeft', 'eyeLookOutRight', 'eyeLookUpLeft', 'eyeLookUpRight', 'eyeLookDownLeft', 'eyeLookDownRight'].map((k) => [k, v])
    );
    const extremes: RawFace[] = [];
    for (const yaw of [-179, -89, 0, 89, 179])
      for (const pitch of [-89, 0, 89])
        for (const roll of [-179, 0, 179])
          for (const shapes of [all(0), all(1), { eyeLookOutLeft: 1, eyeLookInRight: 1, eyeLookUpLeft: 1, eyeLookUpRight: 1, browInnerUp: 1, browOuterUpLeft: 1, browOuterUpRight: 1, eyeWideLeft: 1, eyeWideRight: 1, eyeBlinkLeft: 1, mouthSmileLeft: 1, mouthSmileRight: 1, mouthStretchLeft: 1, mouthStretchRight: 1, mouthLeft: 1 }, { browDownLeft: 1, browDownRight: 1, eyeLookInLeft: 1, eyeLookOutRight: 1, eyeLookDownLeft: 1, eyeLookDownRight: 1, eyeBlinkRight: 1, mouthFrownLeft: 1, mouthFrownRight: 1, mouthPucker: 1, mouthFunnel: 1, mouthRight: 1 }])
            extremes.push({ matrix: headMatrix({ yaw, pitch, roll }), blendshapes: shapes, landmarks: [] });
    // Jump between extremes every frame, with brief losses, after a settled start.
    s.hold(3, face());
    extremes.forEach((raw, i) => {
      expectInRange(s.frame(raw).drive);
      if (i % 17 === 0) expectInRange(s.frame(null).drive);
    });
    // And hold each kind of extreme long enough for the filters to settle on it.
    for (const raw of extremes.filter((_, i) => i % 11 === 0)) for (const r of s.hold(0.5, raw)) expectInRange(r.drive);
  });

  it('holds through a brief dropout without flicker', () => {
    const s = settled();
    const readouts = [...s.hold(0.1, null), ...s.hold(0.2, face())];
    expect(readouts[0].found).toBe(false);
    for (const r of readouts) expect(r.drive.weight).toBeGreaterThan(0.95);
  });

  it('eases the face out when it is lost, and back in when it returns', () => {
    const s = settled();
    s.hold(0.6, face({ ...REST_POSE, yaw: REST_POSE.yaw! - 15 }));
    const heldYaw = s.last.drive.yaw;
    const lost = s.hold(3, null);
    // It holds the last pose for a moment...
    expect(lost[5].drive.weight).toBeGreaterThan(0.95);
    // ...then fades smoothly, never snapping.
    for (let i = 1; i < lost.length; i++) {
      expect(lost[i].drive.weight).toBeLessThanOrEqual(lost[i - 1].drive.weight);
      expect(lost[i - 1].drive.weight - lost[i].drive.weight).toBeLessThan(0.1);
    }
    expect(lost.some((r) => r.drive.weight > 0.3 && r.drive.weight < 0.7)).toBe(true);
    expect(lost[lost.length - 1].drive.weight).toBe(0);
    // While fading, she keeps the last pose instead of jumping to neutral.
    const fading = lost.find((r) => r.drive.weight < 0.5)!;
    expect(fading.drive.yaw).toBeCloseTo(heldYaw, 6);

    const back = s.hold(0.6, face());
    expect(back[0].found).toBe(true);
    expect(back[0].drive.weight).toBeLessThan(0.5);
    expect(back[back.length - 1].drive.weight).toBeGreaterThan(0.95);
  });

  it('outvotes a glance: the resting face does not move', () => {
    const s = new Session();
    s.hold(30, face());
    const before = { ...s.solver.calibration };
    const glance = s.hold(1, face({ ...REST_POSE, yaw: REST_POSE.yaw! - 30 }));
    expect(glance[glance.length - 1].drive.yaw).toBeGreaterThan(0.8);
    s.hold(1, face());
    expect(Math.abs(s.solver.calibration.yaw - before.yaw)).toBeLessThan(0.3 * DEG);
    expectNeutral(s.last.drive);
  });

  it('follows a sustained shift in posture', () => {
    const s = new Session();
    s.hold(30, face());
    const slouch = { ...REST_POSE, pitch: REST_POSE.pitch! - 10, roll: REST_POSE.roll! - 4 };
    s.hold(40, face(slouch));
    expectNeutral(s.last.drive);
  });

  it('Calibrate takes the current face as the resting face at once, and it sticks', () => {
    const s = settled();
    const leaning = { yaw: REST_POSE.yaw! - 12, pitch: REST_POSE.pitch! + 5, roll: REST_POSE.roll! + 6 };
    s.hold(0.5, face(leaning, { eyeBlinkLeft: 0.1, eyeBlinkRight: 0.1 }));
    expect(Math.abs(s.last.drive.yaw)).toBeGreaterThan(0.3);
    expect(s.solver.calibrate()).toBe(true);
    expectNeutral(s.frame(face(leaning, { eyeBlinkLeft: 0.1, eyeBlinkRight: 0.1 })).drive);
    // The manual pose outweighs the next few seconds of the old posture.
    s.hold(5, face());
    expect(Math.abs(s.solver.calibration.yaw - leaning.yaw * DEG)).toBeLessThan(1 * DEG);
  });

  it('Calibrate refuses when no face is in view', () => {
    const fresh = new FaceSolver();
    expect(fresh.calibrate()).toBe(false);
    const s = settled();
    s.hold(0.5, null);
    expect(s.solver.calibrate()).toBe(false);
  });

  it('with Auto off the resting face stays where it was set', () => {
    const s = new Session();
    s.solver.settings.autoCalibrate = false;
    const saved: Calibration = { ...NO_CALIBRATION, yaw: REST_POSE.yaw! * DEG, pitch: REST_POSE.pitch! * DEG, roll: REST_POSE.roll! * DEG, blinkL: 0.22, blinkR: 0.18, jaw: 0.04 };
    s.solver.setCalibration(saved, true);
    const turned = { ...REST_POSE, yaw: REST_POSE.yaw! - 10 };
    const readouts = s.hold(40, face(turned));
    expect(readouts.every((r) => !r.learning)).toBe(true);
    expect(s.solver.calibration).toEqual(saved);
    expect(s.last.drive.yaw).toBeCloseTo(10 / 32, 2);
  });
});

describe('FaceSolver mouth shape and single eyes', () => {
  /** What MediaPipe scores on some relaxed faces: a slight smile, pout and sideways set of the lips. */
  const RESTING_MOUTH = {
    mouthSmileLeft: 0.18,
    mouthSmileRight: 0.12,
    mouthFrownLeft: 0.03,
    mouthPucker: 0.14,
    mouthFunnel: 0.04,
    mouthStretchLeft: 0.06,
    mouthStretchRight: 0.04,
    mouthLeft: 0.07,
  };

  /** Holds `shapes` on the relaxed face for long enough to settle, returning the last drive. */
  function pose(s: Session, shapes: Record<string, number>, seconds = 0.4): FaceDrive {
    s.hold(seconds, face(REST_POSE, shapes));
    return s.last.drive;
  }

  it('learns a relaxed mouth that scores a little of everything as neutral', () => {
    const s = new Session();
    s.hold(5, face(REST_POSE, RESTING_MOUTH));
    expectNeutral(s.last.drive);
    // Measured from that rest, a pucker still rounds her lips.
    expect(pose(s, { ...RESTING_MOUTH, mouthPucker: 0.6 }).mouthWide).toBeLessThan(-0.5);
    // Calibrate takes the same face as neutral at once.
    pose(s, RESTING_MOUTH);
    expect(s.solver.calibrate()).toBe(true);
    expectNeutral(s.frame(face(REST_POSE, RESTING_MOUTH)).drive);
  });

  it('rounds her lips on a pucker or an O, and stretches them on an E or a smile', () => {
    const s = settled();
    expect(pose(s, { mouthPucker: 0.45, mouthFunnel: 0.2 }).mouthWide).toBeLessThan(-0.5);
    expect(pose(s, { mouthFunnel: 0.5, jawOpen: 0.3 }).mouthWide).toBeLessThan(-0.3);
    expect(pose(s, { mouthStretchLeft: 0.3, mouthStretchRight: 0.3 }).mouthWide).toBeGreaterThan(0.4);
    expect(pose(s, { mouthSmileLeft: 0.6, mouthSmileRight: 0.6 }).mouthWide).toBeGreaterThan(0.4);
    // Width is its own channel: a pucker moves neither the corners nor the jaw.
    expect(Math.abs(pose(s, { mouthPucker: 0.6 }).mouthForm)).toBeLessThan(0.02);
    expect(s.last.drive.mouthOpen).toBeLessThan(0.03);
  });

  it('turns the corners up on a smile and down on a frown', () => {
    const s = settled();
    const smiling = pose(s, { mouthSmileLeft: 0.6, mouthSmileRight: 0.6 });
    expect(smiling.mouthForm).toBeGreaterThan(0.5);
    expect(smiling.smile).toBeCloseTo(smiling.mouthForm, 6);
    const frowning = pose(s, { mouthFrownLeft: 0.4, mouthFrownRight: 0.4 }, 0.8);
    expect(frowning.mouthForm).toBeLessThan(-0.5);
    expect(frowning.smile).toBe(0);
    // A frown does not narrow the lips.
    expect(Math.abs(frowning.mouthWide)).toBeLessThan(0.05);
  });

  it('shifts her mouth the way yours goes in the mirror, and the other way without it', () => {
    const mirrored = settled();
    // Lips moved to your own right: screen right in the mirror.
    expect(pose(mirrored, { mouthRight: 0.4 }).mouthShiftX).toBeGreaterThan(0.4);
    expect(pose(mirrored, { mouthLeft: 0.4 }).mouthShiftX).toBeLessThan(-0.4);

    const plain = new Session();
    plain.solver.settings.mirror = false;
    plain.hold(5, face());
    // Your right is image left, which is screen left without the mirror.
    expect(pose(plain, { mouthRight: 0.4 }).mouthShiftX).toBeLessThan(-0.4);
  });

  it('winks the eye on your side of the mirror, and only that eye', () => {
    const wink = (s: Session, shapes: Record<string, number>) => {
      const readouts = s.hold(0.3, face(REST_POSE, shapes));
      return {
        minL: Math.min(...readouts.map((r) => r.drive.eyeOpenL)),
        minR: Math.min(...readouts.map((r) => r.drive.eyeOpenR)),
      };
    };
    const mirrored = settled();
    // Your left eye is on the viewer's left in the mirror.
    const left = wink(mirrored, { eyeBlinkLeft: 0.9 });
    expect(left.minL).toBeLessThan(0.1);
    expect(left.minR).toBeGreaterThan(0.95);
    mirrored.hold(0.4, face());
    const right = wink(mirrored, { eyeBlinkRight: 0.9 });
    expect(right.minR).toBeLessThan(0.1);
    expect(right.minL).toBeGreaterThan(0.95);

    const plain = new Session();
    plain.solver.settings.mirror = false;
    plain.hold(5, face());
    // Without the mirror your left eye is on image right.
    const unmirrored = wink(plain, { eyeBlinkLeft: 0.9 });
    expect(unmirrored.minR).toBeLessThan(0.1);
    expect(unmirrored.minL).toBeGreaterThan(0.95);
  });

  it('does not flutter the eyes for a blink score hovering between 0.3 and 0.45', () => {
    const s = settled();
    const hovering = (t: number) => {
      const blink = 0.375 + 0.075 * Math.sin(2 * Math.PI * 3 * t);
      return face(REST_POSE, { eyeBlinkLeft: blink, eyeBlinkRight: blink });
    };
    for (const r of s.hold(2, hovering)) {
      expect(r.drive.eyeOpenL).toBeGreaterThan(0.6);
      expect(r.drive.eyeOpenR).toBeGreaterThan(0.6);
    }
  });

  it('once shut, keeps an eye shut until it is clearly open again', () => {
    const s = settled();
    s.hold(0.15, face(REST_POSE, { eyeBlinkLeft: 0.9, eyeBlinkRight: 0.9 }));
    // The same half-open score that leaves an open eye open leaves a shut eye shut.
    const halfOpen = s.hold(0.5, face(REST_POSE, { eyeBlinkLeft: 0.45, eyeBlinkRight: 0.45 }));
    for (const r of halfOpen.slice(3)) expect(Math.max(r.drive.eyeOpenL, r.drive.eyeOpenR)).toBeLessThan(0.1);
    s.hold(0.3, face(REST_POSE, { eyeBlinkLeft: 0.3, eyeBlinkRight: 0.3 }));
    expect(s.last.drive.eyeOpenL).toBeGreaterThan(0.9);
    expect(s.last.drive.eyeOpenR).toBeGreaterThan(0.9);
  });
});
