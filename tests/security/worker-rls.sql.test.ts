import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createTestDatabase, seedTenant, type Seeded, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';

/** ADR-0023: the worker role may only touch the run named in its verified envelope. */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const id: Record<string, string> = {};
const code = async (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (q: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${q} RETURNING id`, params)).rows[0]!.id;

async function asWorker<T>(
  ctx: { tenantId?: string; runId?: string },
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    if (ctx.tenantId) await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenantId]);
    if (ctx.runId) await c.query(`SELECT set_config('app.run_id', $1, true)`, [ctx.runId]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}

async function seedRun(t: Seeded, suffix: string) {
  const project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,$3,'P')`,
    [t.tenantId, t.companyId, `proj-${suffix}`],
  );
  const agent = await one(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, allowed_tools, model_routes, created_by)
     VALUES ($1,$2,$3,'Agent','Engineer','Do work',$4,ARRAY['catalog_search'],ARRAY['ollama:qwen3:4b'],$5)`,
    [t.tenantId, t.companyId, `agent-${suffix}`, `sha256:${'a'.repeat(64)}`, t.userId],
  );
  const task = await one(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, state, created_by) VALUES ($1,$2,$3,'T','running',$4)`,
    [t.tenantId, t.companyId, project, t.userId],
  );
  const run = await one(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by)
     VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','qwen3:4b','ollama-chat@1',$7,'{}',ARRAY['catalog_search'],$8)`,
    [
      t.tenantId,
      t.companyId,
      project,
      task,
      agent,
      `sha256:${'a'.repeat(64)}`,
      `run-${suffix}-${Math.random()}`,
      t.userId,
    ],
  );
  return { project, agent, task, run };
}

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  const r1 = await seedRun(a, 'one');
  const r2 = await seedRun(a, 'two');
  const r3 = await seedRun(b, 'beta');
  Object.assign(id, {
    run1: r1.run,
    task1: r1.task,
    agent1: r1.agent,
    run2: r2.run,
    task2: r2.task,
    agent2: r2.agent,
    run3: r3.run,
  });
  const second = await one(
    `INSERT INTO companies (tenant_id, slug, name) VALUES ($1,'second-co','Second')`,
    [a.tenantId],
  );
  id.otherCompanyProject = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'hidden-proj','Hidden')`,
    [a.tenantId, second],
  );
});
afterAll(async () => db.drop());

describe('worker role is bound to one run', () => {
  const ctx = () => ({ tenantId: a.tenantId, runId: id.run1! });

  it('sees only its own run, task and agent', async () => {
    await asWorker(ctx(), async (c) => {
      expect((await c.query(`SELECT id FROM agent_runs`)).rows).toEqual([{ id: id.run1 }]);
      expect((await c.query(`SELECT id FROM tasks`)).rows).toEqual([{ id: id.task1 }]);
      expect((await c.query(`SELECT id FROM agents`)).rows).toEqual([{ id: id.agent1 }]);
    });
  });
  it('cannot update another run or task in the same tenant', async () => {
    await asWorker(ctx(), async (c) => {
      expect(
        (await c.query(`UPDATE agent_runs SET output = 'x' WHERE id = $1`, [id.run2])).rowCount,
      ).toBe(0);
      expect(
        (await c.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [id.task2])).rowCount,
      ).toBe(0);
    });
  });
  it('cannot write events for another run', async () => {
    await asWorker(ctx(), async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type) VALUES ($1,$2,$3,1,'RUN_STARTED')`,
            [a.tenantId, a.companyId, id.run2],
          ),
        ),
      ).toBe('42501');
    });
  });
  it('cannot read anything with a run id from another tenant', async () => {
    await asWorker({ tenantId: a.tenantId, runId: id.run3! }, async (c) => {
      expect((await c.query(`SELECT * FROM agent_runs`)).rowCount).toBe(0);
      expect((await c.query(`SELECT * FROM applications`)).rowCount).toBe(0);
    });
  });
  it('sees nothing without a run context', async () => {
    await asWorker({ tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT * FROM agent_runs`)).rowCount).toBe(0);
      expect((await c.query(`SELECT * FROM tasks`)).rowCount).toBe(0);
      expect((await c.query(`SELECT * FROM projects`)).rowCount).toBe(0);
    });
  });
  it('reads only its own company catalog', async () => {
    await asWorker(ctx(), async (c) => {
      const ids = (await c.query<{ id: string }>(`SELECT id FROM projects`)).rows.map((r) => r.id);
      expect(ids).not.toContain(id.otherCompanyProject);
    });
  });
  it('has no access to identity, tenancy or membership tables', async () => {
    for (const t of ['users', 'memberships', 'tenants', 'companies', 'idempotency_keys']) {
      await asWorker(ctx(), async (c) => {
        expect(await code(c.query(`SELECT * FROM ${t}`)), t).toBe('42501');
      });
    }
  });
  it('audits only as its own agent, never as a human', async () => {
    const audit = (actorType: string, actorId: string) =>
      asWorker(ctx(), (c) =>
        code(
          c.query(
            `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type, correlation_id) VALUES ($1,$2,$3,'x','run',gen_random_uuid())`,
            [a.tenantId, actorType, actorId],
          ),
        ),
      );
    expect(await audit('agent', id.agent1!)).toBeUndefined();
    expect(await audit('human', a.userId)).toBe('42501');
    expect(await audit('agent', id.agent2!)).toBe('42501');
  });
  it('cannot move its task to accepted via a forged human transition', async () => {
    await asWorker(ctx(), async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, run_id, correlation_id) VALUES ($1,$2,$3,'in_review','accepted','human',$4,'x',$5,gen_random_uuid())`,
            [a.tenantId, a.companyId, id.task1, a.userId, id.run1],
          ),
        ),
      ).toBe('42501');
    });
  });
  it('cannot change run identity columns (column grants)', async () => {
    await asWorker(ctx(), async (c) => {
      expect(await code(c.query(`UPDATE agent_runs SET agent_id = $1`, [id.agent2]))).toBe('42501');
    });
  });
  it('database refuses illegal or worker-forbidden task transitions', async () => {
    await asWorker(ctx(), async (c) => {
      expect(await code(c.query(`UPDATE tasks SET state = 'accepted'`))).toBe('23514'); // running>accepted is illegal for anyone
    });
    await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [id.task1]);
    try {
      await asWorker(ctx(), async (c) => {
        expect(await code(c.query(`UPDATE tasks SET state = 'accepted'`))).toBe('42501'); // legal for humans only
      });
    } finally {
      await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [id.task1]);
      await db.su.query(`UPDATE tasks SET state = 'running' WHERE id = $1`, [id.task1]);
    }
    await asWorker(ctx(), async (c) => {
      expect((await c.query(`UPDATE tasks SET state = 'in_review'`)).rowCount).toBe(1);
    });
  });
});
