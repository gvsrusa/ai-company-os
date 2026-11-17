import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATION_NAMES, migrateToLatest } from '@aicos/database';
import { createTestDatabase, type TestDatabase } from '../support/db.js';

let db: TestDatabase | undefined;
afterEach(async () => {
  await db?.drop();
  db = undefined;
});

describe('migration framework (M1-06)', () => {
  it('applies every migration to a fresh database', async () => {
    db = await createTestDatabase('none');
    const r = await migrateToLatest(db.ownerUrl);
    expect(r.results?.map((x) => [x.migrationName, x.status])).toEqual(
      MIGRATION_NAMES.map((n) => [n, 'Success']),
    );
  });

  it('re-running is a no-op', async () => {
    db = await createTestDatabase('latest');
    const r = await migrateToLatest(db.ownerUrl);
    expect(r.results).toEqual([]);
  });

  it('upgrades a database that holds data at the previous version', async () => {
    db = await createTestDatabase('0001_core');
    await db.su.query(`INSERT INTO tenants (slug, name) VALUES ('legacy-tenant', 'Legacy')`);
    const r = await migrateToLatest(db.ownerUrl);
    expect(r.results?.map((x) => x.migrationName)).toEqual(MIGRATION_NAMES.slice(1));
    const rows = await db.su.query(`SELECT slug FROM tenants`);
    expect(rows.rows).toEqual([{ slug: 'legacy-tenant' }]);
  });

  it('records applied migrations in the kysely ledger', async () => {
    db = await createTestDatabase('latest');
    const r = await db.su.query<{ name: string }>(
      `SELECT name FROM kysely_migration ORDER BY name`,
    );
    expect(r.rows.map((x) => x.name)).toEqual(MIGRATION_NAMES);
  });
});
