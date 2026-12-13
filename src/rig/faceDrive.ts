import * as THREE from 'three';
import type { SignalTable } from './signals';

const { clamp, lerp } = THREE.MathUtils;

/**
 * A live performer's face, already calibrated and smoothed, in the puppet's own
 * terms. Directions are as the viewer sees the puppet: +x is screen right, +y up.
 */
export interface FaceDrive {
  /** How much the face drives the puppet: 0 = not at all (idle animation), 1 = fully. */
  weight: number;
  /** Head turn, -1..1 (1 = a full turn toward screen right). */
  yaw: number;
  /** Head nod, -1..1 (1 = looking fully up). */
  pitch: number;
  /** Head tilt in radians, counter-clockwise on screen. */
  roll: number;
  /** Mean of eyeOpenL and eyeOpenR: 0 = closed, 1 = relaxed open, a little above 1 = wide. */
  eyeOpen: number;
  /** Like eyeOpen, per eye: the eye on the viewer's left / right of the screen. */
  eyeOpenL: number;
  eyeOpenR: number;
  /** 0..1 */
  mouthOpen: number;
  /** -1 = lips rounded (pucker, O/U) .. 0 = relaxed .. 1 = stretched wide (E/I, a broad smile). */
  mouthWide: number;
  /** -1 = corners down (frown) .. 1 = corners up (smile). */
  mouthForm: number;
  /** -1..1, the whole mouth shifted toward the viewer's left / right (+). */
  mouthShiftX: number;
  /** 0..1, the smiling half of mouthForm. */
  smile: number;
  /** -1 (frown) .. 1 (raised). */
  browRaise: number;
  /** Where the eyes look inside the head, -1..1 on both axes. */
  gazeX: number;
  gazeY: number;
}

export const NEUTRAL_FACE: Readonly<FaceDrive> = Object.freeze({
  weight: 0,
  yaw: 0,
  pitch: 0,
  roll: 0,
  eyeOpen: 1,
  eyeOpenL: 1,
  eyeOpenR: 1,
  mouthOpen: 0,
  mouthWide: 0,
  mouthForm: 0,
  mouthShiftX: 0,
  smile: 0,
  browRaise: 0,
  gazeX: 0,
  gazeY: 0,
});

/** Brow travel at full raise, in the units of the rig's browLeftY / browRightY params. */
const BROW_TRAVEL = 0.014;

/**
 * Writes the face into the signal table so rig templates can read it directly:
 * face.weight, face.yaw, face.pitch, face.roll, face.eyeOpen, face.eyeOpenL,
 * face.eyeOpenR, face.mouthOpen, face.mouthWide, face.mouthForm, face.mouthShiftX,
 * face.smile, face.browRaise, face.gazeX, face.gazeY.
 */
export function publishFaceSignals(sig: SignalTable, face: FaceDrive | null | undefined): void {
  const f = face ?? NEUTRAL_FACE;
  sig.set('face.weight', f.weight);
  sig.set('face.yaw', f.yaw);
  sig.set('face.pitch', f.pitch);
  sig.set('face.roll', f.roll);
  sig.set('face.eyeOpen', f.eyeOpen);
  sig.set('face.eyeOpenL', f.eyeOpenL);
  sig.set('face.eyeOpenR', f.eyeOpenR);
  sig.set('face.mouthOpen', f.mouthOpen);
  sig.set('face.mouthWide', f.mouthWide);
  sig.set('face.mouthForm', f.mouthForm);
  sig.set('face.mouthShiftX', f.mouthShiftX);
  sig.set('face.smile', f.smile);
  sig.set('face.browRaise', f.browRaise);
  sig.set('face.gazeX', f.gazeX);
  sig.set('face.gazeY', f.gazeY);
}

/**
 * Moves the brows on top of the expression's own brow pose, by the face's weight.
 * Called after the expression parameters have eased for this frame. The mouth
 * follows the face through the rig template's `mouth`.
 */
export function applyFaceToBrows(sig: SignalTable, face: FaceDrive | null | undefined): void {
  const w = clamp(face?.weight ?? 0, 0, 1);
  if (!face || w <= 0) return;
  const brow = clamp(face.browRaise, -1, 1) * BROW_TRAVEL * w;
  sig.set('browLeftY', sig.get('browLeftY') + brow);
  sig.set('browRightY', sig.get('browRightY') + brow);
}

/**
 * How closed the eyes are this frame: the automatic blink when nobody is driving,
 * the performer's own eyes when they are. Values past 1 mean wide open and come
 * back as a negative closure, which widens the eye a little. `side` picks one eye
 * as the viewer sees it (so a wink closes only that eye); without it, both eyes'
 * mean.
 */
export function blendBlink(autoClose: number, face: FaceDrive | null | undefined, side?: 'L' | 'R'): number {
  const w = clamp(face?.weight ?? 0, 0, 1);
  if (!face || w <= 0) return autoClose;
  const open = side === 'L' ? face.eyeOpenL : side === 'R' ? face.eyeOpenR : face.eyeOpen;
  const faceClose = clamp(1 - open, -0.15, 1);
  return lerp(autoClose, faceClose, w);
}

/**
 * Passes x through unchanged up to `knee` of `limit`, then eases it toward the
 * limit instead of stopping it dead, so a head pushed past its range slows into
 * the end rather than sticking and snapping back. Slope 1 at the knee, never
 * beyond +-limit.
 */
export function softLimit(x: number, limit: number, knee = 0.7): number {
  const a = Math.abs(x);
  const k = knee * limit;
  if (a <= k) return x;
  const room = limit - k;
  return Math.sign(x) * (k + room * Math.tanh((a - k) / room));
}
