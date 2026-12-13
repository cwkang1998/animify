import * as THREE from 'three';
import type { DeformableLayer, VertexOffset } from '../deformableMesh';
import type { CompiledDeformer } from './deformers';
import { headSurfaceDepth } from './headTurn';
import type { SkinWeights } from './schema';
import type { HeadFrame, Skeleton } from './skeleton';

/** Linear blend skinning keeps at most this many bones per vertex. */
export const MAX_INFLUENCES = 4;
/**
 * Automatic weights compare a vertex's distance to each bone's rest segment as
 * (distance beyond the segment's ends) + PERPENDICULAR_SHARE * (distance from its
 * line): along a chain the bones hand over at the joints in straight bands
 * across the part, however wide it is, while bones side by side still share
 * what lies between them.
 */
const PERPENDICULAR_SHARE = 0.25;
/** Bones hand over across this fraction of the shorter bone's length either side of a joint... */
const BAND_FRACTION = 0.3;
/** ...and never more sharply than over this many master pixels. */
const MIN_BAND_PX = 4;

export interface Skin {
  /** MAX_INFLUENCES per vertex: bone index (-1 = none) and weight, heaviest first, summing to 1. */
  bones: Int16Array;
  weights: Float32Array;
  /** For layers bound to the head: each vertex's place on the head ellipse and its depth. */
  head: { nx: Float32Array; ny: Float32Array; depth: Float32Array } | null;
}

/** Distance of (x, y) to bone b's rest segment, as the automatic weights measure it. */
function boneDistance(sk: Skeleton, b: number, x: number, y: number): number {
  const ax = sk.restX[b];
  const ay = sk.restY[b];
  const L = sk.length[b];
  if (L === 0) return Math.hypot(x - ax, y - ay);
  const ux = (sk.tipX[b] - ax) / L;
  const uy = (sk.tipY[b] - ay) / L;
  const rx = x - ax;
  const ry = y - ay;
  const t = rx * ux + ry * uy;
  const along = t < 0 ? -t : t > L ? t - L : 0;
  return along + PERPENDICULAR_SHARE * Math.abs(rx * uy - ry * ux);
}

/**
 * Binds a layer's vertices to `candidates` (bone indices): automatic weights from
 * the distance to each bone (the nearest takes 1, the others fade out over a band
 * about the joints). A vertex that `explicit` weights (by bone name) list takes
 * only those, its automatic weights dropped. At most MAX_INFLUENCES are kept,
 * normalised.
 */
export function buildSkin(
  layer: DeformableLayer,
  candidates: number[],
  explicit: Record<string, SkinWeights> | undefined,
  sk: Skeleton,
  pxToWorld: number,
  head: HeadFrame,
  depthBias: number
): Skin {
  const n = layer.vertexCount;
  const bones = new Int16Array(n * MAX_INFLUENCES).fill(-1);
  const weights = new Float32Array(n * MAX_INFLUENCES);

  const overrides: Array<{ bone: number; byVertex: Map<number, number> }> = [];
  for (const [name, spec] of Object.entries(explicit ?? {})) {
    const bone = sk.index(name);
    if (bone < 0) throw new Error(`Layer "${layer.id}": skin weights for unknown bone "${name}"`);
    if (spec.v.length !== spec.w.length) {
      throw new Error(`Layer "${layer.id}": skin weights of "${name}" need one weight per vertex`);
    }
    const byVertex = new Map<number, number>();
    spec.v.forEach((v, k) => {
      if (!Number.isInteger(v) || v < 0 || v >= n) {
        throw new Error(`Layer "${layer.id}": skin weight vertex ${v} of "${name}" is not in 0..${n - 1}`);
      }
      byVertex.set(v, Math.max(0, spec.w[k]));
    });
    overrides.push({ bone, byVertex });
  }
  const all = [...new Set([...candidates, ...overrides.map((o) => o.bone)])];
  const automatic = all.map((b) => candidates.includes(b));
  const minBand = MIN_BAND_PX * pxToWorld;
  const dist = new Float64Array(all.length);
  const w = new Float64Array(all.length);
  const order = all.map((_, k) => k);

  const base = layer.basePositions;
  for (let i = 0; i < n; i++) {
    const x = layer.restX + base[i * 3];
    const y = layer.restY + base[i * 3 + 1];
    let nearest = 0;
    for (let k = 0; k < all.length; k++) {
      dist[k] = automatic[k] ? boneDistance(sk, all[k], x, y) : Infinity;
      if (dist[k] < dist[nearest]) nearest = k;
    }
    const nearLength = sk.length[all[nearest]];
    for (let k = 0; k < all.length; k++) {
      if (dist[k] === Infinity) {
        w[k] = 0;
        continue;
      }
      const shorter = Math.min(sk.length[all[k]], nearLength);
      const band = Math.max(minBand, BAND_FRACTION * shorter);
      w[k] = 1 - THREE.MathUtils.smoothstep(dist[k] - dist[nearest], 0, band);
    }
    let pinned = false;
    for (const o of overrides) {
      const value = o.byVertex.get(i);
      if (value === undefined) continue;
      if (!pinned) {
        pinned = true;
        w.fill(0);
      }
      w[all.indexOf(o.bone)] = value;
    }
    order.sort((a, b) => w[b] - w[a]);
    let sum = 0;
    for (let j = 0; j < MAX_INFLUENCES && j < order.length; j++) sum += w[order[j]];
    const at = i * MAX_INFLUENCES;
    if (!(sum > 0)) {
      // Explicit zeros everywhere: keep the vertex on its nearest bone.
      bones[at] = all[nearest];
      weights[at] = 1;
      continue;
    }
    for (let j = 0; j < MAX_INFLUENCES && j < order.length; j++) {
      const k = order[j];
      if (w[k] <= 0) break;
      bones[at + j] = all[k];
      weights[at + j] = w[k] / sum;
    }
  }

  let headPoints: Skin['head'] = null;
  if (sk.headIndex >= 0 && bones.includes(sk.headIndex)) {
    headPoints = { nx: new Float32Array(n), ny: new Float32Array(n), depth: new Float32Array(n) };
    for (let i = 0; i < n; i++) {
      const nx = (layer.restX + base[i * 3] - head.centerX) / head.radiusX;
      const ny = (layer.restY + base[i * 3 + 1] - head.centerY) / head.radiusY;
      headPoints.nx[i] = nx;
      headPoints.ny[i] = ny;
      headPoints.depth[i] = headSurfaceDepth(nx, ny) + depthBias;
    }
  }
  return { bones, weights, head: headPoints };
}

const scratch: VertexOffset = { dx: 0, dy: 0, dz: 0 };

/**
 * Poses a layer: each vertex at rest plus its deformers (in the layer's rest
 * space), then p = sum_b w_b * S_b * H_b(p), where H is the head turn for the
 * head bone and nothing for the others.
 */
export function skinLayer(
  layer: DeformableLayer,
  skin: Skin,
  sk: Skeleton,
  head: HeadFrame,
  deformers: CompiledDeformer[]
): void {
  const pos = layer.positions;
  const base = layer.basePositions;
  const S = sk.skin;
  const headBone = sk.headIndex;
  const hp = skin.head;
  const turn = head.turn;
  const ox = layer.restX;
  const oy = layer.restY;
  for (let i = 0; i < layer.vertexCount; i++) {
    const i3 = i * 3;
    scratch.dx = 0;
    scratch.dy = 0;
    scratch.dz = 0;
    for (let k = 0; k < deformers.length; k++) deformers[k].apply(i, scratch);
    const px = ox + base[i3] + scratch.dx;
    const py = oy + base[i3 + 1] + scratch.dy;
    let x = 0;
    let y = 0;
    const b4 = i * MAX_INFLUENCES;
    for (let j = 0; j < MAX_INFLUENCES; j++) {
      const b = skin.bones[b4 + j];
      if (b < 0) break;
      const w = skin.weights[b4 + j];
      let qx = px;
      let qy = py;
      if (b === headBone && hp) {
        turn.at(hp.nx[i], hp.ny[i], hp.depth[i]);
        qx += turn.dx;
        qy += turn.dy;
      }
      const o = b * 6;
      x += w * (S[o] * qx + S[o + 2] * qy + S[o + 4]);
      y += w * (S[o + 1] * qx + S[o + 3] * qy + S[o + 5]);
    }
    pos[i3] = x - ox;
    pos[i3 + 1] = y - oy;
    pos[i3 + 2] = base[i3 + 2] + scratch.dz;
  }
  layer.commit();
}
