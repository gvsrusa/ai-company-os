import { createECDH, randomBytes } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';
import { apiOrigin, appOrigin, serverEnv } from './tests/e2e/origins.js';

const unlessConfigured = (vars: Record<string, string>) =>
  Object.keys(vars).some((k) => Boolean(serverEnv[k])) ? {} : vars;
const apiCommand = serverEnv.AICOS_API_BIN ? '"$AICOS_API_BIN"' : 'pnpm --filter @aicos/api start';
const workerCommand = serverEnv.AICOS_WORKFLOW_WORKER_BIN
  ? '"$AICOS_WORKFLOW_WORKER_BIN" --hosted'
  : 'pnpm --filter @aicos/worker start';
const serviceEnv = {
  ...serverEnv,
  ...unlessConfigured({ WORKER_POOLS_ENABLED: 'true' }),
  // Development defaults the API and worker take under NODE_ENV=development/test. This throwaway
  // local stack runs without NODE_ENV, so name them unless the environment or .env decides:
  // the MCP and model-endpoint journeys verify against servers the tests start on loopback
  // (ADR-0034/0036), the folder journey previews files through the API relay, and the file-batch
  // journey writes back to a temp-dir root its own private worker enrolls (ADR-0226).
  ...unlessConfigured({ ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true' }),
  ...unlessConfigured({ ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true' }),
  ...unlessConfigured({ FOLDER_PREVIEW_DELIVERY: 'api-relay' }),
  ...unlessConfigured({ FOLDER_WRITE_BACK: 'enabled' }),
  // Every journey creates its own tenants as alice; the production default (10 a minute) turns a
  // fast run or a re-run worker's beforeAll into 429s. The API integration harness uses 100 too.
  ...unlessConfigured({ TENANT_CREATE_LIMIT_PER_MIN: '100' }),
  // MCP OAuth returns to this web app (ADR-0224); .env.example sets the same origin.
  ...unlessConfigured({ MCP_OAUTH_REDIRECT_ORIGINS: appOrigin }),
  ...unlessConfigured({
    SECRET_STORE_MASTER_KEY_REF: 'env:E2E_SECRET_STORE_MASTER_KEY',
    E2E_SECRET_STORE_MASTER_KEY: randomBytes(32).toString('base64'),
  }),
  // Browser push (ADR-0058/0247): a throwaway VAPID pair for this run so the Cowork alert journey
  // can register a browser; the sender stays off, so nothing is sent to a push service.
  ...unlessConfigured(vapidPair()),
};

function vapidPair() {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return {
    VAPID_PUBLIC_KEY: e.getPublicKey('base64url'),
    VAPID_PRIVATE_KEY: e.getPrivateKey('base64url'),
    VAPID_SUBJECT: 'mailto:ops@example.test',
  };
}

/**
 * Browser acceptance (SAD §19.3). Runs against the real local stack: Keycloak + Postgres
 * from Compose, the Rust API, worker and web BFF. Reusing an occupied port could silently
 * exercise a different checkout or implementation.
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
    baseURL: appOrigin,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: apiCommand,
      url: apiOrigin + '/health/live',
      reuseExistingServer: false,
      timeout: 120_000,
      // The admin pages' journeys create worker pools and store secrets: switch both operator
      // features on for this local API unless the environment or .env already configures them.
      // The master key is fresh random bytes for this run (the published dev key is refused
      // when NODE_ENV is not development or test); secrets stored by e2e runs are throwaway.
      env: serviceEnv,
    },
    {
      command: workerCommand,
      env: serviceEnv,
      url: `http://127.0.0.1:${serverEnv.WORKER_HEALTH_PORT ?? '4002'}/health/live`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `node apps/web/node_modules/next/dist/bin/next start apps/web --port ${new URL(appOrigin).port || 80}`,
      env: serverEnv,
      url: appOrigin + '/signed-out',
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
});
