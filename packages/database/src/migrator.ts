import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { MigrationResult, MigrationResultSet } from 'kysely/migration';

const exec = promisify(execFile);
const manifest = fileURLToPath(new URL('../../../Cargo.toml', import.meta.url));
const migrations = new URL('../migrations/', import.meta.url);

export const MIGRATION_NAMES = readdirSync(migrations)
  .filter((name) => name.endsWith('.up.sql'))
  .map((name) => name.slice(0, -'.up.sql'.length))
  .sort();

/** Compatibility for callers that still consume the Kysely result shape. */
async function migrate(ownerUrl: string, args: string[]): Promise<MigrationResultSet> {
  const binary = process.env.AICOS_MIGRATOR_BIN;
  const options = { env: { ...process.env, DATABASE_OWNER_URL: ownerUrl } };
  const cli = ['--json', ...args];
  const { stdout } = binary
    ? await exec(binary, cli, options)
    : await exec(
        'cargo',
        [
          'run',
          '--locked',
          '--quiet',
          '--manifest-path',
          manifest,
          '--bin',
          'aicos-migrate',
          '--',
          ...cli,
        ],
        options,
      );
  return { results: JSON.parse(stdout) as MigrationResult[] };
}

export function migrateToLatest(ownerUrl: string): Promise<MigrationResultSet> {
  return migrate(ownerUrl, []);
}

export function migrateTo(ownerUrl: string, name: string): Promise<MigrationResultSet> {
  return migrate(ownerUrl, ['--to', name]);
}
