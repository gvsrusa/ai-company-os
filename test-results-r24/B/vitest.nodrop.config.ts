import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) =>
  fileURLToPath(new URL(`../../packages/${p}/src/index.ts`, import.meta.url));
const alias = {
  '@aicos/domain': src('domain'),
  '@aicos/authz': src('authz'),
  '@aicos/contracts': src('contracts'),
  '@aicos/database': src('database'),
  '@aicos/application-catalog': src('application-catalog'),
  '@aicos/agent-runtime': src('agent-runtime'),
  '@aicos/integrations': src('integrations'),
};

// Stream B private config: the db project without the global setup that drops every test DB.
export default defineConfig({
  root: fileURLToPath(new URL('../../', import.meta.url)),
  resolve: {
    alias: { ...alias, '../support/db.js': fileURLToPath(new URL('./db-wrapper.ts', import.meta.url)) },
  },
  test: {
    include: ['tests/{migrations,security,integration,contracts}/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 180_000,
  },
});
