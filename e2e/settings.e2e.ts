import { canvasBox, colorHistogramDistance, corners, expect, eyesOpenShot, faceOf, settledShot, shoot, test } from './app';

test('background and zoom survive a relaunch', async ({ launchApp }) => {
  const first = await launchApp();
  const faceBox = faceOf(await canvasBox(first.page));
  const unzoomed = await eyesOpenShot(first.page, faceBox);
  await first.page.locator('[data-bg="blue"]').click();
  await first.page.locator('#rng-zoom').fill('1.6');
  await expect(first.page.locator('[data-bg="blue"]')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => colorHistogramDistance(unzoomed, await shoot(first.page, faceBox)), { message: 'zoom reframes her' }).toBeGreaterThan(6);
  const zoomed = await settledShot(first.page, faceBox);
  await first.app.close();

  const { page } = await launchApp();
  await expect(page.locator('[data-bg="blue"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-bg="green"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#rng-zoom')).toHaveValue('1.6');
  for (const [r, g, b] of corners(await shoot(page, await canvasBox(page))).slice(1)) {
    expect(b, 'blue behind her').toBeGreaterThan(r + 60);
    expect(b, 'blue behind her').toBeGreaterThan(g + 60);
  }
  await expect.poll(async () => colorHistogramDistance(zoomed, await shoot(page, faceBox)), { message: 'framed as before' }).toBeLessThan(5);
});
