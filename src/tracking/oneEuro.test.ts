import { describe, expect, it } from 'vitest';
import { OneEuroFilter } from './oneEuro';

const DT = 1 / 30;

/** Deterministic noise in [-1, 1) (mulberry32). */
function noise(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

function std(values: number[]): number {
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length);
}

/** A 0 -> 1 move over 0.2 s (a quick head turn), starting at 0.5 s, sampled at 30 fps. */
function quickMove(filter: OneEuroFilter): Array<{ t: number; target: number; out: number }> {
  const rows = [];
  for (let i = 0; i < 60; i++) {
    const t = i * DT;
    const target = t < 0.5 ? 0 : t < 0.7 ? (t - 0.5) / 0.2 : 1;
    rows.push({ t, target, out: filter.filter(target, DT) });
  }
  return rows;
}

describe('OneEuroFilter', () => {
  it('passes the first value straight through and holds a constant input exactly', () => {
    const f = new OneEuroFilter();
    expect(f.filter(0.42, DT)).toBe(0.42);
    for (let i = 0; i < 30; i++) expect(f.filter(0.42, DT)).toBeCloseTo(0.42, 12);
  });

  it('converges to a new constant input', () => {
    const f = new OneEuroFilter();
    f.filter(0, DT);
    let out = 0;
    for (let i = 0; i < 60; i++) out = f.filter(1, DT);
    expect(out).toBeCloseTo(1, 3);
  });

  it('removes most of the jitter of a face held still', () => {
    const f = new OneEuroFilter();
    const rand = noise(7);
    const input: number[] = [];
    const output: number[] = [];
    for (let i = 0; i < 300; i++) {
      const v = 0.3 + rand() * 0.02;
      input.push(v);
      output.push(f.filter(v, DT));
    }
    // Skip the first second while it settles.
    expect(std(output.slice(30))).toBeLessThan(std(input.slice(30)) * 0.5);
  });

  it('follows a quick move with little lag, much faster than a plain low-pass at the resting cutoff', () => {
    const euro = quickMove(new OneEuroFilter(1.5, 0.4, 1));
    const lowPass = quickMove(new OneEuroFilter(1.5, 0, 1));
    const end = euro.findIndex((r) => r.t >= 0.7 - 1e-9);
    const settle = euro.findIndex((r) => r.t >= 0.8 - 1e-9);
    // Most of the way there by the time the move ends, nearly there 100 ms later.
    expect(euro[end].out).toBeGreaterThan(0.75);
    expect(euro[settle].out).toBeGreaterThan(0.95);
    // Speed raises the cutoff: the One Euro filter is well ahead of a fixed low-pass.
    expect(lowPass[settle].out).toBeLessThan(0.85);
    expect(euro[settle].out - lowPass[settle].out).toBeGreaterThan(0.1);
  });

  it('never overshoots a step', () => {
    const f = new OneEuroFilter();
    f.filter(0, DT);
    for (let i = 0; i < 90; i++) expect(f.filter(1, DT)).toBeLessThanOrEqual(1);
  });

  it('starts over after reset: the next value passes straight through', () => {
    const f = new OneEuroFilter();
    for (let i = 0; i < 10; i++) f.filter(0, DT);
    f.reset();
    expect(f.filter(5, DT)).toBe(5);
  });
});
