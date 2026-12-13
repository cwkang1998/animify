import { criticalSpring } from '../physics';
import type { TalkSpec } from './schema';

type Phase = 'idle' | 'syllable' | 'gap' | 'pause';

export type Vowel = 'A' | 'I' | 'U' | 'E' | 'O';

/**
 * The mouth for each vowel: how open (a share of the syllable's peak) and how wide
 * (-1 rounded .. 1 stretched, like FaceDrive.mouthWide).
 */
export const VOWEL_SHAPES: Readonly<Record<Vowel, Readonly<{ open: number; wide: number }>>> = Object.freeze({
  A: { open: 1, wide: 0.1 },
  I: { open: 0.35, wide: 0.9 },
  U: { open: 0.3, wide: -0.8 },
  E: { open: 0.55, wide: 0.6 },
  O: { open: 0.75, wide: -0.5 },
});
const VOWELS = Object.keys(VOWEL_SHAPES) as Vowel[];

/**
 * How the lips move between vowel widths: a critically damped spring (rad/s),
 * capped in speed (width per second) so even I to U is a glide, not a jump.
 */
const WIDE_OMEGA = 28;
const WIDE_MAX_RATE = 14;

/**
 * Mouth flaps for talking: phrases of syllables with short gaps between them and
 * longer pauses between phrases, timed at random within a `TalkSpec`. Each
 * syllable is one smooth open-close bump with its own peak and its own vowel,
 * which sets how far the bump opens and how wide the lips go.
 */
export class Talker {
  private phase: Phase = 'idle';
  /** Seconds into the current phase, and how long it lasts. */
  private elapsed = 0;
  private duration = 0;
  private peak = 0;
  /** Syllables left in the phrase, counting the one being said. */
  private syllablesLeft = 0;
  /** The vowel of the syllable being said, or during a gap of the next one. */
  private sound: Vowel = 'A';
  /** Whether the lips are shaping `sound`; between phrases and when not talking they rest. */
  private shaping = false;
  private wideNow = 0;
  private wideVel = 0;

  constructor(
    private readonly spec: TalkSpec,
    private readonly random: () => number = Math.random
  ) {
    if (!(spec.syllable[0] > 0)) throw new Error('mouth.talk.syllable must be longer than 0 seconds');
  }

  /** How wide the lips are, -1 (rounded, U/O) .. 1 (stretched, I/E); 0 at rest. Eased, never jumps. */
  public get wide(): number {
    return this.wideNow;
  }

  /** The vowel the lips are shaping, or null between phrases and when not talking. */
  public get vowel(): Vowel | null {
    return this.shaping ? this.sound : null;
  }

  /**
   * Advances by `dt` seconds and returns how open the mouth is, 0..1. When
   * `talking` turns false the syllable being said still finishes, so the mouth
   * never snaps shut; when it turns true a phrase starts at once.
   */
  public step(dt: number, talking: boolean): number {
    const open = this.stepOpen(dt, talking);
    this.easeWide(dt);
    return open;
  }

  private stepOpen(dt: number, talking: boolean): number {
    if (!talking && this.phase !== 'syllable') {
      this.enterIdle();
      return 0;
    }
    if (this.phase === 'idle') {
      this.elapsed = 0;
      this.startPhrase();
    }
    this.elapsed += dt;
    while (this.elapsed >= this.duration) {
      this.elapsed -= this.duration;
      if (!this.advance(talking)) return 0;
    }
    return this.phase === 'syllable' ? this.peak * Math.sin((Math.PI * this.elapsed) / this.duration) : 0;
  }

  /** Moves on from a finished phase; false once talking has stopped. */
  private advance(talking: boolean): boolean {
    if (this.phase === 'syllable') {
      this.syllablesLeft--;
      if (!talking) {
        this.enterIdle();
        return false;
      }
      if (this.syllablesLeft > 0) {
        this.enter('gap', this.between(this.spec.gap));
        // The lips already shape the next vowel through the consonant before it.
        this.nextVowel();
      } else {
        this.enter('pause', this.between(this.spec.pause));
        this.shaping = false;
      }
    } else if (this.phase === 'pause') {
      this.startPhrase();
    } else {
      this.startSyllable();
    }
    return true;
  }

  private startPhrase(): void {
    const [min, max] = this.spec.phrase;
    this.syllablesLeft = Math.min(max, min + Math.floor(this.random() * (max - min + 1)));
    this.nextVowel();
    this.startSyllable();
  }

  private startSyllable(): void {
    this.enter('syllable', this.between(this.spec.syllable));
    this.peak = this.between(this.spec.open) * VOWEL_SHAPES[this.sound].open;
  }

  private enterIdle(): void {
    this.phase = 'idle';
    this.shaping = false;
  }

  /** Moves on to any vowel but the one just said, so each syllable changes the mouth's shape. */
  private nextVowel(): void {
    const i = Math.floor(this.random() * (VOWELS.length - 1));
    this.sound = VOWELS[i >= VOWELS.indexOf(this.sound) ? i + 1 : i];
    this.shaping = true;
  }

  private easeWide(dt: number): void {
    const target = this.shaping ? VOWEL_SHAPES[this.sound].wide : 0;
    const [x, v] = criticalSpring(this.wideNow, this.wideVel, target, WIDE_OMEGA, dt);
    const maxStep = WIDE_MAX_RATE * dt;
    this.wideNow += Math.max(-maxStep, Math.min(maxStep, x - this.wideNow));
    this.wideVel = Math.max(-WIDE_MAX_RATE, Math.min(WIDE_MAX_RATE, v));
  }

  private enter(phase: Phase, duration: number): void {
    this.phase = phase;
    this.duration = duration;
  }

  private between([min, max]: [number, number]): number {
    return min + this.random() * (max - min);
  }
}
