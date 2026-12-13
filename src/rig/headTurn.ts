import type { CharacterManifest } from './schema';

/**
 * How far the front of the head travels at full yaw / pitch, as a fraction of the
 * head's radius (the sine of the turn on its ellipsoid). Each point turns on the
 * ellipsoid rather than sliding: the middle of the face travels furthest, the
 * side turning away bunches up and the side turning in spreads out.
 */
const HEAD_TURN = { x: 0.28, y: 0.17 };
/**
 * Anime faces narrow on the side turning away more than a round head would: at
 * full yaw the far half of the outline draws in by this fraction of the radius.
 */
const HEAD_FAR_PULL = 0.05;
/** The head ellipse defaults to the head_base layer's box, enlarged by this. */
const HEAD_ELLIPSE_MARGIN = 1.08;
/** Softens the head surface's rim so layers that cross the outline bend smoothly. */
const HEAD_RIM_SOFTNESS = 0.1;

export type HeadEllipse = NonNullable<CharacterManifest['headEllipse']>;

/**
 * The manifest's head ellipse, else the head_base layer's box slightly enlarged,
 * as the surface the head turns on. Throws on a radius that is not above 0.
 */
export function headEllipseOf(manifest: CharacterManifest): HeadEllipse {
  if (manifest.headEllipse) {
    const [rx, ry] = manifest.headEllipse.radius;
    if (!(rx > 0 && ry > 0 && Number.isFinite(rx) && Number.isFinite(ry))) {
      throw new Error(`headEllipse: radius [${rx}, ${ry}] must be above 0 on both axes`);
    }
    return manifest.headEllipse;
  }
  const head =
    manifest.layers.find((l) => l.id === 'head_base') ?? manifest.layers.find((l) => l.role === 'head_base');
  if (!head) {
    console.warn('No head_base layer and no headEllipse in the manifest: the head will turn flat.');
  }
  const [x0, y0, x1, y1] = head?.bbox ?? [0, 0, manifest.masterWidth, manifest.masterHeight];
  return {
    center: [(x0 + x1) / 2, (y0 + y1) / 2],
    radius: [((x1 - x0) / 2) * HEAD_ELLIPSE_MARGIN, ((y1 - y0) / 2) * HEAD_ELLIPSE_MARGIN],
  };
}

/**
 * Depth of a point on a rounded head, from its position in head radii: 1 at the
 * centre, falling to about 0.2 at the outline and fading to 0 beyond it. It is
 * sqrt(1 - r²) with the rim softened, so the warp has no crease at the outline.
 */
export function headSurfaceDepth(nx: number, ny: number): number {
  const s = 1 - nx * nx - ny * ny;
  const softS = (s + Math.sqrt(s * s + HEAD_RIM_SOFTNESS * HEAD_RIM_SOFTNESS)) / 2;
  return Math.sqrt(softS);
}

/**
 * The head turn at one frame's yaw and pitch: how a point on the head ellipse
 * moves, in the head's rest frame (before its roll). The point turns on the
 * ellipsoid, so it moves by its depth times the sine of the turn and draws in by
 * one minus the cosine; the half of the outline turning away draws in further.
 * Distances are in the units of the radii given to `set`.
 */
export class HeadTurn {
  public dx = 0;
  public dy = 0;
  private radiusX = 0;
  private radiusY = 0;
  private sinX = 0;
  private cosX1 = 0;
  private sinY = 0;
  private cosY1 = 0;
  private far = 0;
  private farSign = 0;

  public set(yaw: number, pitch: number, radiusX: number, radiusY: number): void {
    const ax = yaw * Math.asin(HEAD_TURN.x);
    const ay = pitch * Math.asin(HEAD_TURN.y);
    this.radiusX = radiusX;
    this.radiusY = radiusY;
    this.sinX = Math.sin(ax);
    this.cosX1 = Math.cos(ax) - 1;
    this.sinY = Math.sin(ay);
    this.cosY1 = Math.cos(ay) - 1;
    this.far = HEAD_FAR_PULL * Math.abs(yaw);
    this.farSign = Math.sign(yaw);
  }

  /** Sets dx, dy for the point at (nx, ny) radii from the head's centre, at this depth. */
  public at(nx: number, ny: number, depth: number): void {
    const farSide = Math.max(0, nx * this.farSign);
    this.dx = this.radiusX * (depth * this.sinX + nx * this.cosX1 - this.far * farSide * this.farSign);
    this.dy = this.radiusY * (depth * this.sinY + ny * this.cosY1);
  }
}
