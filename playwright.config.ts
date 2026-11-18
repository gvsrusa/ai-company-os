import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

/** Keys set (uncommented) in the local .env, which the servers load themselves. */
const dotenv = existsSync('.env')
  ? new Set(
      readFileSync('.env', 'utf8')
        .split('\n')
        // `KEY=value` or `export KEY=value`; an empty value does not configure anything.
        .map((l) => /^\s*(?:export\s+)?([A-Z0-9_]+)=\s*\S/.exec(l)?.[1])
        .filter((k): k is string => Boolean(k)),
    )
  : new Set<string>();
const unlessConfigured = (vars: Record<string, string>) =>
  Object.keys(vars).some((k) => dotenv.has(k) || Boolean(process.env[k])) ? {} : vars;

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
      // The admin pages' journeys create worker pools and store secrets: switch both operator
      // features on for this local API unless the environment or .env already configures them.
      // The master key is fresh random bytes for this run (the published dev key is refused
      // when NODE_ENV is not development or test); secrets stored by e2e runs are throwaway.
      env: {
        ...unlessConfigured({ WORKER_POOLS_ENABLED: 'true' }),
        ...unlessConfigured({
          SECRET_STORE_MASTER_KEY_REF: 'env:E2E_SECRET_STORE_MASTER_KEY',
          E2E_SECRET_STORE_MASTER_KEY: randomBytes(32).toString('base64'),
        }),
      },
    },
    {
      command: 'pnpm --filter @aicos/worker start',
      url: 'http://127.0.0.1:4002/health/live',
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
