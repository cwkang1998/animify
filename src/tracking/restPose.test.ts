import { describe, expect, it } from 'vitest';
import type { Calibration, FaceMeasure } from './faceSolver';
import { RestPoseLearner } from './restPose';

const FPS = 30;
const DEG = Math.PI / 180;

/** The performer's relaxed face: camera a little off to one side and above. */
const REST: FaceMeasure = {
  yaw: 4 * DEG,
  pitch: -6 * DEG,
  roll: 1 * DEG,
  blinkL: 0.15,
  blinkR: 0.12,
  eyeWideL: 0,
  eyeWideR: 0,
  jaw: 0.03,
  mouthWide: -0.06,
  mouthForm: 0.08,
  mouthShiftX: 0.02,
  brow: 0.02,
  gazeX: 0.05,
  gazeY: -0.05,
};

/** Tiny deterministic jitter in [-1, 1), like a tracker's noise on a still face. */
function jitter(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

/** Feeds `seconds` of frames from `face(t)` (t in seconds since the start of tracking). */
function play(learner: RestPoseLearner, from: number, seconds: number, face: (t: number) => Partial<FaceMeasure>, fps = FPS): number {
  const rand = jitter(Math.round(from * 1000) + 1);
  const frames = Math.round(seconds * fps);
  for (let i = 0; i < frames; i++) {
    const t = from + i / fps;
    const m = { ...REST, ...face(t) };
    m.yaw += rand() * 0.2 * DEG;
    m.pitch += rand() * 0.2 * DEG;
    m.blinkL += rand() * 0.01;
    m.blinkR += rand() * 0.01;
    m.mouthWide += rand() * 0.01;
    m.mouthForm += rand() * 0.01;
    learner.add(m, t * 1000);
  }
  return from + seconds;
}

function expectNear(actual: Calibration | null, expected: Partial<FaceMeasure>, angleTol = 0.5 * DEG, featureTol = 0.03): void {
  expect(actual).not.toBeNull();
  for (const [key, value] of Object.entries(expected)) {
    const tol = key === 'yaw' || key === 'pitch' || key === 'roll' ? angleTol : featureTol;
    expect(Math.abs(actual![key as keyof Calibration] - (value as number)), key).toBeLessThan(tol);
  }
}

const restOnly = (m: FaceMeasure): Partial<FaceMeasure> => ({
  yaw: m.yaw,
  pitch: m.pitch,
  roll: m.roll,
  blinkL: m.blinkL,
  blinkR: m.blinkR,
  jaw: m.jaw,
  mouthWide: m.mouthWide,
  mouthForm: m.mouthForm,
  mouthShiftX: m.mouthShiftX,
  brow: m.brow,
});

describe('RestPoseLearner', () => {
  it('knows nothing before it has seen a face', () => {
    expect(new RestPoseLearner().estimate()).toBeNull();
  });

  it('reports the resting face after a couple of seconds of steady frames', () => {
    const learner = new RestPoseLearner();
    play(learner, 0, 2, () => ({}));
    expectNear(learner.estimate(), restOnly(REST));
  });

  it('keeps a few samples per second of real time, whatever the camera frame rate', () => {
    const at30 = new RestPoseLearner();
    const at60 = new RestPoseLearner();
    play(at30, 0, 10, () => ({}), 30);
    play(at60, 0, 10, () => ({}), 60);
    expect(at30.count).toBeGreaterThanOrEqual(45);
    expect(at30.count).toBeLessThanOrEqual(51);
    expect(Math.abs(at60.count - at30.count)).toBeLessThanOrEqual(1);
  });

  it('outvotes glances, nods, talking and blinks', () => {
    const learner = new RestPoseLearner();
    play(learner, 0, 30, (t) => {
      const face: Partial<FaceMeasure> = {};
      // A one-second glance at a second monitor every 6 s.
      if (t % 6 < 1) face.yaw = 30 * DEG;
      // A 0.6 s nod down every 6 s, between the glances.
      if (t % 6 >= 3 && t % 6 < 3.6) face.pitch = -25 * DEG;
      // Talking through the middle half of the window, the lips rounding and stretching with the vowels.
      if (t >= 8 && t < 23) {
        face.jaw = 0.25 + 0.2 * Math.sin(2 * Math.PI * 3.3 * t);
        face.mouthWide = REST.mouthWide + 0.4 * Math.sin(2 * Math.PI * 2.1 * t);
      }
      // A 150 ms blink every 3 s, and a wink.
      if (t % 3 >= 2 && t % 3 < 2.15) face.blinkL = face.blinkR = 0.95;
      if (t % 7 >= 5 && t % 7 < 5.4) face.blinkR = 0.9;
      return face;
    });
    expectNear(learner.estimate(), restOnly(REST));
  });

  it('keeps a relaxed mouth as the rest even while smiling more than half the time', () => {
    const learner = new RestPoseLearner();
    play(learner, 0, 30, (t) => (t % 4 < 2.2 ? { mouthForm: REST.mouthForm + 0.45 } : {}));
    expectNear(learner.estimate(), { mouthForm: REST.mouthForm });
  });

  it('ignores frames where the head is moving', () => {
    const learner = new RestPoseLearner();
    let t = play(learner, 0, 5, () => ({}));
    const before = learner.count;
    // Sweeping the head back and forth at 1 rad/s for 5 s: never steady.
    t = play(learner, t, 5, (s) => {
      const phase = (s - 5) % 1;
      return { yaw: (phase < 0.5 ? phase : 1 - phase) * 1 };
    });
    expect(learner.count).toBe(before);
    expectNear(learner.estimate(), restOnly(REST));
  });

  it('follows a sustained shift in posture', () => {
    const learner = new RestPoseLearner();
    let t = play(learner, 0, 30, () => ({}));
    const shifted = { yaw: 14 * DEG, pitch: -12 * DEG, roll: -3 * DEG };
    t = play(learner, t, 5, () => shifted);
    // Five seconds is still outvoted by the half minute before it...
    expectNear(learner.estimate(), { yaw: REST.yaw, pitch: REST.pitch });
    // ...but sitting like that for a while becomes the new rest.
    play(learner, t, 20, () => shifted);
    expectNear(learner.estimate(), shifted);
  });

  it('lets a seeded (manually calibrated) pose outweigh the next few seconds', () => {
    const learner = new RestPoseLearner();
    play(learner, 0, 10, () => ({}));
    const manual: Calibration = {
      yaw: -5 * DEG,
      pitch: 2 * DEG,
      roll: 0,
      blinkL: 0.1,
      blinkR: 0.14,
      jaw: 0.01,
      mouthWide: 0.05,
      mouthForm: -0.04,
      mouthShiftX: 0,
      brow: 0,
      gazeX: 0,
      gazeY: 0,
    };
    learner.clear();
    learner.seed(manual, 50);
    expect(learner.estimate()).toEqual(manual);
    play(learner, 10, 5, () => ({}));
    expectNear(learner.estimate(), manual);
  });

  it('forgets everything on clear', () => {
    const learner = new RestPoseLearner();
    play(learner, 0, 3, () => ({}));
    learner.clear();
    expect(learner.count).toBe(0);
    expect(learner.estimate()).toBeNull();
  });
});
