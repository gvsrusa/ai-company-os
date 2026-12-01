import { readFileSync } from 'node:fs';
import { globSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Session-level settings survive on pooled connections and would leak tenant context
// across requests (security review L4). Only transaction-local set_config(..., true) is allowed.
describe('tenant context is only ever transaction-local', () => {
  const files = globSync(
    [
      '{apps,packages}/*/src/**/*.ts',
      'crates/**/*.rs',
      'crates/**/*.sql',
      'tests/reference-api/src/**/*.ts',
    ],
    {
      exclude: (f) => f.includes('node_modules'),
    },
  );
  it('scans real source files', () => {
    expect(files.length).toBeGreaterThan(10);
  });
  it.each(files)('%s never sets app.* at session level', (file) => {
    const src = readFileSync(file, 'utf8');
    expect(src).not.toMatch(/set_config\([^)]*,\s*false\s*\)/i);
    expect(src).not.toMatch(/\bSET\s+(SESSION\s+)?app\./i);
  });
});
