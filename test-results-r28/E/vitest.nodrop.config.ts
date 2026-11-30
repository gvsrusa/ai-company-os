import { defineConfig } from 'vitest/config';

const ROOT = '/Users/gvsrusa/PWA/ai-company-os';
const src = (p: string) => `${ROOT}/packages/${p}/src/index.ts`;
const alias = {
  '@aicos/domain': src('domain'),
  '@aicos/authz': src('authz'),
  '@aicos/contracts': src('contracts'),
  '@aicos/database': src('database'),
  '@aicos/application-catalog': src('application-catalog'),
  '@aicos/agent-runtime': src('agent-runtime'),
  '@aicos/integrations': src('integrations'),
};

// Stream E (round 28) private config: the db project without the global setup that drops every test DB.
export default defineConfig({
  root: ROOT,
  resolve: { alias },
  test: {
    include: [
      'tests/{migrations,security,integration,contracts}/**/*.test.ts',
      'test-results-r28/E/*.test.ts',
    ],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 180_000,
  },
});
