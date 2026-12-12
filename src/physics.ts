/** A damped spring, used for everything that swings: hair, ears, ribbons, skirt. */
export class Spring1D {
  public value = 0;
  public velocity = 0;

  constructor(
    public stiffness: number,
    public damping: number,
    initial = 0
  ) {
    this.value = initial;
  }

  public step(target: number, dt: number, impulse = 0): number {
    const clampedDt = Math.min(dt, 0.04);
    const force = (target - this.value) * this.stiffness - this.velocity * this.damping + impulse;
    this.velocity += force * clampedDt;
    this.value += this.velocity * clampedDt;
    return this.value;
  }
}

export interface WindSample {
  /** Sideways push: a slow breeze plus any gust. */
  force: number;
  /** Fast flutter, -1..1. */
  turbulence: number;
  /** Strength of the current gust, 0 when calm. */
  gust: number;
}

const MAX_GUST_VELOCITY = 9;

/** A layered sine breeze plus gusts, triggered by hand or every few seconds. */
export class WindField {
  private gustStrength = 0;
  private gustVel = 0;
  private nextAutoGust = 4.5;

  public triggerGust(strength = 1.35): void {
    // Capped so holding the gust key does not wind it up without limit.
    this.gustVel = Math.min(this.gustVel + strength * 3.8, MAX_GUST_VELOCITY);
  }

  public sample(time: number, dt: number): WindSample {
    this.nextAutoGust -= dt;
    if (this.nextAutoGust <= 0) {
      this.triggerGust(0.75 + Math.random() * 0.55);
      this.nextAutoGust = 6.5 + Math.random() * 5.5;
    }

    // A gust is a damped pulse: it swells, then dies away.
    const clampedDt = Math.min(dt, 0.04);
    const acc = -this.gustStrength * 4.5 - this.gustVel * 2.1;
    this.gustVel += acc * clampedDt;
    this.gustStrength = Math.max(0, this.gustStrength + this.gustVel * clampedDt);

    const baseBreeze =
      0.24 * Math.sin(time * 0.85) +
      0.14 * Math.sin(time * 1.95 + 1.3) +
      0.07 * Math.cos(time * 3.4 + 0.5);

    const gustWave = this.gustStrength * (0.85 + 0.25 * Math.sin(time * 4.2));
    const turbulence = 0.5 * Math.sin(time * 5.1) + 0.5 * Math.cos(time * 3.7);
    return {
      force: baseBreeze + gustWave,
      turbulence,
      gust: this.gustStrength,
    };
  }
}
