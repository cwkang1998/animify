import * as THREE from 'three';
import type { FaceDrive } from './faceDrive';
import type { MouthSpec } from './schema';
import type { SignalTable } from './signals';
import { Talker } from './talk';

const { clamp, lerp } = THREE.MathUtils;

/** Once talking stops and its weight eases below this, the mouth is the expression's alone again. */
const TALK_SETTLED = 1e-3;
/**
 * Closed mouth params whose sum is below this hand the closed mouth to the first
 * one, so an open-mouth expression still closes between syllables.
 */
const CLOSED_MOUTH_FLOOR = 0.05;
const DEFAULT_FADE = 0.12;

/**
 * The parametric mouth. Each frame it shapes `mouth.open`, `mouth.wide`,
 * `mouth.smile` and `mouth.shiftX` from the expression's params, then talking by
 * its eased-in weight, then a tracked face by its weight. `mouth.openFade` (0..1
 * over the first `fade` of opening) shows the open mouth while it is still a
 * slit, and the closed params are rescaled to share what it leaves.
 */
export class MouthRig {
  public readonly talker: Talker;
  /** 0 = the expression's mouth, 1 = fully talking. */
  private talkWeight = 0;
  private readonly fade: number;
  private readonly openParam: number;
  private readonly wideParam: number;
  private readonly formParam: number;
  private readonly closedSlots: number[];
  /** Index into closedSlots of the smile param, or -1. */
  private readonly smileIndex: number;
  private readonly shares: Float64Array;
  private readonly slot: Record<
    'open' | 'wide' | 'smile' | 'shiftX' | 'openFade' | 'talkOpen' | 'talkWide' | 'talkActive',
    number
  >;

  constructor(
    spec: MouthSpec,
    params: Record<string, number>,
    private readonly sig: SignalTable
  ) {
    const { closedParams, smileParam } = spec;
    if (closedParams.length === 0) throw new Error('Rig mouth: closedParams is empty');
    const named = [spec.openParam, spec.wideParam, spec.formParam, ...closedParams];
    const missing = named.filter((p) => p !== undefined && !(p in params));
    if (missing.length > 0) throw new Error(`Rig mouth: ${missing.join(', ')} not in params`);
    if (smileParam !== undefined && !closedParams.includes(smileParam)) {
      throw new Error(`Rig mouth: smileParam ${smileParam} is not one of closedParams`);
    }
    if (smileParam !== undefined && closedParams.length < 2) {
      throw new Error('Rig mouth: smileParam needs another closed param for the plain closed mouth');
    }
    this.talker = new Talker(spec.talk);
    this.fade = spec.fade ?? DEFAULT_FADE;
    this.openParam = sig.slot(spec.openParam);
    this.wideParam = spec.wideParam === undefined ? -1 : sig.slot(spec.wideParam);
    this.formParam = spec.formParam === undefined ? -1 : sig.slot(spec.formParam);
    this.closedSlots = closedParams.map((n) => sig.slot(n));
    this.smileIndex = smileParam === undefined ? -1 : closedParams.indexOf(smileParam);
    this.shares = new Float64Array(closedParams.length);
    this.slot = {
      open: sig.slot('mouth.open'),
      wide: sig.slot('mouth.wide'),
      smile: sig.slot('mouth.smile'),
      shiftX: sig.slot('mouth.shiftX'),
      openFade: sig.slot('mouth.openFade'),
      talkOpen: sig.slot('talk.open'),
      talkWide: sig.slot('talk.wide'),
      talkActive: sig.slot('talk.active'),
    };
  }

  /**
   * After the expression params have eased (`rate` is this frame's easing), mixes
   * talking and the face over them and writes the mouth signals.
   */
  public step(dt: number, rate: number, talking: boolean, face: FaceDrive | null | undefined): void {
    const v = this.sig.values;
    const s = this.slot;
    const envelope = this.talker.step(dt, talking);
    this.talkWeight = lerp(this.talkWeight, talking ? 1 : 0, rate);
    if (!talking && this.talkWeight < TALK_SETTLED) this.talkWeight = 0;
    const wt = this.talkWeight;
    const talkWide = this.talker.wide;
    v[s.talkOpen] = envelope * wt;
    v[s.talkWide] = talkWide * wt;
    v[s.talkActive] = wt;

    let open = lerp(v[this.openParam], envelope, wt);
    let wide = lerp(this.wideParam >= 0 ? v[this.wideParam] : 0, talkWide, wt);
    let smile = this.formParam >= 0 ? v[this.formParam] : 0;
    let shiftX = 0;
    const wf = face ? clamp(face.weight, 0, 1) : 0;
    if (face && wf > 0) {
      open = lerp(open, clamp(face.mouthOpen, 0, 1), wf);
      wide = lerp(wide, face.mouthWide, wf);
      smile = lerp(smile, face.mouthForm, wf);
      shiftX = lerp(shiftX, face.mouthShiftX, wf);
    }
    open = clamp(open, 0, 1);
    const openFade = clamp(open / this.fade, 0, 1);
    v[s.open] = open;
    v[s.wide] = clamp(wide, -1, 1);
    v[s.smile] = clamp(smile, -1, 1);
    v[s.shiftX] = clamp(shiftX, -1, 1);
    v[s.openFade] = openFade;
    this.shareClosed(1 - openFade, face && wf > 0 ? clamp(face.smile, 0, 1) : 0, wf);
  }

  /**
   * Rescales the closed mouth params to share `total` in the expression's
   * proportions (below the floor the first one makes up the difference). A
   * tracked face, by its weight `wf`, gives the smile param the face's `smile`
   * share when that is larger than its own, and the others the rest.
   */
  private shareClosed(total: number, faceSmile: number, wf: number): void {
    const v = this.sig.values;
    const slots = this.closedSlots;
    const shares = this.shares;
    let sum = 0;
    for (const slot of slots) sum += Math.max(0, v[slot]);
    const firstExtra = Math.max(0, CLOSED_MOUTH_FLOOR - sum);
    for (let i = 0; i < slots.length; i++) {
      shares[i] = (Math.max(0, v[slots[i]]) + (i === 0 ? firstExtra : 0)) / (sum + firstExtra);
    }
    const si = this.smileIndex;
    if (si >= 0 && wf > 0) {
      const smile = Math.max(faceSmile, shares[si]);
      const plain = 1 - shares[si];
      const firstPlain = si === 0 ? 1 : 0;
      for (let i = 0; i < slots.length; i++) {
        let target: number;
        if (i === si) target = smile;
        else if (plain > CLOSED_MOUTH_FLOOR) target = (shares[i] / plain) * (1 - smile);
        else target = i === firstPlain ? 1 - smile : 0;
        shares[i] = lerp(shares[i], target, wf);
      }
    }
    for (let i = 0; i < slots.length; i++) v[slots[i]] = shares[i] * total;
  }
}
