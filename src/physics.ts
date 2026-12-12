const SPRING_SUBSTEP_RATE = 120;

/** A damped spring, used for everything that swings: hair, ears, ribbons, skirt. */
export class Spring1D {
  public value = 0;
  public velocity = 0;

  constructor(
    public stiffness: number,
    public damping: number
  ) {}

  public step(target: number, dt: number, impulse = 0): number {
    // Fixed substeps of at most 1/120 s, so a swing looks the same at 60 and 144 fps.
    const clampedDt = Math.min(dt, 0.04);
    const steps = Math.max(1, Math.ceil(clampedDt * SPRING_SUBSTEP_RATE - 1e-9));
    const h = clampedDt / steps;
    for (let i = 0; i < steps; i++) {
      const force = (target - this.value) * this.stiffness - this.velocity * this.damping + impulse;
      this.velocity += force * h;
      this.value += this.velocity * h;
    }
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

  public triggerGust(strength: number): void {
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

/**
 * One step of a critically damped spring toward `target`, exact for any dt (so
 * the motion is the same at 60 and 144 fps). Returns the new position and velocity.
 */
export function criticalSpring(x: number, v: number, target: number, omega: number, dt: number): [number, number] {
  const d = x - target;
  const e = Math.exp(-omega * dt);
  const j = (v + omega * d) * dt;
  return [target + (d + j) * e, (v - omega * j) * e];
}
