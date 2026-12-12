import { WebSocket } from 'ws';
import {
  canvasBox,
  colorHistogramDistance,
  expect,
  eyesOpenShot,
  face,
  faceOf,
  pixelAt,
  sampleSignal,
  shoot,
  signal,
  test,
  waitForStage,
  watchErrors,
} from './app';

test('an OBS Browser Source follows the app over the relay, on a transparent background', async ({ animify }) => {
  const { app, page, port, errors } = animify;
  const url = `http://127.0.0.1:${port}/index.html?view=output&bg=transparent&debug=1`;

  // Its own session, like OBS: nothing reaches it but the relay (no BroadcastChannel).
  const opened = app.waitForEvent('window');
  await app.evaluate(({ BrowserWindow }, href) => {
    const win = new BrowserWindow({
      show: false,
      width: 720,
      height: 900,
      webPreferences: { partition: 'e2e-obs', backgroundThrottling: false },
    });
    void win.loadURL(href);
  }, url);
  const obs = await opened;
  watchErrors(obs, errors);
  await waitForStage(obs);

  // Transparent around her, opaque where she is.
  const canvas = await canvasBox(obs);
  await expect
    .poll(async () => {
      const img = await shoot(obs, canvas, true);
      const edge: number[] = [];
      for (let y = 4; y < img.height - 4; y += 16) edge.push(pixelAt(img, 4, y)[3], pixelAt(img, img.width - 5, y)[3]);
      for (let x = 4; x < img.width - 4; x += 16) edge.push(pixelAt(img, x, 4)[3]);
      return { edge: Math.max(...edge), centre: pixelAt(img, img.width / 2, img.height * 0.4)[3] };
    })
    .toEqual({ edge: 0, centre: 255 });

  // Expression from the app.
  const faceBox = faceOf(canvas);
  const neutral = await eyesOpenShot(obs, faceBox);
  await page.keyboard.press('3');
  await expect
    .poll(async () => colorHistogramDistance(neutral, await shoot(obs, faceBox)), { message: 'her face changes in OBS' })
    .toBeGreaterThan(6);

  // Talking from the app.
  await page.keyboard.press('t');
  await expect(page.locator('#btn-talk')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => Math.max(...(await sampleSignal(obs, 'talk.open', 500)))).toBeGreaterThan(0.4);
  await page.keyboard.press('t');
  await expect.poll(() => signal(obs, 'talk.open'), { timeout: 1500 }).toBeLessThan(0.01);

  // A face sent on the relay, as the app does while tracking.
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`);
  const { promise: open, resolve, reject } = Promise.withResolvers<void>();
  ws.once('open', () => resolve()).once('error', reject);
  await open;
  try {
    ws.send(JSON.stringify({ type: 'face', face: face({ yaw: 0.8 }) }));
    await expect.poll(() => signal(obs, 'head.yaw'), { timeout: 1000 }).toBeGreaterThan(0.5);
    ws.send(JSON.stringify({ type: 'face', face: null }));
    await expect.poll(async () => Math.abs(await signal(obs, 'head.yaw'))).toBeLessThan(0.15);
  } finally {
    ws.close();
  }

  expect(errors).toEqual([]);
});
