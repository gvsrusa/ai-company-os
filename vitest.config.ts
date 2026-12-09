import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(`./packages/${p}/src/index.ts`, import.meta.url));
// Tests run against package sources, not stale dist builds.
const alias = {
  '@aicos/domain': src('domain'),
  '@aicos/authz': src('authz'),
  '@aicos/contracts': src('contracts'),
  '@aicos/database': src('database'),
  '@aicos/application-catalog': src('application-catalog'),
  '@aicos/agent-runtime': src('agent-runtime'),
  '@aicos/integrations': src('integrations'),
};

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          // Real local HTTP/git/native-addon unit tests (e.g. stop-report-store ~4.1s) flake at 5s under 14-worker contention.
          testTimeout: 15_000,
          hookTimeout: 20_000,
          maxWorkers: 6,
          include: [
            'packages/*/src/**/*.test.ts',
            'apps/worker/src/**/*.test.ts',
            'apps/web/src/**/*.test.ts',
            'tests/boundaries/**/*.test.ts',
          ],
          environment: 'node',
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'db',
          include: ['tests/{migrations,security,integration,contracts}/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['tests/support/global-setup.ts'],
          // Each file uses an isolated disposable DB cloned from the globalSetup template,
          // ephemeral ports, and dedicated queues. Three workers by default stay within Postgres max_connections and Docker Desktop RAM.
          fileParallelism: true,
          maxWorkers: process.env.VITEST_DB_WORKERS ? Number(process.env.VITEST_DB_WORKERS) : 3,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
