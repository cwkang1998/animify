import type { TalkSpec } from './schema';

type Phase = 'idle' | 'syllable' | 'gap' | 'pause';

/**
 * Mouth flaps for talking: phrases of syllables with short gaps between them and
 * longer pauses between phrases, timed at random within a `TalkSpec`. Each
 * syllable is one smooth open-close bump with its own peak.
 */
export class Talker {
  private phase: Phase = 'idle';
  /** Seconds into the current phase, and how long it lasts. */
  private elapsed = 0;
  private duration = 0;
  private peak = 0;
  /** Syllables left in the phrase, counting the one being said. */
  private syllablesLeft = 0;

  constructor(
    private readonly spec: TalkSpec,
    private readonly random: () => number = Math.random
  ) {
    if (!(spec.syllable[0] > 0)) throw new Error('mouth.talk.syllable must be longer than 0 seconds');
  }

  /**
   * Advances by `dt` seconds and returns how open the mouth is, 0..1. When
   * `talking` turns false the syllable being said still finishes, so the mouth
   * never snaps shut; when it turns true a phrase starts at once.
   */
  public step(dt: number, talking: boolean): number {
    if (!talking && this.phase !== 'syllable') {
      this.phase = 'idle';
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
        this.phase = 'idle';
        return false;
      }
      if (this.syllablesLeft > 0) this.enter('gap', this.between(this.spec.gap));
      else this.enter('pause', this.between(this.spec.pause));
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
    this.startSyllable();
  }

  private startSyllable(): void {
    this.enter('syllable', this.between(this.spec.syllable));
    this.peak = this.between(this.spec.open);
  }

  private enter(phase: Phase, duration: number): void {
    this.phase = phase;
    this.duration = duration;
  }

  private between([min, max]: [number, number]): number {
    return min + this.random() * (max - min);
  }
}
