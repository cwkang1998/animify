import type { Linear } from './schema';

const MODE_PLAIN = 0;
const MODE_ABS = 1;
const MODE_POS = 2;
const MODE_NEG = 3;

/** Named scalar values shared by every part of a rig for one frame. */
export class SignalTable {
  public values = new Float64Array(64);
  private readonly indexByName = new Map<string, number>();

  /** Returns the slot for `name`, creating it (at 0) if needed. */
  public slot(name: string): number {
    let idx = this.indexByName.get(name);
    if (idx === undefined) {
      idx = this.indexByName.size;
      this.indexByName.set(name, idx);
      if (idx >= this.values.length) {
        const grown = new Float64Array(this.values.length * 2);
        grown.set(this.values);
        this.values = grown;
      }
    }
    return idx;
  }

  public set(name: string, value: number): void {
    const idx = this.slot(name);
    this.values[idx] = value;
  }

  public get(name: string): number {
    const idx = this.indexByName.get(name);
    return idx === undefined ? 0 : this.values[idx];
  }

  /** Every signal created so far, in creation order. */
  public names(): string[] {
    return [...this.indexByName.keys()];
  }
}

/** A `Linear` spec resolved to signal slots so it can be evaluated without lookups. */
export class CompiledLinear {
  private readonly slots: number[] = [];
  private readonly coefs: number[] = [];
  private readonly modes: number[] = [];
  private constant = 0;

  /** `rename` maps each signal name of `spec` to the one read (per-eye signals, for example). */
  constructor(
    private readonly table: SignalTable,
    spec: Linear | undefined,
    rename?: (name: string) => string
  ) {
    if (!spec) return;
    for (const [key, coef] of Object.entries(spec)) {
      if (key === 'const') {
        this.constant += coef;
        continue;
      }
      let name = key;
      let mode = MODE_PLAIN;
      if (key.startsWith('abs:')) {
        mode = MODE_ABS;
        name = key.slice(4);
      } else if (key.startsWith('pos:')) {
        mode = MODE_POS;
        name = key.slice(4);
      } else if (key.startsWith('neg:')) {
        mode = MODE_NEG;
        name = key.slice(4);
      }
      this.slots.push(table.slot(rename ? rename(name) : name));
      this.coefs.push(coef);
      this.modes.push(mode);
    }
  }

  /** True when the sum has no terms and no constant: it is always 0. */
  public get isZero(): boolean {
    return this.slots.length === 0 && this.constant === 0;
  }

  public eval(): number {
    const values = this.table.values;
    let sum = this.constant;
    for (let i = 0; i < this.slots.length; i++) {
      let s = values[this.slots[i]];
      const mode = this.modes[i];
      if (mode === MODE_ABS) s = Math.abs(s);
      else if (mode === MODE_POS) s = Math.max(0, s);
      else if (mode === MODE_NEG) s = Math.max(0, -s);
      sum += s * this.coefs[i];
    }
    return sum;
  }
}
