import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgUrl } from '../support/env.js';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0015_model_routing constraints (RUN-003, RUN-007..011): ordered agent routes, policy cost and
 * routing fields with sandbox network fixed to 'none', model endpoints (https or loopback only,
 * tenant isolated), the run-bound worker's narrow endpoint read and statistics insert, and the
 * MODEL_FALLBACK event type.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const ids: Record<string, string> = {};
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;
const endpoint = (s: Seeded, alias: string, baseUrl = 'https://llm.example/v1') =>
  db.su.query<{ id: string }>(
    `INSERT INTO model_endpoints (tenant_id, company_id, alias, base_url, price_per_1k_prompt_micros, price_per_1k_completion_micros, created_by)
     VALUES ($1,$2,$3,$4,10,20,$5) RETURNING id`,
    [s.tenantId, s.companyId, alias, baseUrl, s.userId],
  );

async function asWorker<T>(runId: string, tenantId: string, fn: (c: pg.Client) => Promise<T>) {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
      [tenantId, runId],
    );
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}

async function seedRun(s: Seeded, routes: string[], slug: string) {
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
     VALUES ($1,$2,$3,'A','E','x',$4,$5,$6)`,
    [...t, `a-${slug}`, `sha256:${'a'.repeat(64)}`, routes, s.userId],
  );
  return one(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, model_routes)
     VALUES ($1,$2,$3,$4,$5,1,$6,'x','y','x',$7,'{}','{}',$8,$9)`,
    [...t, project, task, agent, `sha256:${'a'.repeat(64)}`, `wf-${slug}`, s.userId, routes],
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  ids.local = (await endpoint(a, 'local', 'http://127.0.0.1:11434/v1')).rows[0]!.id;
  ids.other = (await endpoint(a, 'other')).rows[0]!.id;
  ids.betaLocal = (await endpoint(b, 'local')).rows[0]!.id;
  ids.run = await seedRun(a, ['openai-compatible:local:qwen3:4b', 'ollama:qwen3:4b'], 'r1');
  ids.betaRun = await seedRun(b, ['openai-compatible:local:m'], 'r2');
});
afterAll(async () => db.drop());

describe('ordered model routes and policy fields', () => {
  it('requires 1-5 distinct, well-formed agent routes', async () => {
    const insert = (routes: unknown) =>
      db.su.query(
        `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
         VALUES ($1,$2,'bad-routes','A','E','x',$3,$4,$5)`,
        [a.tenantId, a.companyId, `sha256:${'a'.repeat(64)}`, routes, a.userId],
      );
    expect(await sqlState(insert([]))).toBe('23514');
    expect(await sqlState(insert(['ollama:a', 'ollama:a']))).toBe('23514');
    expect(await sqlState(insert(['no-colon']))).toBe('23514');
    expect(await sqlState(insert(['a:1', 'a:2', 'a:3', 'a:4', 'a:5', 'a:6']))).toBe('23514');
  });

  it('accepts only "none" as sandbox network and known routing modes', async () => {
    const policy = (extra: string) =>
      db.su.query(
        `INSERT INTO execution_policies (tenant_id, company_id, max_steps, max_tool_calls, max_total_tokens, max_duration_seconds, updated_by${extra})`,
        [a.tenantId, a.companyId, a.userId],
      );
    expect(await sqlState(policy(`, sandbox_network) VALUES ($1,$2,1,1,1000,10,$3,'egress'`))).toBe(
      '23514',
    );
    expect(await sqlState(policy(`, routing) VALUES ($1,$2,1,1,1000,10,$3,'random'`))).toBe(
      '23514',
    );
    expect(await sqlState(policy(`, max_cost_micros) VALUES ($1,$2,1,1,1000,10,$3,-1`))).toBe(
      '23514',
    );
  });

  it('accepts MODEL_FALLBACK run events', async () => {
    await db.su.query(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
       VALUES ($1,$2,$3,0,'MODEL_FALLBACK','{"from":"a:m","to":"b:m","reason":"down"}')`,
      [a.tenantId, a.companyId, ids.run],
    );
  });
});

describe('model endpoints', () => {
  it('allows https anywhere and plain http only on loopback', async () => {
    for (const u of ['http://api.example.com/v1', 'ftp://x', 'https://u:p@x/v1', 'http://10.0.0.1'])
      expect(await sqlState(endpoint(a, 'bad', u)), u).toBe('23514');
    expect(await sqlState(endpoint(a, 'bad', 'http://localhost:8000/v1'))).toBeUndefined();
    expect(await sqlState(endpoint(a, 'local'))).toBe('23505');
  });

  it('keeps company and alias; isolates tenants; members cannot touch other columns', async () => {
    expect(
      await sqlState(
        db.su.query(`UPDATE model_endpoints SET alias = 'renamed' WHERE id = $1`, [ids.other]),
      ),
    ).toBe('23514');
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id FROM model_endpoints ORDER BY alias`);
      expect(r.rows.map((x) => x.id)).not.toContain(ids.betaLocal);
      expect(r.rowCount).toBeGreaterThanOrEqual(2);
      expect(
        await sqlState(
          c.query(`UPDATE model_endpoints SET company_id = $1 WHERE id = $2`, [
            b.companyId,
            ids.other,
          ]),
        ),
      ).toBe('42501');
    });
    // A user of another tenant with a forged tenant context sees nothing.
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT 1 FROM model_endpoints`)).rowCount).toBe(0);
    });
  });
});

describe('run-bound worker access', () => {
  it("reads only endpoints its run's routes name, in its run's company", async () => {
    await asWorker(ids.run!, a.tenantId, async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id FROM model_endpoints`);
      expect(r.rows.map((x) => x.id)).toEqual([ids.local]);
    });
    // Same alias in another tenant: only that tenant's run sees its own endpoint.
    await asWorker(ids.betaRun!, b.tenantId, async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id FROM model_endpoints`);
      expect(r.rows.map((x) => x.id)).toEqual([ids.betaLocal]);
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(c.query(`UPDATE model_endpoints SET base_url = 'https://evil'`))).toBe(
        '42501',
      );
    });
  });

  it('inserts call statistics only for its own run and routes, and cannot read them back', async () => {
    const stat = (c: pg.Client, run: string, route: string, company = a.companyId) =>
      c.query(
        `INSERT INTO model_call_stats (tenant_id, company_id, run_id, route, ok, latency_ms, cost_micros)
         VALUES ($1,$2,$3,$4,true,12,0)`,
        [a.tenantId, company, run, route],
      );
    await asWorker(ids.run!, a.tenantId, async (c) => {
      await stat(c, ids.run!, 'ollama:qwen3:4b');
      expect(await sqlState(c.query(`SELECT 1 FROM model_call_stats`))).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(stat(c, ids.run!, 'ollama:other'))).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(stat(c, ids.betaRun!, 'ollama:qwen3:4b'))).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(stat(c, ids.run!, 'ollama:qwen3:4b', b.companyId))).toBe('42501');
    });
    // Members read statistics (observed routing) but never write them.
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(stat(c, ids.run!, 'ollama:qwen3:4b'))).toBe('42501');
    });
  });

  it('records adapter_version but cannot change the authorization context or routes', async () => {
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect((await c.query(`UPDATE agent_runs SET adapter_version = 'v'`)).rowCount).toBe(1);
      expect(await sqlState(c.query(`UPDATE agent_runs SET authz_ctx = '{}'`))).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(c.query(`UPDATE agent_runs SET model_routes = '{x:y}'`))).toBe('42501');
    });
  });
});
