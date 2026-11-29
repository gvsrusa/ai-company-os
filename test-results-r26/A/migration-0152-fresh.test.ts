import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../tests/support/db.js';
import { up } from '../../packages/database/src/migrations/0152_publish_only_if_green.js';

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase('0151_review_question_push');
});
afterAll(async () => t?.drop());

it('0152 applies on a fresh database: column, event type, needs and lease feature list', async () => {
  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: t.ownerUrl }) }),
  });
  await db.transaction().execute(async (trx) => up(trx));
  await db.destroy();
  const col = await t.su.query(
    `SELECT column_default FROM information_schema.columns WHERE table_name = 'agent_runs' AND column_name = 'publish_only_if_green'`,
  );
  expect(col.rows[0]?.column_default).toBe('false');
  const fn = await t.su.query<{ src: string }>(
    `SELECT prosrc AS src FROM pg_proc WHERE proname = 'worker_pool_lease'`,
  );
  for (const f of [
    'write_precondition',
    'compact_recovery',
    'workspace_children',
    'workspace_delete',
    'publish_only_if_green',
  ])
    expect(fn.rows[0]?.src).toContain(`'${f}'`);
  const gen = await t.su.query<{ e: string }>(
    `SELECT pg_get_expr(d.adbin, d.adrelid) AS e FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = 'pool_jobs'::regclass AND a.attname = 'needs'`,
  );
  expect(gen.rows[0]?.e).toContain('publish_only_if_green');
  expect(gen.rows[0]?.e).toContain('workspace_delete');
  const chk = await t.su.query<{ d: string }>(
    `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'run_events_type_check'`,
  );
  expect(chk.rows[0]?.d).toContain('PUBLICATION_WITHHELD');
  const force = await t.su.query<{ f: boolean }>(
    `SELECT relforcerowsecurity AS f FROM pg_class WHERE relname = 'pool_jobs'`,
  );
  expect(force.rows[0]?.f).toBe(true);
});
