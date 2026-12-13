import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from '@playwright/test';
import type { PNG } from 'pngjs';
import {
  canvasBox,
  colorDistance,
  colorHistogramDistance,
  expect,
  eyesOpenShot,
  offsetOf,
  pixelAt,
  shoot,
  signal,
  test,
  type Box,
  type Rgba,
} from './app';

type Point = [number, number];
interface Bone {
  name: string;
  parent?: string;
  at: Point;
  tip?: Point;
}

/** What the Rig tests read through window.animifyDebug (src/app/rigPanel.ts, src/stage.ts). */
interface RigProbe {
  stage: {
    manifest: { version: number; skeleton: Bone[]; layers: Array<{ id: string; bbox: [number, number, number, number] }> };
    characterRig: { pinSignal(name: string, value: number | null): void };
  };
  rig: {
    editor: { dirty: boolean };
    screenOf(bone: string): { at: Point; tip: Point } | null;
    masterToCanvas(p: Point): Point;
  };
}

const BONE_BLUE: Rgba = [0x2f, 0x80, 0xff, 255];
const PHYSICS_PINK: Rgba = [0xff, 0x4f, 0xa8, 255];
const SELECTED_GOLD: Rgba = [0xff, 0xc5, 0x3d, 255];

// Save writes here, never into public/.
let charactersDir = '';
test.beforeAll(() => {
  charactersDir = mkdtempSync(path.join(os.tmpdir(), 'animify-characters-'));
  process.env.ANIMIFY_CHARACTERS_DIR = charactersDir;
});
test.afterAll(() => {
  delete process.env.ANIMIFY_CHARACTERS_DIR;
  rmSync(charactersDir, { recursive: true, force: true });
});

async function enterRig(page: Page): Promise<void> {
  await page.locator('#tab-rig').click();
  await expect(page.locator('#tab-rig')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#panel-rig')).toBeVisible();
}

/** Where a bone's joint and tip are drawn, in page px. */
async function boneOnPage(page: Page, bone: string): Promise<{ at: Point; tip: Point }> {
  const box = await canvasBox(page);
  const s = await page.evaluate((b) => (window.animifyDebug as unknown as RigProbe).rig.screenOf(b), bone);
  if (!s) throw new Error(`no bone ${bone}`);
  return { at: [box.x + s.at[0], box.y + s.at[1]], tip: [box.x + s.tip[0], box.y + s.tip[1]] };
}

/** Like boneOnPage, once the camera has eased into the Rig view. */
async function settledBone(page: Page, bone: string): Promise<{ at: Point; tip: Point }> {
  let prev = await boneOnPage(page, bone);
  await expect
    .poll(
      async () => {
        const now = await boneOnPage(page, bone);
        const moved = Math.hypot(now.at[0] - prev.at[0], now.at[1] - prev.at[1]);
        prev = now;
        return moved;
      },
      { message: 'the Rig view settles', intervals: [250] }
    )
    .toBeLessThan(0.75);
  return prev;
}

/** A master-pixel box of her drawing on the page. */
async function masterBox(page: Page, [x0, y0, x1, y1]: [number, number, number, number]): Promise<Box> {
  const box = await canvasBox(page);
  const [[ax, ay], [bx, by]] = await page.evaluate(
    (pts) => pts.map((p) => (window.animifyDebug as unknown as RigProbe).rig.masterToCanvas(p)),
    [
      [x0, y0],
      [x1, y1],
    ] as Point[]
  );
  return { x: Math.round(box.x + ax), y: Math.round(box.y + ay), width: Math.round(bx - ax), height: Math.round(by - ay) };
}

const around = ([x, y]: Point, r: number): Box => ({ x: Math.round(x - r), y: Math.round(y - r), width: 2 * r, height: 2 * r });

/** Pixels of `color` (within 30 per channel) in `clip`. */
async function countColor(page: Page, clip: Box, color: Rgba): Promise<number> {
  const png = await shoot(page, clip);
  let n = 0;
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) if (colorDistance(pixelAt(png, x, y), color) < 30) n++;
  return n;
}

const bone = (page: Page, name: string): Promise<Bone> =>
  page.evaluate((n) => (window.animifyDebug as unknown as RigProbe).stage.manifest.skeleton.find((b) => b.name === n)!, name);

/** Drags from one page point to another in small steps, like a hand. */
async function dragFrom(page: Page, [x, y]: Point, dx: number, dy: number): Promise<void> {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 8 });
  await page.mouse.up();
}

test('the Rig tab draws her skeleton over her, and B hides and shows it', async ({ animify: { page, errors } }) => {
  await enterRig(page);
  await expect(page.locator('[data-bone="head"]')).toBeVisible();
  const head = await settledBone(page, 'head');
  const hair = await settledBone(page, 'hair.back.1');
  await expect.poll(() => countColor(page, around(head.at, 6), BONE_BLUE), { message: 'a blue joint on her neck' }).toBeGreaterThan(15);
  await expect.poll(() => countColor(page, around(hair.at, 6), PHYSICS_PINK), { message: 'a pink physics joint on her hair' }).toBeGreaterThan(15);

  await page.keyboard.press('b');
  await expect(page.locator('#btn-bones')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => countColor(page, around(head.at, 6), BONE_BLUE), { message: 'the bones are hidden' }).toBe(0);
  await page.keyboard.press('b');
  await expect(page.locator('#btn-bones')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => countColor(page, around(head.at, 6), BONE_BLUE), { message: 'the bones are back' }).toBeGreaterThan(15);
  expect(errors).toEqual([]);
});

test('dragging the head.yaw slider turns her head, the hair follows through, and leaving Rig lets go', async ({ animify: { page } }) => {
  await enterRig(page);
  // Calm air, so only the head moves the hair.
  await page.evaluate(() => {
    const rig = (window.animifyDebug as unknown as RigProbe).stage.characterRig;
    for (const s of ['wind.force', 'wind.gust', 'wind.turbulence']) rig.pinSignal(s, 0);
  });
  const head = await settledBone(page, 'head');
  // Bones off: the head bone does not turn with the face, and would hold the picture still.
  await page.keyboard.press('b');
  await expect.poll(() => countColor(page, around(head.at, 6), BONE_BLUE), { message: 'the bones are hidden' }).toBe(0);
  const headLength = Math.hypot(head.tip[0] - head.at[0], head.tip[1] - head.at[1]);
  const headBox: Box = {
    x: Math.round(head.at[0] - headLength * 0.6),
    y: Math.round(head.tip[1] - headLength * 0.1),
    width: Math.round(headLength * 1.2),
    height: Math.round(headLength * 1.1),
  };
  const before = await eyesOpenShot(page, headBox);

  /** How far the hair's end wanders, page px, over `ms`. */
  const hairTravel = (ms: number) =>
    page.evaluate(
      ([dur]) => {
        const { promise, resolve } = Promise.withResolvers<number>();
        const probe = window.animifyDebug as unknown as RigProbe;
        const xs: number[] = [];
        const ys: number[] = [];
        const start = performance.now();
        const tick = () => {
          const [x, y] = probe.rig.screenOf('hair.back.2')!.tip;
          xs.push(x);
          ys.push(y);
          if (performance.now() - start < dur) requestAnimationFrame(tick);
          else resolve(Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys));
        };
        requestAnimationFrame(tick);
        return promise;
      },
      [ms] as const
    );
  const idle = await hairTravel(500);

  const slider = page.locator('[data-signal="head.yaw"]');
  await slider.scrollIntoViewIfNeeded();
  const s = (await slider.boundingBox())!;
  await dragFrom(page, [s.x + s.width / 2, s.y + s.height / 2], s.width, 0);
  const afterRelease = await hairTravel(500);
  test.info().annotations.push({ type: 'hair travel idle / after the slider', description: `${idle.toFixed(2)} / ${afterRelease.toFixed(2)} px` });
  expect(afterRelease, 'the hair keeps swinging after the slider stops').toBeGreaterThan(Math.max(3, idle * 3));

  await expect(page.locator('.param:has([data-signal="head.yaw"])')).toHaveAttribute('data-pinned', 'true');
  expect(await signal(page, 'head.yaw')).toBeGreaterThan(0.98);
  // Idle sway moves her face a pixel or two; a full turn moves it over a dozen.
  await expect
    .poll(async () => offsetOf(before, await eyesOpenShot(page, headBox), 30)[0], { message: 'her face turned toward screen right' })
    .toBeGreaterThan(10);

  await page.locator('#tab-studio').click();
  await expect.poll(async () => Math.abs(await signal(page, 'head.yaw')), { message: 'head.yaw goes back to idle' }).toBeLessThan(0.15);
  await enterRig(page);
  await expect(page.locator('.param:has([data-signal="head.yaw"])')).toHaveAttribute('data-pinned', 'false');
});

test('selecting a bone and showing weights tints the layers it moves, and only those', async ({ animify: { page } }) => {
  await enterRig(page);
  const head = await settledBone(page, 'head');
  await page.locator('[data-bone="head"]').click();
  await expect(page.locator('[data-bone="head"]')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => countColor(page, around(head.at, 8), SELECTED_GOLD), { message: 'the head bone is highlighted' }).toBeGreaterThan(15);
  // Bones off, so only the weights change the picture.
  await page.keyboard.press('b');
  await expect.poll(() => countColor(page, around(head.at, 8), SELECTED_GOLD), { message: 'the bones are hidden' }).toBe(0);

  const layers = await page.evaluate(() => (window.animifyDebug as unknown as RigProbe).stage.manifest.layers);
  const bbox = (id: string) => layers.find((l) => l.id === id)!.bbox;
  const face = await masterBox(page, bbox('head_base'));
  const [lx0, ly0, lx1, ly1] = bbox('leg_left');
  // The shin: well below the skirt and the hair.
  const shin = await masterBox(page, [lx0, ly0 + (ly1 - ly0) * 0.55, lx1, ly0 + (ly1 - ly0) * 0.85]);
  const faceBefore = await eyesOpenShot(page, face);
  const shinBefore = await shoot(page, shin);

  await page.locator('#btn-weights').click();
  await expect(page.locator('#weights-help')).toContainText('head');
  // Colour histograms, so her idle sway does not count as a change.
  const tint = async (before: PNG, clip: Box) => colorHistogramDistance(before, await eyesOpenShot(page, clip));
  await expect.poll(() => tint(faceBefore, face), { message: 'the face is tinted' }).toBeGreaterThan(25);
  expect(await tint(shinBefore, shin), 'the shin is not').toBeLessThan(6);

  await page.locator('[data-bone="shin.L"]').click();
  await expect.poll(() => tint(shinBefore, shin), { message: 'the shin is tinted for shin.L' }).toBeGreaterThan(25);
  await expect.poll(() => tint(faceBefore, face), { message: 'and the face is not' }).toBeLessThan(6);
});

test('dragging a joint edits the skeleton, Undo restores it, and Save writes the file', async ({ animify: { page } }) => {
  const savedFile = path.join(charactersDir, 'koharu', 'character.json');
  const repoFile = readFileSync(path.join(process.cwd(), 'public', 'characters', 'koharu', 'character.json'), 'utf8');
  await enterRig(page);
  const status = page.locator('#rig-status');
  await expect(status).toHaveText(/No changes/);

  // Unedited, Save writes the file back as it was, byte for byte.
  await page.locator('#btn-save').click();
  await expect(status).toContainText('Saved');
  expect(readFileSync(savedFile, 'utf8')).toBe(repoFile);

  const original = await bone(page, 'lock.L.1');
  expect((await bone(page, 'lock.L.0')).tip, "the side lock's chain is joined").toEqual(original.at);
  await settledBone(page, 'root');
  const dragJoint = async () => dragFrom(page, (await boneOnPage(page, 'lock.L.1')).at, 30, 24);

  await dragJoint();
  await expect(page.locator('[data-bone="lock.L.1"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(status).toHaveText('Unsaved changes');
  expect(await page.evaluate(() => (window.animifyDebug as unknown as RigProbe).rig.editor.dirty)).toBe(true);
  await expect.poll(async () => Math.hypot(...((await bone(page, 'lock.L.1')).at.map((v, i) => v - original.at[i]) as Point)), {
    message: 'the rebuilt character has the moved joint',
  }).toBeGreaterThan(20);
  const moved = await bone(page, 'lock.L.1');
  expect(moved.at[0]).toBeGreaterThan(original.at[0]);
  expect(moved.at[1]).toBeGreaterThan(original.at[1]);
  expect((await bone(page, 'lock.L.0')).tip, 'the parent bone ends on the moved joint').toEqual(moved.at);

  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await bone(page, 'lock.L.1')).at, { message: 'Undo puts the joint back' }).toEqual(original.at);
  expect((await bone(page, 'lock.L.0')).tip).toEqual(original.at);
  await expect(status).toHaveText(/No changes/);

  await dragJoint();
  await expect(status).toHaveText('Unsaved changes');
  await expect.poll(async () => (await bone(page, 'lock.L.1')).at).not.toEqual(original.at);
  const edited = await bone(page, 'lock.L.1');
  await page.locator('#btn-save').click();
  await expect(status).toContainText('Saved');
  const file = JSON.parse(readFileSync(savedFile, 'utf8')) as RigProbe['stage']['manifest'];
  expect(file.version).toBe(3);
  expect(file.skeleton.length).toBeGreaterThan(0);
  expect(file.skeleton.find((b) => b.name === 'lock.L.1')!.at).toEqual(edited.at);
  expect(file.skeleton.find((b) => b.name === 'lock.L.0')!.tip).toEqual(edited.at);
  // Still one bone per line, like the file it replaces.
  expect(readFileSync(savedFile, 'utf8')).toContain(`  { "name": "lock.L.1", "parent": "lock.L.0", "at": [${edited.at.join(', ')}]`);
});
