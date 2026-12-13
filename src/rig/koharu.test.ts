/**
 * Motion behaviour of the shipped Koharu rig (character.json + anime_humanoid):
 * the drawing at rest, seams that hold, frame-rate independent and natural
 * secondary motion, stability, and a mouth that follows the performer's.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CharacterRig, type RigFrameInput } from './characterRig';
import { NEUTRAL_FACE, type FaceDrive } from './faceDrive';
import type { CharacterManifest, LayerMeta, RigTemplate } from './schema';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIR = path.join(ROOT, 'public/characters/koharu');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(DIR, 'character.json'), 'utf8')) as CharacterManifest;
const TEMPLATE = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'public/rig_templates', `${MANIFEST.template}.json`), 'utf8')
) as RigTemplate;

const STILL: RigFrameInput = {
  dt: 1 / 60,
  time: 0,
  pointerX: 0,
  pointerY: 0,
  moveInput: 0,
  wind: { force: 0, turbulence: 0, gust: 0 },
  explodeAmount: 0,
  showWire: false,
  wireOpacity: 0,
};

function makeRig(template: RigTemplate = TEMPLATE): CharacterRig {
  const textures = new Map(MANIFEST.layers.map((l) => [l.id, new THREE.Texture()]));
  return new CharacterRig(MANIFEST, template, textures);
}

function face(f: Partial<FaceDrive>): FaceDrive {
  return { ...NEUTRAL_FACE, weight: 1, ...f };
}

function mesh(rig: CharacterRig, id: string): THREE.Mesh {
  const found = rig.group.children.find((c): c is THREE.Mesh => c instanceof THREE.Mesh && c.name === id);
  if (!found) throw new Error(`no layer ${id}`);
  return found;
}

/** A layer's vertices now, in master pixels, x then y. */
function masterVertices(rig: CharacterRig, id: string): Float64Array {
  const m = mesh(rig, id);
  const pos = m.geometry.getAttribute('position').array;
  const out = new Float64Array((pos.length / 3) * 2);
  for (let i = 0; i < pos.length / 3; i++) {
    const [x, y] = rig.groupToMaster([m.position.x + pos[i * 3], m.position.y + pos[i * 3 + 1]]);
    out[i * 2] = x;
    out[i * 2 + 1] = y;
  }
  return out;
}

function layerMeta(id: string): LayerMeta {
  return MANIFEST.layers.find((l) => l.id === id)!;
}

function grid(rig: CharacterRig, id: string): { segX: number; segY: number } {
  const g = (mesh(rig, id).geometry as THREE.PlaneGeometry).parameters;
  return { segX: g.widthSegments, segY: g.heightSegments };
}

/**
 * Where the point drawn at master (x, y) of layer `id` is now: its place in the
 * rest triangle it lies in, carried by that triangle's three vertices.
 */
function follow(rig: CharacterRig, id: string, verts: Float64Array, x: number, y: number): [number, number] {
  const [x0, y0, x1, y1] = layerMeta(id).bbox;
  const { segX, segY } = grid(rig, id);
  const col = Math.min(segX - 1e-9, Math.max(0, ((x - x0) / (x1 - x0)) * segX));
  const row = Math.min(segY - 1e-9, Math.max(0, ((y - y0) / (y1 - y0)) * segY));
  const ix = Math.floor(col);
  const iy = Math.floor(row);
  const fx = col - ix;
  const fy = row - iy;
  const n = segX + 1;
  const a = ix + n * iy;
  const b = ix + n * (iy + 1);
  const c = ix + 1 + n * (iy + 1);
  const d = ix + 1 + n * iy;
  const p = (i: number, k: number): number => verts[i * 2 + k];
  const at = (k: number): number =>
    fx + fy <= 1
      ? p(a, k) + fx * (p(d, k) - p(a, k)) + fy * (p(b, k) - p(a, k))
      : p(c, k) + (1 - fx) * (p(b, k) - p(c, k)) + (1 - fy) * (p(d, k) - p(c, k));
  return [at(0), at(1)];
}

/** A layer's alpha at a master point, 0..255 (0 outside its box). */
const alphaCache = new Map<string, PNG>();
function alpha(id: string, x: number, y: number): number {
  const meta = layerMeta(id);
  let png = alphaCache.get(id);
  if (!png) {
    png = PNG.sync.read(fs.readFileSync(path.join(DIR, meta.file)));
    alphaCache.set(id, png);
  }
  const [x0, y0, x1, y1] = meta.bbox;
  if (x < x0 || x >= x1 || y < y0 || y >= y1) return 0;
  const px = Math.min(png.width - 1, Math.floor(((x - x0) / (x1 - x0)) * png.width));
  const py = Math.min(png.height - 1, Math.floor(((y - y0) / (y1 - y0)) * png.height));
  return png.data[(py * png.width + px) * 4 + 3];
}

/**
 * Seam points of two overlapping layers: the outline of the one drawn on top
 * where it lies over the other, every master pixel along it.
 */
function seamPoints(over: string, under: string, keep: (x: number, y: number) => boolean = () => true): Array<[number, number]> {
  const [ax0, ay0, ax1, ay1] = layerMeta(over).bbox;
  const [bx0, by0, bx1, by1] = layerMeta(under).bbox;
  const points: Array<[number, number]> = [];
  for (let y = Math.max(ay0, by0) + 1; y < Math.min(ay1, by1) - 1; y++) {
    for (let x = Math.max(ax0, bx0) + 1; x < Math.min(ax1, bx1) - 1; x++) {
      const cx = x + 0.5;
      const cy = y + 0.5;
      if (alpha(over, cx, cy) < 128 || alpha(under, cx, cy) < 128 || !keep(cx, cy)) continue;
      const edge = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => alpha(over, cx + dx, cy + dy) < 128);
      if (edge) points.push([cx, cy]);
    }
  }
  return points;
}

function bone(rig: CharacterRig, name: string): { at: [number, number]; tip: [number, number] } {
  const pose = rig.bonePoses().find((b) => b.name === name)!;
  return { at: rig.groupToMaster([pose.at.x, pose.at.y]), tip: rig.groupToMaster([pose.tip.x, pose.tip.y]) };
}

function boneLength(name: string): number {
  const b = MANIFEST.skeleton.find((s) => s.name === name)!;
  return Math.hypot(b.tip![0] - b.at[0], b.tip![1] - b.at[1]);
}

const HAIR_CHAIN = ['hair.back.0', 'hair.back.1', 'hair.back.2'];
const HAIR_LENGTH = HAIR_CHAIN.reduce((s, b) => s + boneLength(b), 0);

beforeEach(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Koharu at rest', () => {
  it('draws every layer where it is drawn on the canvas', () => {
    // Deformers reshape layers on purpose (blinks, the slit of a shut open mouth,
    // ripples); without them the bones and skin alone must give back the drawing.
    const bare: RigTemplate = {
      ...TEMPLATE,
      roles: Object.fromEntries(Object.entries(TEMPLATE.roles).map(([k, r]) => [k, { ...r, deformers: [] }])),
    };
    const rig = makeRig(bare);
    const rest = new Map(MANIFEST.layers.map((l) => [l.id, masterVertices(rig, l.id)]));
    for (let i = 0; i < 30; i++) rig.step(STILL);
    let worst = 0;
    let where = '';
    for (const l of MANIFEST.layers) {
      const now = masterVertices(rig, l.id);
      const before = rest.get(l.id)!;
      for (let k = 0; k < now.length; k++) {
        const e = Math.abs(now[k] - before[k]);
        if (e > worst) {
          worst = e;
          where = l.id;
        }
      }
    }
    expect(worst, where).toBeLessThan(0.5);
  });
});

describe('Koharu seams', () => {
  const rollLimit = TEMPLATE.head.rollLimit;
  const shoulder = MANIFEST.skeleton.find((b) => b.name === 'upperArm.L')!.at;
  const shoulderR = MANIFEST.skeleton.find((b) => b.name === 'upperArm.R')!.at;
  const nearShoulder = (x: number, y: number): boolean =>
    Math.min(Math.hypot(x - shoulder[0], y - shoulder[1]), Math.hypot(x - shoulderR[0], y - shoulderR[1])) < 40;
  // The top of the neck rides the chin and turns inside the collar; the neck
  // meets the torso along its base, below the head's joint by the neck's half length.
  const headJoint = MANIFEST.skeleton.find((b) => b.name === 'head')!.at[1];
  const neckJoint = MANIFEST.skeleton.find((b) => b.name === 'neck')!.at[1];
  const neckBase = (_x: number, y: number): boolean => y >= (headJoint + neckJoint) / 2;
  const SEAMS: Array<{ name: string; over: string; under: string; keep?: (x: number, y: number) => boolean }> = [
    { name: 'chin over neck', over: 'head_base', under: 'neck' },
    { name: 'neck over torso, at its base', over: 'neck', under: 'torso', keep: neckBase },
    { name: 'torso over the shoulders', over: 'torso', under: 'arm_left', keep: nearShoulder },
    { name: 'torso over the right shoulder', over: 'torso', under: 'arm_right', keep: nearShoulder },
    { name: 'cardigan hem over the skirt', over: 'torso', under: 'skirt' },
  ];
  const leanMax = Math.abs(TEMPLATE.springs.bodyLean.target!['head.roll']) * rollLimit + 0.012;
  const POSES: Array<{ name: string; face?: Partial<FaceDrive>; pins?: Record<string, number> }> = [
    { name: 'yaw +1', face: { yaw: 1 } },
    { name: 'yaw -1', face: { yaw: -1 } },
    { name: 'pitch +1', face: { pitch: 1 } },
    { name: 'pitch -1', face: { pitch: -1 } },
    { name: 'roll +limit', pins: { 'head.roll': rollLimit } },
    { name: 'roll -limit', pins: { 'head.roll': -rollLimit } },
    { name: 'lean and turn right', pins: { 'spring.bodyLean': leanMax, 'spring.bodyTurn': 0.4 } },
    { name: 'lean and turn left', pins: { 'spring.bodyLean': -leanMax, 'spring.bodyTurn': -0.4 } },
  ];

  it.each(SEAMS)('$name holds within 2 master px at every head and body extreme', ({ over, under, keep }) => {
    const points = seamPoints(over, under, keep);
    expect(points.length).toBeGreaterThan(20);
    for (const pose of POSES) {
      const rig = makeRig();
      for (const [name, value] of Object.entries(pose.pins ?? {})) rig.pinSignal(name, value);
      // Time stays 0 so the idle oscillators rest; 2 s lets springs and physics settle.
      for (let i = 0; i < 120; i++) rig.step({ ...STILL, face: pose.face ? face(pose.face) : null });
      const a = masterVertices(rig, over);
      const b = masterVertices(rig, under);
      let worst = 0;
      for (const [x, y] of points) {
        const [ax, ay] = follow(rig, over, a, x, y);
        const [bx, by] = follow(rig, under, b, x, y);
        worst = Math.max(worst, Math.hypot(ax - bx, ay - by));
      }
      expect(worst, pose.name).toBeLessThan(2);
    }
  });
});

/** Steps the rig at `fps` for `seconds`, the face given by time, and records the back hair's tips. */
function hairRun(fps: number, seconds: number, faceAt: (t: number) => Partial<FaceDrive>): Array<{ t: number; tips: Array<[number, number]>; head: [number, number] }> {
  const rig = makeRig();
  const dt = 1 / fps;
  const out: Array<{ t: number; tips: Array<[number, number]>; head: [number, number] }> = [];
  const frames = Math.round(seconds * fps);
  for (let i = 1; i <= frames; i++) {
    const t = i * dt;
    rig.step({ ...STILL, dt, face: face(faceAt(t)) });
    out.push({ t, tips: HAIR_CHAIN.map((b) => bone(rig, b).tip), head: bone(rig, 'hair.back.0').at });
  }
  return out;
}

function sampleAt<T>(track: Array<{ t: number } & T>, t: number, get: (s: T) => [number, number]): [number, number] {
  let k = track.findIndex((s) => s.t >= t);
  if (k <= 0) k = Math.max(1, k < 0 ? track.length - 1 : 1);
  const a = track[k - 1];
  const b = track[k];
  const f = Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t)));
  const pa = get(a);
  const pb = get(b);
  return [pa[0] + (pb[0] - pa[0]) * f, pa[1] + (pb[1] - pa[1]) * f];
}

describe('Koharu hair physics', () => {
  it('follows a head-yaw step alike at 30, 60 and 144 fps', () => {
    const step = (t: number): Partial<FaceDrive> => ({ yaw: t > 0.5 ? 1 : 0 });
    const runs = [30, 60, 144].map((fps) => hairRun(fps, 3, step));
    let worst = 0;
    for (let t = 0.1; t <= 3; t += 0.01) {
      const tips = runs.map((r) => sampleAt(r, t, (s) => s.tips[2]));
      for (const p of tips) worst = Math.max(worst, Math.hypot(p[0] - tips[0][0], p[1] - tips[0][1]), Math.hypot(p[0] - tips[1][0], p[1] - tips[1][1]));
    }
    expect(worst / HAIR_LENGTH).toBeLessThan(0.03);
    // ...and the step did swing it.
    const moved = Math.max(...runs[1].map((s) => Math.abs(s.tips[2][0] - runs[1][0].tips[2][0])));
    expect(moved).toBeGreaterThan(5);
  });

  it('lags the head, overshoots and settles, each bone after the one above', () => {
    const start = 0.5;
    const turn = 0.25;
    const stop = start + turn;
    const yawAt = (t: number): Partial<FaceDrive> => ({ yaw: THREE.MathUtils.smoothstep(t, start, stop) });
    const run = hairRun(120, stop + 3, yawAt);
    const finalTips = run[run.length - 1].tips;
    const peaks = HAIR_CHAIN.map((_, k) => {
      let best = run[0];
      for (const s of run) if (s.tips[k][0] > best.tips[k][0]) best = s;
      return { t: best.t, x: best.tips[k][0] };
    });
    const lag = peaks[2].t - stop;
    expect(lag).toBeGreaterThan(0.04);
    expect(lag).toBeLessThan(0.3);
    expect(peaks[2].x - finalTips[2][0]).toBeGreaterThan(0.5);
    expect(peaks[0].t).toBeLessThan(peaks[1].t);
    expect(peaks[1].t).toBeLessThan(peaks[2].t);
    const settled = run.filter((s) => s.t >= stop + 2);
    const drift = Math.max(...settled.map((s) => Math.hypot(s.tips[2][0] - finalTips[2][0], s.tips[2][1] - finalTips[2][1])));
    expect(drift).toBeLessThan(0.01 * HAIR_LENGTH);
  });

  it('hangs closer to straight down than the tilted head', () => {
    const rig = makeRig();
    const limit = TEMPLATE.head.rollLimit;
    rig.pinSignal('head.roll', limit);
    for (let i = 0; i < 240; i++) rig.step(STILL);
    const downAngle = (b: { at: [number, number]; tip: [number, number] }): number =>
      Math.abs(Math.atan2(b.tip[0] - b.at[0], b.tip[1] - b.at[1]));
    const head = bone(rig, 'head');
    const headTilt = Math.abs(Math.atan2(head.tip[0] - head.at[0], head.at[1] - head.tip[1]));
    const hair = downAngle(bone(rig, 'hair.back.2'));
    expect(headTilt).toBeGreaterThan(limit * 0.9);
    expect(hair).toBeLessThan(headTilt * 0.8);
  });
});

describe('Koharu stability', () => {
  const [bx0, by0, bx1, by1] = MANIFEST.layers.reduce(
    ([a, b, c, d], l) => [Math.min(a, l.bbox[0]), Math.min(b, l.bbox[1]), Math.max(c, l.bbox[2]), Math.max(d, l.bbox[3])],
    [Infinity, Infinity, -Infinity, -Infinity]
  );
  const cx = (bx0 + bx1) / 2;
  const cy = (by0 + by1) / 2;
  const hw = ((bx1 - bx0) / 2) * 1.5;
  const hh = ((by1 - by0) / 2) * 1.5;

  function check(rig: CharacterRig, when: string): void {
    for (const l of MANIFEST.layers) {
      const v = masterVertices(rig, l.id);
      for (let i = 0; i < v.length; i += 2) {
        const ok = Number.isFinite(v[i]) && Number.isFinite(v[i + 1]) && Math.abs(v[i] - cx) <= hw && Math.abs(v[i + 1] - cy) <= hh;
        if (!ok) expect.fail(`${when}: ${l.id} vertex ${i / 2} at ${v[i]}, ${v[i + 1]}`);
      }
    }
  }

  it('survives a single half-second frame', () => {
    const rig = makeRig();
    for (let i = 0; i < 30; i++) rig.step({ ...STILL, time: i / 60, face: face({ yaw: Math.sin(i / 5) }) });
    rig.step({ ...STILL, dt: 0.5, time: 1, face: face({ yaw: -1, roll: 0.5, pitch: 1 }), moveInput: 1 });
    check(rig, 'after a 0.5 s frame');
  });

  it('stays finite and in its box through 10 s of random face input at 30 Hz', () => {
    let seed = 7;
    const random = (): number => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const r = (a: number, b: number): number => a + random() * (b - a);
    const rig = makeRig();
    rig.setTalking(true);
    for (let i = 0; i < 300; i++) {
      const f = face({
        yaw: r(-1.5, 1.5),
        pitch: r(-1.5, 1.5),
        roll: r(-0.8, 0.8),
        eyeOpenL: r(-0.2, 1.3),
        eyeOpenR: r(-0.2, 1.3),
        mouthOpen: r(0, 1),
        mouthWide: r(-1, 1),
        mouthForm: r(-1, 1),
        mouthShiftX: r(-1, 1),
        smile: r(0, 1),
        browRaise: r(-1, 1),
        gazeX: r(-1, 1),
        gazeY: r(-1, 1),
      });
      rig.step({
        ...STILL,
        dt: 1 / 30,
        time: i / 30,
        face: f,
        moveInput: Math.round(r(-1, 1)),
        wind: { force: r(-1, 2), turbulence: r(-1, 1), gust: r(0, 2) },
      });
      check(rig, `frame ${i}`);
    }
  });
});

describe('Koharu mouth', () => {
  /** The rig after the face has held `f` for half a second. */
  function held(f: Partial<FaceDrive>): CharacterRig {
    const rig = makeRig();
    for (let i = 0; i < 30; i++) rig.step({ ...STILL, face: face(f) });
    return rig;
  }
  const extent = (v: Float64Array, k: 0 | 1): number => {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = k; i < v.length; i += 2) {
      lo = Math.min(lo, v[i]);
      hi = Math.max(hi, v[i]);
    }
    return hi - lo;
  };
  /** Area inside the layer's outer ring of vertices, master px². */
  const area = (rig: CharacterRig, id: string): number => {
    const v = masterVertices(rig, id);
    const { segX, segY } = grid(rig, id);
    const n = segX + 1;
    const ring: number[] = [];
    for (let c = 0; c <= segX; c++) ring.push(c);
    for (let r = 1; r <= segY; r++) ring.push(r * n + segX);
    for (let c = segX - 1; c >= 0; c--) ring.push(segY * n + c);
    for (let r = segY - 1; r >= 1; r--) ring.push(r * n);
    let s = 0;
    ring.forEach((i, k) => {
      const j = ring[(k + 1) % ring.length];
      s += v[i * 2] * v[j * 2 + 1] - v[j * 2] * v[i * 2 + 1];
    });
    return Math.abs(s) / 2;
  };
  const opacity = (rig: CharacterRig, id: string): number =>
    (mesh(rig, id).material as THREE.ShaderMaterial).uniforms.uOpacity.value as number;

  it('opens from a slit, growing without a jump', () => {
    const shown: number[] = [];
    const heights: number[] = [];
    for (let k = 0; k <= 50; k++) {
      const rig = held({ mouthOpen: k / 50 });
      shown.push(area(rig, 'mouth_open') * opacity(rig, 'mouth_open'));
      heights.push(extent(masterVertices(rig, 'mouth_open'), 1));
    }
    const max = Math.max(...shown);
    for (let k = 1; k < shown.length; k++) {
      expect(heights[k]).toBeGreaterThanOrEqual(heights[k - 1] - 1e-9);
      expect(Math.abs(shown[k] - shown[k - 1])).toBeLessThan(0.15 * max);
    }
    expect(shown[0]).toBe(0);
    expect(heights[1]).toBeLessThan(0.35 * heights[50]);
  });

  it('narrows to a pucker and stretches wide', () => {
    for (const id of ['mouth_open', 'mouth_neutral']) {
      const open = id === 'mouth_open' ? 0.6 : 0;
      const pucker = extent(masterVertices(held({ mouthOpen: open, mouthWide: -1 }), id), 0);
      const wide = extent(masterVertices(held({ mouthOpen: open, mouthWide: 1 }), id), 0);
      expect(wide / pucker, id).toBeGreaterThanOrEqual(1.25);
    }
  });

  it('raises both corners to smile and lowers them to frown', () => {
    for (const [id, open] of [['mouth_neutral', 0], ['mouth_open', 0.6]] as const) {
      const lift = (form: number): [number, number] => {
        const rig = held({ mouthOpen: open, mouthForm: form });
        const v = masterVertices(rig, id);
        const { segX } = grid(rig, id);
        const centre = v[(segX / 2) * 2 + 1];
        // Master y grows down: a corner above the centre has the smaller y.
        return [centre - v[1], centre - v[segX * 2 + 1]];
      };
      const [l0, r0] = lift(0);
      const [lUp, rUp] = lift(1);
      const [lDown, rDown] = lift(-1);
      expect(lUp, id).toBeGreaterThan(l0 + 1);
      expect(rUp, id).toBeGreaterThan(r0 + 1);
      expect(lDown, id).toBeLessThan(l0 - 1);
      expect(rDown, id).toBeLessThan(r0 - 1);
    }
  });

  it('shifts sideways with the performer', () => {
    const centre = (shift: number): number => {
      const v = masterVertices(held({ mouthShiftX: shift }), 'mouth_neutral');
      let s = 0;
      for (let i = 0; i < v.length; i += 2) s += v[i];
      return s / (v.length / 2);
    };
    expect(centre(1) - centre(0)).toBeGreaterThan(2);
    expect(centre(-1) - centre(0)).toBeLessThan(-2);
  });

  it('cycles through vowel shapes while talking', () => {
    let seed = 3;
    vi.spyOn(Math, 'random').mockImplementation(() => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    });
    const rig = makeRig();
    rig.setTalking(true);
    // The mouth's shape at the peak of each syllable, to a tenth.
    const shapes = new Set<string>();
    let last = 0;
    let rising = false;
    for (let i = 0; i < 180; i++) {
      rig.step({ ...STILL, time: i / 60 });
      const open = rig.readSignal('mouth.open');
      if (rising && open < last && last > 0.1) {
        shapes.add(`${Math.round(last * 10)}:${Math.round(rig.readSignal('mouth.wide') * 10)}`);
      }
      rising = open > last;
      last = open;
    }
    expect(shapes.size).toBeGreaterThanOrEqual(3);
  });

  it('closes each eye on its own', () => {
    // eye_sclera_left is her left eye, on the viewer's right.
    const rig = held({ eyeOpenL: 1, eyeOpenR: 0 });
    const shut = extent(masterVertices(rig, 'eye_sclera_left'), 1);
    const open = extent(masterVertices(rig, 'eye_sclera_right'), 1);
    expect(shut).toBeLessThan(0.2 * open);
  });
});
