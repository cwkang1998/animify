import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CharacterRig, type RigFrameInput } from './characterRig';
import { NEUTRAL_FACE, type FaceDrive } from './faceDrive';
import type { CharacterManifest, MouthSpec, RigTemplate } from './schema';

const { lerp } = THREE.MathUtils;
const DT = 1 / 60;

const MANIFEST: CharacterManifest = {
  version: 3,
  name: 'Test',
  template: 'test',
  masterWidth: 400,
  masterHeight: 800,
  worldHeight: 2,
  headEllipse: { center: [200, 200], radius: [100, 110] },
  skeleton: [
    { name: 'root', at: [200, 790] },
    { name: 'head', parent: 'root', at: [200, 300], tip: [200, 100] },
  ],
  layers: [
    { id: 'head_base', role: 'head_base', file: 'head.png', bbox: [100, 90, 300, 310], z: 0 },
    { id: 'mouth_neutral', role: 'mouth_neutral', file: 'mn.png', bbox: [185, 250, 215, 262], z: 0.1 },
    { id: 'mouth_open', role: 'mouth_open', file: 'mo.png', bbox: [185, 248, 215, 270], z: 0.1 },
  ],
};

const TALK: MouthSpec['talk'] = { syllable: [0.12, 0.2], gap: [0.04, 0.08], phrase: [2, 5], pause: [0.4, 0.8], open: [0.5, 0.9] };
const MOUTH: MouthSpec = {
  openParam: 'mouthOpen',
  closedParams: ['mouthNeutral', 'mouthPout', 'mouthCat'],
  smileParam: 'mouthCat',
  talk: TALK,
};

const TEMPLATE: RigTemplate = {
  params: { mouthOpen: 0, mouthNeutral: 1, mouthPout: 0, mouthCat: 0 },
  expressions: {
    neutral: { label: 'Neutral', params: {} },
    pouty: { label: 'Pouty', params: { mouthNeutral: 0.25, mouthPout: 0.75 } },
    cat: { label: 'Cat', params: { mouthNeutral: 0, mouthCat: 1 } },
    open: { label: 'Open', params: { mouthNeutral: 0, mouthOpen: 1 } },
  },
  oscillators: {},
  springs: {},
  head: { yaw: {}, pitch: { 'talk.open': 0.05 }, rollLimit: 0.3 },
  eyes: {
    openParam: 'eyeOpen',
    happyParam: 'happyEyes',
    gaze: { x: {}, y: {}, limit: [0.1, 0.1] },
    blink: { interval: 3, spread: 0.3, first: 2, close: 0.07, open: 0.14, doubleChance: 0 },
  },
  bones: {},
  physics: {},
  mouth: MOUTH,
  roles: {
    head_base: { skin: ['head'] },
    mouth_neutral: { skin: ['head'], opacity: { mouthNeutral: 1 } },
    mouth_open: { skin: ['head'], opacity: { 'mouth.openFade': 1 } },
  },
};

const SIGNALS = ['mouth.open', 'mouth.wide', 'mouth.smile', 'mouth.shiftX', 'mouth.openFade', 'mouthNeutral', 'mouthPout', 'mouthCat'] as const;
type Mouth = Record<(typeof SIGNALS)[number], number>;

function makeRig(template: RigTemplate, expression = 'neutral'): CharacterRig {
  const textures = new Map(MANIFEST.layers.map((l) => [l.id, new THREE.Texture()]));
  const rig = new CharacterRig(MANIFEST, template, textures);
  rig.setExpression(expression, true);
  return rig;
}

function frame(i: number, face: FaceDrive | null = null): RigFrameInput {
  return {
    dt: DT,
    time: i * DT,
    pointerX: 0,
    pointerY: 0,
    moveInput: 0,
    wind: { force: 0, turbulence: 0, gust: 0 },
    explodeAmount: 0,
    showWire: false,
    wireOpacity: 0,
    face,
  };
}

function read(rig: CharacterRig): Mouth {
  return Object.fromEntries(SIGNALS.map((s) => [s, rig.readSignal(s)])) as Mouth;
}

function face(weight: number, f: Partial<FaceDrive>): FaceDrive {
  return { ...NEUTRAL_FACE, weight, ...f };
}

/** Runs a few frames under `f` and returns the mouth of the last. */
function settle(rig: CharacterRig, f: FaceDrive | null): Mouth {
  for (let i = 0; i < 10; i++) rig.step(frame(i, f));
  return read(rig);
}

function expectMouth(actual: Mouth, expected: Partial<Mouth>): void {
  for (const [name, value] of Object.entries(expected)) {
    expect(actual[name as keyof Mouth], name).toBeCloseTo(value, 9);
  }
}

beforeEach(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mouth driven by a tracked face', () => {
  it.each([
    {
      over: 'neutral',
      face: face(1, { mouthOpen: 0.4, smile: 0.5, mouthWide: -0.6, mouthForm: 0.5, mouthShiftX: 0.3 }),
      // Open past the fade: only the open mouth shows.
      mouth: { 'mouth.open': 0.4, 'mouth.wide': -0.6, 'mouth.smile': 0.5, 'mouth.shiftX': 0.3, 'mouth.openFade': 1, mouthNeutral: 0, mouthCat: 0 },
    },
    {
      // A slit: the closed mouths share what the open one leaves, the smile taking the face's share.
      over: 'neutral',
      face: face(1, { mouthOpen: 0.06, smile: 0.5 }),
      mouth: { 'mouth.open': 0.06, 'mouth.openFade': 0.5, mouthNeutral: 0.25, mouthPout: 0, mouthCat: 0.25 },
    },
    {
      // The smile's share comes off the plain closed mouths, which keep the expression's 1 : 3.
      over: 'pouty',
      face: face(1, { mouthOpen: 0, smile: 0.2 }),
      mouth: { 'mouth.open': 0, 'mouth.openFade': 0, mouthNeutral: 0.2, mouthPout: 0.6, mouthCat: 0.2 },
    },
    {
      // Over an open-mouth expression the first closed param closes the mouth.
      over: 'open',
      face: face(1, { mouthOpen: 0 }),
      mouth: { 'mouth.open': 0, 'mouth.openFade': 0, mouthNeutral: 1, mouthPout: 0, mouthCat: 0 },
    },
    {
      // The expression's own smile shows when the face smiles less.
      over: 'cat',
      face: face(1, { mouthOpen: 0, smile: 0.1 }),
      mouth: { mouthNeutral: 0, mouthPout: 0, mouthCat: 1 },
    },
    {
      // Half a face moves the mouth halfway from the expression's.
      over: 'neutral',
      face: face(0.5, { mouthOpen: 0, smile: 0.5, mouthWide: 1, mouthForm: -1 }),
      mouth: { 'mouth.open': 0, 'mouth.wide': 0.5, 'mouth.smile': -0.5, mouthNeutral: 0.75, mouthCat: 0.25 },
    },
  ])('$face.mouthOpen open, smile $face.smile over $over (weight $face.weight)', (c) => {
    expectMouth(settle(makeRig(TEMPLATE, c.over), c.face), c.mouth);
  });

  it("keeps the expression's closed mouth proportions under a smiling face without a smileParam", () => {
    const plain: RigTemplate = { ...TEMPLATE, mouth: { ...MOUTH, smileParam: undefined } };
    expectMouth(settle(makeRig(plain, 'pouty'), face(1, { smile: 0.9 })), { mouthNeutral: 0.25, mouthPout: 0.75, mouthCat: 0 });
  });

  it('takes its rest shape from the expression params the template names', () => {
    const shaped: RigTemplate = {
      ...TEMPLATE,
      params: { ...TEMPLATE.params, pucker: 0, grin: 0 },
      expressions: { ...TEMPLATE.expressions, kiss: { label: 'Kiss', params: { pucker: -0.8, grin: 0.4 } } },
      mouth: { ...MOUTH, wideParam: 'pucker', formParam: 'grin' },
    };
    expectMouth(settle(makeRig(shaped, 'kiss'), null), { 'mouth.wide': -0.8, 'mouth.smile': 0.4 });
  });

  it('rejects a smileParam that is not a closed param, or the only one', () => {
    expect(() => makeRig({ ...TEMPLATE, mouth: { ...MOUTH, smileParam: 'mouthOpen' } })).toThrow(
      /smileParam mouthOpen is not one of closedParams/
    );
    expect(() => makeRig({ ...TEMPLATE, mouth: { ...MOUTH, closedParams: ['mouthCat'] } })).toThrow(
      /smileParam needs another closed param/
    );
  });
});

describe('mouth driven by talking', () => {
  it('opens and shapes each syllable, shutting between them, over any expression', () => {
    for (const [expression, neutral, cat] of [['open', 1, 0], ['cat', 0, 1], ['neutral', 1, 0]] as const) {
      const rig = makeRig(TEMPLATE, expression);
      rig.setTalking(true);
      let shut = 0;
      let opened = 0;
      const wides = new Set<number>();
      for (let i = 0; i < 240; i++) {
        rig.step(frame(i));
        const m = read(rig);
        if (i < 60) continue; // talking eases in
        expect(m.mouthNeutral).toBeCloseTo((1 - m['mouth.openFade']) * neutral, 9);
        expect(m.mouthCat).toBeCloseTo((1 - m['mouth.openFade']) * cat, 9);
        if (m['mouth.open'] < 0.02) shut++;
        if (m['mouth.open'] > TALK.open[0] * 0.25) opened++;
        wides.add(Math.round(m['mouth.wide'] * 10));
      }
      expect(shut, expression).toBeGreaterThan(5);
      expect(opened, expression).toBeGreaterThan(5);
      expect(wides.size, expression).toBeGreaterThan(3);
    }
  });

  it('publishes talk.open, talk.wide and talk.active for the template to use', () => {
    const rig = makeRig(TEMPLATE);
    rig.setTalking(true);
    let active = 0;
    for (let i = 0; i < 120; i++) {
      rig.step(frame(i));
      // Over the neutral expression (mouth shut), the mouth is the talking one, eased in by talk.active.
      expect(rig.readSignal('talk.open')).toBeCloseTo(rig.readSignal('mouth.open') * 1, 9);
      expect(Math.abs(rig.readSignal('talk.wide'))).toBeLessThanOrEqual(rig.readSignal('talk.active') + 1e-12);
      expect(rig.readSignal('talk.active')).toBeGreaterThan(active);
      active = rig.readSignal('talk.active');
    }
    expect(active).toBeGreaterThan(0.99);
  });

  it("returns to exactly the expression's mouth once talking has stopped and settled", () => {
    const talked = makeRig(TEMPLATE, 'pouty');
    const never = makeRig(TEMPLATE, 'pouty');
    talked.setTalking(true);
    let differed = false;
    for (let i = 0; i < 300; i++) {
      if (i === 120) talked.setTalking(false);
      talked.step(frame(i));
      never.step(frame(i));
      if (i < 120) differed ||= talked.readSignal('mouth.open') !== never.readSignal('mouth.open');
      if (i >= 240) expect(read(talked)).toEqual(read(never));
    }
    expect(differed).toBe(true);
  });

  it('lets a tracked face win over talking by its weight', () => {
    const talking = makeRig(TEMPLATE);
    const half = makeRig(TEMPLATE);
    const full = makeRig(TEMPLATE);
    for (const rig of [talking, half, full]) rig.setTalking(true);
    const f = face(1, { mouthOpen: 0.3, mouthWide: 0.4 });
    for (let i = 0; i < 120; i++) {
      talking.step(frame(i));
      full.step(frame(i, f));
      half.step(frame(i, { ...f, weight: 0.5 }));
      expect(full.readSignal('mouth.open')).toBeCloseTo(0.3, 9);
      expect(full.readSignal('mouth.wide')).toBeCloseTo(0.4, 9);
      expect(half.readSignal('mouth.open')).toBeCloseTo(lerp(talking.readSignal('mouth.open'), 0.3, 0.5), 9);
      expect(half.readSignal('mouth.wide')).toBeCloseTo(lerp(talking.readSignal('mouth.wide'), 0.4, 0.5), 9);
    }
  });

  it('cannot talk without a mouth, and then leaves the mouth params to the expression', () => {
    expect(makeRig(TEMPLATE).canTalk).toBe(true);
    const rig = makeRig({ ...TEMPLATE, mouth: undefined }, 'pouty');
    expect(rig.canTalk).toBe(false);
    rig.setTalking(true);
    for (let i = 0; i < 120; i++) {
      rig.step(frame(i, face(1, { mouthOpen: (i % 10) / 10, smile: 0.8 })));
      expectMouth(read(rig), { 'mouth.open': 0, mouthNeutral: 0.25, mouthPout: 0.75, mouthCat: 0 });
    }
  });
});
