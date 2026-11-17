import { createHash, randomUUID } from 'node:crypto';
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
 * 0016_worker_pools constraints (RUN-012, ADR-0035): generated queue and token digest formats,
 * terminal revocation, the member role never reading the digest, composite pool references from
 * agents and runs, the heartbeat definer function (active pools only), and the run-bound worker
 * reading only its own run's pool.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const ids: Record<string, string> = {};
const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;
const pool = (s: Seeded, token: string, queue = `pool-${randomUUID()}`) =>
  one(
    `INSERT INTO worker_pools (tenant_id, company_id, name, task_queue, token_sha256, created_by)
     VALUES ($1,$2,'Pool',$3,$4,$5)`,
    [s.tenantId, s.companyId, queue, sha(token), s.userId],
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

async function seedRun(s: Seeded, slug: string, poolId: string | null) {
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
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by, worker_pool_id)
     VALUES ($1,$2,$3,'A','E','x',$4,'{ollama:m}',$5,$6)`,
    [...t, `a-${slug}`, `sha256:${'a'.repeat(64)}`, s.userId, poolId],
  );
  return one(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, model_routes, worker_pool_id)
     VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','m','x',$7,'{}','{}',$8,'{ollama:m}',$9)`,
    [...t, project, task, agent, `sha256:${'a'.repeat(64)}`, `wf-${slug}`, s.userId, poolId],
  );
}

// Committed, as the API calls it (no tenant or user context).
async function heartbeat(token: string, version = 'v1') {
  const c = new pg.Client({ connectionString: db.runtimeUrl });
  await c.connect();
  try {
    return (
      await c.query<{ pool_id: string; tenant_id: string; task_queue: string }>(
        `SELECT * FROM auth.worker_pool_heartbeat($1, $2)`,
        [sha(token), version],
      )
    ).rows;
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  ids.pool = await pool(a, 'token-a');
  ids.other = await pool(a, 'token-a2');
  ids.betaPool = await pool(b, 'token-b');
  ids.run = await seedRun(a, 'r1', ids.pool);
  ids.betaRun = await seedRun(b, 'r2', ids.betaPool);
});
afterAll(async () => db.drop());

describe('worker_pools', () => {
  it('requires a generated queue name, a sha256 digest and unique tokens', async () => {
    expect(await sqlState(pool(a, 'x', 'agent-runs'))).toBe('23514');
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO worker_pools (tenant_id, company_id, name, task_queue, token_sha256, created_by)
           VALUES ($1,$2,'P',$3,'plain-token',$4)`,
          [a.tenantId, a.companyId, `pool-${randomUUID()}`, a.userId],
        ),
      ),
    ).toBe('23514');
    expect(await sqlState(pool(a, 'token-a'))).toBe('23505');
  });

  it('keeps its queue and token; revocation is terminal and needs who and when', async () => {
    expect(
      await sqlState(
        db.su.query(`UPDATE worker_pools SET task_queue = $1 WHERE id = $2`, [
          `pool-${randomUUID()}`,
          ids.other,
        ]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(`UPDATE worker_pools SET status = 'revoked' WHERE id = $1`, [ids.other]),
      ),
    ).toBe('23514');
    await db.su.query(
      `UPDATE worker_pools SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE id = $1`,
      [ids.other, a.userId],
    );
    expect(
      await sqlState(
        db.su.query(
          `UPDATE worker_pools SET status = 'active', revoked_at = NULL, revoked_by = NULL WHERE id = $1`,
          [ids.other],
        ),
      ),
    ).toBe('23514');
    expect(
      await sqlState(db.su.query(`DELETE FROM worker_pools WHERE id = $1`, [ids.other])),
    ).toBeDefined();
  });

  it('members never read the token digest; tenants are isolated', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id FROM worker_pools`);
      expect(r.rows.map((x) => x.id).sort()).toEqual([ids.pool, ids.other].sort());
      expect(await sqlState(c.query(`SELECT token_sha256 FROM worker_pools`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await sqlState(c.query(`UPDATE worker_pools SET name = 'x' WHERE id = $1`, [ids.pool])),
      ).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT 1 FROM worker_pools`)).rowCount).toBe(0);
    });
  });

  it('agents reference only a pool of their own company', async () => {
    expect(
      await sqlState(
        db.su.query(`UPDATE agents SET worker_pool_id = $1 WHERE company_id = $2`, [
          ids.betaPool,
          a.companyId,
        ]),
      ),
    ).toBe('23503');
  });
});

describe('heartbeat definer function', () => {
  it('records last seen and version for an active pool token only', async () => {
    const rows = await heartbeat('token-a', 'aicos-private-worker/0.1.0');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pool_id: ids.pool, tenant_id: a.tenantId });
    const r = await db.su.query<{ last_seen_at: Date; last_version: string }>(
      `SELECT last_seen_at, last_version FROM worker_pools WHERE id = $1`,
      [ids.pool],
    );
    expect(r.rows[0]!.last_version).toBe('aicos-private-worker/0.1.0');
    expect(r.rows[0]!.last_seen_at).toBeInstanceOf(Date);
    expect(await heartbeat('token-a2')).toEqual([]); // revoked
    expect(await heartbeat('no-such-token')).toEqual([]);
    expect(await heartbeat('token-a', '')).toEqual([]);
  });

  it('is the only way to reach pools without a tenant context', async () => {
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      expect((await c.query(`SELECT 1 FROM worker_pools`)).rowCount).toBe(0);
    });
    // The definer flag set by a caller does not open the owner-only policies to app_runtime.
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      await c.query(`SELECT set_config('app.definer', 'pool-heartbeat', true)`);
      expect((await c.query(`SELECT 1 FROM worker_pools`)).rowCount).toBe(0);
    });
  });
});

describe('run-bound worker access', () => {
  it("reads only its own run's pool, never the digest, and cannot change it", async () => {
    await asWorker(ids.run!, a.tenantId, async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id, task_queue, status FROM worker_pools`);
      expect(r.rows.map((x) => x.id)).toEqual([ids.pool]);
      expect(await sqlState(c.query(`SELECT token_sha256 FROM worker_pools`))).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(c.query(`UPDATE worker_pools SET status = 'revoked'`))).toBe('42501');
    });
    await asWorker(ids.betaRun!, b.tenantId, async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id FROM worker_pools`);
      expect(r.rows.map((x) => x.id)).toEqual([ids.betaPool]);
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(c.query(`UPDATE agent_runs SET worker_pool_id = NULL`))).toBe('42501');
    });
  });
});
