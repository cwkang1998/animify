import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WindField } from '../physics';
import { CharacterRig, resolveRig, type RigFrameInput } from './characterRig';
import type { CharacterManifest, LayerMeta, RigTemplate, RoleRig } from './schema';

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

function makeTemplate(roles: Record<string, RoleRig>): RigTemplate {
  return {
    params: { smile: 0 },
    expressions: { neutral: { label: 'Neutral', params: {} } },
    oscillators: {},
    springs: {},
    head: { yaw: {}, pitch: {}, roll: {}, rollLimit: 0.3, shift: { x: {}, y: {} } },
    eyes: {
      openParam: 'eyeOpen',
      happyParam: 'happyEyes',
      gaze: { x: {}, y: {}, limit: [0.1, 0.1] },
      blink: { interval: [2, 4], first: 2, duration: 0.2, doubleChance: 0 },
    },
    root: { y: {} },
    roles,
  };
}

function makeManifest(layers: LayerMeta[], rig?: CharacterManifest['rig']): CharacterManifest {
  return {
    version: 2,
    name: 'Test',
    template: 'test',
    masterWidth: 400,
    masterHeight: 800,
    worldHeight: 2,
    headPivot: [200, 200],
    headEllipse: { center: [200, 200], radius: [100, 100] },
    layers,
    rig,
  };
}

function worldVertices(rig: CharacterRig, mesh: THREE.Mesh): THREE.Vector3[] {
  rig.group.updateMatrixWorld(true);
  const pos = mesh.geometry.getAttribute('position');
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < pos.count; i++) {
    out.push(new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld));
  }
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveRig', () => {
  const template: RigTemplate = {
    ...makeTemplate({
      hair: { attach: 'head', pivot: [0.5, 0.1], grid: [20, 20], rotation: { 'wind.force': 0.2 } },
      arm: { pivot: [0.2, 0.1], rotation: { 'walk.stride': 0.3 } },
    }),
    params: { smile: 0, blush: 0.5 },
    expressions: {
      neutral: { label: 'Neutral', params: {} },
      happy: { label: 'Happy', params: { smile: 1 } },
    },
    springs: {
      sway: { stiffness: 40, damping: 5, target: { 'wind.force': 1 } },
      bob: { stiffness: 20, damping: 3 },
    },
    oscillators: { breath: { speed: 2 }, idle: { speed: 1, amp: 0.1 } },
  };

  it("returns the template's rig for a character without overrides", () => {
    expect(resolveRig(template, makeManifest([]))).toEqual(template);
  });

  it('replaces an overridden role whole and keeps everything else', () => {
    const resolved = resolveRig(template, makeManifest([], { roles: { hair: { rotation: { const: 0.1 } } } }));
    expect(resolved.roles.hair).toEqual({ rotation: { const: 0.1 } });
    expect(resolved.roles.arm).toEqual(template.roles.arm);
    expect(resolved.params).toEqual(template.params);
    expect(resolved.expressions).toEqual(template.expressions);
    expect(resolved.springs).toEqual(template.springs);
    expect(resolved.oscillators).toEqual(template.oscillators);
    expect(resolved.head).toEqual(template.head);
    expect(resolved.eyes).toEqual(template.eyes);
    expect(resolved.root).toEqual(template.root);
  });

  it('adds and overrides params and expressions by key', () => {
    const happier = { label: 'Very happy', params: { blush: 1 } };
    const wink = { label: 'Wink', params: { wink: 1 } };
    const resolved = resolveRig(
      template,
      makeManifest([], { params: { blush: 0.9, wink: 0 }, expressions: { happy: happier, wink } })
    );
    expect(resolved.params).toEqual({ smile: 0, blush: 0.9, wink: 0 });
    expect(resolved.expressions).toEqual({ neutral: template.expressions.neutral, happy: happier, wink });
  });

  it('replaces an overridden spring or oscillator whole and keeps the rest', () => {
    const resolved = resolveRig(
      template,
      makeManifest([], { springs: { sway: { stiffness: 9, damping: 1 } }, oscillators: { breath: { speed: 3 } } })
    );
    expect(resolved.springs).toEqual({ sway: { stiffness: 9, damping: 1 }, bob: template.springs.bob });
    expect(resolved.oscillators).toEqual({ breath: { speed: 3 }, idle: template.oscillators.idle });
  });

  it('leaves the template unchanged', () => {
    const before = structuredClone(template);
    resolveRig(
      template,
      makeManifest([], {
        params: { blush: 1 },
        expressions: { happy: { label: 'x', params: {} } },
        springs: { sway: { stiffness: 1, damping: 1 } },
        oscillators: { breath: { speed: 9 } },
        roles: { hair: {} },
      })
    );
    expect(template).toEqual(before);
  });
});

describe('layer pivot and grid', () => {
  const ANGLE = 0.6;
  const BBOX: [number, number, number, number] = [100, 240, 300, 640];
  const ROLE_WITH_DEFAULTS: RoleRig = { pivot: [0.25, 0.75], grid: [20, 24], rotation: { const: ANGLE } };

  const cases: Array<{
    name: string;
    roles: Record<string, RoleRig>;
    layer: Omit<LayerMeta, 'id' | 'file' | 'bbox' | 'z'>;
    characterRig?: CharacterManifest['rig'];
    pivot: [number, number];
    grid: [number, number];
  }> = [
    {
      name: "without its own takes its role's",
      roles: { arm: ROLE_WITH_DEFAULTS },
      layer: { role: 'arm' },
      pivot: [0.25, 0.75],
      grid: [20, 24],
    },
    {
      name: "with its own keeps them over its role's",
      roles: { arm: ROLE_WITH_DEFAULTS },
      layer: { role: 'arm', pivot: [0.75, 0.125], grid: [32, 18] },
      pivot: [0.75, 0.125],
      grid: [32, 18],
    },
    {
      name: "with only its own pivot takes its role's grid",
      roles: { arm: ROLE_WITH_DEFAULTS },
      layer: { role: 'arm', pivot: [0.9, 0.1] },
      pivot: [0.9, 0.1],
      grid: [20, 24],
    },
    {
      name: "with only its own grid takes its role's pivot",
      roles: { arm: ROLE_WITH_DEFAULTS },
      layer: { role: 'arm', grid: [18, 30] },
      pivot: [0.25, 0.75],
      grid: [18, 30],
    },
    {
      name: 'whose role has neither gets the centre and 16 x 16',
      roles: { arm: { rotation: { const: ANGLE } } },
      layer: { role: 'arm' },
      pivot: [0.5, 0.5],
      grid: [16, 16],
    },
    {
      name: 'whose role the template lacks gets the centre and 16 x 16',
      roles: { arm: ROLE_WITH_DEFAULTS },
      layer: { role: 'tail', rig: { rotation: { const: ANGLE } } },
      pivot: [0.5, 0.5],
      grid: [16, 16],
    },
    {
      name: "whose role the character replaces loses the template role's",
      roles: { arm: ROLE_WITH_DEFAULTS },
      characterRig: { roles: { arm: { rotation: { const: ANGLE } } } },
      layer: { role: 'arm' },
      pivot: [0.5, 0.5],
      grid: [16, 16],
    },
  ];

  it.each(cases)('a layer $name', ({ roles, layer, characterRig, pivot, grid }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manifest = makeManifest([{ id: 'part', file: 'layers/part.png', bbox: BBOX, z: 0, ...layer }], characterRig);
    const textures = new Map([['part', new THREE.Texture()]]);
    const rig = new CharacterRig(manifest, makeTemplate(roles), textures);

    const meshes = rig.group.children.filter((c): c is THREE.Mesh => c instanceof THREE.Mesh && c.name === 'part');
    expect(meshes).toHaveLength(1);
    const mesh = meshes[0];
    expect(mesh.geometry).toBeInstanceOf(THREE.PlaneGeometry);
    const { widthSegments, heightSegments } = (mesh.geometry as THREE.PlaneGeometry).parameters;
    expect([widthSegments, heightSegments]).toEqual(grid);

    // Master pixels to world, anchored on the head pivot the rig reports (group space; walkX / rootY make it world).
    const pxToWorld = manifest.worldHeight! / manifest.masterHeight;
    const worldX = (px: number): number => rig.headPivot.x + rig.walkX + (px - manifest.headPivot[0]) * pxToWorld;
    const worldY = (py: number): number => rig.headPivot.y + rig.rootY - (py - manifest.headPivot[1]) * pxToWorld;
    const [x0, y0, x1, y1] = BBOX;

    const rest = worldVertices(rig, mesh);
    expect(Math.min(...rest.map((v) => v.x))).toBeCloseTo(worldX(x0), 5);
    expect(Math.max(...rest.map((v) => v.x))).toBeCloseTo(worldX(x1), 5);
    expect(Math.max(...rest.map((v) => v.y))).toBeCloseTo(worldY(y0), 5);
    expect(Math.min(...rest.map((v) => v.y))).toBeCloseTo(worldY(y1), 5);

    rig.step(STILL);
    const posed = worldVertices(rig, mesh);
    const pivotX = worldX(x0 + pivot[0] * (x1 - x0));
    const pivotY = worldY(y0 + pivot[1] * (y1 - y0));

    // The turn's direction is not part of the contract; measure it on the vertex farthest from the pivot.
    let far = 0;
    for (let i = 1; i < rest.length; i++) {
      if (Math.hypot(rest[i].x - pivotX, rest[i].y - pivotY) > Math.hypot(rest[far].x - pivotX, rest[far].y - pivotY)) {
        far = i;
      }
    }
    const ax = rest[far].x - pivotX;
    const ay = rest[far].y - pivotY;
    const bx = posed[far].x - pivotX;
    const by = posed[far].y - pivotY;
    const turned = Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
    expect(Math.abs(turned)).toBeCloseTo(ANGLE, 4);

    const cos = Math.cos(turned);
    const sin = Math.sin(turned);
    let maxError = 0;
    rest.forEach((r, i) => {
      const ex = pivotX + (r.x - pivotX) * cos - (r.y - pivotY) * sin;
      const ey = pivotY + (r.x - pivotX) * sin + (r.y - pivotY) * cos;
      maxError = Math.max(maxError, Math.abs(posed[i].x - ex), Math.abs(posed[i].y - ey));
    });
    expect(maxError).toBeLessThan(1e-5);
  });
});

describe('a body layer that follows the head', () => {
  // A head and a neck on the very same box, so each neck vertex has a head twin.
  const BBOX: [number, number, number, number] = [120, 150, 280, 330];
  const GRID = 20;
  const HEAD: RoleRig = { attach: 'head', pivot: [0.5, 0.7], grid: [GRID, GRID] };
  const FACE = {
    weight: 1, yaw: 1, pitch: -1, roll: 0.3, eyeOpen: 1, mouthOpen: 0, smile: 0, browRaise: 0, gazeX: 0, gazeY: 0,
  };

  function posedPair(neck: RoleRig): { head: THREE.Vector3[]; neck: THREE.Vector3[]; restNeck: THREE.Vector3[] } {
    const manifest = makeManifest([
      { id: 'neck', file: 'layers/neck.png', bbox: BBOX, z: 0, role: 'neck' },
      { id: 'head', file: 'layers/head.png', bbox: BBOX, z: 0.1, role: 'head' },
    ]);
    const textures = new Map([
      ['neck', new THREE.Texture()],
      ['head', new THREE.Texture()],
    ]);
    const rig = new CharacterRig(manifest, makeTemplate({ head: HEAD, neck }), textures);
    const mesh = (name: string) => rig.group.children.find((c) => c.name === name) as THREE.Mesh;
    const restNeck = worldVertices(rig, mesh('neck'));
    rig.step({ ...STILL, face: FACE });
    return { head: worldVertices(rig, mesh('head')), neck: worldVertices(rig, mesh('neck')), restNeck };
  }

  it('rides with the head wherever its mask is 1', () => {
    const { head, neck } = posedPair({ grid: [GRID, GRID], followHead: 'one' });
    const { restNeck } = posedPair({ grid: [GRID, GRID] });
    const moved = Math.max(...head.map((h, i) => Math.hypot(h.x - restNeck[i].x, h.y - restNeck[i].y)));
    expect(moved).toBeGreaterThan(0.01);
    const gap = Math.max(...head.map((h, i) => Math.hypot(h.x - neck[i].x, h.y - neck[i].y)));
    expect(gap).toBeLessThan(1e-5);
  });

  it('stays at rest where its mask is 0 and blends in between', () => {
    // 1 at the top row, 0 at the bottom row.
    const { head, neck, restNeck } = posedPair({ grid: [GRID, GRID], followHead: { fn: 'ramp', axis: 'v', from: 1, to: 0 } });
    const cols = GRID + 1;
    for (let c = 0; c < cols; c++) {
      const top = c;
      const bottom = GRID * cols + c;
      expect(Math.hypot(neck[top].x - head[top].x, neck[top].y - head[top].y)).toBeLessThan(1e-5);
      expect(Math.hypot(neck[bottom].x - restNeck[bottom].x, neck[bottom].y - restNeck[bottom].y)).toBeLessThan(1e-5);
      const mid = (GRID / 2) * cols + c;
      const halfway = new THREE.Vector3().lerpVectors(restNeck[mid], head[mid], 0.5);
      expect(Math.hypot(neck[mid].x - halfway.x, neck[mid].y - halfway.y)).toBeLessThan(1e-5);
    }
  });
});

describe('the upper body following the head', () => {
  const LEAN = 0.12;
  // A torso from y 300 to 500, a scarf over most of it, legs below it, and a head above.
  const LAYERS: LayerMeta[] = [
    { id: 'legs', file: 'layers/legs.png', bbox: [150, 500, 250, 700], z: 0, role: 'legs' },
    { id: 'torso', file: 'layers/torso.png', bbox: [120, 300, 280, 500], z: 0.1, role: 'torso' },
    { id: 'scarf', file: 'layers/scarf.png', bbox: [120, 300, 280, 460], z: 0.2, role: 'scarf' },
    { id: 'head', file: 'layers/head.png', bbox: [120, 100, 280, 300], z: 0.3, role: 'head' },
  ];
  const ROLES: Record<string, RoleRig> = {
    legs: { grid: [20, 20] },
    torso: { grid: [20, 20] },
    scarf: { grid: [20, 16] },
    head: { attach: 'head', grid: [20, 20] },
  };

  function lean(): { rest: Record<string, THREE.Vector3[]>; posed: Record<string, THREE.Vector3[]>; rig: CharacterRig } {
    const template = { ...makeTemplate(ROLES), body: { roll: { const: LEAN }, yaw: {}, turn: 0 } };
    const textures = new Map(LAYERS.map((l) => [l.id, new THREE.Texture()]));
    const rig = new CharacterRig(makeManifest(LAYERS), template, textures);
    const mesh = (name: string) => rig.group.children.find((c) => c.name === name) as THREE.Mesh;
    const rest: Record<string, THREE.Vector3[]> = {};
    for (const l of LAYERS) rest[l.id] = worldVertices(rig, mesh(l.id));
    rig.step(STILL);
    const posed: Record<string, THREE.Vector3[]> = {};
    for (const l of LAYERS) posed[l.id] = worldVertices(rig, mesh(l.id));
    return { rest, posed, rig };
  }

  it('bends layers that meet so they keep meeting', () => {
    const { rest, posed } = lean();
    // The scarf covers most of the torso on the same grid spacing: each scarf
    // vertex has a torso vertex at the same rest point, and they must stay together.
    let worst = 0;
    let matched = 0;
    rest.scarf.forEach((r, i) => {
      const j = rest.torso.findIndex((t) => Math.hypot(t.x - r.x, t.y - r.y) < 1e-5);
      if (j < 0) return;
      matched++;
      worst = Math.max(worst, Math.hypot(posed.scarf[i].x - posed.torso[j].x, posed.scarf[i].y - posed.torso[j].y));
    });
    expect(matched).toBeGreaterThan(100);
    expect(worst).toBeLessThan(1e-6);
  });

  it('leans about the hips: the legs stay put and the head leans whole', () => {
    const { rest, posed } = lean();
    const moved = (id: string) => Math.max(...posed[id].map((p, i) => Math.hypot(p.x - rest[id][i].x, p.y - rest[id][i].y)));
    expect(moved('legs')).toBeLessThan(1e-6);
    expect(moved('torso')).toBeGreaterThan(0.01);
    // Every head vertex turned by the full lean about the hips (the torso's bottom middle).
    const pxToWorld = 2 / 800;
    const hipX = (200 - 200) * pxToWorld;
    const hipY = (400 - 500) * pxToWorld;
    for (let i = 0; i < rest.head.length; i += 37) {
      const r = rest.head[i];
      const p = posed.head[i];
      const a = Math.atan2(p.y - hipY, p.x - hipX) - Math.atan2(r.y - hipY, r.x - hipX);
      expect(a).toBeCloseTo(LEAN, 4);
    }
  });
});

describe('a head layer that turns rigidly', () => {
  it('moves every point by the same amount, where a surface layer bends', () => {
    const layers: LayerMeta[] = [
      { id: 'lock', file: 'layers/lock.png', bbox: [100, 150, 160, 450], z: 0, role: 'lock' },
      { id: 'head', file: 'layers/head.png', bbox: [100, 100, 300, 300], z: 0.1, role: 'head_base' },
    ];
    const spread = (turnRigid: boolean) => {
      const roles: Record<string, RoleRig> = {
        lock: { attach: 'head', grid: [16, 24], pivot: [0.5, 0.05], turnRigid },
        head_base: { attach: 'head', grid: [20, 20] },
      };
      const textures = new Map(layers.map((l) => [l.id, new THREE.Texture()]));
      const rig = new CharacterRig(makeManifest(layers), makeTemplate(roles), textures);
      const mesh = rig.group.children.find((c) => c.name === 'lock') as THREE.Mesh;
      const rest = worldVertices(rig, mesh);
      rig.step({ ...STILL, face: { weight: 1, yaw: 1, pitch: 0, roll: 0, eyeOpen: 1, mouthOpen: 0, smile: 0, browRaise: 0, gazeX: 0, gazeY: 0 } });
      const dx = worldVertices(rig, mesh).map((p, i) => p.x - rest[i].x);
      return { min: Math.min(...dx), max: Math.max(...dx) };
    };
    const rigid = spread(true);
    expect(rigid.max - rigid.min).toBeLessThan(1e-6);
    expect(Math.abs(rigid.max)).toBeGreaterThan(1e-3);
    const bent = spread(false);
    expect(bent.max - bent.min).toBeGreaterThan(0.01);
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
    it('is a version 2 manifest with an image for every layer', () => {
      const { dir, manifest } = loadShipped(id);
      expect(manifest.version).toBe(2);
      const missing = manifest.layers.filter((l) => !fs.existsSync(path.join(dir, l.file))).map((l) => l.file);
      expect(missing).toEqual([]);
    });

    it('clips every eye layer by an existing layer of its eye-white role, with the same box and depth', () => {
      const { manifest, template } = loadShipped(id);
      const roles = resolveRig(template, manifest).roles;
      const roleOf = (layer: LayerMeta): RoleRig => ({ ...roles[layer.role], ...layer.rig });
      const byId = new Map(manifest.layers.map((l) => [l.id, l]));
      const problems: string[] = [];
      for (const layer of manifest.layers) {
        const role = roleOf(layer);
        if (role.eye && !layer.clipMask) problems.push(`${layer.id}: eye layer without a clipMask`);
        if (!layer.clipMask) continue;
        const mask = byId.get(layer.clipMask);
        if (!mask) {
          problems.push(`${layer.id}: clipMask "${layer.clipMask}" is not a layer`);
          continue;
        }
        if (role.eye?.clipRole && mask.role !== role.eye.clipRole) {
          problems.push(`${layer.id}: mask ${mask.id} has role ${mask.role}, expected ${role.eye.clipRole}`);
        }
        if (mask.bbox.join() !== layer.bbox.join()) problems.push(`${layer.id}: box differs from mask ${mask.id}`);
        if ((role.depthBias ?? 0) !== (roleOf(mask).depthBias ?? 0)) {
          problems.push(`${layer.id}: depthBias differs from mask ${mask.id}`);
        }
      }
      expect(problems).toEqual([]);
    });

    it('animates every layer to finite poses through walking, wind, pointer and every expression', () => {
      const { manifest, template } = loadShipped(id);
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const warn = vi.spyOn(console, 'warn');
      const textures = new Map(manifest.layers.map((l) => [l.id, new THREE.Texture()]));
      const rig = new CharacterRig(manifest, template, textures);

      const meshes = rig.group.children.filter((c): c is THREE.Mesh => c instanceof THREE.Mesh);
      expect(meshes.map((m) => m.name).sort()).toEqual(manifest.layers.map((l) => l.id).sort());

      const expressions = rig.expressions.map((e) => e.name);
      const frames = 240;
      const dt = 1 / 60;
      const framesPerExpression = Math.ceil(frames / expressions.length);
      const wind = new WindField();
      wind.triggerGust(1.75);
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
        });
        rig.group.updateMatrixWorld(true);
        const bad = firstNonFinite(meshes);
        if (bad) problem = `frame ${f}: ${bad}`;
      }
      expect(problem).toBeNull();
      // Roles the template lacks are allowed (those layers are drawn static) and
      // warned about once; any other warning is a fault in the character.
      const roles = resolveRig(template, manifest).roles;
      const missing = [...new Set(manifest.layers.map((l) => l.role).filter((r) => !(r in roles)))].sort();
      const warnings = warn.mock.calls.map((args) => args.join(' '));
      if (missing.length === 0) {
        expect(warnings).toEqual([]);
      } else {
        expect(warnings).toHaveLength(1);
        const listed = /no role for: ([^.]+)\./.exec(warnings[0])?.[1].split(', ');
        expect(listed?.sort()).toEqual(missing);
      }
    });
  });
});
