import {
  canvasBox,
  colorDistance,
  colorHistogramDistance,
  expect,
  eyesOpenShot,
  face,
  faceOf,
  headOf,
  meanDiff,
  mouthOf,
  offsetOf,
  pixelAt,
  sampleSignal,
  setFace,
  shoot,
  signal,
  test,
} from './app';

test('launches one window that draws her, with no errors and a working OBS address', async ({ animify }) => {
  const { app, page, port, errors } = animify;
  expect(app.windows()).toHaveLength(1);
  await expect(page).toHaveTitle(/Animify/);

  const img = await shoot(page, await canvasBox(page));
  // The top-right corner is backdrop (the top-left has the camera badge).
  const bg = pixelAt(img, img.width - 4, 4);
  let drawn = 0;
  for (let y = 0; y < img.height; y += 4) {
    for (let x = 0; x < img.width; x += 4) if (colorDistance(pixelAt(img, x, y), bg) > 40) drawn++;
  }
  const share = drawn / (Math.ceil(img.height / 4) * Math.ceil(img.width / 4));
  test.info().annotations.push({ type: 'character share of canvas', description: share.toFixed(3) });
  expect(share).toBeGreaterThan(0.2);

  const obs = `http://127.0.0.1:${port}/index.html?view=output&bg=transparent`;
  await expect(page.locator('#obs-url')).toHaveValue(obs);
  const res = await fetch(obs);
  expect(res.status).toBe(200);

  expect(errors).toEqual([]);
});

test('expression keys and chips switch the expression and change her face', async ({ animify: { page } }) => {
  const chips = page.locator('#expr-row .chip');
  const count = await chips.count();
  expect(count).toBeGreaterThan(1);
  const pressed = async () => chips.evaluateAll((els) => els.map((e) => e.getAttribute('aria-pressed')));
  const only = (i: number) => Array.from({ length: count }, (_, j) => String(j === i));
  await expect.poll(pressed).toEqual(only(0));

  const faceBox = faceOf(await canvasBox(page));
  const neutral = await eyesOpenShot(page, faceBox);
  const change = async () => colorHistogramDistance(neutral, await shoot(page, faceBox));

  for (let i = 1; i < Math.min(count, 9); i++) {
    await page.keyboard.press(String(i + 1));
    await expect.poll(pressed).toEqual(only(i));
    await expect
      .poll(change, { message: `expression ${i + 1} changes her face` })
      .toBeGreaterThan(6);
  }
  // Keys past the last expression do nothing.
  if (count < 9) {
    await page.keyboard.press('9');
    await expect.poll(pressed).toEqual(only(count - 1));
  }

  await chips.nth(0).click();
  await expect.poll(pressed).toEqual(only(0));
  await expect.poll(change, { message: 'her neutral face is back' }).toBeLessThan(5);
  await chips.nth(2).click();
  await expect.poll(pressed).toEqual(only(2));
  await expect.poll(change).toBeGreaterThan(6);
});

test('T makes her talk and stops her', async ({ animify: { page } }) => {
  const talk = page.locator('#btn-talk');
  await expect(talk).toHaveAttribute('aria-pressed', 'false');
  expect(await signal(page, 'talk.open')).toBe(0);

  await page.keyboard.press('t');
  await expect(talk).toHaveAttribute('aria-pressed', 'true');
  const open = await sampleSignal(page, 'talk.open', 2000);
  const distinct = new Set(open.map((v) => v.toFixed(2)));
  test.info().annotations.push({ type: 'talk.open', description: `max ${Math.max(...open).toFixed(2)}, ${distinct.size} distinct` });
  expect(distinct.size).toBeGreaterThan(5);
  expect(Math.max(...open)).toBeGreaterThan(0.4);

  await page.keyboard.press('t');
  await expect(talk).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => signal(page, 'talk.open'), { timeout: 1000 }).toBeLessThan(0.01);
});

test('a tracked face turns her head, and lets go when it leaves', async ({ animify: { page } }) => {
  const head = headOf(await canvasBox(page));
  const before = await shoot(page, head);

  await setFace(page, face({ yaw: 0.8 }));
  await expect.poll(() => signal(page, 'head.yaw'), { timeout: 500 }).toBeGreaterThan(0.5);
  // Her face moves toward screen right.
  await expect.poll(async () => offsetOf(before, await shoot(page, head))[0]).toBeGreaterThan(20);

  await setFace(page, face({ weight: 0 }));
  await expect.poll(() => signal(page, 'face.weight')).toBeLessThan(0.01);
  await expect.poll(async () => Math.abs(await signal(page, 'head.yaw'))).toBeLessThan(0.15);
});

test("a tracked face winks one eye and shapes her mouth, not just opens it", async ({ animify: { page } }) => {
  await setFace(page, face({ eyeOpenL: 0, eyeOpenR: 1, eyeOpen: 0.5 }));
  await expect.poll(() => signal(page, 'eye.openL'), { message: 'winked eye shuts' }).toBeLessThan(0.1);
  expect(await signal(page, 'eye.openR'), 'other eye stays open').toBeGreaterThan(0.8);

  const mouth = mouthOf(await canvasBox(page));
  const shape = async (f: Parameters<typeof face>[0]) => {
    await setFace(page, face({ mouthOpen: 0.6, ...f }));
    await expect.poll(() => signal(page, 'mouth.wide'), { message: `mouth.wide follows ${f.mouthWide}` }).toBeCloseTo(f.mouthWide ?? 0, 1);
    return shoot(page, mouth);
  };
  const wide = await shape({ mouthWide: 1 });
  const wideAgain = await shoot(page, mouth);
  const pucker = await shape({ mouthWide: -1 });
  test.info().annotations.push({
    type: 'mouth crop diff',
    description: `wide vs pucker ${meanDiff(wide, pucker).toFixed(2)}, wide vs itself later ${meanDiff(wide, wideAgain).toFixed(2)}`,
  });
  expect(meanDiff(wide, pucker), 'pucker and wide look different').toBeGreaterThan(3 * meanDiff(wide, wideAgain) + 1);

  await setFace(page, face({ mouthForm: 1 }));
  await expect.poll(() => signal(page, 'mouth.smile'), { message: 'corners rise with a smile' }).toBeGreaterThan(0.5);
  await setFace(page, face({ mouthForm: -1 }));
  await expect.poll(() => signal(page, 'mouth.smile'), { message: 'corners drop with a frown' }).toBeLessThan(-0.5);
  await setFace(page, face({ mouthShiftX: 1 }));
  await expect.poll(() => signal(page, 'mouth.shiftX'), { message: 'mouth shifts toward screen right' }).toBeGreaterThan(0.5);
});

test('her head follows a 30 Hz face without stutter', async ({ animify: { page } }) => {
  await setFace(page, face({ yaw: 0 }));
  await expect.poll(() => signal(page, 'face.weight')).toBeGreaterThan(0.99);

  // A camera at 30 fps reporting a slow head turn, sampled every display frame.
  const yaw = await page.evaluate(() => {
    const stage = window.animifyDebug!.stage;
    const { promise, resolve } = Promise.withResolvers<number[]>();
    const base = {
      weight: 1, pitch: 0, roll: 0, eyeOpen: 1, eyeOpenL: 1, eyeOpenR: 1, mouthOpen: 0,
      mouthWide: 0, mouthForm: 0, mouthShiftX: 0, smile: 0, browRaise: 0, gazeX: 0, gazeY: 0,
    };
    const start = performance.now();
    const feed = setInterval(() => {
      const t = (performance.now() - start) / 1000;
      stage.setFaceDrive({ ...base, yaw: 0.6 * Math.sin(2 * Math.PI * 0.5 * t) });
    }, 1000 / 30);
    const out: number[] = [];
    const tick = () => {
      out.push(stage.readSignal('head.yaw'));
      if (performance.now() - start < 1000) requestAnimationFrame(tick);
      else {
        clearInterval(feed);
        resolve(out);
      }
    };
    requestAnimationFrame(tick);
    return promise;
  });

  const steps = yaw.slice(1).map((v, i) => Math.abs(v - yaw[i]));
  const median = [...steps].sort((a, b) => a - b)[Math.floor(steps.length / 2)];
  const worst = Math.max(...steps);
  test.info().annotations.push({
    type: 'head.yaw steps',
    description: `${yaw.length} frames, median ${median.toFixed(4)}, max ${worst.toFixed(4)}, end ${yaw.at(-1)!.toFixed(3)}`,
  });
  expect(yaw.length).toBeGreaterThan(30);
  // It moved, and no single frame jumped far beyond a typical one.
  expect(Math.max(...yaw)).toBeGreaterThan(0.3);
  expect(worst).toBeLessThanOrEqual(3 * median);
});

test('keys are ignored while a slider has focus', async ({ animify: { page } }) => {
  const chips = page.locator('#expr-row .chip');
  const talk = page.locator('#btn-talk');
  await page.locator('#rng-zoom').focus();
  await page.keyboard.press('2');
  await page.keyboard.press('t');
  // Give the ignored keys a frame to have shown any effect.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(chips.nth(0)).toHaveAttribute('aria-pressed', 'true');
  await expect(chips.nth(1)).toHaveAttribute('aria-pressed', 'false');
  await expect(talk).toHaveAttribute('aria-pressed', 'false');

  await page.locator('#rng-zoom').blur();
  await page.keyboard.press('2');
  await expect(chips.nth(1)).toHaveAttribute('aria-pressed', 'true');
});
