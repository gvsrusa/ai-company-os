import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = new URL('../../', import.meta.url);
const src = (p: string) => fileURLToPath(new URL(`./packages/${p}/src/index.ts`, root));
const alias = {
  '@aicos/domain': src('domain'),
  '@aicos/authz': src('authz'),
  '@aicos/contracts': src('contracts'),
  '@aicos/database': src('database'),
  '@aicos/application-catalog': src('application-catalog'),
  '@aicos/agent-runtime': src('agent-runtime'),
  '@aicos/integrations': src('integrations'),
};

// Stream D private config: the db project without the global setup that drops every test DB.
export default defineConfig({
  root: fileURLToPath(root),
  resolve: { alias },
  test: {
    include: ['tests/{migrations,security,integration,contracts}/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
