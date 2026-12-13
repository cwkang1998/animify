/**
 * Fills a character's `skeleton` from its layers (see src/rig/autorig.ts) and
 * makes the manifest version 3. Prints the skeleton; --write saves the manifest;
 * --preview draws the bones over the layers at rest into a PNG to check them
 * against the art. --write refuses to replace an existing skeleton, which may
 * have been fixed by hand, unless --force is given too.
 *
 *     node scripts/autorig.ts public/characters/koharu/character.json [--write [--force]] [--preview out.png]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { autorig, type LayerImage } from '../src/rig/autorig.ts';
import type { BoneSpec, CharacterManifest, LayerMeta, RigTemplate } from '../src/rig/schema.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function readImage(file: string): LayerImage {
  const png = PNG.sync.read(fs.readFileSync(file));
  return { width: png.width, height: png.height, data: png.data };
}

/** The layers at rest, composited in z order over a grey canvas, with the bones drawn on top. */
function preview(manifest: CharacterManifest, dir: string, bones: BoneSpec[], out: string): void {
  const w = Math.round(manifest.masterWidth);
  const h = Math.round(manifest.masterHeight);
  const canvas = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) canvas.data.set([200, 204, 212, 255], i * 4);
  const layers = [...manifest.layers].sort((a, b) => a.z - b.z);
  for (const layer of layers) {
    const img = readImage(path.join(dir, layer.file));
    const [x0, y0, x1, y1] = layer.bbox;
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y1)); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x1)); x++) {
        const px = Math.min(img.width - 1, Math.floor(((x + 0.5 - x0) / (x1 - x0)) * img.width));
        const py = Math.min(img.height - 1, Math.floor(((y + 0.5 - y0) / (y1 - y0)) * img.height));
        const s = (py * img.width + px) * 4;
        const a = img.data[s + 3] / 255;
        if (a === 0) continue;
        const d = (y * w + x) * 4;
        for (let c = 0; c < 3; c++) canvas.data[d + c] = Math.round(img.data[s + c] * a + canvas.data[d + c] * (1 - a));
      }
    }
  }
  const dot = (cx: number, cy: number, r: number, rgb: number[]): void => {
    for (let y = Math.floor(cy - r); y <= cy + r; y++) {
      for (let x = Math.floor(cx - r); x <= cx + r; x++) {
        if (x < 0 || y < 0 || x >= w || y >= h || (x - cx) ** 2 + (y - cy) ** 2 > r * r) continue;
        canvas.data.set([...rgb, 255], (y * w + x) * 4);
      }
    }
  };
  for (const bone of bones) {
    const rgb = bone.physics ? [255, 60, 160] : [20, 120, 255];
    if (bone.tip) {
      const [ax, ay] = bone.at;
      const [bx, by] = bone.tip;
      const steps = Math.ceil(Math.hypot(bx - ax, by - ay));
      for (let k = 0; k <= steps; k++) dot(ax + ((bx - ax) * k) / steps, ay + ((by - ay) * k) / steps, 1.2, rgb);
    }
  }
  for (const bone of bones) {
    dot(bone.at[0], bone.at[1], 3.5, [255, 255, 255]);
    dot(bone.at[0], bone.at[1], 2.5, bone.physics ? [255, 60, 160] : [20, 120, 255]);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, PNG.sync.write(canvas));
  console.log(`Wrote ${out}`);
}

function main(): void {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const previewAt = args.indexOf('--preview');
  if (!file) {
    console.error('usage: node scripts/autorig.ts <character.json> [--write [--force]] [--preview out.png]');
    process.exit(2);
  }
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as CharacterManifest & Record<string, unknown>;
  const dir = path.dirname(file);
  const template = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'public/rig_templates', `${manifest.template}.json`), 'utf8')
  ) as RigTemplate;
  const imageOf = (layer: LayerMeta): LayerImage | null => {
    const f = path.join(dir, layer.file);
    return fs.existsSync(f) ? readImage(f) : null;
  };
  const skeleton = autorig(manifest, template, imageOf);
  for (const b of skeleton) {
    const tip = b.tip ? ` -> [${b.tip.join(', ')}]` : '';
    console.log(`${b.name.padEnd(12)} ${(b.parent ?? '').padEnd(12)} [${b.at.join(', ')}]${tip}${b.physics ? `  ${b.physics}` : ''}`);
  }
  if (previewAt >= 0) preview(manifest, dir, skeleton, args[previewAt + 1]);
  if (args.includes('--write')) {
    if ((manifest.skeleton?.length ?? 0) > 0 && !args.includes('--force')) {
      console.error(`${file} already has a skeleton; pass --force to replace it.`);
      process.exit(1);
    }
    const { skeleton: _, layers, rig, ...rest } = manifest;
    const out = { ...rest, version: 3, skeleton: [], layers, ...(rig ? { rig } : {}) };
    // One bone per line, and points and boxes on one line each, so the file reads as a list of parts.
    const oneLine = (v: unknown): string => JSON.stringify(v, null, 1).replace(/\n\s*/g, ' ').replace(/\[ /g, '[').replace(/ \]/g, ']');
    const bones = skeleton.map((b) => `  ${oneLine(b)}`).join(',\n');
    const text = JSON.stringify(out, null, 1)
      .replace('"skeleton": []', `"skeleton": [\n${bones}\n ]`)
      .replace(/\[\s+(-?[\d.e+-]+(?:,\s+-?[\d.e+-]+)*)\s+\]/g, (_, nums: string) => `[${nums.split(/,\s+/).join(', ')}]`);
    fs.writeFileSync(file, `${text}\n`);
    console.log(`Wrote ${file}`);
  }
}

main();
