import { describe, expect, it } from 'vitest';
import type { TalkSpec } from './schema';
import { Talker, VOWEL_SHAPES, type Vowel } from './talk';

/** Deterministic stand-in for Math.random (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SPEC: TalkSpec = {
  syllable: [0.12, 0.2],
  gap: [0.04, 0.08],
  phrase: [2, 5],
  pause: [0.4, 0.8],
  open: [0.5, 0.9],
};

describe('Talker', () => {
  const DT = 1 / 240;
  /** Sampling puts a run's measured length within a frame of its true length. */
  const TOL = 2 * DT;
  /** The steepest a syllable's bump can change in one frame. */
  const MAX_STEP = ((SPEC.open[1] * Math.PI) / SPEC.syllable[0]) * DT * 1.001;

  function record(talker: Talker, seconds: number, talking: boolean): number[] {
    const out: number[] = [];
    for (let i = 0; i < Math.round(seconds / DT); i++) out.push(talker.step(DT, talking));
    return out;
  }

  interface Run {
    open: boolean;
    seconds: number;
    peak: number;
  }

  /** Splits samples into alternating open (> 0) and shut runs. */
  function runs(samples: number[]): Run[] {
    const out: Run[] = [];
    for (const s of samples) {
      const open = s > 0;
      const last = out[out.length - 1];
      if (last?.open === open) {
        last.seconds += DT;
        last.peak = Math.max(last.peak, s);
      } else {
        out.push({ open, seconds: DT, peak: s });
      }
    }
    return out;
  }

  const within = (x: number, [min, max]: [number, number]): boolean => x >= min - TOL && x <= max + TOL;

  /** Runs of 40 s of talking, up to and including the last pause between phrases. */
  function talkRuns(seed: number): Run[] {
    const all = runs(record(new Talker(SPEC, seeded(seed)), 40, true));
    let lastPause = all.length - 1;
    while (all[lastPause].open || all[lastPause].seconds <= SPEC.gap[1] + TOL) lastPause--;
    return all.slice(0, lastPause + 1);
  }

  it.each([1, 2, 3])('keeps a talking mouth within 0..1 and moving smoothly (seed %i)', (seed) => {
    const samples = record(new Talker(SPEC, seeded(seed)), 20, true);
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...samples)).toBeLessThanOrEqual(1);
    for (let i = 1; i < samples.length; i++) expect(Math.abs(samples[i] - samples[i - 1])).toBeLessThan(MAX_STEP);
  });

  it.each([1, 2, 3])('flaps syllables in phrases, with gaps between syllables and pauses between phrases (seed %i)', (seed) => {
    const all = talkRuns(seed);
    const syllables = all.filter((r) => r.open);
    const shut = all.filter((r) => !r.open);
    expect(syllables.length).toBeGreaterThan(50);
    expect(syllables.filter((r) => !within(r.seconds, SPEC.syllable))).toEqual([]);
    expect(shut.filter((r) => !within(r.seconds, SPEC.gap) && !within(r.seconds, SPEC.pause))).toEqual([]);

    // Syllables per phrase: count the open runs between pauses.
    const phrases: number[] = [];
    let count = 0;
    for (const r of all) {
      if (r.open) count++;
      else if (within(r.seconds, SPEC.pause)) {
        phrases.push(count);
        count = 0;
      }
    }
    expect(phrases.length).toBeGreaterThan(10);
    expect(Math.min(...phrases)).toBeGreaterThanOrEqual(SPEC.phrase[0]);
    expect(Math.max(...phrases)).toBeLessThanOrEqual(SPEC.phrase[1]);
    expect(new Set(phrases).size).toBeGreaterThan(1);
  });

  it.each([1, 2, 3])('talks at a syllable rate the timing allows (seed %i)', (seed) => {
    const all = talkRuns(seed);
    const seconds = all.reduce((sum, r) => sum + r.seconds, 0);
    const rate = all.filter((r) => r.open).length / seconds;
    const [s0, s1] = SPEC.syllable;
    const [g0, g1] = SPEC.gap;
    const [n0, n1] = SPEC.phrase;
    const [p0, p1] = SPEC.pause;
    // Shortest phrases of the slowest syllables, longest phrases of the fastest.
    const slowest = n0 / (n0 * s1 + (n0 - 1) * g1 + p1);
    const fastest = n1 / (n1 * s0 + (n1 - 1) * g0 + p0);
    expect(rate).toBeGreaterThan(slowest);
    expect(rate).toBeLessThan(fastest);
  });

  interface Syllable {
    vowel: Vowel;
    peak: number;
    /** How wide the lips are at the syllable's peak. */
    wideAtPeak: number;
  }

  /** Talks for `seconds` in steps of `dt`, returning each finished syllable and every frame's width. */
  function syllables(talker: Talker, seconds: number, dt: number): { said: Syllable[]; wides: number[] } {
    const said: Syllable[] = [];
    const wides: number[] = [];
    let current: Syllable | null = null;
    for (let i = 0; i < Math.round(seconds / dt); i++) {
      const open = talker.step(dt, true);
      wides.push(talker.wide);
      if (open > 0) {
        const vowel = talker.vowel!;
        if (!current) said.push((current = { vowel, peak: 0, wideAtPeak: 0 }));
        expect(vowel, 'a syllable keeps its vowel').toBe(current.vowel);
        if (open > current.peak) Object.assign(current, { peak: open, wideAtPeak: talker.wide });
      } else {
        current = null;
      }
    }
    if (current) said.pop();
    return { said, wides };
  }

  it("peaks each syllable within the open range, scaled by its vowel's openness, at different heights", () => {
    const peaks = syllables(new Talker(SPEC, seeded(4)), 40, DT).said.map((s) => s.peak / VOWEL_SHAPES[s.vowel].open);
    expect(peaks.length).toBeGreaterThan(50);
    expect(Math.min(...peaks)).toBeGreaterThanOrEqual(SPEC.open[0] * 0.995);
    expect(Math.max(...peaks)).toBeLessThanOrEqual(SPEC.open[1]);
    expect(Math.max(...peaks) - Math.min(...peaks)).toBeGreaterThan((SPEC.open[1] - SPEC.open[0]) / 2);
  });

  it.each([1, 2, 3])('says varied vowels: at least four in 5 s, never the same twice running (seed %i)', (seed) => {
    const { said } = syllables(new Talker(SPEC, seeded(seed)), 5, 1 / 60);
    expect(new Set(said.map((s) => s.vowel)).size).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < said.length; i++) expect(said[i].vowel).not.toBe(said[i - 1].vowel);
  });

  it.each([1, 2, 3])('glides the lips toward each vowel width without jumps (seed %i)', (seed) => {
    const { said, wides } = syllables(new Talker(SPEC, seeded(seed)), 20, 1 / 60);
    for (let i = 1; i < wides.length; i++) expect(Math.abs(wides[i] - wides[i - 1])).toBeLessThanOrEqual(0.25);
    expect(Math.min(...wides)).toBeGreaterThanOrEqual(-1);
    expect(Math.max(...wides)).toBeLessThanOrEqual(1);
    // By the syllable's peak the lips show its vowel: rounded for U and O, stretched for I and E.
    for (const s of said) {
      const target = VOWEL_SHAPES[s.vowel].wide;
      if (Math.abs(target) < 0.3) expect(Math.abs(s.wideAtPeak), s.vowel).toBeLessThan(0.3);
      else expect(s.wideAtPeak * Math.sign(target), s.vowel).toBeGreaterThan(0.25);
    }
  });

  it('relaxes the lips once talking stops', () => {
    const talker = new Talker(SPEC, seeded(6));
    record(talker, 1.1, true);
    record(talker, 0.6, false);
    expect(talker.vowel).toBeNull();
    expect(Math.abs(talker.wide)).toBeLessThan(0.01);
  });

  it('after stopping, finishes the syllable it is in, then stays shut', () => {
    for (let stopFrame = 1; stopFrame < 600; stopFrame += 7) {
      const talker = new Talker(SPEC, seeded(stopFrame));
      const before = record(talker, stopFrame * DT, true);
      const after = record(talker, 2, false);
      const shutAt = after.indexOf(0);
      expect(shutAt).toBeGreaterThanOrEqual(0);
      expect(shutAt * DT).toBeLessThanOrEqual(SPEC.syllable[1]);
      expect(after.slice(shutAt).every((v) => v === 0)).toBe(true);
      // Closing follows the bump down: no jump shut, wherever it stopped.
      const around = [before[before.length - 1], ...after];
      for (let i = 1; i < around.length; i++) expect(Math.abs(around[i] - around[i - 1])).toBeLessThan(MAX_STEP);
    }
  });

  it('opens on the first frame talking turns on, also after a stop', () => {
    const talker = new Talker(SPEC, seeded(5));
    expect(talker.step(DT, true)).toBeGreaterThan(0);
    record(talker, 1.3, true);
    record(talker, 1, false);
    expect(talker.step(DT, true)).toBeGreaterThan(0);
  });
});

