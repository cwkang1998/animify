import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CharacterRig, type RigFrameInput } from './characterRig';
import type { CharacterManifest, RigTemplate, TalkSpec } from './schema';
import { Talker } from './talk';

/** Deterministic stand-in for Math.random (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SPEC: TalkSpec = {
  syllable: [0.12, 0.2],
  gap: [0.04, 0.08],
  phrase: [2, 5],
  pause: [0.4, 0.8],
  open: [0.5, 0.9],
};

describe('Talker', () => {
  const DT = 1 / 240;
  /** Sampling puts a run's measured length within a frame of its true length. */
  const TOL = 2 * DT;
  /** The steepest a syllable's bump can change in one frame. */
  const MAX_STEP = ((SPEC.open[1] * Math.PI) / SPEC.syllable[0]) * DT * 1.001;

  function record(talker: Talker, seconds: number, talking: boolean): number[] {
    const out: number[] = [];
    for (let i = 0; i < Math.round(seconds / DT); i++) out.push(talker.step(DT, talking));
    return out;
  }

  interface Run {
    open: boolean;
    seconds: number;
    peak: number;
  }

  /** Splits samples into alternating open (> 0) and shut runs. */
  function runs(samples: number[]): Run[] {
    const out: Run[] = [];
    for (const s of samples) {
      const open = s > 0;
      const last = out[out.length - 1];
      if (last?.open === open) {
        last.seconds += DT;
        last.peak = Math.max(last.peak, s);
      } else {
        out.push({ open, seconds: DT, peak: s });
      }
    }
    return out;
  }

  const within = (x: number, [min, max]: [number, number]): boolean => x >= min - TOL && x <= max + TOL;

  /** Runs of 40 s of talking, up to and including the last pause between phrases. */
  function talkRuns(seed: number): Run[] {
    const all = runs(record(new Talker(SPEC, seeded(seed)), 40, true));
    let lastPause = all.length - 1;
    while (all[lastPause].open || all[lastPause].seconds <= SPEC.gap[1] + TOL) lastPause--;
    return all.slice(0, lastPause + 1);
  }

  it.each([1, 2, 3])('keeps a talking mouth within 0..1 and moving smoothly (seed %i)', (seed) => {
    const samples = record(new Talker(SPEC, seeded(seed)), 20, true);
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...samples)).toBeLessThanOrEqual(1);
    for (let i = 1; i < samples.length; i++) expect(Math.abs(samples[i] - samples[i - 1])).toBeLessThan(MAX_STEP);
  });

  it.each([1, 2, 3])('flaps syllables in phrases, with gaps between syllables and pauses between phrases (seed %i)', (seed) => {
    const all = talkRuns(seed);
    const syllables = all.filter((r) => r.open);
    const shut = all.filter((r) => !r.open);
    expect(syllables.length).toBeGreaterThan(50);
    expect(syllables.filter((r) => !within(r.seconds, SPEC.syllable))).toEqual([]);
    expect(shut.filter((r) => !within(r.seconds, SPEC.gap) && !within(r.seconds, SPEC.pause))).toEqual([]);

    // Syllables per phrase: count the open runs between pauses.
    const phrases: number[] = [];
    let count = 0;
    for (const r of all) {
      if (r.open) count++;
      else if (within(r.seconds, SPEC.pause)) {
        phrases.push(count);
        count = 0;
      }
    }
    expect(phrases.length).toBeGreaterThan(10);
    expect(Math.min(...phrases)).toBeGreaterThanOrEqual(SPEC.phrase[0]);
    expect(Math.max(...phrases)).toBeLessThanOrEqual(SPEC.phrase[1]);
    expect(new Set(phrases).size).toBeGreaterThan(1);
  });

  it.each([1, 2, 3])('talks at a syllable rate the timing allows (seed %i)', (seed) => {
    const all = talkRuns(seed);
    const seconds = all.reduce((sum, r) => sum + r.seconds, 0);
    const rate = all.filter((r) => r.open).length / seconds;
    const [s0, s1] = SPEC.syllable;
    const [g0, g1] = SPEC.gap;
    const [n0, n1] = SPEC.phrase;
    const [p0, p1] = SPEC.pause;
    // Shortest phrases of the slowest syllables, longest phrases of the fastest.
    const slowest = n0 / (n0 * s1 + (n0 - 1) * g1 + p1);
    const fastest = n1 / (n1 * s0 + (n1 - 1) * g0 + p0);
    expect(rate).toBeGreaterThan(slowest);
    expect(rate).toBeLessThan(fastest);
  });

  it('peaks each syllable within the open range, at different heights', () => {
    const peaks = talkRuns(4)
      .filter((r) => r.open)
      .map((r) => r.peak);
    expect(Math.min(...peaks)).toBeGreaterThanOrEqual(SPEC.open[0] * 0.995);
    expect(Math.max(...peaks)).toBeLessThanOrEqual(SPEC.open[1]);
    expect(Math.max(...peaks) - Math.min(...peaks)).toBeGreaterThan((SPEC.open[1] - SPEC.open[0]) / 2);
  });

  it('after stopping, finishes the syllable it is in, then stays shut', () => {
    for (let stopFrame = 1; stopFrame < 600; stopFrame += 7) {
      const talker = new Talker(SPEC, seeded(stopFrame));
      const before = record(talker, stopFrame * DT, true);
      const after = record(talker, 2, false);
      const shutAt = after.indexOf(0);
      expect(shutAt).toBeGreaterThanOrEqual(0);
      expect(shutAt * DT).toBeLessThanOrEqual(SPEC.syllable[1]);
      expect(after.slice(shutAt).every((v) => v === 0)).toBe(true);
      // Closing follows the bump down: no jump shut, wherever it stopped.
      const around = [before[before.length - 1], ...after];
      for (let i = 1; i < around.length; i++) expect(Math.abs(around[i] - around[i - 1])).toBeLessThan(MAX_STEP);
    }
  });

  it('opens on the first frame talking turns on, also after a stop', () => {
    const talker = new Talker(SPEC, seeded(5));
    expect(talker.step(DT, true)).toBeGreaterThan(0);
    record(talker, 1.3, true);
    record(talker, 1, false);
    expect(talker.step(DT, true)).toBeGreaterThan(0);
  });
});

describe('CharacterRig talking', () => {
  const DT = 1 / 60;
  const MOUTH: NonNullable<RigTemplate['mouth']> = {
    openParam: 'mouthOpen',
    closedParams: ['mouthNeutral', 'mouthCat'],
    talk: SPEC,
  };

  const TEMPLATE: RigTemplate = {
    params: { mouthOpen: 0, mouthNeutral: 1, mouthCat: 0 },
    expressions: {
      neutral: { label: 'Neutral', params: {} },
      open: { label: 'Open', params: { mouthOpen: 1, mouthNeutral: 0 } },
      cat: { label: 'Cat', params: { mouthNeutral: 0, mouthCat: 1 } },
      mixed: { label: 'Mixed', params: { mouthNeutral: 0.25, mouthCat: 0.75 } },
    },
    oscillators: {},
    springs: {},
    head: {
      yaw: { 'pointer.x': 0.8 },
      pitch: { 'pointer.y': 0.6, 'talk.open': 0.05 },
      roll: {},
      rollLimit: 0.3,
      shift: { x: {}, y: {} },
    },
    eyes: {
      openParam: 'eyeOpen',
      happyParam: 'happyEyes',
      gaze: { x: {}, y: {}, limit: [0.1, 0.1] },
      blink: { interval: [2, 4], first: 2, duration: 0.2, doubleChance: 0 },
    },
    mouth: MOUTH,
    root: { y: {} },
    roles: {
      head_base: { attach: 'head' },
      mouth_neutral: { attach: 'head', opacity: { mouthNeutral: 1 } },
      mouth_cat: { attach: 'head', opacity: { mouthCat: 1 } },
      mouth_open: {
        attach: 'head',
        opacity: { mouthOpen: 1 },
        deformers: [{ type: 'field', mask: 'v', y: { 'talk.open': 0.3 }, scale: 'height' }],
      },
      probe: { offset: { x: { 'talk.active': 1 }, y: { 'talk.open': 1 } } },
    },
  };
  const NO_MOUTH: RigTemplate = { ...TEMPLATE, mouth: undefined };

  const MANIFEST: CharacterManifest = {
    version: 2,
    name: 'Test',
    template: 'test',
    masterWidth: 400,
    masterHeight: 800,
    worldHeight: 2,
    headPivot: [200, 260],
    headEllipse: { center: [200, 200], radius: [100, 110] },
    layers: [
      { id: 'head_base', role: 'head_base', file: 'head.png', bbox: [100, 90, 300, 310], z: 0 },
      { id: 'mouth_neutral', role: 'mouth_neutral', file: 'mn.png', bbox: [185, 250, 215, 262], z: 0.1 },
      { id: 'mouth_cat', role: 'mouth_cat', file: 'mc.png', bbox: [185, 250, 215, 262], z: 0.1 },
      { id: 'mouth_open', role: 'mouth_open', file: 'mo.png', bbox: [185, 248, 215, 270], z: 0.1 },
      { id: 'probe', role: 'probe', file: 'probe.png', bbox: [0, 700, 20, 720], z: -1 },
    ],
  };

  function makeRig(template: RigTemplate, expression = 'neutral'): CharacterRig {
    const textures = new Map(MANIFEST.layers.map((l) => [l.id, new THREE.Texture()]));
    const rig = new CharacterRig(MANIFEST, template, textures);
    rig.setExpression(expression, true);
    return rig;
  }

  function frame(i: number): RigFrameInput {
    const time = i * DT;
    return {
      dt: DT,
      time,
      pointerX: Math.sin(time * 1.3),
      pointerY: Math.cos(time * 0.7) * 0.5,
      moveInput: 0,
      wind: { force: 0, turbulence: 0, gust: 0 },
      explodeAmount: 0,
      showWire: false,
      wireOpacity: 0,
    };
  }

  function meshes(rig: CharacterRig): THREE.Mesh[] {
    return rig.group.children.filter((c): c is THREE.Mesh => c instanceof THREE.Mesh);
  }

  function mesh(rig: CharacterRig, name: string): THREE.Mesh {
    const found = meshes(rig).find((m) => m.name === name);
    if (!found) throw new Error(`no mesh ${name}`);
    return found;
  }

  function opacity(rig: CharacterRig, name: string): number {
    return (mesh(rig, name).material as THREE.ShaderMaterial).uniforms.uOpacity.value as number;
  }

  /** Everything a frame draws: per layer its opacity, visibility, transform and vertices. */
  function snapshot(rig: CharacterRig) {
    return meshes(rig).map((m) => ({
      name: m.name,
      opacity: (m.material as THREE.ShaderMaterial).uniforms.uOpacity.value as number,
      visible: m.visible,
      position: m.position.toArray(),
      rotation: m.rotation.z,
      vertices: Array.from(m.geometry.getAttribute('position').array),
    }));
  }

  beforeEach(() => {
    vi.spyOn(Math, 'random').mockImplementation(seeded(11));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('draws exactly what a rig without a mouth draws while not talking', () => {
    const withMouth = makeRig(TEMPLATE);
    const without = makeRig(NO_MOUTH);
    for (let i = 0; i < 240; i++) {
      if (i === 60) for (const rig of [withMouth, without]) rig.setExpression('open');
      if (i === 120) for (const rig of [withMouth, without]) rig.setExpression('cat');
      if (i === 180) for (const rig of [withMouth, without]) rig.setExpression('mixed');
      withMouth.step(frame(i));
      without.step(frame(i));
      expect(snapshot(withMouth)).toEqual(snapshot(without));
    }
  });

  it('goes back to drawing exactly the expression once talking has stopped and settled', () => {
    const talked = makeRig(TEMPLATE, 'open');
    const never = makeRig(NO_MOUTH, 'open');
    talked.setTalking(true);
    let differed = false;
    for (let i = 0; i < 270; i++) {
      if (i === 120) talked.setTalking(false);
      talked.step(frame(i));
      never.step(frame(i));
      if (i < 120) differed ||= opacity(talked, 'mouth_open') !== opacity(never, 'mouth_open');
      if (i >= 210) expect(snapshot(talked)).toEqual(snapshot(never));
    }
    expect(differed).toBe(true);
  });

  it.each([
    { expression: 'open', neutral: 1, cat: 0 },
    { expression: 'cat', neutral: 0, cat: 1 },
    { expression: 'mixed', neutral: 0.25, cat: 0.75 },
  ])('over the $expression expression, shares the closed mouth as $neutral : $cat and shuts between syllables', ({ expression, neutral, cat }) => {
    const rig = makeRig(TEMPLATE, expression);
    rig.setTalking(true);
    let troughs = 0;
    let peaks = 0;
    for (let i = 0; i < 240; i++) {
      rig.step(frame(i));
      const open = opacity(rig, 'mouth_open');
      expect(opacity(rig, 'mouth_neutral')).toBeCloseTo((1 - open) * neutral, 9);
      expect(opacity(rig, 'mouth_cat')).toBeCloseTo((1 - open) * cat, 9);
      if (i < 60) continue; // talking eases in
      if (open < 0.02) {
        troughs++;
        const closedMouth = neutral > cat ? 'mouth_neutral' : 'mouth_cat';
        expect(mesh(rig, closedMouth).visible).toBe(true);
        expect(opacity(rig, closedMouth)).toBeGreaterThan(0.7);
      }
      if (open > SPEC.open[0] * 0.9) peaks++;
    }
    expect(troughs).toBeGreaterThan(5);
    expect(peaks).toBeGreaterThan(5);
  });

  it('publishes talk.open and talk.active for the template to use', () => {
    const rig = makeRig(TEMPLATE);
    const probe = mesh(rig, 'probe');
    const rest = probe.position.clone();
    rig.setTalking(true);
    let active = 0;
    for (let i = 0; i < 120; i++) {
      rig.step(frame(i));
      // Over the neutral expression (mouth shut), the open mouth is talk.open itself.
      expect(probe.position.y - rest.y).toBeCloseTo(opacity(rig, 'mouth_open'), 9);
      expect(probe.position.x - rest.x).toBeGreaterThan(active);
      active = probe.position.x - rest.x;
    }
    expect(active).toBeGreaterThan(0.99);
    expect(active).toBeLessThanOrEqual(1);
  });

  it('cannot talk without a mouth, and setTalking then changes nothing', () => {
    expect(makeRig(TEMPLATE).canTalk).toBe(true);
    const told = makeRig(NO_MOUTH, 'open');
    const untold = makeRig(NO_MOUTH, 'open');
    expect(told.canTalk).toBe(false);
    told.setTalking(true);
    for (let i = 0; i < 120; i++) {
      told.step(frame(i));
      untold.step(frame(i));
      expect(snapshot(told)).toEqual(snapshot(untold));
    }
  });
});
