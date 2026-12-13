import * as THREE from 'three';
import type { DeformableLayer } from '../deformableMesh';
import { autorig, type LayerImage } from '../rig/autorig';
import { resolveRig, type BonePose, type CharacterRig } from '../rig/characterRig';
import type { BoneSpec, CharacterManifest, LayerMeta, RigTemplate } from '../rig/schema';
import type { Live2DStage } from '../stage';
import { byId, type ModeEntry } from './shell';

// ---------------------------------------------------------------------------
// The editor's state and its edits. A draft is never changed in place: each
// edit makes a new one, so Undo's history holds every earlier draft as it was.
// ---------------------------------------------------------------------------

export interface RigEditor {
  selectedBone: string | null;
  /** Signals the sliders hold, by name. */
  pins: Map<string, number>;
  overlay: { bones: boolean; weights: boolean };
  /** The draft differs from the file as last loaded or saved. */
  dirty: boolean;
  /** The character as edited. */
  draft: CharacterManifest;
  /** Earlier drafts, oldest first, for Undo. */
  history: CharacterManifest[];
  /** The draft as last loaded or saved. */
  saved: CharacterManifest;
}

export type Point = [number, number];

export function createRigEditor(manifest: CharacterManifest): RigEditor {
  return {
    selectedBone: null,
    pins: new Map(),
    overlay: { bones: true, weights: false },
    dirty: false,
    draft: manifest,
    history: [],
    saved: manifest,
  };
}

/** Points snap to half pixels, as the autorig writes them. */
const snap = (p: readonly [number, number]): Point => [Math.round(p[0] * 2) / 2, Math.round(p[1] * 2) / 2];
const samePoint = (a: readonly [number, number], b: readonly [number, number]): boolean =>
  Math.abs(a[0] - b[0]) < 0.25 && Math.abs(a[1] - b[1]) < 0.25;

/** `draft` with `bone`'s joint at `at`; a parent whose tip was on that joint keeps it there. */
export function moveJoint(draft: CharacterManifest, bone: string, at: Point): CharacterManifest {
  const target = draft.skeleton.find((b) => b.name === bone);
  if (!target) return draft;
  const to = snap(at);
  return {
    ...draft,
    skeleton: draft.skeleton.map((b) => {
      if (b === target) return { ...b, at: to };
      if (b.name === target.parent && b.tip && samePoint(b.tip, target.at)) return { ...b, tip: to };
      return b;
    }),
  };
}

/** `draft` with `bone`'s tip at `tip`. */
export function moveTip(draft: CharacterManifest, bone: string, tip: Point): CharacterManifest {
  if (!draft.skeleton.some((b) => b.name === bone && b.tip)) return draft;
  return { ...draft, skeleton: draft.skeleton.map((b) => (b.name === bone ? { ...b, tip: snap(tip) } : b)) };
}

/** Makes `next` the draft, keeping the current one for Undo. */
export function commitDraft(ed: RigEditor, next: CharacterManifest): void {
  if (next === ed.draft) return;
  ed.history.push(ed.draft);
  ed.draft = next;
  ed.dirty = next !== ed.saved;
}

/** Back to the draft before the last edit; false when there is none. */
export function undo(ed: RigEditor): boolean {
  const prev = ed.history.pop();
  if (!prev) return false;
  ed.draft = prev;
  ed.dirty = prev !== ed.saved;
  return true;
}

const BONE_KEYS = ['name', 'parent', 'at', 'tip', 'depth', 'physics'] as const;

/**
 * The manifest as character.json is written (as scripts/autorig.ts writes it):
 * one-space indent, one bone per line with its keys in schema order, points and
 * boxes on one line, every other key in the order it was read.
 */
export function formatCharacter(m: CharacterManifest): string {
  const oneLine = (v: unknown) =>
    JSON.stringify(v, null, 1).replace(/\n\s*/g, ' ').replace(/\[ /g, '[').replace(/ \]/g, ']');
  const ordered = (b: BoneSpec) => {
    const out: Record<string, unknown> = {};
    for (const k of BONE_KEYS) if (b[k] !== undefined) out[k] = b[k];
    return Object.assign(out, b);
  };
  const bones = m.skeleton.map((b) => `  ${oneLine(ordered(b))}`).join(',\n');
  const text = JSON.stringify({ ...m, skeleton: [] }, null, 1)
    .replace('"skeleton": []', () => `"skeleton": [\n${bones}\n ]`)
    .replace(/\[\s+(-?[\d.e+-]+(?:,\s+-?[\d.e+-]+)*)\s+\]/g, (_, nums: string) => `[${nums.split(/,\s+/).join(', ')}]`);
  return `${text}\n`;
}

// ---------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------

const BONE_COLOR = '#2f80ff';
const PHYSICS_COLOR = '#ff4fa8';
const SELECTED_COLOR = '#ffc53d';
const INK = 'rgba(24, 18, 28, 0.75)';
/** A flat backdrop that both her pastel art and the bone colours stand out on. */
const RIG_BACKDROP = '#3b3944';
/** Pointer reach of a joint or tip handle, and of a bone's body, CSS px. */
const HANDLE_REACH = 10;
const BODY_REACH = 7;
/** A drag rebuilds the character at most this often (ms), so it stays smooth. */
const REBUILD_INTERVAL = 60;
/** Weight cells less covered by the layer's art than this are left out. */
const MIN_COVERAGE = 0.12;
const WEIGHT_LEVELS = 10;

/** Weight 0..1 as a blue (none) to red (all) ramp, like weight painting elsewhere. */
function heat(t: number): string {
  const stops: Array<[number, number, number]> = [
    [40, 80, 255],
    [0, 200, 255],
    [40, 220, 90],
    [255, 220, 0],
    [255, 50, 40],
  ];
  const x = Math.min(Math.max(t, 0), 1) * (stops.length - 1);
  const i = Math.min(Math.floor(x), stops.length - 2);
  const f = x - i;
  const [r, g, b] = stops[i].map((c, k) => Math.round(c + (stops[i + 1][k] - c) * f));
  return `rgb(${r}, ${g}, ${b})`;
}

interface SliderSpec {
  signal: string;
  label: string;
  min: number;
  max: number;
  title?: string;
}

interface Slider {
  signal: string;
  row: HTMLElement;
  input: HTMLInputElement;
  value: HTMLButtonElement;
  /** Decimals its value shows with: more for small ranges. */
  digits: number;
  shown: number;
}

/** A drag handle on screen: a bone's joint, or the free end of a bone nothing hangs from. */
interface Handle {
  bone: string;
  kind: 'joint' | 'tip';
  x: number;
  y: number;
}

interface Drag {
  handle: Handle;
  pointerId: number;
  /** The draft and the pointer (master px) when the drag began. */
  base: CharacterManifest;
  from: Point;
  start: Point;
  moved: boolean;
  /** Where the pointer is, canvas CSS px, to draw the handle under it before the rebuild catches up. */
  at: Point;
}

/** A slider range for an expression param from the values its rest and the expressions give it. */
function paramRange(name: string, rig: RigTemplate): [number, number] {
  const values = [rig.params[name], ...Object.values(rig.expressions).map((e) => e.params[name] ?? 0)];
  const most = Math.max(...values.map(Math.abs));
  if (most === 0) return [0, 1];
  // Small values are offsets and angles, signed; large ones are weights and scales.
  if (most < 0.5) return [-most * 2, most * 2];
  return [0, Math.max(1, most * 1.25)];
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url} (${res.status})`);
  return (await res.json()) as T;
}

/** A layer PNG's pixels, for the autorig's alpha. */
async function decodeLayer(url: string): Promise<LayerImage> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url} (${res.status})`);
  const bitmap = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const g = canvas.getContext('2d')!;
  g.drawImage(bitmap, 0, 0);
  bitmap.close();
  const { data } = g.getImageData(0, 0, canvas.width, canvas.height);
  return { width: canvas.width, height: canvas.height, data: new Uint8Array(data.buffer) };
}

/**
 * The Rig mode: the skeleton over her, a slider per signal to pose her, skin
 * weights per bone, joints to drag, Undo, Auto-rig and Save.
 */
export function setupRigPanel(stage: Live2DStage, characterId: string) {
  const ed = createRigEditor(stage.manifest);
  const bridge = window.animify;
  let active = false;
  let drag: Drag | null = null;
  let handles: Handle[] = [];
  /** Bone bodies on screen, for clicks that miss every handle. */
  let bodies: Array<{ bone: string; ax: number; ay: number; bx: number; by: number }> = [];
  /** A build failure of the current draft, or an outcome of Save or Auto-rig. */
  let buildError: string | null = null;
  let note: { text: string; error?: boolean; title?: string } | null = null;

  const panel = byId('panel-rig');
  const overlay = byId<HTMLCanvasElement>('rig-overlay');
  const ctx = overlay.getContext('2d')!;
  const stageCanvas = byId<HTMLCanvasElement>('stage-canvas');
  const bonesBtn = byId<HTMLButtonElement>('btn-bones');
  const weightsBtn = byId<HTMLButtonElement>('btn-weights');
  const weightsHelp = byId('weights-help');
  const tree = byId('bone-tree');
  const boneInfo = byId('bone-info');
  const undoBtn = byId<HTMLButtonElement>('btn-undo');
  const autorigBtn = byId<HTMLButtonElement>('btn-autorig');
  const saveBtn = byId<HTMLButtonElement>('btn-save');
  const status = byId('rig-status');
  const mainParams = byId('rig-signals');
  const exprParams = byId('rig-params');
  const exprCount = byId('rig-params-count');

  const template = fetchJson<RigTemplate>(`./rig_templates/${ed.draft.template}.json`);

  // --- Status ------------------------------------------------------------------

  const showStatus = () => {
    const shown = buildError
      ? { text: `This skeleton does not build: ${buildError}`, error: true }
      : (note ?? { text: ed.dirty ? 'Unsaved changes' : 'No changes since it was loaded or saved' });
    status.textContent = shown.text;
    status.title = 'title' in shown ? (shown.title ?? '') : '';
    status.classList.toggle('error', !!shown.error);
    undoBtn.disabled = ed.history.length === 0;
    saveBtn.disabled = !!buildError;
  };

  // --- Rebuilding the character from the draft ------------------------------------

  let building = false;
  let buildTimer = 0;
  /** Puts the draft on stage, unless it is there already; the pins carry over to the new rig. */
  const syncStage = async (): Promise<void> => {
    if (building) return;
    if (stage.manifest === ed.draft) {
      buildError = null;
      showStatus();
      return;
    }
    building = true;
    const target = ed.draft;
    try {
      await stage.rebuildCharacter(target);
      buildError = null;
      for (const [name, value] of ed.pins) stage.characterRig.pinSignal(name, value);
    } catch (err) {
      buildError = err instanceof Error ? err.message : String(err);
    } finally {
      building = false;
    }
    showStatus();
    if (ed.draft !== target) scheduleSync();
  };
  const scheduleSync = () => {
    if (!buildTimer) {
      buildTimer = window.setTimeout(() => {
        buildTimer = 0;
        void syncStage();
      }, REBUILD_INTERVAL);
    }
  };
  const syncNow = () => {
    window.clearTimeout(buildTimer);
    buildTimer = 0;
    void syncStage();
  };

  /** After the draft changes: the tree, the selection, the status and the stage. */
  const draftChanged = () => {
    note = null;
    if (ed.selectedBone && !ed.draft.skeleton.some((b) => b.name === ed.selectedBone)) ed.selectedBone = null;
    renderTree();
    showStatus();
    syncNow();
  };

  // --- Bones: the tree and the selection ---------------------------------------------

  const renderTree = () => {
    const children = new Map<string | undefined, BoneSpec[]>();
    for (const b of ed.draft.skeleton) children.set(b.parent, [...(children.get(b.parent) ?? []), b]);
    const items: HTMLButtonElement[] = [];
    const walk = (parent: string | undefined, depth: number) => {
      for (const b of children.get(parent) ?? []) {
        const btn = document.createElement('button');
        btn.className = b.physics ? 'bone physics' : 'bone';
        btn.dataset.bone = b.name;
        btn.style.setProperty('--depth', String(depth));
        btn.textContent = b.name;
        btn.title = b.physics ? `${b.name}: swings (physics "${b.physics}")` : b.name;
        btn.setAttribute('aria-pressed', String(b.name === ed.selectedBone));
        items.push(btn);
        walk(b.name, depth + 1);
      }
    };
    walk(undefined, 0);
    tree.replaceChildren(...items);
    renderBoneInfo();
  };
  tree.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLButtonElement>('[data-bone]');
    if (btn) select(btn.dataset.bone!);
  });

  const renderBoneInfo = () => {
    const b = ed.draft.skeleton.find((s) => s.name === ed.selectedBone);
    if (!b) {
      boneInfo.textContent = 'Click a bone here or on her to select it.';
      return;
    }
    const pt = (p: readonly number[]) => `${p[0]}, ${p[1]}`;
    boneInfo.textContent = [
      b.name,
      b.parent ? `parent ${b.parent}` : 'root',
      `joint ${pt(b.at)}`,
      b.tip ? `tip ${pt(b.tip)}` : 'point bone',
      b.physics ? `physics ${b.physics}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  };

  const select = (bone: string | null) => {
    ed.selectedBone = bone;
    tree.querySelectorAll<HTMLButtonElement>('[data-bone]').forEach((b) => {
      const on = b.dataset.bone === bone;
      b.setAttribute('aria-pressed', String(on));
      if (!on) return;
      // Scroll the tree alone: the panel stays where the person is working.
      const view = tree.getBoundingClientRect();
      const item = b.getBoundingClientRect();
      if (item.top < view.top) tree.scrollTop -= view.top - item.top + 4;
      else if (item.bottom > view.bottom) tree.scrollTop += item.bottom - view.bottom + 4;
    });
    renderBoneInfo();
    updateWeightsHelp();
  };

  // --- Overlay toggles ----------------------------------------------------------------

  const [weightsText, rampKey] = Array.from(weightsHelp.children) as HTMLElement[];
  const updateWeightsHelp = () => {
    weightsHelp.hidden = !ed.overlay.weights;
    weightsText.textContent = ed.selectedBone ? `Weights of ${ed.selectedBone}:` : 'Select a bone to see its weights.';
    rampKey.hidden = !ed.selectedBone;
  };
  const setBones = (on: boolean) => {
    ed.overlay.bones = on;
    bonesBtn.setAttribute('aria-pressed', String(on));
  };
  const setWeights = (on: boolean) => {
    ed.overlay.weights = on;
    weightsBtn.setAttribute('aria-pressed', String(on));
    updateWeightsHelp();
  };
  const toggleBones = () => setBones(!ed.overlay.bones);
  bonesBtn.addEventListener('click', toggleBones);
  weightsBtn.addEventListener('click', () => setWeights(!ed.overlay.weights));

  // --- Pose sliders ---------------------------------------------------------------------

  const sliders: Slider[] = [];
  let sliderSeq = 0;
  const addSlider = (parent: HTMLElement, spec: SliderSpec) => {
    const row = document.createElement('div');
    row.className = 'param';
    row.dataset.pinned = 'false';
    const id = `rig-signal-${sliderSeq++}`;
    const label = document.createElement('label');
    label.htmlFor = id;
    label.textContent = spec.label;
    label.title = spec.title ?? spec.signal;
    const input = document.createElement('input');
    input.type = 'range';
    input.id = id;
    input.dataset.signal = spec.signal;
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.step = String((spec.max - spec.min) / 400);
    const value = document.createElement('button');
    value.className = 'param-value';
    value.type = 'button';
    value.title = 'Held here: click to let it go';
    value.tabIndex = -1;
    row.append(label, input, value);
    parent.append(row);
    const digits = spec.max - spec.min < 0.5 ? 3 : 2;
    const slider: Slider = { signal: spec.signal, row, input, value, digits, shown: NaN };
    input.addEventListener('input', () => pin(slider, Number(input.value)));
    value.addEventListener('click', () => release(slider));
    sliders.push(slider);
  };
  const pin = (s: Slider, v: number) => {
    ed.pins.set(s.signal, v);
    stage.characterRig.pinSignal(s.signal, v);
    s.row.dataset.pinned = 'true';
    s.value.textContent = v.toFixed(s.digits);
    s.shown = v;
  };
  const release = (s: Slider) => {
    ed.pins.delete(s.signal);
    stage.characterRig.pinSignal(s.signal, null);
    s.row.dataset.pinned = 'false';
    s.shown = NaN;
  };
  const releaseAll = () => sliders.forEach((s) => ed.pins.has(s.signal) && release(s));
  byId('btn-release').addEventListener('click', releaseAll);

  /** Unheld sliders follow their signal, so they show what face tracking and idle motion do. */
  const updateSliders = (rig: CharacterRig) => {
    for (const s of sliders) {
      if (ed.pins.has(s.signal)) continue;
      const v = rig.readSignal(s.signal);
      if (Math.abs(v - s.shown) < 0.004) continue;
      s.shown = v;
      s.input.value = String(v);
      s.value.textContent = v.toFixed(s.digits);
    }
  };

  const known = new Set(stage.characterRig.signalNames());
  void template
    .then((tpl) => {
      const rig = resolveRig(tpl, ed.draft);
      const groups: Array<{ title: string; help?: string; rows: SliderSpec[] }> = [
        {
          title: 'Head',
          rows: [
            { signal: 'head.yaw', label: 'head.yaw', min: -1, max: 1, title: 'Turn: -1 her right .. 1 her left (screen right)' },
            { signal: 'head.pitch', label: 'head.pitch', min: -1, max: 1, title: 'Nod: -1 down .. 1 up' },
            { signal: 'head.roll', label: 'head.roll', min: -rig.head.rollLimit, max: rig.head.rollLimit, title: 'Tilt, radians' },
          ],
        },
        {
          title: 'Eyes',
          help: 'L and R as you see them. gaze moves the eyes alone; look is the pointer in Stage, which turns her head as well.',
          rows: [
            { signal: 'eye.openL', label: 'eye.openL', min: 0, max: 1.15 },
            { signal: 'eye.openR', label: 'eye.openR', min: 0, max: 1.15 },
            { signal: 'gaze.x', label: 'gaze.x', min: -rig.eyes.gaze.limit[0], max: rig.eyes.gaze.limit[0], title: 'Iris offset, - left .. + right' },
            { signal: 'gaze.y', label: 'gaze.y', min: -rig.eyes.gaze.limit[1], max: rig.eyes.gaze.limit[1], title: 'Iris offset, - down .. + up' },
            { signal: 'pointer.x', label: 'look x', min: -1, max: 1, title: 'pointer.x: where she looks, head and eyes, -1 left .. 1 right' },
            { signal: 'pointer.y', label: 'look y', min: -1, max: 1, title: 'pointer.y: where she looks, head and eyes, -1 down .. 1 up' },
          ],
        },
        {
          title: 'Mouth',
          rows: [
            { signal: 'mouth.open', label: 'mouth.open', min: 0, max: 1 },
            { signal: 'mouth.wide', label: 'mouth.wide', min: -1, max: 1, title: '-1 rounded .. 1 stretched' },
            { signal: 'mouth.smile', label: 'mouth.smile', min: -1, max: 1, title: '-1 corners down .. 1 up' },
            { signal: 'mouth.shiftX', label: 'mouth.shiftX', min: -1, max: 1 },
          ],
        },
      ];
      for (const group of groups) {
        const rows = group.rows.filter((r) => known.has(r.signal));
        if (rows.length === 0) continue;
        const box = document.createElement('div');
        box.className = 'param-group';
        const h = document.createElement('h3');
        h.textContent = group.title;
        box.append(h);
        if (group.help) {
          const p = document.createElement('p');
          p.className = 'help';
          p.textContent = group.help;
          box.append(p);
        }
        rows.forEach((r) => addSlider(box, r));
        mainParams.append(box);
      }
      const names = Object.keys(rig.params);
      exprCount.textContent = String(names.length);
      for (const name of names) {
        const [min, max] = paramRange(name, rig);
        addSlider(exprParams, { signal: name, label: name, min, max, title: `${name} (rest ${rig.params[name]})` });
      }
    })
    .catch((err) => {
      note = { text: `Could not load the rig template: ${err instanceof Error ? err.message : String(err)}`, error: true };
      showStatus();
    });

  // --- Drawing the overlay ------------------------------------------------------------------

  const world = new THREE.Vector3();
  const screen = new THREE.Vector2();
  /** Group-space point (the rig group's z = 0 plane) to canvas CSS px. */
  const groupToCanvas = (rig: CharacterRig, x: number, y: number): Point => {
    stage.worldToCanvas(world.set(x, y, 0).applyMatrix4(rig.group.matrixWorld), screen);
    return [screen.x, screen.y];
  };
  /** Canvas CSS px to master px, through the rig group's z = 0 plane. */
  const canvasToMaster = (x: number, y: number): Point => {
    const w = stage.canvasToWorld(x, y, 0);
    const g = stage.characterRig.group.position;
    return stage.worldToMaster([w.x - g.x, w.y - g.y]);
  };

  let weightsFor: { rig: CharacterRig; bone: string; list: Array<{ layer: DeformableLayer; weights: Float32Array }> } | null =
    null;
  const coverage = new WeakMap<THREE.Texture, { segX: number; segY: number; cells: Float32Array }>();
  let projected = new Float32Array(0);

  /** How much of each mesh cell the layer's art covers (0..1), row by row; null until its image is in. */
  const coverageOf = (layer: DeformableLayer): Float32Array | null => {
    const tex = layer.material.uniforms.uMap.value as THREE.Texture;
    const cached = coverage.get(tex);
    if (cached && cached.segX === layer.segX && cached.segY === layer.segY) return cached.cells;
    const img = tex.image as (CanvasImageSource & { width: number; height: number }) | undefined;
    if (!img?.width) return null;
    const S = 4;
    const canvas = new OffscreenCanvas(layer.segX * S, layer.segY * S);
    const g = canvas.getContext('2d', { willReadFrequently: true })!;
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const { data } = g.getImageData(0, 0, canvas.width, canvas.height);
    const cells = new Float32Array(layer.segX * layer.segY);
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        cells[Math.floor(y / S) * layer.segX + Math.floor(x / S)] += data[(y * canvas.width + x) * 4 + 3] / (255 * S * S);
      }
    }
    coverage.set(tex, { segX: layer.segX, segY: layer.segY, cells });
    return cells;
  };

  /** Weights draw opaque here, then over her at once: where layers overlap the strongest weight shows, not a sum. */
  const weightCanvas = new OffscreenCanvas(1, 1);
  const wctx = weightCanvas.getContext('2d')!;

  /** Each cell of each layer the selected bone moves, tinted by its weight where her art is. */
  const drawWeights = (rig: CharacterRig, bone: string, dpr: number) => {
    if (weightsFor?.rig !== rig || weightsFor.bone !== bone) weightsFor = { rig, bone, list: rig.boneWeights(bone) };
    const paths = Array.from({ length: WEIGHT_LEVELS }, () => new Path2D());
    for (const { layer, weights } of weightsFor.list) {
      if (!layer.mesh.visible) continue;
      const cells = coverageOf(layer);
      const n = layer.vertexCount;
      if (projected.length < n * 2) projected = new Float32Array(n * 2);
      const pos = layer.positions;
      const m = layer.mesh.matrixWorld;
      for (let i = 0; i < n; i++) {
        stage.worldToCanvas(world.set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]).applyMatrix4(m), screen);
        projected[i * 2] = screen.x;
        projected[i * 2 + 1] = screen.y;
      }
      const cols = layer.segX + 1;
      for (let r = 0; r < layer.segY; r++) {
        for (let c = 0; c < layer.segX; c++) {
          if (cells && cells[r * layer.segX + c] < MIN_COVERAGE) continue;
          const i0 = r * cols + c;
          const quad = [i0, i0 + 1, i0 + cols + 1, i0 + cols];
          const w = (weights[quad[0]] + weights[quad[1]] + weights[quad[2]] + weights[quad[3]]) / 4;
          if (w < 0.02) continue;
          const path = paths[Math.min(WEIGHT_LEVELS - 1, Math.floor(w * WEIGHT_LEVELS))];
          path.moveTo(projected[quad[0] * 2], projected[quad[0] * 2 + 1]);
          for (let k = 1; k < 4; k++) path.lineTo(projected[quad[k] * 2], projected[quad[k] * 2 + 1]);
          path.closePath();
        }
      }
    }
    if (weightCanvas.width !== overlay.width || weightCanvas.height !== overlay.height) {
      weightCanvas.width = overlay.width;
      weightCanvas.height = overlay.height;
    }
    wctx.setTransform(1, 0, 0, 1, 0, 0);
    wctx.clearRect(0, 0, weightCanvas.width, weightCanvas.height);
    wctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    paths.forEach((path, k) => {
      wctx.fillStyle = heat((k + 0.5) / WEIGHT_LEVELS);
      wctx.fill(path);
    });
    ctx.globalAlpha = 0.55;
    ctx.drawImage(weightCanvas, 0, 0);
    ctx.globalAlpha = 1;
  };

  /** A bone as a wedge from its joint (wide) to its tip (a point). */
  const drawWedge = (ax: number, ay: number, bx: number, by: number, color: string) => {
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 1) return;
    const ux = (bx - ax) / len;
    const uy = (by - ay) / len;
    const w = Math.min(len * 0.16, 9);
    const mx = ax + ux * len * 0.18;
    const my = ay + uy * len * 0.18;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(mx - uy * w, my + ux * w);
    ctx.lineTo(bx, by);
    ctx.lineTo(mx + uy * w, my - ux * w);
    ctx.closePath();
    ctx.globalAlpha = 0.38;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 3;
    ctx.strokeStyle = INK;
    ctx.stroke();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();
  };

  const drawDot = (x: number, y: number, r: number, color: string, hollow = false) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.lineWidth = 2;
    ctx.strokeStyle = INK;
    ctx.stroke();
    if (hollow) {
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = color;
      ctx.stroke();
    } else {
      ctx.fillStyle = color;
      ctx.fill();
    }
  };

  const drawLabel = (text: string, x: number, y: number) => {
    ctx.font = '700 12px "Zen Maru Gothic", system-ui, sans-serif';
    const w = ctx.measureText(text).width + 12;
    const lx = x + 12;
    const ly = y - 22;
    ctx.fillStyle = 'rgba(253, 249, 244, 0.92)';
    ctx.beginPath();
    ctx.roundRect(lx, ly, w, 18, 9);
    ctx.fill();
    ctx.fillStyle = '#2f1f1c';
    ctx.fillText(text, lx + 6, ly + 13);
  };

  const drawBones = (poses: BonePose[]) => {
    const rig = stage.characterRig;
    const onScreen = poses.map((p) => {
      const [ax, ay] = groupToCanvas(rig, p.at.x, p.at.y);
      const [bx, by] = groupToCanvas(rig, p.tip.x, p.tip.y);
      return { pose: p, ax, ay, bx, by };
    });
    // A tip is a handle only where no child's joint sits on it (that joint is the handle there).
    const spec = new Map(ed.draft.skeleton.map((b) => [b.name, b]));
    const tipHasChild = new Set<string>();
    for (const b of ed.draft.skeleton) {
      const parent = b.parent ? spec.get(b.parent) : undefined;
      if (parent?.tip && samePoint(parent.tip, b.at)) tipHasChild.add(parent.name);
    }
    handles = [];
    bodies = [];
    const colorOf = (p: BonePose) =>
      p.name === ed.selectedBone ? SELECTED_COLOR : p.physics ? PHYSICS_COLOR : BONE_COLOR;
    // The selected bone draws last, over the rest.
    const order = [...onScreen].sort((a, b) => Number(a.pose.name === ed.selectedBone) - Number(b.pose.name === ed.selectedBone));
    for (const s of order) {
      let { ax, ay, bx, by } = s;
      if (drag?.moved && drag.handle.bone === s.pose.name) {
        if (drag.handle.kind === 'joint') [ax, ay] = drag.at;
        else [bx, by] = drag.at;
      }
      drawWedge(ax, ay, bx, by, colorOf(s.pose));
      bodies.push({ bone: s.pose.name, ax, ay, bx, by });
    }
    for (const s of order) {
      const name = s.pose.name;
      const color = colorOf(s.pose);
      const dragging = drag?.moved && drag.handle.bone === name ? drag : null;
      const [ax, ay] = dragging?.handle.kind === 'joint' ? dragging.at : [s.ax, s.ay];
      const [bx, by] = dragging?.handle.kind === 'tip' ? dragging.at : [s.bx, s.by];
      if (spec.get(name)?.tip && !tipHasChild.has(name)) {
        drawDot(bx, by, 3.5, color, true);
        handles.push({ bone: name, kind: 'tip', x: bx, y: by });
      }
      drawDot(ax, ay, name === ed.selectedBone ? 6.5 : 5, color);
      handles.push({ bone: name, kind: 'joint', x: ax, y: ay });
      if (name === ed.selectedBone) drawLabel(name, ax, ay);
    }
  };

  const draw = () => {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(overlay.clientWidth * dpr);
    const h = Math.round(overlay.clientHeight * dpr);
    if (overlay.width !== w || overlay.height !== h) {
      overlay.width = w;
      overlay.height = h;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const rig = stage.characterRig;
    if (ed.overlay.weights && ed.selectedBone) drawWeights(rig, ed.selectedBone, dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (ed.overlay.bones) drawBones(rig.bonePoses());
    else handles = bodies = [];
    updateSliders(rig);
  };

  // --- Picking and dragging ---------------------------------------------------------------

  const pointerAt = (e: PointerEvent): Point => {
    const box = stageCanvas.getBoundingClientRect();
    return [e.clientX - box.left, e.clientY - box.top];
  };
  const handleAt = ([x, y]: Point): Handle | null => {
    let best: Handle | null = null;
    let bestD = HANDLE_REACH;
    for (const h of handles) {
      const d = Math.hypot(h.x - x, h.y - y);
      // Ties go to the selected bone, then to whatever drew last (on top).
      if (d < bestD || (d === bestD && h.bone === ed.selectedBone)) {
        best = h;
        bestD = d;
      }
    }
    return best;
  };
  const bodyAt = ([x, y]: Point): string | null => {
    let best: string | null = null;
    let bestD = BODY_REACH;
    for (const b of bodies) {
      const dx = b.bx - b.ax;
      const dy = b.by - b.ay;
      const t = Math.max(0, Math.min(1, ((x - b.ax) * dx + (y - b.ay) * dy) / (dx * dx + dy * dy || 1)));
      const d = Math.hypot(b.ax + dx * t - x, b.ay + dy * t - y);
      if (d <= bestD) {
        best = b.bone;
        bestD = d;
      }
    }
    return best;
  };

  stageCanvas.addEventListener('pointerdown', (e) => {
    if (!active || e.button !== 0 || !ed.overlay.bones) return;
    const at = pointerAt(e);
    const handle = handleAt(at);
    if (!handle) {
      select(bodyAt(at));
      return;
    }
    select(handle.bone);
    const bone = ed.draft.skeleton.find((b) => b.name === handle.bone)!;
    const start = handle.kind === 'joint' ? bone.at : bone.tip!;
    drag = { handle, pointerId: e.pointerId, base: ed.draft, from: canvasToMaster(...at), start: [start[0], start[1]], moved: false, at };
    stageCanvas.setPointerCapture(e.pointerId);
    stageCanvas.style.cursor = 'grabbing';
  });
  stageCanvas.addEventListener('pointermove', (e) => {
    if (!active) return;
    const at = pointerAt(e);
    if (!drag) {
      stageCanvas.style.cursor = !ed.overlay.bones ? '' : handleAt(at) ? 'grab' : bodyAt(at) ? 'pointer' : '';
      return;
    }
    if (e.pointerId !== drag.pointerId) return;
    const [mx, my] = canvasToMaster(...at);
    const to: Point = [drag.start[0] + mx - drag.from[0], drag.start[1] + my - drag.from[1]];
    const { bone, kind } = drag.handle;
    const next = kind === 'joint' ? moveJoint(drag.base, bone, to) : moveTip(drag.base, bone, to);
    if (!drag.moved) {
      ed.history.push(drag.base);
      drag.moved = true;
    }
    drag.at = at;
    ed.draft = next;
    ed.dirty = next !== ed.saved;
    // A drag moves points only, so the tree stands; the stage catches up at most every REBUILD_INTERVAL.
    note = null;
    renderBoneInfo();
    showStatus();
    scheduleSync();
  });
  const endDrag = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const moved = drag.moved;
    drag = null;
    stageCanvas.style.cursor = '';
    if (moved) syncNow();
  };
  stageCanvas.addEventListener('pointerup', endDrag);
  stageCanvas.addEventListener('pointercancel', endDrag);
  stageCanvas.addEventListener('lostpointercapture', endDrag);

  /** Escape: a drag goes back to where it began; otherwise the selection clears. */
  const escape = () => {
    if (drag) {
      const was = drag;
      drag = null;
      stageCanvas.style.cursor = '';
      if (was.moved) {
        ed.history.pop();
        ed.draft = was.base;
        ed.dirty = was.base !== ed.saved;
        draftChanged();
      }
      return;
    }
    select(null);
  };

  // --- Undo, Auto-rig, Save ---------------------------------------------------------------

  const undoEdit = () => {
    if (drag || !undo(ed)) return;
    draftChanged();
  };
  undoBtn.addEventListener('click', undoEdit);

  autorigBtn.addEventListener('click', async () => {
    autorigBtn.disabled = true;
    try {
      const tpl = await template;
      const draft = ed.draft;
      const images = new Map<string, LayerImage>();
      await Promise.all(
        draft.layers.map(async (l) => images.set(l.id, await decodeLayer(`./characters/${characterId}/${l.file}`)))
      );
      const skeleton = autorig(draft, tpl, (l: LayerMeta) => images.get(l.id) ?? null);
      const text = formatCharacter({ ...draft, skeleton });
      if (text === formatCharacter(draft)) {
        note = { text: 'Auto-rig drew the same skeleton as she has.' };
        showStatus();
        return;
      }
      // Back to the saved skeleton is the saved draft itself, so it reads as unchanged.
      commitDraft(ed, text === formatCharacter(ed.saved) ? ed.saved : { ...draft, skeleton });
      draftChanged();
      note = { text: 'Auto-rig redrew the skeleton from her layers. Undo takes it back.' };
      showStatus();
    } catch (err) {
      note = { text: `Auto-rig failed: ${err instanceof Error ? err.message : String(err)}`, error: true };
      showStatus();
    } finally {
      autorigBtn.disabled = false;
    }
  });

  if (!bridge) saveBtn.title = 'Downloads character.json, to put in public/characters/<id>/';
  saveBtn.addEventListener('click', async () => {
    if (buildError) return;
    const draft = ed.draft;
    const json = formatCharacter(draft);
    saveBtn.disabled = true;
    try {
      if (bridge) {
        const res = await bridge.saveCharacter(characterId, json);
        if (!res.ok) {
          note = { text: `Not saved: ${res.error}`, error: true };
          return;
        }
        ed.saved = draft;
        ed.dirty = ed.draft !== draft;
        note = { text: `Saved to ${res.path.split(/[\\/]/).slice(-3).join('/')}`, title: res.path };
      } else {
        const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = 'character.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        ed.saved = draft;
        ed.dirty = ed.draft !== draft;
        note = { text: `Downloaded character.json: put it in public/characters/${characterId}/` };
      }
    } catch (err) {
      note = { text: `Not saved: ${err instanceof Error ? err.message : String(err)}`, error: true };
    } finally {
      showStatus();
    }
  });

  renderTree();
  updateWeightsHelp();
  showStatus();

  const entry: ModeEntry = {
    label: 'Rig',
    panel,
    enter(instant) {
      active = true;
      stage.setPreset('rig', instant);
      stage.setBackdrop({ kind: 'color', color: RIG_BACKDROP });
      stage.setPointerEnabled(false);
      stage.onFrame = draw;
    },
    exit() {
      active = false;
      if (drag) {
        const moved = drag.moved;
        drag = null;
        if (moved) syncNow();
      }
      stage.onFrame = null;
      stageCanvas.style.cursor = '';
      ctx.clearRect(0, 0, overlay.width, overlay.height);
      releaseAll();
    },
  };

  /** For end-to-end checks: the editor, and where things are drawn (canvas CSS px). */
  const debug = {
    get editor(): RigEditor {
      return ed;
    },
    screenOf(bone: string): { at: Point; tip: Point } | null {
      const rig = stage.characterRig;
      const p = rig.bonePoses().find((b) => b.name === bone);
      return p ? { at: groupToCanvas(rig, p.at.x, p.at.y), tip: groupToCanvas(rig, p.tip.x, p.tip.y) } : null;
    },
    masterToCanvas(p: Point): Point {
      const rig = stage.characterRig;
      const [x, y] = rig.masterToGroup(p);
      return groupToCanvas(rig, x, y);
    },
  };

  return { entry, toggleBones, escape, undo: undoEdit, debug };
}
