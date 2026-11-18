import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0034_model_quality (RUN-009, ADR-0034): review outcomes per run and route; tenant isolated,
 * insert-only for the runtime role, one outcome per run, worker has no access, route and
 * outcome constrained.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const runs: Record<string, string> = {};
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;

async function seedRun(s: Seeded, slug: string) {
  const t = [s.tenantId, s.companyId];
  const project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,$3,'P')`,
    [...t, `p-${slug}`],
  );
  const task = await one(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'T',$4)`,
    [...t, project, s.userId],
  );
  const agent = await one(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,$3,'A','E','x',$4,'{ollama:m}',$5)`,
    [...t, `a-${slug}`, `sha256:${'a'.repeat(64)}`, s.userId],
  );
  return one(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, model_routes)
     VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','m','x',$7,'{}','{}',$8,'{ollama:m}')`,
    [...t, project, task, agent, `sha256:${'a'.repeat(64)}`, `wf-${slug}`, s.userId],
  );
}
const insert = (s: Seeded, runId: string, route = 'ollama:m', outcome = 'accepted') =>
  asRuntime(db.runtimeUrl, { userId: s.userId, tenantId: s.tenantId }, (c) =>
    sqlState(
      c.query(
        `INSERT INTO model_quality_stats (tenant_id, company_id, run_id, route, outcome, reviewed_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [s.tenantId, s.companyId, runId, route, outcome, s.userId],
      ),
    ),
  );

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, `mq-a-${randomUUID().slice(0, 6)}`);
  b = await seedTenant(db.su, `mq-b-${randomUUID().slice(0, 6)}`);
  runs.a = await seedRun(a, 'a');
  runs.b = await seedRun(b, 'b');
}, 60_000);
afterAll(async () => db?.drop());

const su = (s: Seeded, runId: string) =>
  db.su.query(
    `INSERT INTO model_quality_stats (tenant_id, company_id, run_id, route, outcome, reviewed_by)
     VALUES ($1,$2,$3,'ollama:m','accepted',$4)`,
    [s.tenantId, s.companyId, runId, s.userId],
  );
const asA = <T>(fn: (c: pg.Client) => Promise<T>) =>
  asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, fn);

describe('model_quality_stats', () => {
  it('accepts a member insert and constrains outcome and route', async () => {
    expect(await insert(a, runs.a!)).toBeUndefined();
    expect(await insert(a, runs.a!, 'ollama:m', 'maybe')).toBe('23514');
    expect(await insert(a, runs.a!, 'not a route')).toBe('23514');
    // A tenant cannot attribute a run of another tenant (RLS / composite FK).
    expect(await insert(b, runs.a!)).toBeDefined();
  });

  it('records one outcome per run', async () => {
    await su(a, runs.a!);
    expect(await sqlState(su(a, runs.a!))).toBe('23505');
  });

  it('is isolated by tenant', async () => {
    await su(b, runs.b!);
    const seen = (s: Seeded, tenantId = s.tenantId) =>
      asRuntime(db.runtimeUrl, { userId: s.userId, tenantId }, async (c) =>
        (await c.query(`SELECT run_id FROM model_quality_stats`)).rows.map((r) => r.run_id),
      );
    expect(await seen(a)).toEqual([runs.a]);
    expect(await seen(b)).toEqual([runs.b]);
    expect(await seen(b, a.tenantId)).toEqual([]);
  });

  it('is insert-only for the runtime role and immutable for everyone', async () => {
    expect(
      await asA((c) => sqlState(c.query(`UPDATE model_quality_stats SET outcome = 'rework'`))),
    ).toBe('42501');
    expect(await asA((c) => sqlState(c.query(`DELETE FROM model_quality_stats`)))).toBe('42501');
    expect(
      await sqlState(db.su.query(`UPDATE model_quality_stats SET outcome = 'rework'`)),
    ).toBeDefined();
  });
});
