import { Kysely, PostgresDialect } from 'kysely';
import { Migrator, type MigrationResultSet } from 'kysely/migration';
import pg from 'pg';
import { migrations } from './migrations/index.js';

function ownerDb(connectionString: string): Kysely<unknown> {
  return new Kysely<unknown>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        connectionString,
        max: 1,
        application_name: 'aicos-migrate',
        // Under FORCE RLS a data migration would silently touch 0 rows; make it fail loudly instead.
        options: '-c row_security=off',
      }),
    }),
  });
}

function migrator(db: Kysely<unknown>): Migrator {
  return new Migrator({ db, provider: { getMigrations: async () => migrations } });
}

function check(result: MigrationResultSet): MigrationResultSet {
  if (result.error) {
    const failed = result.results?.find((r) => r.status === 'Error')?.migrationName ?? 'unknown';
    throw new Error(`migration ${failed} failed: ${String(result.error)}`, { cause: result.error });
  }
  return result;
}

/** Applies all pending migrations. Must run with the owner/migration role, never app_runtime. */
export async function migrateToLatest(ownerUrl: string): Promise<MigrationResultSet> {
  const db = ownerDb(ownerUrl);
  try {
    return check(await migrator(db).migrateToLatest());
  } finally {
    await db.destroy();
  }
}

/** Applies migrations up to and including `name` (used by upgrade-path tests). */
export async function migrateTo(ownerUrl: string, name: string): Promise<MigrationResultSet> {
  const db = ownerDb(ownerUrl);
  try {
    return check(await migrator(db).migrateTo(name));
  } finally {
    await db.destroy();
  }
}

export const MIGRATION_NAMES = Object.keys(migrations);
