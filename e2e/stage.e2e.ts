import {
  canvasBox,
  colorDistance,
  colorHistogramDistance,
  corners,
  expect,
  eyesOpenShot,
  faceOf,
  meanDiff,
  offsetOf,
  shoot,
  signal,
  test,
} from './app';

test('Stage shows the scene, cycles views with V and walks with D; Studio brings the bust back', async ({ animify: { page } }) => {
  const canvas = await canvasBox(page);
  const faceBox = faceOf(canvas);
  const studioFace = await eyesOpenShot(page, faceBox);
  // The top-left corner has the camera badge.
  const chroma = corners(await shoot(page, canvas)).slice(1);
  for (const [r, g, b] of chroma) {
    expect(g, 'Studio starts on the green screen').toBeGreaterThan(r + 60);
    expect(g, 'Studio starts on the green screen').toBeGreaterThan(b + 60);
  }

  await page.locator('#tab-stage').click();
  await expect(page.locator('#tab-stage')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#panel-stage')).toBeVisible();
  await expect
    .poll(async () => {
      const now = corners(await shoot(page, canvas)).slice(1);
      return Math.min(...now.map((c, i) => colorDistance(c, chroma[i])));
    }, { message: 'scene backdrop replaces the chroma colour' })
    .toBeGreaterThan(60);

  const views = page.locator('[data-preset]');
  const current = () => views.evaluateAll((els) => els.find((e) => e.getAttribute('aria-pressed') === 'true')?.getAttribute('data-preset'));
  await expect.poll(current).toBe('stage');
  for (const next of ['closeup', 'exploded', 'stage']) {
    const before = await shoot(page, canvas);
    await page.keyboard.press('v');
    await expect.poll(current).toBe(next);
    await expect.poll(async () => meanDiff(before, await shoot(page, canvas)), { message: `the ${next} view looks different` }).toBeGreaterThan(15);
  }

  await page.keyboard.down('d');
  await expect.poll(() => signal(page, 'walk.vel')).toBeGreaterThan(0.1);
  await page.keyboard.up('d');
  await expect.poll(async () => Math.abs(await signal(page, 'walk.vel'))).toBeLessThan(0.01);

  await page.locator('#tab-studio').click();
  await expect(page.locator('#tab-studio')).toHaveAttribute('aria-selected', 'true');
  await expect
    .poll(async () => {
      const now = corners(await shoot(page, canvas)).slice(1);
      return Math.max(...now.map((c, i) => colorDistance(c, chroma[i])));
    }, { message: 'chroma backdrop is back' })
    .toBeLessThan(4);
  // Framed as before: the same face, at the same place, though she walked.
  await expect
    .poll(async () => {
      const now = await shoot(page, faceBox);
      const [dx, dy] = offsetOf(studioFace, now, 24);
      return colorHistogramDistance(studioFace, now) < 5 && Math.abs(dx) <= 12 && Math.abs(dy) <= 16;
    }, { message: 'the bust view is back' })
    .toBe(true);
});
