/**
 * The automatic blink and idle eye movement, with the shipped template's numbers,
 * against the measurements in docs/rigging-research.md §9.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Blinker, EyeMotion } from './eyes';
import type { RigTemplate } from './schema';

const TEMPLATE = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL('../../public/rig_templates/anime_humanoid.json', import.meta.url)), 'utf8')
) as RigTemplate;
const BLINK = TEMPLATE.eyes.blink;
const GAZE = TEMPLATE.eyes.gaze;
const DT = 1 / 60;

function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

/** Start times of the blinks in `seconds` of blinking at 60 fps. */
function blinkStarts(seconds: number, talking: boolean): number[] {
  const blinker = new Blinker(BLINK, seeded(11));
  const starts: number[] = [];
  let last = 0;
  for (let i = 1; i <= seconds * 60; i++) {
    const c = blinker.step(DT, talking);
    if (c > 0 && last === 0) starts.push(i * DT);
    last = c;
  }
  return starts;
}

function intervalStats(starts: number[]): { mean: number; cv: number; doubles: number } {
  const gaps = starts.slice(1).map((s, i) => s - starts[i]);
  // A double blink's second follows within half a second; it is not an interval of its own.
  const doubles = gaps.filter((g) => g < 0.5).length;
  const intervals = gaps.filter((g) => g >= 0.5);
  const mean = intervals.reduce((a, b) => a + b, 0) / intervals.length;
  const sd = Math.sqrt(intervals.reduce((a, b) => a + (b - mean) ** 2, 0) / intervals.length);
  return { mean, cv: sd / mean, doubles: doubles / gaps.length };
}

describe('the automatic blink', () => {
  it('comes at irregular intervals averaging 3.5 s at rest (17/min) with a few double blinks', () => {
    const { mean, cv, doubles } = intervalStats(blinkStarts(3000, false));
    // [Bentivoglio] rest 17/min; [Ruhland] primary gaze 8-21/min.
    expect(mean).toBeGreaterThan(3.2);
    expect(mean).toBeLessThan(3.8);
    expect(60 / mean).toBeGreaterThan(8);
    expect(60 / mean).toBeLessThan(21);
    // Log-normal or Poisson-like, not the near-regular uniform spacing it had (CV 0.23).
    expect(cv).toBeGreaterThan(0.45);
    expect(cv).toBeLessThan(1);
    // [OSF-driver] 5% double blinks.
    expect(doubles).toBeGreaterThan(0.02);
    expect(doubles).toBeLessThan(0.08);
  });

  it('comes more often while talking (26/min)', () => {
    const { mean } = intervalStats(blinkStarts(3000, true));
    expect(mean).toBeGreaterThan(2.0);
    expect(mean).toBeLessThan(2.6);
    // [Ruhland] conversation 10.5-32.5/min.
    expect(60 / mean).toBeGreaterThan(10.5);
    expect(60 / mean).toBeLessThan(32.5);
  });

  it('closes about twice as fast as it opens, and is shut at the bottom', () => {
    for (const fps of [60, 144]) {
      const blinker = new Blinker({ ...BLINK, first: 0.5 }, seeded(3));
      const trace: number[] = [];
      for (let i = 0; i < fps; i++) trace.push(blinker.step(1 / fps, false));
      const first = (v: number, from = 0) => trace.findIndex((c, i) => i >= from && c >= v);
      const shut = first(0.999);
      expect(shut, `${fps} fps`).toBeGreaterThan(0);
      const closing = (shut - first(0.05)) / fps;
      const reopen = trace.findIndex((c, i) => i > shut && c <= 0.05);
      let lastShut = reopen - 1;
      while (trace[lastShut] < 0.95) lastShut--;
      const opening = (reopen - lastShut) / fps;
      // [Ruhland; Trutoiu] the down phase is about twice as fast as the up phase.
      expect(opening / closing, `${fps} fps`).toBeGreaterThan(1.6);
      expect(closing, `${fps} fps`).toBeLessThan(0.1);
      expect(opening, `${fps} fps`).toBeLessThan(0.2);
    }
  });

  it('fires on a large fast head turn, and not on a small one or a slow sweep', () => {
    const turn = (yawAt: (t: number) => number): boolean => {
      const blinker = new Blinker({ ...BLINK, first: 100 }, seeded(5));
      for (let i = 0; i <= 180; i++) {
        blinker.watchTurn(yawAt(i * DT), 0, DT);
        if (blinker.step(DT, false) > 0) return true;
      }
      return false;
    };
    expect(turn((t) => (t > 0.5 ? 0.85 : 0))).toBe(true);
    expect(turn((t) => (t > 0.5 ? 0.25 : 0))).toBe(false);
    // The same 0.85 over two seconds.
    expect(turn((t) => Math.min(1, t / 2) * 0.85)).toBe(false);
  });
});

describe('idle eye movement', () => {
  /** Positions at 60 fps, in gaze limits, looking straight ahead. */
  function wander(seconds: number, idle = 1): Array<[number, number]> {
    const eyes = new EyeMotion(GAZE.saccade, GAZE.limit, seeded(17));
    const out: Array<[number, number]> = [];
    for (let i = 0; i < seconds * 60; i++) {
      eyes.step(DT, 0, 0, idle);
      out.push([eyes.x / GAZE.limit[0], eyes.y / GAZE.limit[1]]);
    }
    return out;
  }

  it('rests on a point 0.5-2.5 s, then jumps to the next within 3 frames', () => {
    const track = wander(120);
    const moving = track.map((p, i) => i > 0 && Math.hypot(p[0] - track[i - 1][0], p[1] - track[i - 1][1]) > 1e-9);
    const saccades: Array<{ start: number; frames: number; size: number }> = [];
    for (let i = 1; i < track.length; i++) {
      if (!moving[i] || moving[i - 1]) continue;
      let end = i;
      while (end + 1 < track.length && moving[end + 1]) end++;
      const size = Math.hypot(track[end][0] - track[i - 1][0], track[end][1] - track[i - 1][1]);
      saccades.push({ start: i, frames: end - i + 1, size });
    }
    expect(saccades.length).toBeGreaterThan(40);
    const [minAmp, maxAmp] = GAZE.saccade!.amplitude;
    for (const s of saccades) {
      expect(s.frames).toBeLessThanOrEqual(3);
      expect(s.size).toBeGreaterThan(minAmp * 0.45);
      expect(s.size).toBeLessThanOrEqual(2 * maxAmp + 1e-9);
    }
    const fixations = saccades.slice(1).map((s, i) => (s.start - saccades[i].start) * DT);
    const [shortest, longest] = GAZE.saccade!.fixation;
    expect(Math.min(...fixations)).toBeGreaterThanOrEqual(shortest - DT);
    expect(Math.max(...fixations)).toBeLessThanOrEqual(longest + 2 * DT);
    // Short fixations are likelier: the median sits below the middle of the range.
    const sorted = [...fixations].sort((a, b) => a - b);
    expect(sorted[Math.floor(sorted.length / 2)]).toBeLessThan((shortest + longest) / 2);
    // They wander near the middle, not to the limit.
    expect(Math.max(...track.map(([x, y]) => Math.hypot(x, y)))).toBeLessThanOrEqual(maxAmp + 1e-9);
  });

  it('holds still while a face drives the eyes', () => {
    const track = wander(10, 0);
    expect(track.every(([x, y]) => x === 0 && y === 0)).toBe(true);
  });

  it('follows a slow target smoothly and catches a fast one with a saccade', () => {
    const eyes = new EyeMotion(undefined, GAZE.limit, seeded(1));
    const limit = GAZE.limit[0];
    eyes.step(DT, 0, 0, 1);
    // Slow: a quarter of the range in a second, no frame jumps.
    let worst = 0;
    for (let i = 1; i <= 60; i++) {
      const before = eyes.x;
      eyes.step(DT, (0.25 * limit * i) / 60, 0, 1);
      worst = Math.max(worst, Math.abs(eyes.x - before));
    }
    expect(worst).toBeLessThan(0.01 * limit);
    expect(eyes.x).toBeCloseTo(0.25 * limit, 6);
    // Fast: the target jumps across the range; a 30-degree saccade lands within 0.1 s [Ruhland §3.1].
    for (let i = 0; i < 6; i++) eyes.step(DT, -limit, 0, 1);
    expect(eyes.x).toBeCloseTo(-limit, 6);
  });
});
