/**
 * Builds a skeleton for a character whose layers are named by the
 * anime_humanoid roles, from the layers' boxes and, where given, their alpha:
 * the body column (root, hips, spine, chest, neck, head), two-bone arms and
 * legs, and physics chains for the hair, side locks, scarf tail, skirt, ears and
 * bow. Its joints are a first draft to check against the art.
 *
 * Only type imports here: scripts/autorig.ts runs this file under plain Node.
 */
import type { BoneSpec, CharacterManifest, LayerMeta, RigTemplate } from './schema';

/** A layer's decoded RGBA texture. */
export interface LayerImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Pixels at least this opaque count as the part. */
const ALPHA_CUTOFF = 128;
/** The head joint sits below the chin by this fraction of the head's height. */
const HEAD_JOINT_BELOW_CHIN = 0.07;
/** The chest joint, from the spine's base up toward the neck's base. */
const CHEST_ALONG_SPINE = 0.6;
/** Limbs: shoulder / hip, elbow / knee and wrist / ankle as fractions down the part. */
const ARM_JOINTS = [0.08, 0.48, 0.86];
const LEG_JOINTS = [0.08, 0.47, 0.92];
/** Back hair hangs free below the head's centre by this many head radii. */
const HAIR_ROOT_BELOW_CENTER = 0.3;
const HAIR_BONES = 3;
const LOCK_BONES = 2;
const SCARF_BONES = 2;
const SKIRT_BONES = 2;
/** Ear joint: this far down the ear from its tip. */
const EAR_JOINT = 0.45;
/** A side lock swings from where it comes out from under the bangs, and at least this far down it. */
const LOCK_ROOT = 0.15;

/** The opaque extent of a layer, row by row, in master pixels. */
class Shape {
  public readonly top: number;
  public readonly bottom: number;
  /** Per master row from `top`: [x0, x1] of the opaque span, or null. */
  private readonly spans: Array<[number, number] | null>;

  constructor(meta: LayerMeta, image: LayerImage | null) {
    const [x0, y0, x1, y1] = meta.bbox;
    const rows = Math.max(1, Math.round(y1 - y0));
    const spans: Array<[number, number] | null> = [];
    for (let r = 0; r < rows; r++) {
      if (!image) {
        spans.push([x0, x1]);
        continue;
      }
      const py = Math.min(image.height - 1, Math.floor(((r + 0.5) / rows) * image.height));
      let a = -1;
      let b = -1;
      for (let px = 0; px < image.width; px++) {
        if (image.data[(py * image.width + px) * 4 + 3] >= ALPHA_CUTOFF) {
          if (a < 0) a = px;
          b = px;
        }
      }
      const sx = (x1 - x0) / image.width;
      spans.push(a < 0 ? null : [x0 + a * sx, x0 + (b + 1) * sx]);
    }
    const first = spans.findIndex((s) => s !== null);
    const last = spans.length - 1 - [...spans].reverse().findIndex((s) => s !== null);
    if (first < 0) throw new Error(`Layer "${meta.id}" has no opaque pixels`);
    this.top = y0 + first;
    this.bottom = y0 + last + 1;
    this.spans = spans.slice(first, last + 1);
  }

  public get height(): number {
    return this.bottom - this.top;
  }

  /** The opaque span at master row y, from the nearest row that has one. */
  public spanAt(y: number): [number, number] {
    const r = Math.min(this.spans.length - 1, Math.max(0, Math.floor(y - this.top)));
    for (let d = 0; d < this.spans.length; d++) {
      const span = this.spans[r - d] ?? this.spans[r + d];
      if (span) return span;
    }
    throw new Error('unreachable: a shape has at least one span');
  }

  public centerAt(y: number): number {
    const [a, b] = this.spanAt(y);
    return (a + b) / 2;
  }

  /** The lowest row whose span covers x, or null when none does. */
  public bottomAt(x: number): number | null {
    for (let r = this.spans.length - 1; r >= 0; r--) {
      const span = this.spans[r];
      if (span && span[0] <= x && x <= span[1]) return this.top + r + 1;
    }
    return null;
  }

  /** The point on the part's middle line `t` of the way down (0 = top, 1 = bottom). */
  public along(t: number): [number, number] {
    const y = this.top + t * this.height;
    return [this.centerAt(y), y];
  }

  /** Mean of the opaque spans' middles, weighted by their widths. */
  public centroid(): [number, number] {
    let sw = 0;
    let sx = 0;
    let sy = 0;
    this.spans.forEach((span, r) => {
      if (!span) return;
      const w = span[1] - span[0];
      sw += w;
      sx += w * (span[0] + span[1]) * 0.5;
      sy += w * (this.top + r + 0.5);
    });
    return [sx / sw, sy / sw];
  }
}

function round(p: [number, number]): [number, number] {
  return [Math.round(p[0] * 2) / 2, Math.round(p[1] * 2) / 2];
}

/**
 * The skeleton for `manifest`. `imageOf` gives a layer's texture (for its alpha);
 * without it, or when it returns null, the layer's box stands for its shape.
 * Bones hanging off the head take the depthBias of the role they carry, from
 * `template` (merged with the manifest's own role overrides).
 */
export function autorig(
  manifest: CharacterManifest,
  template: RigTemplate,
  imageOf: (layer: LayerMeta) => LayerImage | null = () => null
): BoneSpec[] {
  const roles = { ...template.roles, ...manifest.rig?.roles };
  const shapes = new Map<string, Shape>();
  /** The shape of the first layer of `role`, or null. */
  const shape = (role: string): Shape | null => {
    const meta = manifest.layers.find((l) => l.role === role);
    if (!meta) return null;
    let s = shapes.get(meta.id);
    if (!s) {
      s = new Shape(meta, imageOf(meta));
      shapes.set(meta.id, s);
    }
    return s;
  };
  const depthOf = (role: string): number | undefined => roles[role]?.depthBias;

  const bones: BoneSpec[] = [];
  const add = (bone: BoneSpec): void => {
    bones.push({ ...bone, at: round(bone.at), ...(bone.tip ? { tip: round(bone.tip) } : {}) });
  };
  /** A chain of `count` bones down `points` (count + 1 points), each hanging from the one before. */
  const chain = (
    prefix: string,
    parent: string,
    points: Array<[number, number]>,
    extra: Pick<BoneSpec, 'depth' | 'physics'>
  ): void => {
    for (let k = 0; k + 1 < points.length; k++) {
      add({
        name: `${prefix}.${k}`,
        parent: k === 0 ? parent : `${prefix}.${k - 1}`,
        at: points[k],
        tip: points[k + 1],
        ...(k === 0 && extra.depth !== undefined ? { depth: extra.depth } : {}),
        physics: extra.physics,
      });
    }
  };
  const down = (s: Shape, from: number, to: number, count: number): Array<[number, number]> =>
    Array.from({ length: count + 1 }, (_, k) => s.along(from + ((to - from) * k) / count));

  const head = shape('head_base');
  const torso = shape('torso');
  const neck = shape('neck');
  const legs = [shape('leg_left'), shape('leg_right')].filter((s): s is Shape => s !== null);
  const ground = Math.max(
    ...manifest.layers.map((l) => shape(l.role)?.bottom ?? 0),
    legs.length > 0 ? 0 : manifest.masterHeight
  );
  const cx = torso ? torso.centerAt(torso.top + torso.height * 0.5) : manifest.masterWidth / 2;

  // The body column, bottom up.
  const headTop = head ? head.top : manifest.masterHeight * 0.1;
  const chin = head ? head.bottom : manifest.masterHeight * 0.27;
  const headY = chin + HEAD_JOINT_BELOW_CHIN * (chin - headTop);
  const headX = head ? head.centerAt(chin - 2) : cx;
  const neckY = neck ? Math.max(neck.bottom, headY + 1) : headY + (chin - headTop) * 0.25;
  const spineY = torso ? torso.bottom : neckY + (chin - headTop) * 1.5;
  const chestY = spineY + CHEST_ALONG_SPINE * (neckY - spineY);
  const hipY = legs.length > 0 ? Math.max(...legs.map((l) => l.top + LEG_JOINTS[0] * l.height)) : spineY + 40;

  add({ name: 'root', at: [cx, ground] });
  add({ name: 'hips', parent: 'root', at: [cx, hipY], tip: [cx, spineY] });
  add({ name: 'spine', parent: 'hips', at: [cx, spineY], tip: [cx, chestY] });
  add({ name: 'chest', parent: 'spine', at: [cx, chestY], tip: [cx, neckY] });
  add({ name: 'neck', parent: 'chest', at: [cx, neckY], tip: [headX, headY] });
  add({ name: 'head', parent: 'neck', at: [headX, headY], tip: [headX, headTop] });

  for (const [side, suffix] of [['left', 'L'], ['right', 'R']] as const) {
    const leg = shape(`leg_${side}`);
    if (leg) {
      const [hip, knee, ankle] = LEG_JOINTS.map((t) => leg.along(t));
      add({ name: `thigh.${suffix}`, parent: 'hips', at: hip, tip: knee });
      add({ name: `shin.${suffix}`, parent: `thigh.${suffix}`, at: knee, tip: ankle });
    }
    const arm = shape(`arm_${side}`);
    if (arm) {
      const [shoulder, elbow, wrist] = ARM_JOINTS.map((t) => arm.along(t));
      add({ name: `upperArm.${suffix}`, parent: 'chest', at: shoulder, tip: elbow });
      add({ name: `foreArm.${suffix}`, parent: `upperArm.${suffix}`, at: elbow, tip: wrist });
    }
  }

  const ellipse = manifest.headEllipse;
  const backHair = shape('back_hair');
  if (backHair) {
    const centerY = ellipse ? ellipse.center[1] : (headTop + chin) / 2;
    const radiusY = ellipse ? ellipse.radius[1] : (chin - headTop) / 2;
    const rootY = Math.max(backHair.top, centerY + HAIR_ROOT_BELOW_CENTER * radiusY);
    const from = (rootY - backHair.top) / backHair.height;
    const points = down(backHair, from, 0.98, HAIR_BONES).map(([, y]): [number, number] => [headX, y]);
    chain('hair.back', 'head', points, { depth: depthOf('back_hair'), physics: 'hair' });
  }

  const bangs = shape('front_bangs');
  for (const [side, suffix] of [['left', 'L'], ['right', 'R']] as const) {
    const lock = shape(`side_lock_${side}`);
    if (lock) {
      // Above that the bangs cover it and it turns with the head, as they do.
      const covered = bangs?.bottomAt(lock.along(LOCK_ROOT)[0]) ?? lock.top;
      const root = Math.min(0.5, Math.max(LOCK_ROOT, (covered - lock.top) / lock.height));
      chain(`lock.${suffix}`, 'head', down(lock, root, 0.98, LOCK_BONES), {
        depth: depthOf(`side_lock_${side}`),
        physics: 'lock',
      });
    }
    const ear = shape(`ear_${side}`);
    if (ear) {
      add({
        name: `ear.${suffix}`,
        parent: 'head',
        at: ear.along(EAR_JOINT),
        tip: [ear.centerAt(ear.top), ear.top],
        depth: depthOf(`ear_${side}`),
        physics: 'ear',
      });
    }
  }

  const bow = shape('hair_bow');
  if (bow) {
    const [bx, by] = bow.centroid();
    add({ name: 'bow', parent: 'head', at: [bx, by], tip: [bx, bow.bottom], depth: depthOf('hair_bow'), physics: 'bow' });
  }

  const scarf = shape('scarf_tail');
  if (scarf) chain('scarf', 'neck', down(scarf, 0.1, 0.98, SCARF_BONES), { physics: 'scarf' });

  const skirt = shape('skirt');
  if (skirt) {
    const waistY = skirt.top + 0.04 * skirt.height;
    const hemY = skirt.bottom - 0.05 * skirt.height;
    const [wa, wb] = skirt.spanAt(waistY);
    // The hem's own edge is ragged; its width is taken a little above it.
    const [ha, hb] = skirt.spanAt(skirt.top + 0.85 * skirt.height);
    const mid = (wa + wb) / 2;
    // Her left is the viewer's right.
    for (const [suffix, sign] of [['L', 1], ['R', -1]] as const) {
      const points: Array<[number, number]> = [];
      for (let k = 0; k <= SKIRT_BONES; k++) {
        const t = k / SKIRT_BONES;
        const x = mid + sign * ((1 - t) * 0.25 * (wb - wa) + t * 0.3 * (hb - ha));
        points.push([x, waistY + t * (hemY - waistY)]);
      }
      chain(`skirt.${suffix}`, 'hips', points, { physics: 'skirt' });
    }
  }
  return bones;
}
