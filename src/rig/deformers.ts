import type { DeformableLayer, VertexDeformContext, VertexOffset } from '../deformableMesh';
import type { DeformerSpec, MaskSpec } from './schema';
import { CompiledLinear, type SignalTable } from './signals';

export interface CompiledDeformer {
  /** Evaluate per-frame scalars. */
  prepare(time: number): void;
  /** Add this deformer's displacement for one vertex. */
  apply(ctx: VertexDeformContext, out: VertexOffset): void;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function maskAt(spec: MaskSpec, u: number, v: number): number {
  if (Array.isArray(spec)) {
    let product = 1;
    for (const part of spec) product *= maskAt(part, u, v);
    return product;
  }
  if (typeof spec === 'string') {
    switch (spec) {
      case 'one':
        return 1;
      case 'arch':
        return Math.sin(u * Math.PI);
      case 'archV':
        return Math.sin(v * Math.PI);
      case 'bell':
        return Math.sin(u * Math.PI) * Math.sin(v * Math.PI);
      case 'u':
        return u - 0.5;
      case 'v':
        return 0.5 - v;
      case 'cup':
        return -((u - 0.5) * (u - 0.5));
      default:
        throw new Error(`Unknown mask "${spec as string}"`);
    }
  }
  switch (spec.fn) {
    case 'ramp': {
      const c = spec.axis === 'u' ? u : v;
      return Math.pow(clamp01((c - spec.from) / (spec.to - spec.from)), spec.power ?? 1);
    }
    case 'dome': {
      const cx = u - 0.5;
      const cy = v - 0.5;
      return Math.max(0, spec.radius - (cx * cx + cy * cy));
    }
    case 'outer':
      return spec.base + spec.gain * Math.abs(u - 0.5) * 2;
    default:
      throw new Error(`Unknown mask function "${(spec as { fn: string }).fn}"`);
  }
}

/** Masks depend only on (u, v), so they are baked once per vertex. */
export function bakeMask(layer: DeformableLayer, spec: MaskSpec | undefined): Float32Array {
  const baked = new Float32Array(layer.vertexCount);
  for (let i = 0; i < layer.vertexCount; i++) {
    baked[i] = spec === undefined ? 1 : maskAt(spec, layer.uNorm[i], layer.vNorm[i]);
  }
  return baked;
}

export function compileDeformer(
  spec: DeformerSpec,
  layer: DeformableLayer,
  signals: SignalTable
): CompiledDeformer {
  switch (spec.type) {
    case 'field': {
      const mask = bakeMask(layer, spec.mask);
      const lx = new CompiledLinear(signals, spec.x);
      const ly = new CompiledLinear(signals, spec.y);
      const lz = new CompiledLinear(signals, spec.z);
      const unit = spec.scale === 'width' ? layer.width : spec.scale === 'height' ? layer.height : 1;
      let x = 0;
      let y = 0;
      let z = 0;
      return {
        prepare() {
          x = lx.eval() * unit;
          y = ly.eval() * unit;
          z = lz.eval() * unit;
        },
        apply(ctx, out) {
          const m = mask[ctx.index];
          out.dx += m * x;
          out.dy += m * y;
          out.dz += m * z;
        },
      };
    }

    case 'wave': {
      const mask = bakeMask(layer, spec.mask);
      const spatial = new Float32Array(layer.vertexCount);
      for (let i = 0; i < layer.vertexCount; i++) {
        spatial[i] = layer.uNorm[i] * (spec.ku ?? 0) + layer.vNorm[i] * (spec.kv ?? 0) + (spec.phase ?? 0);
      }
      const gustSlot = signals.slot('wind.gust');
      const amp = spec.amp ?? 0;
      const gustAmp = spec.gustAmp ?? 0;
      const axis = spec.axis;
      let timePhase = 0;
      let strength = 0;
      return {
        prepare(time) {
          timePhase = time * spec.speed;
          strength = amp + signals.values[gustSlot] * gustAmp;
        },
        apply(ctx, out) {
          const d = Math.sin(timePhase + spatial[ctx.index]) * strength * mask[ctx.index];
          if (axis === 'x') out.dx += d;
          else if (axis === 'y') out.dy += d;
          else out.dz += d;
        },
      };
    }

    case 'hinge': {
      const bendMask = bakeMask(layer, spec.bendMask);
      const lAngle = new CompiledLinear(signals, spec.angle);
      const lBend = new CompiledLinear(signals, spec.bend);
      // Joint position relative to the layer pivot; (0, 0) means "bend about the pivot".
      const jointX = spec.bendPivot ? (spec.bendPivot[0] - 0.5) * layer.width - layer.pivotLocalX : 0;
      const jointY = spec.bendPivot ? (0.5 - spec.bendPivot[1]) * layer.height - layer.pivotLocalY : 0;
      let angleCos = 1;
      let angleSin = 0;
      let bend = 0;
      return {
        prepare() {
          const angle = lAngle.eval();
          angleCos = Math.cos(angle);
          angleSin = Math.sin(angle);
          bend = lBend.eval();
        },
        apply(ctx, out) {
          // Bend about the joint first, then swing the whole limb about the pivot.
          const b = bend * bendMask[ctx.index];
          const bc = Math.cos(b);
          const bs = Math.sin(b);
          const rx = ctx.px - jointX;
          const ry = ctx.py - jointY;
          const x = jointX + rx * bc - ry * bs;
          const y = jointY + rx * bs + ry * bc;
          out.dx += x * angleCos - y * angleSin - ctx.px;
          out.dy += x * angleSin + y * angleCos - ctx.py;
        },
      };
    }

    default:
      throw new Error(`Unknown deformer type "${(spec as { type: string }).type}"`);
  }
}
