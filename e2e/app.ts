// Launches the real desktop app (built dist/ served by electron/main.mjs) for one
// test, with a free port, a throwaway profile and window.animifyDebug, and reads
// what the user sees back out of screenshots.
import { _electron, test as base, expect, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

export { expect };

/** The FaceDrive the stage accepts (src/rig/faceDrive.ts), kept local so tests do not reach into the rig. */
export interface Face {
  weight: number;
  yaw: number;
  pitch: number;
  roll: number;
  eyeOpen: number;
  eyeOpenL: number;
  eyeOpenR: number;
  mouthOpen: number;
  mouthWide: number;
  mouthForm: number;
  mouthShiftX: number;
  smile: number;
  browRaise: number;
  gazeX: number;
  gazeY: number;
}

export const NEUTRAL_FACE: Face = {
  weight: 0,
  yaw: 0,
  pitch: 0,
  roll: 0,
  eyeOpen: 1,
  eyeOpenL: 1,
  eyeOpenR: 1,
  mouthOpen: 0,
  mouthWide: 0,
  mouthForm: 0,
  mouthShiftX: 0,
  smile: 0,
  browRaise: 0,
  gazeX: 0,
  gazeY: 0,
};

export const face = (overrides: Partial<Face>): Face => ({ ...NEUTRAL_FACE, weight: 1, ...overrides });

declare global {
  interface Window {
    animifyDebug?: {
      stage: { readSignal(name: string): number; setFaceDrive(face: Face | null): void };
      app?: { readonly mode: string | null };
    };
  }
}

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address() as net.AddressInfo;
    srv.close(() => resolve(port));
  });
  return promise;
}

export interface Animify {
  app: ElectronApplication;
  page: Page;
  /** The port the app's server and relay actually took. */
  port: number;
  /** Console errors and uncaught exceptions from every window of this app. */
  errors: string[];
}

/** Collects console errors and page errors from a window into `errors`. */
export function watchErrors(page: Page, errors: string[]): void {
  page.on('console', (m) => m.type() === 'error' && errors.push(`${page.url()}: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`));
}

/** Resolves once the stage has loaded and the loading overlay has faded off it. */
export async function waitForStage(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const overlay = document.getElementById('loading-overlay');
      return !!window.animifyDebug?.stage && (!overlay || getComputedStyle(overlay).visibility === 'hidden' || getComputedStyle(overlay).display === 'none');
    },
    undefined,
    { timeout: 30_000 }
  );
}

async function launch(userData: string, port: number): Promise<Animify> {
  const app = await _electron.launch({
    args: ['.'],
    cwd: ROOT,
    env: {
      ...process.env,
      ANIMIFY_DEBUG: '1',
      ANIMIFY_HIDDEN: '1',
      ANIMIFY_PORT: String(port),
      ANIMIFY_USER_DATA: userData,
    },
  });
  const errors: string[] = [];
  app.on('window', (p) => watchErrors(p, errors));
  const page = await app.firstWindow();
  watchErrors(page, errors);
  await waitForStage(page);
  return { app, page, port: Number(new URL(page.url()).port), errors };
}

/**
 * `launchApp` starts the app with this test's profile on a fresh port (call it
 * again to relaunch on the same settings, which must not depend on the port);
 * `animify` is one launched app. Every window is screenshotted into the report
 * when the test fails, and every app is closed afterwards.
 */
export const test = base.extend<{ userData: string; launchApp: () => Promise<Animify>; animify: Animify }>({
  userData: async ({}, use) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'animify-e2e-'));
    await use(dir);
    rmSync(dir, { recursive: true, force: true });
  },
  launchApp: async ({ userData }, use, testInfo) => {
    const apps: Animify[] = [];
    await use(async () => {
      const a = await launch(userData, await freePort());
      apps.push(a);
      return a;
    });
    for (const [i, a] of apps.entries()) {
      if (testInfo.status !== testInfo.expectedStatus) {
        for (const [j, w] of a.app.windows().entries()) {
          const body = await w.screenshot({ scale: 'css' }).catch(() => null);
          if (body) await testInfo.attach(`app${i}-window${j}.png`, { body, contentType: 'image/png' });
        }
        if (a.errors.length) await testInfo.attach(`app${i}-errors.txt`, { body: a.errors.join('\n') });
      }
      await a.app.close().catch(() => {});
    }
  },
  animify: async ({ launchApp }, use) => {
    await use(await launchApp());
  },
});

// ---------------------------------------------------------------------------
// Pixels
// ---------------------------------------------------------------------------

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export async function canvasBox(page: Page): Promise<Box> {
  const box = await page.locator('#stage-canvas').boundingBox();
  if (!box) throw new Error('#stage-canvas has no box');
  return box;
}

/**
 * A box centred on the canvas horizontally, sized and placed in fractions of its
 * height: the bust shot (Studio, the output view) scales with the canvas height.
 */
function bustPart(canvas: Box, width: number, y0: number, y1: number): Box {
  const h = canvas.height;
  return {
    x: Math.round(canvas.x + canvas.width / 2 - (width * h) / 2),
    y: Math.round(canvas.y + y0 * h),
    width: Math.round(width * h),
    height: Math.round((y1 - y0) * h),
  };
}

/** Her head and hair in the bust shot. */
export const headOf = (canvas: Box): Box => bustPart(canvas, 0.5, 0.12, 0.5);
/** Eyes to chin in the bust shot. */
export const faceOf = (canvas: Box): Box => bustPart(canvas, 0.21, 0.3, 0.48);
/** Her mouth in the bust shot. */
export const mouthOf = (canvas: Box): Box => bustPart(canvas, 0.12, 0.39, 0.47);

export async function shoot(page: Page, clip?: Box, omitBackground = false): Promise<PNG> {
  return PNG.sync.read(await page.screenshot({ clip, scale: 'css', omitBackground, animations: 'allow' }));
}

export type Rgba = [number, number, number, number];

export function pixelAt(png: PNG, x: number, y: number): Rgba {
  const i = (Math.round(y) * png.width + Math.round(x)) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3]];
}

/** Largest channel difference between two colours (alpha ignored). */
export const colorDistance = (a: Rgba, b: Rgba): number =>
  Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

/** Mean absolute RGB difference per channel, 0..255, of two same-size images. */
export function meanDiff(a: PNG, b: PNG): number {
  if (a.width !== b.width || a.height !== b.height) throw new Error('meanDiff: sizes differ');
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    sum += Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]);
  }
  return sum / ((a.data.length / 4) * 3);
}

/**
 * How different two images' colour distributions are, 0 (same) to 100 (disjoint).
 * Unlike a pixel diff it barely moves when she sways a few pixels, so it tells an
 * expression change apart from her idle motion.
 */
export function colorHistogramDistance(a: PNG, b: PNG): number {
  const bins = 8;
  const histogram = (p: PNG) => {
    const h = new Float64Array(bins ** 3);
    const n = p.data.length / 4;
    for (let i = 0; i < p.data.length; i += 4) {
      h[(p.data[i] >> 5) * bins * bins + (p.data[i + 1] >> 5) * bins + (p.data[i + 2] >> 5)] += 1 / n;
    }
    return h;
  };
  const ha = histogram(a);
  const hb = histogram(b);
  let sum = 0;
  for (let i = 0; i < ha.length; i++) sum += Math.abs(ha[i] - hb[i]);
  return sum * 50;
}

/**
 * The shift [dx, dy] in px (within ±radius) that best lines `b` up with `a`: how far
 * the picture moved. Matched at half resolution, in luminance.
 */
export function offsetOf(a: PNG, b: PNG, radius = 40): [number, number] {
  const half = (p: PNG) => {
    const w = p.width >> 1;
    const h = p.height >> 1;
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (const [ox, oy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
          const i = ((2 * y + oy) * p.width + 2 * x + ox) * 4;
          s += 0.299 * p.data[i] + 0.587 * p.data[i + 1] + 0.114 * p.data[i + 2];
        }
        out[y * w + x] = s / 4;
      }
    }
    return { w, h, px: out };
  };
  const A = half(a);
  const B = half(b);
  const r = radius >> 1;
  let best = Infinity;
  let at: [number, number] = [0, 0];
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      let s = 0;
      for (let y = r; y < A.h - r; y += 2) {
        for (let x = r; x < A.w - r; x += 2) s += Math.abs(A.px[y * A.w + x] - B.px[(y + dy) * B.w + x + dx]);
      }
      if (s < best) {
        best = s;
        at = [dx * 2, dy * 2];
      }
    }
  }
  return at;
}

/**
 * A screenshot of `clip` taken with her eyes open, so an idle blink never becomes the
 * reference a later shot is compared with.
 */
export async function eyesOpenShot(page: Page, clip: Box): Promise<PNG> {
  for (;;) {
    await expect.poll(() => signal(page, 'eye.open')).toBeGreaterThan(0.95);
    const shot = await shoot(page, clip);
    if ((await signal(page, 'eye.open')) > 0.95) return shot;
  }
}

/** Like eyesOpenShot, once the camera has stopped moving (it eases to new framing). */
export async function settledShot(page: Page, clip: Box): Promise<PNG> {
  let prev = await eyesOpenShot(page, clip);
  await expect
    .poll(
      async () => {
        const shot = await eyesOpenShot(page, clip);
        const moved = colorHistogramDistance(prev, shot);
        prev = shot;
        return moved;
      },
      { message: 'the picture settles', intervals: [300] }
    )
    .toBeLessThan(3);
  return prev;
}

/** The four corners of an image, inset by `inset` px. */
export function corners(png: PNG, inset = 6): Rgba[] {
  const r = png.width - 1 - inset;
  const b = png.height - 1 - inset;
  return [pixelAt(png, inset, inset), pixelAt(png, r, inset), pixelAt(png, inset, b), pixelAt(png, r, b)];
}

/** Reads a rig signal through the stage's probe. */
export const signal = (page: Page, name: string): Promise<number> =>
  page.evaluate((n) => window.animifyDebug!.stage.readSignal(n), name);

/** Samples `name` once per animation frame for `ms`, returning the series. */
export function sampleSignal(page: Page, name: string, ms: number): Promise<number[]> {
  return page.evaluate(
    ([n, dur]) => {
      const { promise, resolve } = Promise.withResolvers<number[]>();
      const out: number[] = [];
      const start = performance.now();
      const tick = () => {
        out.push(window.animifyDebug!.stage.readSignal(n));
        if (performance.now() - start < dur) requestAnimationFrame(tick);
        else resolve(out);
      };
      requestAnimationFrame(tick);
      return promise;
    },
    [name, ms] as const
  );
}

export const setFace = (page: Page, f: Face | null): Promise<void> =>
  page.evaluate((v) => window.animifyDebug!.stage.setFaceDrive(v), f);
