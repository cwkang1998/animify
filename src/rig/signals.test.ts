import { describe, expect, it } from 'vitest';
import { CompiledLinear, SignalTable } from './signals';

describe('CompiledLinear', () => {
  it('evaluates a weighted sum of signals plus const', () => {
    const table = new SignalTable();
    table.set('a', 2);
    table.set('b', -3);
    const linear = new CompiledLinear(table, { a: 0.5, b: 2, const: 1.5 });
    expect(linear.eval()).toBeCloseTo(0.5 * 2 + 2 * -3 + 1.5, 12);
  });

  it.each([
    { key: 'abs:s', s: -0.4, expected: 0.8 },
    { key: 'abs:s', s: 0.7, expected: 1.4 },
    { key: 'pos:s', s: -0.4, expected: 0 },
    { key: 'pos:s', s: 0.7, expected: 1.4 },
    { key: 'neg:s', s: -0.4, expected: 0.8 },
    { key: 'neg:s', s: 0.7, expected: 0 },
  ])('$key rectifies s = $s before weighting', ({ key, s, expected }) => {
    const table = new SignalTable();
    table.set('s', s);
    expect(new CompiledLinear(table, { [key]: 2 }).eval()).toBeCloseTo(expected, 12);
  });

  it('reads unknown signals as 0', () => {
    const table = new SignalTable();
    expect(new CompiledLinear(table, { nowhere: 5, 'abs:missing': 3, const: 1 }).eval()).toBe(1);
  });

  it('evaluates an absent spec to 0', () => {
    expect(new CompiledLinear(new SignalTable(), undefined).eval()).toBe(0);
  });

  it('sees values set after compilation', () => {
    const table = new SignalTable();
    const linear = new CompiledLinear(table, { late: 3 });
    expect(linear.eval()).toBe(0);
    table.set('late', 2);
    expect(linear.eval()).toBe(6);
    table.set('late', -1);
    expect(linear.eval()).toBe(-3);
  });

  it('keeps reading the right values after the table grows past 64 signals', () => {
    const table = new SignalTable();
    const early = new CompiledLinear(table, { early: 2 });
    table.set('early', 4);
    for (let i = 0; i < 200; i++) table.set(`filler${i}`, 1000 + i);
    expect(early.eval()).toBe(8);
    table.set('early', -1);
    expect(early.eval()).toBe(-2);
    expect(new CompiledLinear(table, { filler150: 1 }).eval()).toBe(1150);
  });
});

describe('SignalTable', () => {
  it('reads an unknown name as 0', () => {
    expect(new SignalTable().get('missing')).toBe(0);
  });

  it('keeps every value past 64 slots, including those set before it grew', () => {
    const table = new SignalTable();
    for (let i = 0; i < 64; i++) table.set(`s${i}`, i + 0.5);
    for (let i = 64; i < 300; i++) table.slot(`s${i}`);
    for (let i = 64; i < 300; i++) table.set(`s${i}`, i + 0.5);
    for (let i = 0; i < 300; i++) expect(table.get(`s${i}`)).toBe(i + 0.5);
  });

  it('keeps the value of the set() that grows the table', () => {
    const table = new SignalTable();
    for (let i = 0; i < 64; i++) table.slot(`s${i}`);
    table.set('grower', 7);
    expect(table.get('grower')).toBe(7);
  });
});
