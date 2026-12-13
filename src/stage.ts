import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { DeformableLayer } from './deformableMesh';
import { criticalSpring, WindField, type WindSample } from './physics';
import { CharacterRig } from './rig/characterRig';
import { NEUTRAL_FACE, type FaceDrive } from './rig/faceDrive';
import type { CharacterManifest, RigTemplate, SceneManifest } from './rig/schema';
import { createBackgroundPlaneMaterial } from './shaders';

const { clamp, lerp, degToRad } = THREE.MathUtils;

export const CAMERA_PRESETS = ['stage', 'closeup', 'exploded', 'bust', 'rig'] as const;
export type CameraPreset = (typeof CAMERA_PRESETS)[number];

/**
 * What is drawn behind the character: the scene, nothing (a transparent canvas, for
 * OBS Browser Sources and transparent windows) or a flat colour such as chroma green.
 */
export type Backdrop = { kind: 'scene' } | { kind: 'transparent' } | { kind: 'color'; color: string };

/** Bust framing for streaming: zoom 1 shows head to waist; offsetY moves her up or down the frame. */
export interface BustFraming {
  zoom: number;
  offsetY: number;
}

const CAM_FOV = 36;
/** The stage camera's rest position: centred, looking down -z at the scene. */
const STAGE_CAM_Y = 0.02;
const STAGE_CAM_Z = 3.6;

/** Stage view: how far the camera drifts with the pointer and follows a walk. */
const STAGE_POINTER_DRIFT = new THREE.Vector2(0.14, 0.065);
const STAGE_WALK_FOLLOW = 0.58;
/** The look target moves less than the camera, so drifting also turns the view a little. */
const STAGE_LOOK_FOLLOW = new THREE.Vector2(0.38, 0.3);
/**
 * The stage camera turns back toward the middle as it drifts, so the planes pan
 * only a little: at most about this much extra view width (as a fraction of the
 * view height) when she walks to the edge.
 */
const STAGE_DRIFT_ASPECT_MARGIN = 0.1;

/** Closeup view: head-and-shoulders framing, with a slight pointer drift. */
const CLOSEUP_CAM_Z = 1.06;
const CLOSEUP_LOOK_Z = 0.02;
/** Where the closeup looks, below the middle of her head. */
const CLOSEUP_HEAD_OFFSET_Y = -0.05;
const CLOSEUP_POINTER_DRIFT = new THREE.Vector2(0.035, 0.02);

/** Bust view (streaming): a fixed head-to-waist shot, centred on her. */
const BUST_CAM_Z = 1.38;
/** The bust view looks this far below the middle of her head, plus BUST_LOOK_BELOW_HEAD / zoom. */
const BUST_LOOK_BELOW_CENTER = 0.08;
const BUST_LOOK_BELOW_HEAD = 0.07;

/** Rig view: her whole drawing, square on, with this much room around it. */
const RIG_VIEW_MARGIN = 1.08;

/**
 * A tracked face follows each new sample through a critically damped spring per
 * channel. Unlike a plain chase, a spring keeps its velocity between samples, so
 * 30 Hz tracking draws without a 30 Hz stutter at 60-144 fps. Values are the
 * spring's angular frequency (rad/s); it trails a steady move by 2 / omega.
 */
const FACE_OMEGA = {
  head: 34,
  /** Blinks and the mouth need to be quick. */
  fast: 60,
  /** Brows and smile twitch with blinks in the tracker; they settle slower. */
  slow: 22,
  weight: 12,
};
const FACE_CHANNELS: Array<[keyof FaceDrive, number]> = [
  ['weight', FACE_OMEGA.weight],
  ['yaw', FACE_OMEGA.head],
  ['pitch', FACE_OMEGA.head],
  ['roll', FACE_OMEGA.head],
  ['eyeOpen', FACE_OMEGA.fast],
  ['eyeOpenL', FACE_OMEGA.fast],
  ['eyeOpenR', FACE_OMEGA.fast],
  ['mouthOpen', FACE_OMEGA.fast],
  ['mouthWide', FACE_OMEGA.fast],
  ['mouthShiftX', FACE_OMEGA.fast],
  ['mouthForm', FACE_OMEGA.slow],
  ['smile', FACE_OMEGA.slow],
  ['browRaise', FACE_OMEGA.slow],
  ['gazeX', FACE_OMEGA.fast],
  ['gazeY', FACE_OMEGA.fast],
];
const STAGE_BACKGROUND = 0x161a24;

/** Layers view: a three-quarter orbit that shows the layers fanned out in depth. */
const EXPLODED_CAM_POS = new THREE.Vector3(3.55, 0.46, 2.55);
const EXPLODED_LOOK = new THREE.Vector3(0, 0.08, -0.45);

/** Easing rates (per second) for the camera, layer fan-out, focus and pointer. */
const CAMERA_RATE = 5.5;
const EXPLODE_RATE = 6.5;
const FOCUS_RATE = 5.5;
const POINTER_RATE = 8.5;

/** Mesh wireframes fade in once the layers are this far fanned out. */
const EXPLODE_WIRE_THRESHOLD = 0.25;
const EXPLODE_WIRE_OPACITY = 0.42;
const MESH_VIEW_WIRE_OPACITY = 0.56;
/** Background wireframes are drawn fainter than the character's. */
const BG_WIRE_OPACITY_SCALE = 0.42;

/** Background blur radius at full soft focus, in UV units, before depth scaling. */
const BG_BLUR_RADIUS = 0.006;
/** Planes are made this much larger than the view so camera drift never shows their edges. */
const BG_OVERSCAN = 1.16;

const PETAL_RENDER_ORDER_FRONT = 85;

const SAFE_ID = /^[a-z0-9_-]+$/;

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url} (${res.status})`);
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`${url} is not valid JSON`);
  }
}

function checkId(kind: string, id: unknown): string {
  if (typeof id !== 'string' || !SAFE_ID.test(id)) {
    throw new Error(`Invalid ${kind} "${String(id)}": use only a-z, 0-9, "_" and "-"`);
  }
  return id;
}

interface BackgroundPlane {
  layer: DeformableLayer;
  sway: number;
  swayMask: 'top' | 'edges';
  /** Size relative to a plane at the scene's reference depth. */
  depthScale: number;
  z: number;
}

interface Petal {
  mesh: THREE.Mesh;
  speedX: number;
  speedY: number;
  phase: number;
  rotSpeed: number;
  z: number;
}

export class Live2DStage {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  private readonly bgGroup = new THREE.Group();
  private readonly petalGroup = new THREE.Group();
  private readonly explodedGuides = new THREE.Group();
  private readonly bgPlanes: BackgroundPlane[] = [];
  private readonly petals: Petal[] = [];

  private rig!: CharacterRig;
  private characterManifest!: CharacterManifest;
  private characterDir = '';
  /** Character textures by file (relative to the character folder) and templates by name, kept for rebuilds. */
  private readonly characterTextures = new Map<string, THREE.Texture>();
  private readonly templates = new Map<string, RigTemplate>();
  private expression: string | null = null;
  private talking = false;
  private sceneManifest!: SceneManifest;
  /** Plane size at the reference depth, before the viewport-aspect cover scale. */
  private bgRefSize = new THREE.Vector2();

  private preset: CameraPreset = 'stage';
  private wireframe = false;
  /** 0 = layers at rest, 1 = fanned out in depth (Layers view). */
  private explodeAmount = 0;
  /** 0 = whole scene sharp, 1 = background thrown out of focus (closeup). */
  private softFocus = 0;
  /** Set once the visitor drags in the Layers view; the camera then stays where they put it. */
  private orbitTakenOver = false;

  private pointerTarget = new THREE.Vector2();
  private pointerSmooth = new THREE.Vector2();
  private gazeLocked = false;
  private pointerEnabled = true;
  private walkInput = 0;

  private faceTarget: FaceDrive = { ...NEUTRAL_FACE };
  private readonly face: FaceDrive = { ...NEUTRAL_FACE };
  private readonly faceVel: FaceDrive = { ...NEUTRAL_FACE, eyeOpen: 0, eyeOpenL: 0, eyeOpenR: 0 };
  private framing: BustFraming = { zoom: 1, offsetY: 0 };
  private backdrop: Backdrop = { kind: 'scene' };

  private readonly wind = new WindField();
  private camTargetPos = new THREE.Vector3(0, STAGE_CAM_Y, STAGE_CAM_Z);
  private camTargetLook = new THREE.Vector3(0, STAGE_CAM_Y, 0);

  private clock = new THREE.Clock();
  private elapsed = 0;
  private readonly ray = new THREE.Vector3();

  /** Called after each frame is drawn, for overlays that follow the live pose. */
  public onFrame: (() => void) | null = null;

  constructor(canvas: HTMLCanvasElement) {
    // alpha: true so the transparent backdrop composites (premultiplied) over whatever is behind the page.
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.setClearColor(0x000000, 0);
    this.scene.background = new THREE.Color(STAGE_BACKGROUND);

    this.camera = new THREE.PerspectiveCamera(CAM_FOV, 1, 0.08, 40);
    this.camera.position.copy(this.camTargetPos);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.enabled = false;
    this.controls.minDistance = 0.7;
    this.controls.maxDistance = 12;
    this.controls.addEventListener('start', () => (this.orbitTakenOver = true));

    this.scene.add(this.bgGroup, this.petalGroup, this.explodedGuides);
    this.onResize();
    // The canvas shares the window with the app's side panel, so it follows its own box;
    // the window listener catches device-pixel-ratio changes, which do not resize the box.
    new ResizeObserver(this.onResize).observe(canvas);
    window.addEventListener('resize', this.onResize);
    window.addEventListener('pointermove', this.onPointerMove);
  }

  /**
   * Loads a character package, its rig template and a scene, then starts the loop.
   * `characterId` and `sceneId` are folder names under public/characters and public/scenes.
   */
  public async init(
    characterId: string,
    sceneId: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<void> {
    const charDir = `./characters/${checkId('character', characterId)}`;
    const sceneDir = `./scenes/${checkId('scene', sceneId)}`;
    const [manifest, sceneManifest] = await Promise.all([
      fetchJson<CharacterManifest>(`${charDir}/character.json`),
      fetchJson<SceneManifest>(`${sceneDir}/scene.json`),
    ]);
    if (manifest.version !== 3) throw new Error(`${charDir}/character.json: expected version 3`);
    if (sceneManifest.version !== 2) throw new Error(`${sceneDir}/scene.json: expected version 2`);
    const template = await this.loadTemplate(manifest.template);
    this.sceneManifest = sceneManifest;
    this.characterDir = charDir;

    const total = manifest.layers.length + sceneManifest.planes.length;
    let loaded = 0;
    const loadTexture = async (url: string): Promise<THREE.Texture> => {
      const tex = await this.loadTexture(url);
      onProgress?.(++loaded, total);
      return tex;
    };
    const [, bgTextures] = await Promise.all([
      Promise.all(
        manifest.layers.map(async (l) => this.characterTextures.set(l.file, await loadTexture(`${charDir}/${l.file}`)))
      ),
      Promise.all(sceneManifest.planes.map((p) => loadTexture(`${sceneDir}/${p.file}`))),
    ]);

    this.useCharacter(manifest, template);
    this.buildBackground(bgTextures);
    if (sceneManifest.particles?.kind === 'petals' && !this.reducedMotion.matches) {
      this.buildPetals(sceneManifest.particles.count, sceneManifest.particles.colors);
    }
    this.buildExplodedGuides();
    this.setBackdrop(this.backdrop);

    this.clock.start();
    this.renderer.setAnimationLoop(this.frame);
  }

  /** The loaded character's manifest, as the rig was last built from it. */
  public get manifest(): CharacterManifest {
    return this.characterManifest;
  }

  /** The character's rig, for the Rig view (bone poses, weights, signals). */
  public get characterRig(): CharacterRig {
    return this.rig;
  }

  /**
   * Rebuilds the character from an edited manifest, reusing the textures and
   * templates already loaded (and loading any new ones). Keeps her place, her
   * expression and whether she is talking. On an error the old rig stays.
   */
  public async rebuildCharacter(manifest: CharacterManifest): Promise<void> {
    const template = await this.loadTemplate(manifest.template);
    await Promise.all(
      manifest.layers
        .filter((l) => !this.characterTextures.has(l.file))
        .map(async (l) => this.characterTextures.set(l.file, await this.loadTexture(`${this.characterDir}/${l.file}`)))
    );
    const old = this.rig;
    this.useCharacter(manifest, template);
    this.rig.setWalkPosition(old.walkX);
    this.scene.remove(old.group);
    old.dispose();
  }

  /** Master pixels to the rig group's space (where bonePoses are; the group itself sits at the walk position). */
  public masterToWorld(p: readonly [number, number]): [number, number] {
    return this.rig.masterToGroup(p);
  }

  public worldToMaster(p: readonly [number, number]): [number, number] {
    return this.rig.groupToMaster(p);
  }

  /** Writes where world point `p` is drawn into `out`, in the canvas's CSS pixels (x right, y down). */
  public worldToCanvas(p: THREE.Vector3, out: THREE.Vector2): THREE.Vector2 {
    const v = this.ray.copy(p).project(this.camera);
    const { clientWidth, clientHeight } = this.renderer.domElement;
    return out.set((v.x + 1) * 0.5 * clientWidth, (1 - v.y) * 0.5 * clientHeight);
  }

  /** The world point on the plane z = `z` under canvas CSS pixel (x, y). */
  public canvasToWorld(x: number, y: number, z = 0): THREE.Vector3 {
    const { clientWidth, clientHeight } = this.renderer.domElement;
    const origin = this.camera.position;
    const dir = this.ray.set((x / clientWidth) * 2 - 1, 1 - (y / clientHeight) * 2, 0.5).unproject(this.camera).sub(origin);
    return origin.clone().addScaledVector(dir, (z - origin.z) / dir.z);
  }

  private async loadTexture(url: string): Promise<THREE.Texture> {
    const tex = await loadTextureWithRetry(url);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    return tex;
  }

  private async loadTemplate(name: string): Promise<RigTemplate> {
    let template = this.templates.get(name);
    if (!template) {
      template = await fetchJson<RigTemplate>(`./rig_templates/${checkId('rig template', name)}.json`);
      this.templates.set(name, template);
    }
    return template;
  }

  /** Builds the rig from cached textures and puts it on stage. */
  private useCharacter(manifest: CharacterManifest, template: RigTemplate): void {
    const textures = new Map(manifest.layers.map((l) => [l.id, this.characterTextures.get(l.file)!]));
    const rig = new CharacterRig(manifest, template, textures, { groundOffsetY: this.sceneManifest.groundOffsetY });
    if (this.expression) rig.setExpression(this.expression, true);
    rig.setTalking(this.talking);
    this.rig = rig;
    this.characterManifest = manifest;
    this.scene.add(rig.group);
  }

  // -------------------------------------------------------------------------
  // Scene building
  // -------------------------------------------------------------------------

  /**
   * Places the background planes at their real depths, each scaled by
   * (camZ - planeZ) / (camZ - refZ) so they line up seamlessly from the centre
   * camera and separate with true parallax when it moves.
   */
  private buildBackground(textures: THREE.Texture[]): void {
    const { refZ, width, height, planes } = this.sceneManifest;
    const viewHeightAtRef = 2 * (STAGE_CAM_Z - refZ) * Math.tan(degToRad(CAM_FOV / 2));
    this.bgRefSize.set(viewHeightAtRef * BG_OVERSCAN * (width / height), viewHeightAtRef * BG_OVERSCAN);
    const wirePalette = [0x66aaff, 0x77d4ff, 0x88f2c8, 0xffd27a, 0xff9ec4, 0xff7da8];

    planes.forEach((plane, idx) => {
      const depthScale = (STAGE_CAM_Z - plane.z) / (STAGE_CAM_Z - refZ);
      const layer = new DeformableLayer({
        id: plane.id,
        width: this.bgRefSize.x * depthScale,
        height: this.bgRefSize.y * depthScale,
        restX: 0,
        restY: STAGE_CAM_Y,
        restZ: plane.z,
        segX: plane.grid[0],
        segY: plane.grid[1],
        material: createBackgroundPlaneMaterial(textures[idx], idx === 0),
        wireColor: wirePalette[idx % wirePalette.length],
        renderOrder: idx,
      });
      this.bgGroup.add(layer.mesh);
      this.bgPlanes.push({
        layer,
        sway: plane.sway,
        swayMask: plane.swayMask ?? 'edges',
        depthScale,
        z: plane.z,
      });
    });
    this.fitBackgroundToViewport();
  }

  /**
   * Grows the planes when the window is wider than the scene art. Each grows about
   * the point that lines up with her feet, so she stays standing on the street.
   */
  private fitBackgroundToViewport(): void {
    if (this.bgPlanes.length === 0) return;
    // The planes are BG_OVERSCAN times wider than the view at the scene's own aspect.
    const widestCovered = (this.bgRefSize.x / this.bgRefSize.y) * BG_OVERSCAN;
    const cover = Math.max(1, (this.camera.aspect + STAGE_DRIFT_ASPECT_MARGIN) / widestCovered);
    for (const plane of this.bgPlanes) {
      // Where the line from the camera through her feet meets this plane.
      const anchorY = STAGE_CAM_Y + (this.rig.groundY - STAGE_CAM_Y) * ((STAGE_CAM_Z - plane.z) / STAGE_CAM_Z);
      plane.layer.mesh.scale.set(cover, cover, 1);
      plane.layer.mesh.position.y = anchorY + (plane.layer.restY - anchorY) * cover;
    }
  }

  private buildPetals(count: number, colors: string[]): void {
    const shape = new THREE.Shape();
    shape.moveTo(0, 0.016);
    shape.bezierCurveTo(0.012, 0.012, 0.014, -0.008, 0, -0.016);
    shape.bezierCurveTo(-0.014, -0.008, -0.012, 0.012, 0, 0.016);
    const geo = new THREE.ShapeGeometry(shape, 6);

    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(colors[i % colors.length]),
        transparent: true,
        opacity: 0.65 + Math.random() * 0.25,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(geo, mat);
      const z = -2.1 + Math.random() * 2.8;
      const spread = 1.6 + Math.abs(z) * 0.55;
      mesh.position.set((Math.random() - 0.5) * spread * 2.2, -1.1 + Math.random() * 2.4, z);
      const s = 0.7 + Math.random() * 0.9;
      mesh.scale.set(s, s * 0.72, 1);
      mesh.renderOrder = this.petalRenderOrder(z);
      this.petalGroup.add(mesh);
      this.petals.push({
        mesh,
        speedX: 0.14 + Math.random() * 0.18,
        speedY: -(0.12 + Math.random() * 0.14),
        phase: Math.random() * Math.PI * 2,
        rotSpeed: (Math.random() - 0.5) * 2.4,
        z,
      });
    }
  }

  /**
   * Transparent layers are drawn in render order, not by depth, so a petal is
   * slotted just after the nearest background plane behind it; petals in front of
   * the character draw after everything.
   */
  private petalRenderOrder(z: number): number {
    if (z > 0) return PETAL_RENDER_ORDER_FRONT;
    let order = -0.5;
    for (const plane of this.bgPlanes) {
      if (plane.z < z) order = Math.max(order, plane.layer.mesh.renderOrder + 0.5);
    }
    return order;
  }

  private buildExplodedGuides(): void {
    // A floor grid and a depth rail, shown only in the Layers view.
    const grid = new THREE.GridHelper(6.5, 22, 0x5577aa, 0x2a354d);
    grid.position.set(0, -0.98, -1.6);
    const gridMat = grid.material as THREE.Material;
    gridMat.transparent = true;
    gridMat.opacity = 0.38;
    this.explodedGuides.add(grid);

    const railGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, -0.96, -5.2),
      new THREE.Vector3(0, -0.96, 1.3),
    ]);
    const railMat = new THREE.LineBasicMaterial({ color: 0xffab7a, transparent: true, opacity: 0.65 });
    this.explodedGuides.add(new THREE.Line(railGeo, railMat));
    this.explodedGuides.visible = false;
  }

  // -------------------------------------------------------------------------
  // Controls
  // -------------------------------------------------------------------------

  public setPreset(preset: CameraPreset, instant = false): void {
    this.preset = preset;
    this.controls.enabled = preset === 'exploded';
    this.orbitTakenOver = false;
    this.updateCameraTarget();

    if (instant) {
      this.explodeAmount = preset === 'exploded' ? 1 : 0;
      this.softFocus = preset === 'closeup' ? 1 : 0;
      this.camera.position.copy(this.camTargetPos);
      this.controls.target.copy(this.camTargetLook);
      this.camera.lookAt(this.camTargetLook);
      this.controls.update();
    }
  }

  public get characterName(): string {
    return this.rig.name;
  }

  public get expressions(): Array<{ name: string; label: string }> {
    return this.rig.expressions;
  }

  public setExpression(expr: string, instant = false): void {
    this.expression = expr;
    this.rig.setExpression(expr, instant);
  }

  public setWireframe(enabled: boolean): void {
    this.wireframe = enabled;
  }

  /** True when the character's rig has a mouth to talk with. */
  public get canTalk(): boolean {
    return this.rig.canTalk;
  }

  public setTalking(on: boolean): void {
    this.talking = on;
    this.rig.setTalking(on);
  }

  /** A rig signal's value this frame (0 when unknown), for debugging and end-to-end tests. */
  public readSignal(name: string): number {
    return this.rig.readSignal(name);
  }

  public triggerWindGust(): void {
    this.wind.triggerGust(1.75);
  }

  /** Fixes where she looks (-1..1 on both axes), ignoring the pointer from then on. */
  public lockGaze(x: number, y: number): void {
    this.gazeLocked = true;
    this.pointerTarget.set(clamp(x, -1, 1), clamp(y, -1, 1));
    this.pointerSmooth.copy(this.pointerTarget);
  }

  /** When off, the pointer no longer moves her gaze or the camera (she looks ahead unless a face drives her). */
  public setPointerEnabled(enabled: boolean): void {
    this.pointerEnabled = enabled;
    if (!enabled && !this.gazeLocked) this.pointerTarget.set(0, 0);
  }

  /**
   * The latest tracked face, or null when there is none. The puppet eases toward
   * each sample; a null eases her back to her idle animation.
   */
  public setFaceDrive(face: FaceDrive | null): void {
    if (face) Object.assign(this.faceTarget, face);
    else this.faceTarget.weight = 0;
  }

  public setBustFraming(framing: BustFraming): void {
    this.framing = { zoom: clamp(framing.zoom, 0.5, 3), offsetY: clamp(framing.offsetY, -1, 1) };
  }

  public setBackdrop(backdrop: Backdrop): void {
    this.backdrop = backdrop;
    const showScene = backdrop.kind === 'scene';
    this.bgGroup.visible = showScene;
    this.petalGroup.visible = showScene;
    if (backdrop.kind === 'scene') this.scene.background = new THREE.Color(STAGE_BACKGROUND);
    else if (backdrop.kind === 'transparent') this.scene.background = null;
    else this.scene.background = new THREE.Color(backdrop.color);
  }

  /** Walk input: -1 walks left, 1 right, 0 stands still. */
  public setWalkInput(direction: number): void {
    this.walkInput = Math.sign(direction);
  }

  public setWalkPosition(x: number): void {
    this.rig.setWalkPosition(x);
  }

  // -------------------------------------------------------------------------
  // Events and frame loop
  // -------------------------------------------------------------------------

  private onResize = (): void => {
    const { clientWidth: width, clientHeight: height } = this.renderer.domElement;
    if (!width || !height) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    // CSS sizes the canvas; updating its style here would pin it to this size.
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.fitBackgroundToViewport();
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (this.gazeLocked || !this.pointerEnabled) return;
    const box = this.renderer.domElement.getBoundingClientRect();
    const nx = ((e.clientX - box.left) / box.width) * 2 - 1;
    const ny = 1 - ((e.clientY - box.top) / box.height) * 2;
    this.pointerTarget.set(clamp(nx, -1, 1), clamp(ny, -1, 1));
  };

  private frame = (): void => {
    const dt = Math.min(this.clock.getDelta(), 0.04);
    this.elapsed += dt;
    const t = this.elapsed;

    this.pointerSmooth.lerp(this.pointerTarget, 1 - Math.exp(-POINTER_RATE * dt));
    this.explodeAmount = lerp(this.explodeAmount, this.preset === 'exploded' ? 1 : 0, 1 - Math.exp(-EXPLODE_RATE * dt));
    const wantsFocus = this.preset === 'closeup' || this.preset === 'bust';
    this.softFocus = lerp(this.softFocus, wantsFocus ? 1 : 0, 1 - Math.exp(-FOCUS_RATE * dt));
    this.easeFace(dt);
    this.explodedGuides.visible = this.explodeAmount > 0.08;
    const showWire = this.wireframe || this.explodeAmount > EXPLODE_WIRE_THRESHOLD;
    const wireOpacity = this.wireframe ? MESH_VIEW_WIRE_OPACITY : EXPLODE_WIRE_OPACITY * this.explodeAmount;

    const wind = this.wind.sample(t, dt);
    this.rig.step({
      dt,
      time: t,
      pointerX: this.pointerSmooth.x,
      pointerY: this.pointerSmooth.y,
      moveInput: this.walkInput,
      wind,
      explodeAmount: this.explodeAmount,
      showWire,
      wireOpacity,
      face: this.face.weight > 1e-3 ? this.face : null,
    });

    this.updateBackground(t, wind, showWire, wireOpacity * BG_WIRE_OPACITY_SCALE);
    this.updatePetals(t, dt, wind);
    this.updateCamera(dt);
    this.renderer.render(this.scene, this.camera);
    this.onFrame?.();
  };

  private easeFace(dt: number): void {
    for (const [key, omega] of FACE_CHANNELS) {
      const [x, v] = criticalSpring(this.face[key], this.faceVel[key], this.faceTarget[key], omega, dt);
      this.face[key] = x;
      this.faceVel[key] = v;
    }
    // While no face drives her, settle the features at rest for the next face.
    if (this.face.weight < 1e-3 && this.faceTarget.weight === 0) {
      Object.assign(this.face, NEUTRAL_FACE, { weight: this.face.weight });
      Object.assign(this.faceVel, NEUTRAL_FACE, { eyeOpen: 0, eyeOpenL: 0, eyeOpenR: 0, weight: this.faceVel.weight });
    }
  }

  /** Background planes blur in closeups and sway in the wind where their swayMask allows. */
  private updateBackground(t: number, wind: WindSample, showWire: boolean, wireOpacity: number): void {
    for (const plane of this.bgPlanes) {
      plane.layer.setWireframeVisible(showWire, wireOpacity);
      // Further planes blur more.
      const blur = this.softFocus * BG_BLUR_RADIUS * (0.35 + Math.abs(plane.z) * 0.3);
      const uniforms = plane.layer.material.uniforms;
      uniforms.uBlur.value = blur;
      uniforms.uLodBias.value = blur > 0 ? Math.max(0, Math.log2(blur * this.sceneManifest.width * 0.5)) : 0;

      if (plane.sway <= 0.01) continue;
      const amount = plane.sway * plane.depthScale;
      plane.layer.deform((c, out) => {
        const mask =
          plane.swayMask === 'top'
            ? clamp(1 - c.v * 2.2, 0, 1)
            : clamp((c.v - 0.5) * 2, 0, 1) + clamp((0.35 - c.v) * 2, 0, 1);
        const wave = Math.sin(t * 1.9 + c.u * 3.5 + plane.z) * (0.018 + wind.gust * 0.042);
        out.dx = (wave + wind.force * 0.025) * amount * mask;
        out.dy = Math.cos(t * 1.4 + c.u * 2.5) * 0.008 * amount * mask;
      });
    }
  }

  private updatePetals(t: number, dt: number, wind: WindSample): void {
    for (const p of this.petals) {
      p.mesh.position.x += (p.speedX + wind.force * 0.42) * dt;
      p.mesh.position.y += (p.speedY + Math.sin(t * 2.1 + p.phase) * 0.05) * dt;
      p.mesh.rotation.z += p.rotSpeed * dt;
      p.mesh.rotation.y += p.rotSpeed * 0.8 * dt;
      // Off the right or the bottom: respawn above, somewhere on the left.
      const boundX = 2.6 + Math.abs(p.z) * 0.8;
      if (p.mesh.position.x > boundX || p.mesh.position.y < -1.6) {
        p.mesh.position.x = -boundX * (0.4 + Math.random() * 0.7);
        p.mesh.position.y = 1.45 + Math.random() * 0.6;
      }
    }
  }

  /** Where the current view wants the camera, given the pointer and her position. */
  private updateCameraTarget(): void {
    const drift = this.reducedMotion.matches ? 0 : 1;
    const px = this.pointerSmooth.x * drift;
    const py = this.pointerSmooth.y * drift;
    const walkX = this.rig.walkX;

    if (this.preset === 'stage') {
      const x = px * STAGE_POINTER_DRIFT.x + walkX * STAGE_WALK_FOLLOW * drift;
      const y = py * STAGE_POINTER_DRIFT.y;
      this.camTargetPos.set(x, STAGE_CAM_Y + y, STAGE_CAM_Z);
      this.camTargetLook.set(x * STAGE_LOOK_FOLLOW.x, STAGE_CAM_Y + y * STAGE_LOOK_FOLLOW.y, 0);
    } else if (this.preset === 'closeup') {
      const headY = this.rig.headCenter.y + this.rig.rootY + CLOSEUP_HEAD_OFFSET_Y;
      this.camTargetPos.set(
        walkX + px * CLOSEUP_POINTER_DRIFT.x,
        headY + py * CLOSEUP_POINTER_DRIFT.y,
        CLOSEUP_CAM_Z
      );
      this.camTargetLook.set(walkX, headY, CLOSEUP_LOOK_Z);
    } else if (this.preset === 'bust') {
      const headY = this.rig.headCenter.y + this.rig.rootY - BUST_LOOK_BELOW_CENTER;
      const camZ = BUST_CAM_Z / this.framing.zoom;
      // offsetY 1 moves her up by a third of the frame height.
      const viewHeight = 2 * camZ * Math.tan(degToRad(CAM_FOV / 2));
      const y = headY - BUST_LOOK_BELOW_HEAD / this.framing.zoom - this.framing.offsetY * viewHeight * 0.33;
      this.camTargetPos.set(walkX, y, camZ);
      this.camTargetLook.set(walkX, y, 0);
    } else if (this.preset === 'rig') {
      const m = this.characterManifest;
      const top = this.rig.masterToGroup([0, 0])[1];
      const height = top - this.rig.groundY;
      const width = (height * m.masterWidth) / m.masterHeight;
      const fit = Math.max(height, width / this.camera.aspect);
      const y = (top + this.rig.groundY) / 2;
      this.camTargetPos.set(walkX, y, (RIG_VIEW_MARGIN * fit) / (2 * Math.tan(degToRad(CAM_FOV / 2))));
      this.camTargetLook.set(walkX, y, 0);
    } else {
      this.camTargetPos.copy(EXPLODED_CAM_POS);
      this.camTargetLook.copy(EXPLODED_LOOK);
    }
  }

  private updateCamera(dt: number): void {
    if (this.preset !== 'exploded' || !this.orbitTakenOver) {
      this.updateCameraTarget();
      const rate = 1 - Math.exp(-CAMERA_RATE * dt);
      this.camera.position.lerp(this.camTargetPos, rate);
      this.controls.target.lerp(this.camTargetLook, rate);
    }
    if (this.preset === 'exploded') this.controls.update();
    else this.camera.lookAt(this.controls.target);
  }
}

/** Loads a texture, retrying a dropped request twice (dozens of images load at once). */
async function loadTextureWithRetry(url: string): Promise<THREE.Texture> {
  const loader = new THREE.TextureLoader();
  for (let attempt = 1; ; attempt++) {
    try {
      return await loader.loadAsync(url);
    } catch {
      if (attempt >= 3) throw new Error(`Could not load image ${url}`);
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

