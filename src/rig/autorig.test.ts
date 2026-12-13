import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { autorig, type LayerImage } from './autorig';
import { CharacterRig, resolveRig } from './characterRig';
import type { CharacterManifest, LayerMeta, RigTemplate } from './schema';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIR = path.join(ROOT, 'public/characters/koharu');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(DIR, 'character.json'), 'utf8')) as CharacterManifest;
const TEMPLATE = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/rig_templates/anime_humanoid.json'), 'utf8')) as RigTemplate;

function imageOf(layer: LayerMeta): LayerImage {
  const png = PNG.sync.read(fs.readFileSync(path.join(DIR, layer.file)));
  return { width: png.width, height: png.height, data: png.data };
}

describe('autorig', () => {
  it.each([
    { from: 'the layer images', images: imageOf },
    { from: 'the layer boxes alone', images: undefined },
  ])('rigs Koharu from $from: every bone her roles bind to, inside her drawing, loadable', ({ images }) => {
    const skeleton = autorig({ ...MANIFEST, skeleton: [] }, TEMPLATE, images);
    const names = new Set(skeleton.map((b) => b.name));
    const roles = resolveRig(TEMPLATE, MANIFEST).roles;
    const wanted = new Set(MANIFEST.layers.flatMap((l) => roles[l.role]?.skin ?? []));
    expect([...wanted].filter((n) => !names.has(n))).toEqual([]);
    for (const b of skeleton) {
      for (const [x, y] of [b.at, b.tip ?? b.at]) {
        expect(x, b.name).toBeGreaterThanOrEqual(0);
        expect(x, b.name).toBeLessThanOrEqual(MANIFEST.masterWidth);
        expect(y, b.name).toBeGreaterThanOrEqual(0);
        expect(y, b.name).toBeLessThanOrEqual(MANIFEST.masterHeight);
      }
    }
    const warn = vi.spyOn(console, 'warn');
    const textures = new Map(MANIFEST.layers.map((l) => [l.id, new THREE.Texture()]));
    expect(() => new CharacterRig({ ...MANIFEST, skeleton }, TEMPLATE, textures)).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('puts the head joint under the chin and the shoulders and hips on the limbs', () => {
    const skeleton = autorig({ ...MANIFEST, skeleton: [] }, TEMPLATE, imageOf);
    const at = (name: string) => skeleton.find((b) => b.name === name)!.at;
    const box = (id: string) => MANIFEST.layers.find((l) => l.id === id)!.bbox;
    const [, , , headBottom] = box('head_base');
    expect(at('head')[1]).toBeGreaterThan(headBottom - 10);
    expect(at('head')[1]).toBeLessThan(at('neck')[1]);
    for (const [bone, id] of [['upperArm.L', 'arm_left'], ['upperArm.R', 'arm_right'], ['thigh.L', 'leg_left'], ['thigh.R', 'leg_right']]) {
      const [x0, y0, x1, y1] = box(id);
      const [x, y] = at(bone);
      expect(x, bone).toBeGreaterThan(x0);
      expect(x, bone).toBeLessThan(x1);
      expect(y, bone).toBeLessThan(y0 + 0.2 * (y1 - y0));
    }
  });
});
