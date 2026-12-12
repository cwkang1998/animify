/**
 * The One Euro filter (Casiez, Roussel and Vogel, CHI 2012): a low-pass filter whose
 * cutoff rises with speed, so a still face does not jitter and a fast turn does not lag.
 */
export class OneEuroFilter {
  private x: number | null = null;
  private dx = 0;

  /**
   * @param minCutoff Hz at rest; lower is smoother but lags more.
   * @param beta How much the cutoff rises with speed; higher reacts faster to quick moves.
   * @param dCutoff Hz for the speed estimate itself.
   */
  constructor(
    public minCutoff = 1.5,
    public beta = 0.4,
    public dCutoff = 1
  ) {}

  public reset(): void {
    this.x = null;
    this.dx = 0;
  }

  public filter(value: number, dt: number): number {
    if (this.x === null || dt <= 0) {
      this.x = value;
      this.dx = 0;
      return value;
    }
    const rawDx = (value - this.x) / dt;
    this.dx += alpha(this.dCutoff, dt) * (rawDx - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += alpha(cutoff, dt) * (value - this.x);
    return this.x;
  }
}

function alpha(cutoff: number, dt: number): number {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
}
