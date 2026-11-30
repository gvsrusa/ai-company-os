import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type TestDatabase,
} from '../../tests/support/db.js';
import { up } from './draft/0165_project_next_tasks.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 180_000);
afterAll(async () => db?.drop());

it('applies on a migrated database with data and behaves', async () => {
  const s = await seedTenant(db.su, `nt${Date.now()}`);
  const project = (
    await db.su.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P') RETURNING id`,
      [s.tenantId, s.companyId],
    )
  ).rows[0]!.id;
  const task = (
    await db.su.query<{ id: string }>(
      `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'T',$4) RETURNING id`,
      [s.tenantId, s.companyId, project, s.userId],
    )
  ).rows[0]!.id;
  const k = new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: db.ownerUrl }) }),
  });
  await up(k);
  await k.destroy();
  await asRuntime(db.runtimeUrl, { userId: s.userId, tenantId: s.tenantId }, async (c) => {
    await c.query(
      `INSERT INTO project_next_tasks (tenant_id, company_id, project_id, task_id, updated_by) VALUES ($1,$2,$3,$4,$5)`,
      [s.tenantId, s.companyId, project, task, s.userId],
    );
    await c.query(`UPDATE tasks SET state = 'cancelled' WHERE id = $1`, [task]);
    const r = await c.query(`SELECT task_id, cleared_state, version FROM project_next_tasks`);
    expect(r.rows).toEqual([{ task_id: null, cleared_state: 'cancelled', version: 2 }]);
    await expect(
      c.query(`UPDATE project_next_tasks SET task_id = $1, updated_by = $2`, [task, s.userId]),
    ).rejects.toThrow(/open task/);
  });
});
