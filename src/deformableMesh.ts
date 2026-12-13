import * as THREE from 'three';
import { createDeformableWireframeMaterial } from './shaders';

export interface VertexDeformContext {
  /** Index of this vertex in the mesh */
  index: number;
  /** Normalized horizontal coordinate across this mesh: 0 (left) -> 1 (right) */
  u: number;
  /** Normalized vertical coordinate across this mesh: 0 (top) -> 1 (bottom) */
  v: number;
  /** Local rest X relative to mesh center */
  x: number;
  /** Local rest Y relative to mesh center */
  y: number;
}

/** A vertex's displacement from its rest position, in mesh-local units. */
export interface VertexOffset {
  dx: number;
  dy: number;
  dz: number;
}

export type VertexDeformFn = (ctx: VertexDeformContext, out: VertexOffset) => void;

/** Layers are never coarser than this many segments a side, so they bend smoothly. */
const MIN_SEGMENTS = 16;

/**
 * A textured plane subdivided into a grid that can be bent per vertex. It keeps the
 * rest positions, so each frame's deformation starts from rest, and a wireframe
 * overlay shares the live geometry. Vertex i sits at row floor(i / (segX + 1)),
 * column i % (segX + 1), row 0 at the top.
 */
export class DeformableLayer {
  public readonly id: string;
  public readonly mesh: THREE.Mesh;
  public readonly wireMesh: THREE.Mesh;
  public readonly geometry: THREE.PlaneGeometry;
  public readonly material: THREE.ShaderMaterial;

  public readonly width: number;
  public readonly height: number;
  public readonly restX: number;
  public readonly restY: number;
  public readonly restZ: number;
  public readonly segX: number;
  public readonly segY: number;

  /** Rest positions relative to the mesh centre, xyz per vertex. */
  public readonly basePositions: Float32Array;
  public readonly uNorm: Float32Array;
  public readonly vNorm: Float32Array;
  public readonly vertexCount: number;
  private readonly scratchOut = { dx: 0, dy: 0, dz: 0 };
  private readonly scratchCtx: VertexDeformContext = { index: 0, u: 0, v: 0, x: 0, y: 0 };

  constructor(opts: {
    id: string;
    width: number;
    height: number;
    restX: number;
    restY: number;
    restZ: number;
    segX: number;
    segY: number;
    material: THREE.ShaderMaterial;
    wireColor: number;
    renderOrder: number;
  }) {
    this.id = opts.id;
    this.width = opts.width;
    this.height = opts.height;
    this.restX = opts.restX;
    this.restY = opts.restY;
    this.restZ = opts.restZ;
    this.segX = Math.max(MIN_SEGMENTS, opts.segX);
    this.segY = Math.max(MIN_SEGMENTS, opts.segY);
    this.material = opts.material;

    this.geometry = new THREE.PlaneGeometry(opts.width, opts.height, this.segX, this.segY);
    const pos = this.geometry.attributes.position as THREE.BufferAttribute;
    this.vertexCount = pos.count;
    this.basePositions = new Float32Array(pos.array.length);
    this.basePositions.set(pos.array as Float32Array);

    this.uNorm = new Float32Array(this.vertexCount);
    this.vNorm = new Float32Array(this.vertexCount);
    const uv = this.geometry.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < this.vertexCount; i++) {
      this.uNorm[i] = uv.getX(i); // 0 left -> 1 right
      this.vNorm[i] = 1.0 - uv.getY(i); // 0 top -> 1 bottom
    }

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = opts.id;
    // Deformation moves vertices outside the rest bounds that culling would test.
    this.mesh.frustumCulled = false;
    this.mesh.position.set(this.restX, this.restY, this.restZ);
    this.mesh.renderOrder = opts.renderOrder;

    // The wireframe overlay shares the geometry, so it follows every deformation.
    const colorMap = opts.material.uniforms.uMap.value as THREE.Texture;
    const wireMat = createDeformableWireframeMaterial(colorMap, opts.wireColor);
    this.wireMesh = new THREE.Mesh(this.geometry, wireMat);
    this.wireMesh.frustumCulled = false;
    this.wireMesh.visible = false;
    this.wireMesh.position.z = 0.0012;
    this.wireMesh.renderOrder = opts.renderOrder + 100;
    this.mesh.add(this.wireMesh);
  }

  public setWireframeVisible(visible: boolean, opacity: number): void {
    this.wireMesh.visible = visible;
    (this.wireMesh.material as THREE.ShaderMaterial).uniforms.uOpacity.value = opacity;
  }

  public setOpacity(alpha: number): void {
    this.material.uniforms.uOpacity.value = alpha;
    this.mesh.visible = alpha > 0.004;
  }

  /** The live vertex positions (xyz, relative to the mesh centre); call `commit` after writing them. */
  public get positions(): Float32Array {
    return this.geometry.attributes.position.array as Float32Array;
  }

  /** Uploads positions written through `positions`. */
  public commit(): void {
    this.geometry.attributes.position.needsUpdate = true;
  }

  /** Moves every vertex to its rest position plus what `fn` writes into `out`. */
  public deform(fn: VertexDeformFn): void {
    const pos = this.geometry.attributes.position as THREE.BufferAttribute;
    const arr = pos.array as Float32Array;
    const base = this.basePositions;
    const ctx = this.scratchCtx;
    const out = this.scratchOut;

    for (let i = 0; i < this.vertexCount; i++) {
      const i3 = i * 3;
      const bx = base[i3];
      const by = base[i3 + 1];
      ctx.index = i;
      ctx.u = this.uNorm[i];
      ctx.v = this.vNorm[i];
      ctx.x = bx;
      ctx.y = by;
      out.dx = 0;
      out.dy = 0;
      out.dz = 0;

      fn(ctx, out);

      arr[i3] = bx + out.dx;
      arr[i3 + 1] = by + out.dy;
      arr[i3 + 2] = base[i3 + 2] + out.dz;
    }

    pos.needsUpdate = true;
  }
}
