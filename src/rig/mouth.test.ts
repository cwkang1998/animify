import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CharacterRig, type RigFrameInput } from './characterRig';
import { NEUTRAL_FACE, type FaceDrive } from './faceDrive';
import type { CharacterManifest, RigTemplate } from './schema';

const { lerp } = THREE.MathUtils;
const DT = 1 / 60;

/** Probe layers whose x offset is a mouth param, so a test reads the params the frame drew with. */
const PROBES = {
  mouthOpen: 'probe_open',
  mouthNeutral: 'probe_neutral',
  mouthPout: 'probe_pout',
  mouthCat: 'probe_cat',
} as const;
type MouthParam = keyof typeof PROBES;
type Mouth = Record<MouthParam, number>;

const MANIFEST: CharacterManifest = {
  version: 2,
  name: 'Test',
  template: 'test',
  masterWidth: 400,
  masterHeight: 800,
  worldHeight: 2,
  headPivot: [200, 260],
  headEllipse: { center: [200, 200], radius: [100, 110] },
  layers: Object.values(PROBES).map((id, i) => ({
    id,
    role: id,
    file: `${id}.png`,
    bbox: [0, 700 - i * 30, 20, 720 - i * 30],
    z: i,
  })),
};

const PROBE_ROLES: RigTemplate['roles'] = Object.fromEntries(
  Object.entries(PROBES).map(([param, id]) => [id, { offset: { x: { [param]: 1 } } }])
);

class MouthReader {
  public readonly rig: CharacterRig;
  private readonly rest = new Map<string, number>();

  constructor(template: RigTemplate, expression: string) {
    const textures = new Map(MANIFEST.layers.map((l) => [l.id, new THREE.Texture()]));
    this.rig = new CharacterRig(MANIFEST, { ...template, roles: { ...template.roles, ...PROBE_ROLES } }, textures);
    this.rig.setExpression(expression, true);
    for (const id of Object.values(PROBES)) this.rest.set(id, this.mesh(id).position.x);
  }

  /** Steps one frame and returns the mouth params it drew with. */
  public step(i: number, face: FaceDrive | null = null): Mouth {
    this.rig.step({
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
    } satisfies RigFrameInput);
    const out = {} as Mouth;
    for (const [param, id] of Object.entries(PROBES) as Array<[MouthParam, string]>) {
      out[param] = this.mesh(id).position.x - this.rest.get(id)!;
    }
    return out;
  }

  private mesh(id: string): THREE.Mesh {
    const found = this.rig.group.children.find((c): c is THREE.Mesh => c instanceof THREE.Mesh && c.name === id);
    if (!found) throw new Error(`no mesh ${id}`);
    return found;
  }
}

function face(weight: number, mouthOpen: number, smile: number): FaceDrive {
  return { ...NEUTRAL_FACE, weight, mouthOpen, smile };
}

function expectMouth(actual: Mouth, expected: Partial<Mouth>): void {
  for (const [param, value] of Object.entries(expected)) {
    expect(actual[param as MouthParam], param).toBeCloseTo(value, 9);
  }
}

beforeEach(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mouth driven by talking and a tracked face', () => {
  const MOUTH: NonNullable<RigTemplate['mouth']> = {
    openParam: 'mouthOpen',
    closedParams: ['mouthNeutral', 'mouthPout', 'mouthCat'],
    smileParam: 'mouthCat',
    talk: { syllable: [0.12, 0.2], gap: [0.04, 0.08], phrase: [2, 5], pause: [0.4, 0.8], open: [0.5, 0.9] },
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
    head: { yaw: {}, pitch: {}, roll: {}, rollLimit: 0.3, shift: { x: {}, y: {} } },
    eyes: {
      openParam: 'eyeOpen',
      happyParam: 'happyEyes',
      gaze: { x: {}, y: {}, limit: [0.1, 0.1] },
      blink: { interval: [2, 4], first: 2, duration: 0.2, doubleChance: 0 },
    },
    mouth: MOUTH,
    root: { y: {} },
    roles: {},
  };

  /** Runs a few frames under `f` and returns the last frame's mouth. */
  function settle(reader: MouthReader, f: FaceDrive | null): Mouth {
    let mouth = reader.step(0, f);
    for (let i = 1; i < 10; i++) mouth = reader.step(i, f);
    return mouth;
  }

  it.each([
    {
      over: 'neutral',
      face: face(1, 0.4, 0.5),
      mouth: { mouthOpen: 0.4, mouthNeutral: 0.3, mouthPout: 0, mouthCat: 0.3 },
    },
    {
      // The smile's share comes off the plain closed mouths, which keep the expression's 1 : 3.
      over: 'pouty',
      face: face(1, 0.2, 0.25),
      mouth: { mouthOpen: 0.2, mouthNeutral: 0.15, mouthPout: 0.45, mouthCat: 0.2 },
    },
    {
      // Over an open-mouth expression the first closed param closes the mouth.
      over: 'open',
      face: face(1, 0.3, 0),
      mouth: { mouthOpen: 0.3, mouthNeutral: 0.7, mouthPout: 0, mouthCat: 0 },
    },
    {
      // The expression's own smile shows when the face smiles less.
      over: 'cat',
      face: face(1, 0.5, 0.1),
      mouth: { mouthOpen: 0.5, mouthNeutral: 0, mouthPout: 0, mouthCat: 0.5 },
    },
    {
      // Half a face moves the mouth halfway from the expression's.
      over: 'neutral',
      face: face(0.5, 0.4, 0.5),
      mouth: { mouthOpen: 0.2, mouthNeutral: 0.65, mouthPout: 0, mouthCat: 0.15 },
    },
  ])('a face opening $face.mouthOpen and smiling $face.smile over $over (weight $face.weight)', (c) => {
    expectMouth(settle(new MouthReader(TEMPLATE, c.over), c.face), c.mouth);
  });

  it("keeps the expression's closed mouth proportions under a smiling face when the template has no smileParam", () => {
    const plain: RigTemplate = { ...TEMPLATE, mouth: { ...MOUTH, smileParam: undefined } };
    expectMouth(settle(new MouthReader(plain, 'pouty'), face(1, 0.2, 0.9)), {
      mouthOpen: 0.2,
      mouthNeutral: 0.2,
      mouthPout: 0.6,
      mouthCat: 0,
    });
  });

  it('leaves the mouth params to the expression when the template has no mouth, under a face and while talking', () => {
    const reader = new MouthReader({ ...TEMPLATE, mouth: undefined }, 'pouty');
    reader.rig.setTalking(true);
    for (let i = 0; i < 120; i++) {
      expectMouth(reader.step(i, face(1, (i % 10) / 10, 0.8)), {
        mouthOpen: 0,
        mouthNeutral: 0.25,
        mouthPout: 0.75,
        mouthCat: 0,
      });
    }
  });

  it('lets a tracked face win over talking by its weight', () => {
    const talking = new MouthReader(TEMPLATE, 'neutral');
    const half = new MouthReader(TEMPLATE, 'neutral');
    const full = new MouthReader(TEMPLATE, 'neutral');
    for (const reader of [talking, half, full]) reader.rig.setTalking(true);
    const f = face(1, 0.3, 0.4);
    const faceMouth: Mouth = { mouthOpen: 0.3, mouthNeutral: 0.42, mouthPout: 0, mouthCat: 0.28 };
    const opens = new Set<number>();
    for (let i = 0; i < 120; i++) {
      const talked = talking.step(i);
      opens.add(Math.round(talked.mouthOpen * 100));
      expectMouth(full.step(i, f), faceMouth);
      const halfway = {} as Mouth;
      for (const param of Object.keys(PROBES) as MouthParam[]) {
        halfway[param] = lerp(talked[param], faceMouth[param], 0.5);
      }
      expectMouth(half.step(i, { ...f, weight: 0.5 }), halfway);
    }
    // The talking mouth did move under the face.
    expect(opens.size).toBeGreaterThan(20);
  });

  it('rejects a smileParam that is not a closed param, or the only one', () => {
    expect(() => new MouthReader({ ...TEMPLATE, mouth: { ...MOUTH, smileParam: 'mouthOpen' } }, 'neutral')).toThrow(
      /smileParam mouthOpen is not one of closedParams/
    );
    expect(
      () => new MouthReader({ ...TEMPLATE, mouth: { ...MOUTH, closedParams: ['mouthCat'] } }, 'neutral')
    ).toThrow(/smileParam needs another closed param/);
  });
});
