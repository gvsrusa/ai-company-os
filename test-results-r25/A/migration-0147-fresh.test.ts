import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../tests/support/db.js';
import { up } from '../../packages/database/src/migrations/0147_workspace_delete.js';

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase('0146_review_questions_and_tracker_conflict_push');
});
afterAll(async () => t?.drop());

it('0147 draft applies on a fresh database and derives workspace_delete', async () => {
  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: t.ownerUrl }) }),
  });
  await db.transaction().execute(async (trx) => up(trx));
  await db.destroy();
  const q = async (input: unknown, kind = 'workspace_tool') =>
    (
      await t.su.query<{ v: boolean }>(
        `SELECT jsonb_path_exists($1::jsonb, '$.recovery.writes[*] ? (@.content == null)') AS v`,
        [JSON.stringify(input)],
      )
    ).rows[0]?.v;
  expect(await q({ recovery: { writes: [{ path: 'a', content: null }] } })).toBe(true);
  expect(await q({ recovery: { writes: [{ path: 'a', content: '' }] } })).toBe(false);
  expect(await q({ name: 'x' })).toBe(false);
  const fn = await t.su.query<{ src: string }>(
    `SELECT prosrc AS src FROM pg_proc WHERE proname = 'worker_pool_lease'`,
  );
  for (const f of ['write_precondition', 'compact_recovery', 'workspace_children', 'workspace_delete'])
    expect(fn.rows[0]?.src).toContain(`'${f}'`);
  const gen = await t.su.query<{ e: string }>(
    `SELECT pg_get_expr(d.adbin, d.adrelid) AS e FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = 'pool_jobs'::regclass AND a.attname = 'needs'`,
  );
  expect(gen.rows[0]?.e).toContain('workspace_delete');
  void sql;
});
