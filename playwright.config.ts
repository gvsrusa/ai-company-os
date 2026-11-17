import { defineConfig, devices } from '@playwright/test';

/**
 * Browser acceptance (SAD §19.3). Runs against the real local stack: Keycloak + Postgres
 * from Compose, the API and the web BFF. Servers are reused when already running.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0, // a flaky pass must not hide a failure (SAD §20.2)
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:3000',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'pnpm --filter @aicos/api start',
      url: 'http://127.0.0.1:4000/health/live',
      reuseExistingServer: true,
      timeout: 120_000,
    },
    {
      command: 'pnpm --filter @aicos/worker start',
      // The worker has no HTTP port; Playwright waits on the API health URL instead.
      url: 'http://127.0.0.1:4000/health/live',
      reuseExistingServer: true,
      timeout: 120_000,
    },
    {
      command: 'pnpm --filter @aicos/web start',
      url: 'http://localhost:3000/signed-out',
      reuseExistingServer: true,
      timeout: 180_000,
    },
  ],
});
