import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WindField } from '../physics';
import { CharacterRig, resolveRig, type RigFrameInput } from './characterRig';
import { NEUTRAL_FACE, type FaceDrive } from './faceDrive';
import type { BoneSpec, CharacterManifest, LayerMeta, PhysicsPreset, RigTemplate, RoleRig } from './schema';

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

const HEAD_TURN: FaceDrive = { ...NEUTRAL_FACE, weight: 1, yaw: 1, pitch: -1, roll: 0.3 };

/** A root at the feet, a body column and a head, master px on a 400 x 800 canvas. */
const BODY: BoneSpec[] = [
  { name: 'root', at: [200, 790] },
  { name: 'chest', parent: 'root', at: [200, 500], tip: [200, 330] },
  { name: 'neck', parent: 'chest', at: [200, 330], tip: [200, 300] },
  { name: 'head', parent: 'neck', at: [200, 300], tip: [200, 100] },
];

function makeTemplate(roles: Record<string, RoleRig>, extra: Partial<RigTemplate> = {}): RigTemplate {
  return {
    params: { smile: 0 },
    expressions: { neutral: { label: 'Neutral', params: {} } },
    oscillators: {},
    springs: {},
    head: { yaw: {}, pitch: {}, rollLimit: 0.3 },
    eyes: {
      openParam: 'eyeOpen',
      happyParam: 'happyEyes',
      gaze: { x: {}, y: {}, limit: [0.1, 0.1] },
      blink: { interval: 3, spread: 0.3, first: 2, close: 0.07, open: 0.14, doubleChance: 0 },
    },
    bones: {},
    physics: {},
    roles,
    ...extra,
  };
}

function makeManifest(layers: LayerMeta[], skeleton: BoneSpec[] = BODY, rig?: CharacterManifest['rig']): CharacterManifest {
  return {
    version: 3,
    name: 'Test',
    template: 'test',
    masterWidth: 400,
    masterHeight: 800,
    worldHeight: 2,
    headEllipse: { center: [200, 200], radius: [100, 100] },
    skeleton,
    layers,
    rig,
  };
}

function build(manifest: CharacterManifest, template: RigTemplate): CharacterRig {
  const textures = new Map(manifest.layers.map((l) => [l.id, new THREE.Texture()]));
  return new CharacterRig(manifest, template, textures);
}

function layer(id: string, role: string, bbox: [number, number, number, number], extra: Partial<LayerMeta> = {}): LayerMeta {
  return { id, role, file: `layers/${id}.png`, bbox, z: 0, ...extra };
}

/** A layer's vertices in master pixels, as [x, y] pairs. */
function masterVertices(rig: CharacterRig, id: string): Array<[number, number]> {
  const mesh = rig.group.children.find((c): c is THREE.Mesh => c instanceof THREE.Mesh && c.name === id)!;
  const pos = mesh.geometry.getAttribute('position');
  const out: Array<[number, number]> = [];
  for (let i = 0; i < pos.count; i++) out.push(rig.groupToMaster([mesh.position.x + pos.getX(i), mesh.position.y + pos.getY(i)]));
  return out;
}

function gridOf(rig: CharacterRig, id: string): [number, number] {
  const mesh = rig.group.children.find((c): c is THREE.Mesh => c instanceof THREE.Mesh && c.name === id)!;
  const { widthSegments, heightSegments } = (mesh.geometry as THREE.PlaneGeometry).parameters;
  return [widthSegments, heightSegments];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveRig', () => {
  const template: RigTemplate = makeTemplate(
    {
      hair: { skin: ['head'], grid: [20, 20] },
      arm: { skin: ['arm'] },
    },
    {
      params: { smile: 0, blush: 0.5 },
      expressions: {
        neutral: { label: 'Neutral', params: {} },
        happy: { label: 'Happy', params: { smile: 1 } },
      },
      springs: { sway: { stiffness: 40, damping: 5, target: { 'wind.force': 1 } }, bob: { stiffness: 20, damping: 3 } },
      oscillators: { breath: { speed: 2 }, idle: { speed: 1, amp: 0.1 } },
      bones: { head: { rotate: { headRoll: 1 } }, arm: { rotate: { 'walk.stride': 0.2 } } },
      physics: { hair: { stiffness: 80, gravity: 40, drag: 0.2, wind: 8, maxAngle: 0.3 } },
    }
  );

  it("returns the template's rig for a character without overrides", () => {
    expect(resolveRig(template, makeManifest([]))).toEqual(template);
  });

  it('replaces an overridden entry whole, section by section, and keeps everything else', () => {
    const resolved = resolveRig(
      template,
      makeManifest([], BODY, {
        roles: { hair: { skin: ['root'] } },
        params: { blush: 0.9, wink: 0 },
        bones: { arm: { x: { const: 0.1 } } },
        physics: { hair: { stiffness: 1, gravity: 1, drag: 0.5, wind: 0, maxAngle: 0.1 }, tail: { stiffness: 2, gravity: 0, drag: 0.1, wind: 0, maxAngle: 1 } },
        springs: { sway: { stiffness: 9, damping: 1 } },
      })
    );
    expect(resolved.roles).toEqual({ hair: { skin: ['root'] }, arm: template.roles.arm });
    expect(resolved.params).toEqual({ smile: 0, blush: 0.9, wink: 0 });
    expect(resolved.bones).toEqual({ head: template.bones.head, arm: { x: { const: 0.1 } } });
    expect(Object.keys(resolved.physics)).toEqual(['hair', 'tail']);
    expect(resolved.physics.hair.stiffness).toBe(1);
    expect(resolved.springs).toEqual({ sway: { stiffness: 9, damping: 1 }, bob: template.springs.bob });
    expect(resolved.oscillators).toEqual(template.oscillators);
    expect(resolved.head).toEqual(template.head);
  });

  it('leaves the template unchanged', () => {
    const before = structuredClone(template);
    resolveRig(template, makeManifest([], BODY, { bones: { head: {} }, physics: {}, roles: { hair: {} } }));
    expect(template).toEqual(before);
  });
});

describe('a layer bound to one bone', () => {
  const ANGLE = 0.6;
  const SKELETON: BoneSpec[] = [...BODY, { name: 'arm', parent: 'chest', at: [260, 340], tip: [300, 600] }];
  const ARM = layer('arm', 'arm', [240, 320, 330, 640]);

  it('turns rigidly with the bone, about its joint', () => {
    const rig = build(makeManifest([ARM], SKELETON), makeTemplate({ arm: { skin: ['arm'] } }, { bones: { arm: { rotate: { const: ANGLE } } } }));
    const rest = masterVertices(rig, 'arm');
    rig.step(STILL);
    const posed = masterVertices(rig, 'arm');
    // Counter-clockwise on screen is clockwise in master pixels, whose y grows down.
    const [jx, jy] = [260, 340];
    const c = Math.cos(-ANGLE);
    const s = Math.sin(-ANGLE);
    let worst = 0;
    rest.forEach(([x, y], i) => {
      const ex = jx + (x - jx) * c - (y - jy) * s;
      const ey = jy + (x - jx) * s + (y - jy) * c;
      worst = Math.max(worst, Math.hypot(posed[i][0] - ex, posed[i][1] - ey));
    });
    // Vertices are 32-bit floats: a few ten-thousandths of a pixel.
    expect(worst).toBeLessThan(1e-3);
  });

  it('scales along the screen axes about the joint by its scaleX and scaleY', () => {
    const rig = build(
      makeManifest([ARM], SKELETON),
      makeTemplate({ arm: { skin: ['arm'] } }, { bones: { arm: { scaleX: { const: 0.5 }, scaleY: { const: -0.25 } } } })
    );
    const rest = masterVertices(rig, 'arm');
    rig.step(STILL);
    const posed = masterVertices(rig, 'arm');
    const [jx, jy] = [260, 340];
    rest.forEach(([x, y], i) => {
      expect(posed[i][0]).toBeCloseTo(jx + (x - jx) * 1.5, 3);
      expect(posed[i][1]).toBeCloseTo(jy + (y - jy) * 0.75, 3);
    });
  });

  it.each([
    { name: "without a grid of its own takes its role's", role: { grid: [20, 24] }, layerGrid: undefined, grid: [20, 24] },
    { name: "with its own keeps it over its role's", role: { grid: [20, 24] }, layerGrid: [32, 18], grid: [32, 18] },
    { name: 'whose role has none gets 16 x 16', role: {}, layerGrid: undefined, grid: [16, 16] },
  ] as const)('a layer $name', ({ role, layerGrid, grid }) => {
    const rig = build(
      makeManifest([{ ...ARM, ...(layerGrid ? { grid: [...layerGrid] as [number, number] } : {}) }], SKELETON),
      makeTemplate({ arm: { skin: ['arm'], ...role } as RoleRig })
    );
    expect(gridOf(rig, 'arm')).toEqual(grid);
  });

  it('falls back to the root, with a warning, when none of its bones exist', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rig = build(makeManifest([ARM], BODY), makeTemplate({ arm: { skin: ['arm', 'hand'] } }, { bones: { root: { x: { const: 0.1 } } } }));
    const rest = masterVertices(rig, 'arm');
    rig.step(STILL);
    const moved = masterVertices(rig, 'arm').map(([x, y], i) => [x - rest[i][0], y - rest[i][1]]);
    // 0.1 world units is 40 master px on this 2-unit-tall canvas.
    for (const [dx, dy] of moved) {
      expect(dx).toBeCloseTo(40, 3);
      expect(dy).toBeCloseTo(0, 3);
    }
    expect(warn.mock.calls.join(' ')).toMatch(/arm.*bound to "root"/);
  });
});

describe('skinning to several bones', () => {
  const SKELETON: BoneSpec[] = [
    ...BODY,
    { name: 'upper', parent: 'chest', at: [200, 340], tip: [200, 500] },
    { name: 'lower', parent: 'upper', at: [200, 500], tip: [200, 660] },
  ];
  const LIMB = layer('limb', 'limb', [180, 340, 220, 660]);

  it('gives every vertex weights that sum to 1 and follow each bone near it', () => {
    const rig = build(makeManifest([LIMB], SKELETON), makeTemplate({ limb: { skin: ['upper', 'lower'] } }));
    const upper = rig.boneWeights('upper');
    const lower = rig.boneWeights('lower');
    expect(upper.map((b) => b.layer.id)).toEqual(['limb']);
    const rest = masterVertices(rig, 'limb');
    rest.forEach(([, y], i) => {
      expect(upper[0].weights[i] + lower[0].weights[i]).toBeCloseTo(1, 6);
      if (y < 440) expect(upper[0].weights[i]).toBe(1);
      if (y > 560) expect(lower[0].weights[i]).toBe(1);
    });
    expect(rig.boneWeights('head')).toEqual([]);
    expect(rig.boneWeights('nothing')).toEqual([]);
  });

  it('bends smoothly at the joint, every vertex between where each bone alone would put it', () => {
    const rig = build(makeManifest([LIMB], SKELETON), makeTemplate({ limb: { skin: ['upper', 'lower'] } }, { bones: { lower: { rotate: { const: 0.5 } } } }));
    const rest = masterVertices(rig, 'limb');
    rig.step(STILL);
    const posed = masterVertices(rig, 'limb');
    const c = Math.cos(-0.5);
    const s = Math.sin(-0.5);
    posed.forEach(([x, y], i) => {
      const [rx, ry] = rest[i];
      const lx = 200 + (rx - 200) * c - (ry - 500) * s;
      const ly = 500 + (rx - 200) * s + (ry - 500) * c;
      const w = rig.boneWeights('lower')[0].weights[i];
      expect(x).toBeCloseTo(rx + (lx - rx) * w, 3);
      expect(y).toBeCloseTo(ry + (ly - ry) * w, 3);
    });
  });

  it('moves a vertex given explicit weights by those alone, its automatic ones dropped', () => {
    // Vertex 0 lies on `upper`; one explicit weight puts it wholly on `lower`.
    const rig = build(
      makeManifest([{ ...LIMB, skin: { weights: { lower: { v: [0], w: [1] } } } }], SKELETON),
      makeTemplate({ limb: { skin: ['upper'] } }, { bones: { lower: { x: { const: 0.05 } } } })
    );
    const rest = masterVertices(rig, 'limb');
    rig.step(STILL);
    expect(masterVertices(rig, 'limb')[0][0] - rest[0][0]).toBeCloseTo(20, 3);
    expect(rig.boneWeights('upper')[0].weights[0]).toBe(0);
  });

  it('rejects explicit weights on a grid the mesh raises to 16 x 16', () => {
    expect(() =>
      build(
        makeManifest([{ ...LIMB, grid: [8, 8], skin: { weights: { upper: { v: [0], w: [1] } } } }], SKELETON),
        makeTemplate({ limb: { skin: ['upper'] } })
      )
    ).toThrow(/8 x 8 grid is raised to 16 x 16/);
  });

  it('takes explicit weights over the automatic ones', () => {
    const rig = build(
      makeManifest([{ ...LIMB, skin: { weights: { lower: { v: [0], w: [1] }, upper: { v: [0], w: [0] } } } }], SKELETON),
      makeTemplate({ limb: { skin: ['upper'] } }, { bones: { lower: { x: { const: 0.05 } } } })
    );
    const rest = masterVertices(rig, 'limb');
    rig.step(STILL);
    const posed = masterVertices(rig, 'limb');
    expect(posed[0][0] - rest[0][0]).toBeCloseTo(20, 3);
    expect(posed[1][0] - rest[1][0]).toBeCloseTo(0, 3);
  });

  it('rejects explicit weights for a vertex the layer does not have', () => {
    expect(() =>
      build(makeManifest([{ ...LIMB, skin: { weights: { upper: { v: [9999], w: [1] } } } }], SKELETON), makeTemplate({ limb: { skin: ['upper'] } }))
    ).toThrow(/vertex 9999/);
  });
});

describe('the head', () => {
  // A head and a neck on the very same box, so each neck vertex has a head twin.
  const BOX: [number, number, number, number] = [120, 150, 280, 330];
  const layers = [layer('neck', 'neck', BOX, { grid: [20, 20] }), layer('head', 'head', BOX, { grid: [20, 20] })];
  const roles: Record<string, RoleRig> = { neck: { skin: ['neck', 'head'] }, head: { skin: ['head'] } };

  it('carries the top of a neck bound to neck and head with the chin, and leaves its base', () => {
    const rig = build(makeManifest(layers), makeTemplate(roles));
    const restNeck = masterVertices(rig, 'neck');
    rig.step({ ...STILL, face: HEAD_TURN });
    const head = masterVertices(rig, 'head');
    const neck = masterVertices(rig, 'neck');
    let moved = 0;
    restNeck.forEach(([, y], i) => {
      const gap = Math.hypot(head[i][0] - neck[i][0], head[i][1] - neck[i][1]);
      const fromRest = Math.hypot(neck[i][0] - restNeck[i][0], neck[i][1] - restNeck[i][1]);
      moved = Math.max(moved, fromRest);
      if (y < 290) expect(gap).toBeLessThan(1e-3);
      if (y > 325) expect(fromRest).toBeLessThan(1e-3);
    });
    expect(moved).toBeGreaterThan(5);
  });

  it('turns a layer on the head surface point by point, and a bone hanging off the head carries its layer whole', () => {
    const skeleton: BoneSpec[] = [...BODY, { name: 'lock', parent: 'head', at: [130, 160], tip: [130, 440], depth: 0.1 }];
    const lockLayer = layer('lock', 'lock', [100, 150, 160, 450]);
    const spread = (skin: string[]): number => {
      const rig = build(makeManifest([lockLayer], skeleton), makeTemplate({ lock: { skin, depthBias: 0.1 } }));
      const rest = masterVertices(rig, 'lock');
      rig.step({ ...STILL, face: { ...NEUTRAL_FACE, weight: 1, yaw: 1 } });
      const dx = masterVertices(rig, 'lock').map(([x], i) => x - rest[i][0]);
      return Math.max(...dx) - Math.min(...dx);
    };
    expect(spread(['lock'])).toBeLessThan(1e-3);
    expect(spread(['head'])).toBeGreaterThan(3);
  });

  it('meets a bone hanging off it at the joint, whatever the turn', () => {
    // A layer bound to head and to the hanging bone: at the joint both agree.
    const skeleton: BoneSpec[] = [...BODY, { name: 'lock', parent: 'head', at: [150, 200], tip: [150, 400], depth: 0.1 }];
    const both = layer('both', 'both', [130, 120, 170, 400], { grid: [16, 56] });
    const rig = build(makeManifest([both], skeleton), makeTemplate({ both: { skin: ['head', 'lock'], depthBias: 0.1 } }, { bones: { lock: { rotate: { const: 0.3 } } } }));
    const rest = masterVertices(rig, 'both');
    rig.step({ ...STILL, face: HEAD_TURN });
    const joint = rig.bonePoses().find((b) => b.name === 'lock')!;
    const [jx, jy] = rig.groupToMaster([joint.at.x, joint.at.y]);
    const posed = masterVertices(rig, 'both');
    const near = rest.findIndex(([x, y]) => Math.abs(x - 150) < 1e-3 && Math.abs(y - 200) < 1e-3);
    expect(near).toBeGreaterThanOrEqual(0);
    expect(Math.hypot(posed[near][0] - jx, posed[near][1] - jy)).toBeLessThan(1e-3);
  });
});

describe('physics bones', () => {
  const SKELETON: BoneSpec[] = [...BODY, { name: 'tail', parent: 'chest', at: [200, 450], tip: [200, 650], physics: 'soft' }];
  const SOFT = { stiffness: 60, gravity: 20, drag: 0.2, wind: 4, maxAngle: 0.8 };

  function tailAngle(rig: CharacterRig): number {
    const t = rig.bonePoses().find((b) => b.name === 'tail')!;
    // Counter-clockwise from straight down, on screen.
    return Math.atan2(t.tip.x - t.at.x, -(t.tip.y - t.at.y));
  }

  it('rests as drawn and settles between its parent and the canvas by stiffness : gravity', () => {
    const turn = 0.2;
    const rig = build(makeManifest([], SKELETON), makeTemplate({}, { physics: { soft: SOFT }, bones: { chest: { rotate: { const: turn } } } }));
    for (let i = 0; i < 600; i++) rig.step(STILL);
    expect(tailAngle(rig)).toBeCloseTo((turn * SOFT.stiffness) / (SOFT.stiffness + SOFT.gravity), 2);
    const still = build(makeManifest([], SKELETON), makeTemplate({}, { physics: { soft: SOFT } }));
    for (let i = 0; i < 60; i++) still.step(STILL);
    expect(tailAngle(still)).toBeCloseTo(0, 12);
  });

  it('streams with the wind and trails a walk', () => {
    const windy = build(makeManifest([], SKELETON), makeTemplate({}, { physics: { soft: SOFT } }));
    const walking = build(makeManifest([], SKELETON), makeTemplate({}, { physics: { soft: SOFT } }));
    for (let i = 0; i < 300; i++) {
      windy.step({ ...STILL, wind: { force: 1, turbulence: 0, gust: 0 } });
      walking.step({ ...STILL, moveInput: 1 });
    }
    expect(tailAngle(windy)).toBeGreaterThan(0.02);
    // Walking right, the air comes from the right.
    expect(tailAngle(walking)).toBeLessThan(-0.01);
  });

  it('rests turned by its own rotate channel', () => {
    const rig = build(
      makeManifest([], SKELETON),
      makeTemplate({}, { physics: { soft: { ...SOFT, gravity: 0 } }, bones: { tail: { rotate: { const: 0.3 } } } })
    );
    for (let i = 0; i < 300; i++) rig.step(STILL);
    expect(tailAngle(rig)).toBeCloseTo(0.3, 3);
  });

  it('goes back to rest, warning once, when an input is not finite', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rig = build(makeManifest([], SKELETON), makeTemplate({}, { physics: { soft: SOFT } }));
    for (let i = 0; i < 30; i++) rig.step({ ...STILL, wind: { force: 1, turbulence: 0, gust: 0 } });
    expect(tailAngle(rig)).toBeGreaterThan(0.01);
    for (let i = 0; i < 5; i++) {
      rig.step({ ...STILL, wind: { force: Number.NaN, turbulence: 0, gust: 0 } });
      expect(tailAngle(rig)).toBeCloseTo(0, 9);
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('never turns past maxAngle from where its parent holds it', () => {
    const rig = build(makeManifest([], SKELETON), makeTemplate({}, { physics: { soft: { ...SOFT, wind: 400, maxAngle: 0.25 } } }));
    for (let i = 0; i < 120; i++) {
      rig.step({ ...STILL, wind: { force: 3, turbulence: 0, gust: 0 } });
      expect(Math.abs(tailAngle(rig))).toBeLessThanOrEqual(0.25 + 1e-9);
    }
  });
});

describe('the skeleton', () => {
  it.each([
    { name: 'two roots', skeleton: [...BODY, { name: 'other', at: [0, 0] }], error: /both have no parent/ },
    { name: 'a parent listed after its child', skeleton: [BODY[0], BODY[2], BODY[1]], error: /not listed before it/ },
    { name: 'two bones of one name', skeleton: [...BODY, { ...BODY[3] }], error: /two bones are named "head"/ },
    { name: 'an unknown physics preset', skeleton: [...BODY, { name: 'x', parent: 'head', at: [1, 1], tip: [1, 9], physics: 'nope' }], error: /no physics preset "nope"/ },
    { name: 'a physics bone without a tip', skeleton: [...BODY, { name: 'x', parent: 'head', at: [1, 1], physics: 'soft' }], error: /needs a tip/ },
    { name: 'a bone that is its own parent', skeleton: [BODY[0], { name: 'x', parent: 'x', at: [1, 1] }], error: /"x" has parent "x", which is not listed before it/ },
    {
      name: 'a physics preset missing a field',
      skeleton: [...BODY, { name: 'x', parent: 'head', at: [1, 1], tip: [1, 9], physics: 'partial' }],
      error: /preset "partial": "drag" is missing/,
    },
  ] as Array<{ name: string; skeleton: BoneSpec[]; error: RegExp }>)('is rejected with $name', ({ skeleton, error }) => {
    const template = makeTemplate({}, {
      physics: {
        soft: { stiffness: 1, gravity: 0, drag: 0.1, wind: 0, maxAngle: 1 },
        partial: { stiffness: 1, gravity: 0, wind: 0, maxAngle: 1 } as PhysicsPreset,
      },
    });
    expect(() => build(makeManifest([], skeleton), template)).toThrow(error);
  });

  it('rejects a head ellipse without size', () => {
    const manifest = { ...makeManifest([]), headEllipse: { center: [200, 200] as [number, number], radius: [0, 100] as [number, number] } };
    expect(() => build(manifest, makeTemplate({}))).toThrow(/radius \[0, 100\] must be above 0/);
  });
});

describe('the Rig view API', () => {
  it('reports every bone where it is drawn at rest, then where it is posed', () => {
    const rig = build(makeManifest([]), makeTemplate({}, { bones: { chest: { rotate: { const: 0.5 } } } }));
    const poses = rig.bonePoses();
    expect(poses.map((b) => [b.name, b.parent])).toEqual([
      ['root', null],
      ['chest', 'root'],
      ['neck', 'chest'],
      ['head', 'neck'],
    ]);
    for (const [i, spec] of BODY.entries()) {
      expect(rig.groupToMaster([poses[i].at.x, poses[i].at.y])).toEqual(spec.at.map((v) => expect.closeTo(v, 9)));
      expect(rig.masterToGroup(spec.at)).toEqual([expect.closeTo(poses[i].at.x, 9), expect.closeTo(poses[i].at.y, 9)]);
    }
    rig.step(STILL);
    const head = rig.bonePoses().find((b) => b.name === 'head')!;
    const [hx] = rig.groupToMaster([head.at.x, head.at.y]);
    // The chest turned counter-clockwise about its joint at (200, 500): the head swung left.
    expect(hx).toBeCloseTo(200 - 200 * Math.sin(0.5), 6);
  });

  it('holds a pinned signal against the rig and releases it', () => {
    const rig = build(makeManifest([]), makeTemplate({}, { springs: { s: { stiffness: 10, damping: 1, target: { const: 1 } } } }));
    rig.pinSignal('spring.s', 0.25);
    rig.pinSignal('smile', 0.7);
    for (let i = 0; i < 30; i++) rig.step(STILL);
    expect(rig.readSignal('spring.s')).toBe(0.25);
    expect(rig.readSignal('smile')).toBe(0.7);
    rig.pinSignal('spring.s', null);
    rig.pinSignal('smile', null);
    rig.step(STILL);
    expect(rig.readSignal('spring.s')).not.toBe(0.25);
    expect(rig.readSignal('smile')).toBe(0);
  });

  it('feeds a pinned signal to what reads it later in the frame', () => {
    const rig = build(
      makeManifest([]),
      makeTemplate({}, { springs: { lean: { stiffness: 80, damping: 14, target: { 'head.roll': 1 } } }, bones: { chest: { rotate: { 'spring.lean': 1 } } } })
    );
    rig.pinSignal('head.roll', 0.2);
    for (let i = 0; i < 120; i++) rig.step(STILL);
    expect(rig.readSignal('spring.lean')).toBeCloseTo(0.2, 3);
    const head = rig.bonePoses().find((b) => b.name === 'head')!;
    // The chest leans 0.2 and the head rolls 0.2 on it.
    expect(Math.atan2(-(head.tip.x - head.at.x), head.tip.y - head.at.y)).toBeCloseTo(0.4, 3);
  });

  it('lists its signals', () => {
    const names = build(makeManifest([]), makeTemplate({})).signalNames();
    for (const n of ['smile', 'head.yaw', 'head.roll', 'walk.vel', 'eye.openL', 'eye.openR']) {
      expect(names, n).toContain(n);
    }
  });
});

const PUBLIC_DIR = fileURLToPath(new URL('../../public/', import.meta.url));
const SHIPPED_IDS = fs
  .readdirSync(path.join(PUBLIC_DIR, 'characters'))
  .filter((id) => fs.existsSync(path.join(PUBLIC_DIR, 'characters', id, 'character.json')))
  .sort();

function loadShipped(id: string): { dir: string; manifest: CharacterManifest; template: RigTemplate } {
  const dir = path.join(PUBLIC_DIR, 'characters', id);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'character.json'), 'utf8')) as CharacterManifest;
  const templateFile = path.join(PUBLIC_DIR, 'rig_templates', `${manifest.template}.json`);
  const template = JSON.parse(fs.readFileSync(templateFile, 'utf8')) as RigTemplate;
  return { dir, manifest, template };
}

function firstNonFinite(meshes: THREE.Mesh[]): string | null {
  for (const mesh of meshes) {
    if (!mesh.matrixWorld.elements.every(Number.isFinite)) return `${mesh.name}: transform`;
    const arr = mesh.geometry.getAttribute('position').array;
    for (let i = 0; i < arr.length; i++) {
      if (!Number.isFinite(arr[i])) return `${mesh.name}: vertex ${Math.floor(i / 3)}`;
    }
  }
  return null;
}

describe('shipped characters', () => {
  it('include at least one character', () => {
    expect(SHIPPED_IDS.length).toBeGreaterThan(0);
  });

  describe.each(SHIPPED_IDS)('%s', (id) => {
    it('is a version 3 manifest with an image for every layer', () => {
      const { dir, manifest } = loadShipped(id);
      expect(manifest.version).toBe(3);
      const missing = manifest.layers.filter((l) => !fs.existsSync(path.join(dir, l.file))).map((l) => l.file);
      expect(missing).toEqual([]);
    });

    it('clips every eye layer by an existing layer of its eye-white role, with the same box and depth', () => {
      const { manifest, template } = loadShipped(id);
      const roles = resolveRig(template, manifest).roles;
      const roleOf = (l: LayerMeta): RoleRig => ({ ...roles[l.role], ...l.rig });
      const byId = new Map(manifest.layers.map((l) => [l.id, l]));
      const problems: string[] = [];
      for (const l of manifest.layers) {
        const role = roleOf(l);
        if (role.eye && !l.clipMask) problems.push(`${l.id}: eye layer without a clipMask`);
        if (!l.clipMask) continue;
        const mask = byId.get(l.clipMask);
        if (!mask) {
          problems.push(`${l.id}: clipMask "${l.clipMask}" is not a layer`);
          continue;
        }
        if (role.eye?.clipRole && mask.role !== role.eye.clipRole) {
          problems.push(`${l.id}: mask ${mask.id} has role ${mask.role}, expected ${role.eye.clipRole}`);
        }
        if (mask.bbox.join() !== l.bbox.join()) problems.push(`${l.id}: box differs from mask ${mask.id}`);
        if ((role.depthBias ?? 0) !== (roleOf(mask).depthBias ?? 0)) problems.push(`${l.id}: depthBias differs from mask ${mask.id}`);
      }
      expect(problems).toEqual([]);
    });

    it('binds every layer to bones it has, and hangs each head bone at the depth of the layers it carries', () => {
      const { manifest, template } = loadShipped(id);
      const roles = resolveRig(template, manifest).roles;
      const bones = new Map(manifest.skeleton.map((b) => [b.name, b]));
      const problems: string[] = [];
      for (const l of manifest.layers) {
        const role = { ...roles[l.role], ...l.rig };
        const skin = l.skin?.bones ?? role.skin ?? [];
        for (const name of skin) {
          const b = bones.get(name);
          if (!b) problems.push(`${l.id}: no bone ${name}`);
          else if (b.parent === 'head' && (b.depth ?? 0) !== (role.depthBias ?? 0)) problems.push(`${l.id}: ${name} depth ${b.depth}`);
        }
      }
      expect(problems).toEqual([]);
    });

    it('animates every layer to finite poses through walking, wind, pointer, a face and every expression, without warnings', () => {
      const { manifest, template } = loadShipped(id);
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const warn = vi.spyOn(console, 'warn');
      const rig = build(manifest, template);
      const meshes = rig.group.children.filter((c): c is THREE.Mesh => c instanceof THREE.Mesh);
      expect(meshes.map((m) => m.name).sort()).toEqual(manifest.layers.map((l) => l.id).sort());

      const expressions = rig.expressions.map((e) => e.name);
      const frames = 240;
      const dt = 1 / 60;
      const framesPerExpression = Math.ceil(frames / expressions.length);
      const wind = new WindField();
      wind.triggerGust(1.75);
      rig.setTalking(true);
      let problem: string | null = null;
      for (let f = 0; f < frames && problem === null; f++) {
        const time = f * dt;
        if (f % framesPerExpression === 0) rig.setExpression(expressions[f / framesPerExpression]);
        rig.step({
          dt,
          time,
          pointerX: Math.sin(time * 1.7),
          pointerY: Math.cos(time * 1.3),
          moveInput: f < 70 ? 1 : f < 140 ? -1 : 0,
          wind: wind.sample(time, dt),
          explodeAmount: f < 180 ? 0 : (f - 180) / 60,
          showWire: f >= 200,
          wireOpacity: 0.5,
          face: f > 120 ? { ...HEAD_TURN, yaw: Math.sin(time * 3), mouthOpen: (f % 20) / 20 } : null,
        });
        rig.group.updateMatrixWorld(true);
        const bad = firstNonFinite(meshes);
        if (bad) problem = `frame ${f}: ${bad}`;
      }
      expect(problem).toBeNull();
      expect(warn.mock.calls).toEqual([]);
    });
  });
});
