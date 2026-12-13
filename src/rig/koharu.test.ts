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

/** Frame times for `seconds` at `fps`. */
function frames(fps: number, seconds: number): number[] {
  return Array.from({ length: Math.round(seconds * fps) }, () => 1 / fps);
}

/** Steps the rig through the frame times `dts`, the face given by time, and records the back hair's tips. */
function hairRun(dts: number[], faceAt: (t: number) => Partial<FaceDrive>): Array<{ t: number; tips: Array<[number, number]>; head: [number, number] }> {
  const rig = makeRig();
  const out: Array<{ t: number; tips: Array<[number, number]>; head: [number, number] }> = [];
  let t = 0;
  for (const dt of dts) {
    t += dt;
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
  it('follows a fast head turn alike at 30, 60 (steady and jittered), 100, 144 and 240 fps', () => {
    // A tenth-of-a-second turn, smooth so that every frame rate samples the same input.
    const turn = (t: number): Partial<FaceDrive> => ({ yaw: THREE.MathUtils.smoothstep(t, 0.5, 0.6) });
    let seed = 9;
    const jittered = frames(60, 3).map((dt) => {
      seed = (seed * 16807) % 2147483647;
      return dt * (1 + (seed / 2147483647 - 0.5) * 0.002);
    });
    const reference = hairRun(frames(960, 3), turn);
    const runs: Array<[string, number[]]> = [
      ['30 fps', frames(30, 3)],
      ['60 fps', frames(60, 3)],
      ['60 fps +-0.1%', jittered],
      ['100 fps', frames(100, 3)],
      ['144 fps', frames(144, 3)],
      ['240 fps', frames(240, 3)],
    ];
    for (const [name, dts] of runs) {
      const run = hairRun(dts, turn);
      let worst = 0;
      for (let t = 0.1; t <= 2.9; t += 0.01) {
        const p = sampleAt(run, t, (s) => s.tips[2]);
        const q = sampleAt(reference, t, (s) => s.tips[2]);
        worst = Math.max(worst, Math.hypot(p[0] - q[0], p[1] - q[1]));
      }
      expect(worst / HAIR_LENGTH, name).toBeLessThan(0.01);
    }
    // ...and the turn did swing it.
    const moved = Math.max(...reference.map((s) => Math.abs(s.tips[2][0] - reference[0].tips[2][0])));
    expect(moved).toBeGreaterThan(5);
  });

  it('lags the head, overshoots and settles, each bone after the one above', () => {
    const start = 0.5;
    const turn = 0.25;
    const stop = start + turn;
    const yawAt = (t: number): Partial<FaceDrive> => ({ yaw: THREE.MathUtils.smoothstep(t, start, stop) });
    const run = hairRun(frames(120, stop + 3), yawAt);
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

/** A bone's turn on screen (counter-clockwise, radians) from how it is drawn. */
function boneTurn(rig: CharacterRig, name: string): number {
  const now = bone(rig, name);
  const rest = MANIFEST.skeleton.find((b) => b.name === name)!;
  // Master y grows down, so counter-clockwise on screen is clockwise here.
  const a = Math.atan2(now.tip[1] - now.at[1], now.tip[0] - now.at[0]);
  const r = Math.atan2(rest.tip![1] - rest.at[1], rest.tip![0] - rest.at[0]);
  return -(a - r);
}

/** The first time `values` gets half way from its first value to its last. */
function halfway(times: number[], values: number[]): number {
  const from = values[0];
  const to = values[values.length - 1];
  const k = values.findIndex((v) => Math.abs(v - from) >= 0.5 * Math.abs(to - from));
  return times[k];
}

describe('Koharu alive', () => {
  it('moves her eyes to a new pointer first; the head follows, and the body and hair trail the head', () => {
    const rig = makeRig();
    for (let i = 0; i < 30; i++) rig.step(STILL);
    const times: number[] = [];
    const tracks: Record<'eyes' | 'head' | 'body' | 'hair', number[]> = { eyes: [], head: [], body: [], hair: [] };
    // Sample 0 is before the pointer moves.
    for (let i = 0; i <= 120; i++) {
      if (i > 0) rig.step({ ...STILL, pointerX: 1 });
      times.push(i / 60);
      tracks.eyes.push(rig.readSignal('gaze.x'));
      tracks.head.push(rig.readSignal('head.yaw'));
      tracks.body.push(rig.readSignal('spring.bodyTurn'));
      tracks.hair.push(bone(rig, 'hair.back.2').tip[0]);
    }
    const eyes = halfway(times, tracks.eyes);
    const head = halfway(times, tracks.head);
    const body = halfway(times, tracks.body);
    const hair = halfway(times, tracks.hair);
    // [Ruhland §3.3] the eyes start first; [research §9] head ~3 Hz, body ~1.5 Hz, and the hair on the head.
    expect(eyes).toBeLessThanOrEqual(2 / 60 + 1e-9);
    expect(head - eyes).toBeGreaterThan(0.05);
    expect(head - eyes).toBeLessThan(0.15);
    expect(body - head).toBeGreaterThan(0.1);
    expect(hair - head).toBeGreaterThan(0.05);
  });

  it('blinks as she turns to a far pointer, not for a near one or a slow sweep', () => {
    const blinked = (pointerAt: (t: number) => number): boolean => {
      const rig = makeRig();
      // Her first idle blink is due at 2.6 s; everything here happens before it.
      for (let i = 1; i <= 120; i++) {
        rig.step({ ...STILL, pointerX: pointerAt(i / 60) });
        if (rig.readSignal('eye.blink') > 0) return true;
      }
      return false;
    };
    expect(blinked((t) => (t > 0.5 ? 1 : 0))).toBe(true);
    expect(blinked((t) => (t > 0.5 ? 0.3 : 0))).toBe(false);
    expect(blinked((t) => Math.min(1, t / 2))).toBe(false);
  });

  it('closes both lids in a blink, the closed lid flat rather than the happy arc', () => {
    const rig = makeRig();
    const happy = mesh(rig, 'eyelash_happy_left');
    const middle = (): number => {
      const v = masterVertices(rig, 'eyelash_happy_left');
      const { segX, segY } = grid(rig, 'eyelash_happy_left');
      return v[((segY / 2) * (segX + 1) + segX / 2) * 2 + 1];
    };
    rig.step(STILL);
    const restMiddle = middle();
    let shut = false;
    for (let i = 0; i < 4 * 60 && !shut; i++) {
      rig.step(STILL);
      shut = rig.readSignal('eye.blink') >= 0.999;
    }
    expect(shut).toBe(true);
    const opacity = (id: string): number => (mesh(rig, id).material as THREE.ShaderMaterial).uniforms.uOpacity.value as number;
    expect(opacity('eyelash_happy_left')).toBeGreaterThan(0.95);
    expect(opacity('eyelash_open_left')).toBeLessThan(0.05);
    expect(happy.visible).toBe(true);
    // Master y grows down: the middle of the arc comes down to a flat lid.
    expect(middle() - restMiddle).toBeGreaterThan(3);

    // The happy expression keeps its arc.
    const cozy = makeRig();
    cozy.setExpression('cozy', true);
    cozy.step(STILL);
    expect(cozy.readSignal('eye.happyLid')).toBe(1);
    expect(cozy.readSignal('eye.blinkLid')).toBe(0);
  });

  it('tilts her head for every expression that rolls it', () => {
    const rolled = Object.entries(TEMPLATE.expressions).filter(([, e]) => (e.params.headRoll ?? 0) !== 0);
    expect(rolled.length).toBeGreaterThan(2);
    for (const [name, spec] of rolled) {
      const rig = makeRig();
      rig.setExpression(name, true);
      for (let i = 0; i < 60; i++) rig.step(STILL);
      // The head turns on the neck by the expression's roll (the body leans on top).
      const onNeck = boneTurn(rig, 'head') - boneTurn(rig, 'neck');
      expect(onNeck, name).toBeCloseTo(spec.params.headRoll, 2);
    }
  });

  it('sways her head by under a degree at idle, and not under a tracked face', () => {
    const roll = (f: FaceDrive | null): number[] => {
      const rig = makeRig();
      const out: number[] = [];
      for (let i = 0; i < 20 * 30; i++) {
        rig.step({ ...STILL, dt: 1 / 30, time: i / 30, face: f });
        out.push(rig.readSignal('head.roll'), rig.readSignal('head.yaw'));
      }
      return out;
    };
    const idle = roll(null);
    const rolls = idle.filter((_, i) => i % 2 === 0);
    const yaws = idle.filter((_, i) => i % 2 === 1);
    expect(Math.max(...rolls) - Math.min(...rolls)).toBeGreaterThan(0.01);
    expect(Math.max(...rolls.map(Math.abs))).toBeLessThan(THREE.MathUtils.degToRad(1));
    expect(Math.max(...yaws) - Math.min(...yaws)).toBeGreaterThan(0.02);
    // A full yaw turns her head on its ellipsoid by asin(0.28) = 16.3 degrees: under 1 degree is under 0.06.
    expect(Math.max(...yaws.map(Math.abs))).toBeLessThan(0.06);
    expect(roll(face({})).every((v) => v === 0)).toBe(true);
  });

  it('breathes every 3-5 s, lifting her chest and shoulders', () => {
    const rig = makeRig();
    const chest: number[] = [];
    const shoulder: number[] = [];
    for (let i = 0; i < 12 * 30; i++) {
      rig.step({ ...STILL, dt: 1 / 30, time: i / 30 });
      chest.push(bone(rig, 'chest').at[1]);
      shoulder.push(bone(rig, 'upperArm.L').at[1]);
    }
    const mean = chest.reduce((a, b) => a + b, 0) / chest.length;
    // Master y grows down: an inhale starts where the chest crosses its middle going up.
    const inhales = chest.flatMap((y, i) => (i > 0 && chest[i - 1] > mean && y <= mean ? [i / 30] : []));
    const periods = inhales.slice(1).map((t, i) => t - inhales[i]);
    expect(periods.length).toBeGreaterThanOrEqual(2);
    for (const p of periods) {
      // [StatPearls] 12-20 breaths a minute at rest.
      expect(p).toBeGreaterThan(3);
      expect(p).toBeLessThan(5);
    }
    expect(Math.max(...chest) - Math.min(...chest)).toBeGreaterThan(3);
    expect(Math.max(...shoulder) - Math.min(...shoulder)).toBeGreaterThan(Math.max(...chest) - Math.min(...chest));
  });

  it('walks lifting one foot then the other, about two steps a second, never crossing her legs', () => {
    const rig = makeRig();
    const restTip = (name: string): [number, number] => MANIFEST.skeleton.find((b) => b.name === name)!.tip!;
    const gap = restTip('shin.L')[0] - restTip('shin.R')[0];
    let side = 0;
    let steps = 0;
    for (let i = 1; i <= 4 * 60; i++) {
      rig.step({ ...STILL, moveInput: 1 });
      const left = bone(rig, 'shin.L').tip;
      const right = bone(rig, 'shin.R').tip;
      // Her left foot is on the viewer's right; it stays there, most of the rest gap apart.
      expect(left[0] - right[0]).toBeGreaterThan(0.6 * gap);
      // Master y grows down: positive when her left foot is the higher.
      const lift = right[1] - left[1];
      if (i > 60 && Math.abs(lift) > 10 && Math.sign(lift) !== side) {
        side = Math.sign(lift);
        steps++;
      }
    }
    // Typical walking cadence is 100-120 steps a minute.
    expect(steps / 3).toBeGreaterThan(1.6);
    expect(steps / 3).toBeLessThan(2.4);
  });

  it('looks around in small saccades at idle, and only where a tracked face looks', () => {
    const rig = makeRig();
    const gaze: number[] = [];
    for (let i = 0; i < 5 * 60; i++) {
      rig.step(STILL);
      gaze.push(rig.readSignal('gaze.x'));
    }
    const jumps = gaze.filter((g, i) => i > 0 && Math.abs(g - gaze[i - 1]) > 1e-6).length;
    expect(jumps).toBeGreaterThan(2);
    expect(Math.max(...gaze.map(Math.abs))).toBeGreaterThan(0.1 * TEMPLATE.eyes.gaze.limit[0]);
    const tracked = makeRig();
    for (let i = 0; i < 5 * 60; i++) {
      tracked.step({ ...STILL, face: face({ gazeX: 0.5 }) });
      expect(tracked.readSignal('gaze.x')).toBeCloseTo(0.5 * TEMPLATE.eyes.gaze.limit[0], 9);
    }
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

  it('turns the drawn closed line over for a frown, and keeps the open mouth open', () => {
    // Where the drawn line is: its middle and its two ends, master px.
    const [x0, y0, x1, y1] = layerMeta('mouth_neutral').bbox;
    const inkAt = (x: number): number => {
      let sum = 0;
      let weight = 0;
      for (let y = y0; y < y1; y += 0.25) {
        const a = alpha('mouth_neutral', x, y);
        sum += a * y;
        weight += a;
      }
      return weight > 0 ? sum / weight : Number.NaN;
    };
    const columns: number[] = [];
    for (let x = x0 + 0.5; x < x1; x += 0.5) if (!Number.isNaN(inkAt(x))) columns.push(x);
    // The line is faint in the middle: take its lowest inked point there.
    const lowest = columns.reduce((a, b) => (inkAt(b) > inkAt(a) ? b : a));
    const drawn = [columns[1], lowest, columns[columns.length - 2]].map((x) => [x, inkAt(x)] as [number, number]);
    // As drawn the line smiles: its ends sit above its middle.
    expect(drawn[0][1]).toBeLessThan(drawn[1][1]);
    expect(drawn[2][1]).toBeLessThan(drawn[1][1]);
    const rig = held({ mouthForm: -1 });
    const v = masterVertices(rig, 'mouth_neutral');
    const [left, middle, right] = drawn.map(([x, y]) => follow(rig, 'mouth_neutral', v, x, y)[1]);
    // Frowning, both ends come down well below the middle (a symmetric smile-sized drop left them 2-3 px below: flat at closeup zoom).
    expect(left).toBeGreaterThan(middle + 4.5);
    expect(right).toBeGreaterThan(middle + 4.5);
    const open = held({ mouthOpen: 0.6 });
    const openFrown = held({ mouthOpen: 0.6, mouthForm: -1 });
    expect(area(openFrown, 'mouth_open')).toBeGreaterThan(0.75 * area(open, 'mouth_open'));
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
