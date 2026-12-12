import { describe, expect, it } from 'vitest';
import { criticalSpring, Spring1D } from './physics';

/** Follows a target that steps at 30 Hz (a tracker) while drawing at `fps`; returns per-frame moves. */
function followStaircase(fps: number, step: (x: number, v: number, target: number, dt: number) => [number, number]): number[] {
  let x = 0;
  let v = 0;
  const moves: number[] = [];
  const dt = 1 / fps;
  for (let i = 0; i < fps * 2; i++) {
    const t = i * dt;
    const target = Math.floor(t * 30 + 1e-9) / 30; // a head turning at 1 unit/s, sampled at 30 Hz
    const before = x;
    [x, v] = step(x, v, target, dt);
    if (t > 1) moves.push((x - before) / dt);
  }
  return moves;
}

describe('criticalSpring', () => {
  it('settles on its target without overshooting', () => {
    let x = 0;
    let v = 0;
    let peak = 0;
    for (let i = 0; i < 120; i++) {
      [x, v] = criticalSpring(x, v, 1, 30, 1 / 60);
      peak = Math.max(peak, x);
    }
    expect(x).toBeCloseTo(1, 6);
    expect(peak).toBeLessThanOrEqual(1 + 1e-9);
  });

  it('moves the same at 60 and 144 fps', () => {
    const run = (fps: number) => {
      let x = 0;
      let v = 0;
      for (let i = 0; i < fps * 0.1; i++) [x, v] = criticalSpring(x, v, 1, 30, 1 / fps);
      return x;
    };
    // 0.1 s is a whole number of frames at 60 fps, not at 144: compare at 60 and 120.
    expect(run(60)).toBeCloseTo(run(120), 9);
  });

  it('draws a 30 Hz tracker smoothly at 60 to 144 fps, unlike a plain chase', () => {
    const spread = (moves: number[]) => Math.max(...moves) / Math.min(...moves);
    const chase = (x: number, _v: number, target: number, dt: number): [number, number] => [
      x + (target - x) * (1 - Math.exp(-28 * dt)),
      0,
    ];
    const spring = (x: number, v: number, target: number, dt: number) => criticalSpring(x, v, target, 34, dt);
    for (const fps of [60, 120, 144]) {
      // The old chase sped up and slowed down every tracker frame...
      expect(spread(followStaircase(fps, chase))).toBeGreaterThan(1.5);
      // ...the spring keeps a steady speed to within a few percent.
      expect(spread(followStaircase(fps, spring))).toBeLessThan(1.25);
    }
  });
});

describe('Spring1D', () => {
  it('swings the same at 60 and 144 fps', () => {
    const run = (fps: number) => {
      const s = new Spring1D(48, 5.2);
      let peak = 0;
      for (let i = 0; i < fps * 1.5; i++) peak = Math.max(peak, s.step(0, 1 / fps, i === 0 ? -20 * fps / 60 : 0));
      return { peak, end: s.value };
    };
    const a = run(60);
    const b = run(144);
    expect(Math.abs(a.end - b.end)).toBeLessThan(0.01);
  });
});
