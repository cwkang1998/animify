import { defineConfig } from '@playwright/test';

// End-to-end tests drive the built desktop app (npm run test:e2e builds first).
export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.e2e.ts',
  timeout: 60_000,
  expect: { timeout: 5_000 },
  // Each test runs its own app; one at a time keeps frame timing honest for the smoothness checks.
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: [['list'], ['html', { open: 'never' }]],
});
