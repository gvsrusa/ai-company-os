import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { createDb, withTenantTx, type DB } from '@aicos/database';
import type { Kysely } from 'kysely';
import { createTestDatabase, seedTenant, type Seeded, type TestDatabase } from '../support/db.js';

let db: TestDatabase;
let k: Kysely<DB>;
let a: Seeded;
let b: Seeded;

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  k = createDb(db.runtimeUrl, { max: 2 });
});
afterAll(async () => {
  await k.destroy();
  await db.drop();
});

describe('pooled connections never leak tenant context (SAD §15.2)', () => {
  it('100 interleaved A/B transactions on a 2-connection pool each see only their own tenant', async () => {
    const runs = Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? a : b)).map((t) =>
      withTenantTx(k, { userId: t.userId, tenantId: t.tenantId }, async (trx) => {
        await sql`SELECT pg_sleep(0.001)`.execute(trx);
        const rows = await trx.selectFrom('companies').select('id').execute();
        return { expected: t.companyId, seen: rows.map((r) => r.id) };
      }),
    );
    for (const r of await Promise.all(runs)) expect(r.seen).toEqual([r.expected]);
  });

  it('context is cleared after commit and after rollback', async () => {
    await withTenantTx(k, { userId: a.userId, tenantId: a.tenantId }, async () => undefined);
    await expect(
      withTenantTx(k, { userId: a.userId, tenantId: a.tenantId }, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    for (let i = 0; i < 4; i++) {
      const r = await sql<{
        t: string | null;
      }>`SELECT nullif(current_setting('app.tenant_id', true), '') AS t`.execute(k);
      expect(r.rows[0]?.t ?? null).toBeNull();
      const rows = await k.selectFrom('companies').select('id').execute();
      expect(rows).toEqual([]);
    }
  });

  it('rejects non-UUID scope values before touching the database', async () => {
    await expect(
      withTenantTx(k, { userId: a.userId, tenantId: "x' OR 1=1 --" }, async () => 1),
    ).rejects.toThrow(TypeError);
  });
});
