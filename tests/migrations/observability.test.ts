import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgUrl } from '../support/env.js';
import { createTestDatabase, seedTenant, type Seeded, type TestDatabase } from '../support/db.js';

/**
 * 0027_observability (NFR-008, NFR-011; ADR-0043): run and approval-request correlation ids
 * (a run's request always carries the run's id), platform loop heartbeats behind definer
 * functions with a fixed component list, and an aggregate-only operational metrics function.
 */
let db: TestDatabase;
let a: Seeded;
const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

async function client(role: string) {
  const c = new pg.Client({ connectionString: pgUrl(role, db.name) });
  await c.connect();
  return c;
}

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'obs');
});
afterAll(async () => db.drop());

describe('0027 observability', () => {
  it('adds nullable correlation ids (earlier rows are never given an invented one)', async () => {
    const r = await db.su.query(
      `SELECT table_name, is_nullable, data_type FROM information_schema.columns
        WHERE column_name = 'correlation_id' AND table_name IN ('agent_runs', 'approval_requests')
        ORDER BY table_name`,
    );
    expect(r.rows).toEqual([
      { table_name: 'agent_runs', is_nullable: 'YES', data_type: 'uuid' },
      { table_name: 'approval_requests', is_nullable: 'YES', data_type: 'uuid' },
    ]);
  });

  it('copies the run’s correlation id onto a run’s approval request; a person’s keeps its own', async () => {
    const proj = await db.su.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P') RETURNING id`,
      [a.tenantId, a.companyId],
    );
    const task = await db.su.query<{ id: string }>(
      `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'t',$4) RETURNING id`,
      [a.tenantId, a.companyId, proj.rows[0]!.id, a.userId],
    );
    const agent = await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'agent-one','Ag','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [a.tenantId, a.companyId, `sha256:${'a'.repeat(64)}`, a.userId],
    );
    const runCorr = '11111111-1111-4111-8111-111111111111';
    const run = await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, correlation_id)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x','wf-obs','{}','{}',$7,$8) RETURNING id`,
      [
        a.tenantId,
        a.companyId,
        proj.rows[0]!.id,
        task.rows[0]!.id,
        agent.rows[0]!.id,
        `sha256:${'a'.repeat(64)}`,
        a.userId,
        runCorr,
      ],
    );
    const insert = (runId: string | null, by: string, type: string, corr: string, n: string) =>
      db.su.query<{ correlation_id: string }>(
        `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, run_id, reason, policy_version, required_approvals, approver_role, expires_at, correlation_id)
         VALUES ($1,$2,'pull_request.merge',$3,'sha256:' || repeat($4, 64),$5,$6,$7,'r',0,1,'admin',now() + interval '1 hour',$8)
         RETURNING correlation_id`,
        [a.tenantId, a.companyId, JSON.stringify({ n }), n, type, by, runId, corr],
      );
    const forged = '22222222-2222-4222-8222-222222222222';
    expect(
      (await insert(run.rows[0]!.id, agent.rows[0]!.id, 'agent', forged, '1')).rows[0]!
        .correlation_id,
    ).toBe(runCorr);
    expect((await insert(null, a.userId, 'human', forged, '2')).rows[0]!.correlation_id).toBe(
      forged,
    );
    // app_runtime cannot rewrite it afterwards (no column grant).
    const rt = await client('app_runtime');
    try {
      expect(await code(rt.query(`UPDATE approval_requests SET correlation_id = NULL`))).toBe(
        '42501',
      );
      expect(await code(rt.query(`UPDATE agent_runs SET correlation_id = NULL`))).toBe('42501');
    } finally {
      await rt.end();
    }
  });

  it('heartbeats accept only known components and are reachable only through definer functions', async () => {
    expect(await code(db.su.query(`SELECT auth.record_heartbeat('cron')`))).toBe('23514');
    await db.su.query(`SELECT auth.record_heartbeat('outbox_relay')`);
    await db.su.query(`SELECT auth.record_heartbeat('outbox_relay')`);
    expect((await db.su.query(`SELECT component FROM auth.component_heartbeats`)).rows).toEqual([
      { component: 'outbox_relay' },
    ]);
    const rt = await client('app_runtime');
    const wk = await client('aicos_worker');
    try {
      expect(await code(rt.query(`SELECT * FROM auth.component_heartbeats`))).toBe('42501');
      expect(
        await code(
          rt.query(`INSERT INTO auth.component_heartbeats VALUES ('outbox_relay', now())`),
        ),
      ).toBe('42501');
      await rt.query(`SELECT auth.record_heartbeat('reconciliation_scheduler')`);
      expect(await code(wk.query(`SELECT auth.record_heartbeat('outbox_relay')`))).toBe('42501');
      expect(await code(wk.query(`SELECT * FROM auth.operational_metrics()`))).toBe('42501');
      const m = (await rt.query(`SELECT * FROM auth.operational_metrics()`)).rows[0];
      expect(m.relay_last_success_at).toBeInstanceOf(Date);
      expect(m.scheduler_last_success_at).toBeInstanceOf(Date);
    } finally {
      await rt.end();
      await wk.end();
    }
  });
});
