import { readFileSync } from 'node:fs';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint({ cwd: process.cwd() });

async function violations(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === 'no-restricted-imports')
    .map((m) => m.message);
}

describe('package boundaries (SAD §17.1)', () => {
  it('web cannot import the database package', async () => {
    expect(
      await violations(
        'apps/web/src/x.ts',
        "import { createDb } from '@aicos/database';\nvoid createDb;\n",
      ),
    ).toHaveLength(1);
  });
  it('web cannot import pg directly', async () => {
    expect(await violations('apps/web/src/x.ts', "import pg from 'pg';\nvoid pg;\n")).toHaveLength(
      1,
    );
  });
  it('domain cannot import frameworks or other packages', async () => {
    expect(
      await violations(
        'packages/domain/src/x.ts',
        "import { Injectable } from '@nestjs/common';\nvoid Injectable;\n",
      ),
    ).toHaveLength(1);
    expect(
      await violations(
        'packages/domain/src/x.ts',
        "import { can } from '@aicos/authz';\nvoid can;\n",
      ),
    ).toHaveLength(1);
  });
  it('contracts cannot import persistence', async () => {
    expect(
      await violations('packages/contracts/src/x.ts', "import { sql } from 'kysely';\nvoid sql;\n"),
    ).toHaveLength(1);
  });
  it('the shipped API dependency tree excludes the migration reference server', () => {
    const visited = new Set<string>();
    function checkDependencies(directory: string) {
      if (visited.has(directory)) return;
      visited.add(directory);
      const manifest = JSON.parse(readFileSync(directory + '/package.json', 'utf8'));
      for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
        expect(name).not.toMatch(/^@nestjs\//);
        expect(name).not.toBe('@aicos/reference-api');
        if (typeof version === 'string' && version.startsWith('workspace:')) {
          checkDependencies('packages/' + name.replace(/^@aicos\//, ''));
        }
      }
    }
    checkDependencies('apps/api');
  });
});
