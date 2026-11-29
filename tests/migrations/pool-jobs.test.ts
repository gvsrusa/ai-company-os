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
 * 0030_pool_jobs (RUN-012, ADR-0046): pool jobs are inserted and followed by the run-bound worker
 * for its own run and pool only, leased and answered only through the token definer functions
 * (own pool only, once, under an unexpired lease), and expire after three leases.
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
const pool = (s: Seeded, token: string) =>
  one(
    `INSERT INTO worker_pools (tenant_id, company_id, name, task_queue, token_sha256, created_by)
     VALUES ($1,$2,'Pool',$3,$4,$5)`,
    [s.tenantId, s.companyId, `pool-${randomUUID()}`, sha(token), s.userId],
  );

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

/** As the platform worker: run-bound role, committed unless the callback throws. */
async function asWorker<T>(runId: string, tenantId: string, fn: (c: pg.Client) => Promise<T>) {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
      [tenantId, runId],
    );
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}

const insertJob = (s: Seeded, runId: string, poolId: string, seq = 1) =>
  asWorker(runId, s.tenantId, async (c) =>
    c
      .query<{ id: string }>(
        `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
         VALUES ($1,$2,$3,$4,$5,'model_step',$6) RETURNING id`,
        [s.tenantId, s.companyId, poolId, runId, seq, JSON.stringify({ hello: 'pool' })],
      )
      .then((r) => r.rows[0]!.id),
  );

/** As the API calls them: app_runtime with no tenant or user context. */
async function anon<T>(text: string, params: unknown[]): Promise<T[]> {
  const c = new pg.Client({ connectionString: db.runtimeUrl });
  await c.connect();
  try {
    return (await c.query(text, params)).rows as T[];
  } finally {
    await c.end();
  }
}
interface Lease {
  pool_id: string;
  job_id: string | null;
  lease_id: string | null;
  kind: string | null;
  input: unknown;
  attempt: number | null;
}
const lease = (token: string) =>
  anon<Lease>(`SELECT * FROM auth.worker_pool_lease($1, 'v1', 'unknown')`, [sha(token)]);
const report = (
  token: string,
  jobId: string,
  leaseId: string | null,
  action: 'renew' | 'complete' | 'fail',
) =>
  anon<{ pool_id: string; outcome: string; lease_expires_at: Date | null }>(
    `SELECT * FROM auth.worker_pool_job_report($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      sha(token),
      jobId,
      leaseId,
      action,
      action === 'complete' ? JSON.stringify({ ok: true }) : null,
      action === 'fail' ? 'ProviderError' : null,
      action === 'fail' ? 'boom' : null,
      action === 'fail' ? false : null,
    ],
  );
const status = async (id: string) =>
  (
    await db.su.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM pool_jobs WHERE id = $1`,
      [id],
    )
  ).rows[0]!;
const expireLease = (id: string) =>
  db.su.query(`UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [
    id,
  ]);

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  ids.pool = await pool(a, 'token-a');
  ids.pool2 = await pool(a, 'token-a2');
  ids.betaPool = await pool(b, 'token-b');
  ids.run = await seedRun(a, 'r1', ids.pool);
  ids.run2 = await seedRun(a, 'r2', ids.pool);
  ids.run3 = await seedRun(a, 'r3', ids.pool);
  ids.platformRun = await seedRun(a, 'r4', null);
  ids.betaRun = await seedRun(b, 'r5', ids.betaPool);
});
afterAll(async () => db.drop());

describe('pool_jobs: run-bound worker', () => {
  it("inserts jobs only for its own run, the run's pool and company", async () => {
    // Another pool of the same company, or a run without a pool: refused by the policy.
    expect(await sqlState(insertJob(a, ids.run!, ids.pool2!))).toBe('42501');
    expect(await sqlState(insertJob(a, ids.platformRun!, ids.pool!))).toBe('42501');
    // A job naming another run than the worker's own.
    expect(
      await sqlState(
        asWorker(ids.run!, a.tenantId, (c) =>
          c.query(
            `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
             VALUES ($1,$2,$3,$4,1,'model_step','{}')`,
            [a.tenantId, a.companyId, ids.pool, ids.run2],
          ),
        ),
      ),
    ).toBe('42501');
    ids.job = await insertJob(a, ids.run!, ids.pool!);
    // One open job per run.
    expect(await sqlState(insertJob(a, ids.run!, ids.pool!, 2))).toBe('23505');
    // Only its own run's jobs are visible; it can never write a result.
    await asWorker(ids.run2!, a.tenantId, async (c) => {
      expect((await c.query(`SELECT 1 FROM pool_jobs`)).rowCount).toBe(0);
    });
    expect(
      await sqlState(
        asWorker(ids.run!, a.tenantId, (c) =>
          c.query(`UPDATE pool_jobs SET result = '{"ok":true}'`),
        ),
      ),
    ).toBe('42501');
  });

  it('members read metadata only; other tenants see nothing', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id, status, kind FROM pool_jobs`);
      expect(r.rows.map((x) => x.id)).toEqual([ids.job]);
      expect(await sqlState(c.query(`SELECT input FROM pool_jobs`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(c.query(`SELECT result FROM pool_jobs`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect((await c.query(`SELECT 1 FROM pool_jobs`)).rowCount).toBe(0);
    });
    // Without a tenant context, and with the definer flag set by the caller: nothing.
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      await c.query(`SELECT set_config('app.definer', 'pool-jobs', true)`);
      expect((await c.query(`SELECT 1 FROM pool_jobs`)).rowCount).toBe(0);
    });
  });
});

describe('lease and report definer functions', () => {
  it('lease only the token’s own pool; report only under its own unexpired lease, once', async () => {
    // Another pool (same company, other tenant) and an unknown token get nothing.
    expect(await lease('token-a2')).toEqual([expect.objectContaining({ job_id: null })]);
    expect(await lease('token-b')).toEqual([expect.objectContaining({ job_id: null })]);
    expect(await lease('no-such-token')).toEqual([]);
    const [l] = await lease('token-a');
    expect(l).toMatchObject({
      pool_id: ids.pool,
      job_id: ids.job,
      kind: 'model_step',
      input: { hello: 'pool' },
      attempt: 1,
    });
    // Leased: not leased again while the lease runs.
    expect(await lease('token-a')).toEqual([expect.objectContaining({ job_id: null })]);
    // Other pools cannot touch it; a wrong lease id is refused.
    expect((await report('token-a2', ids.job!, l!.lease_id, 'complete'))[0]!.outcome).toBe(
      'not_found',
    );
    expect((await report('token-b', ids.job!, l!.lease_id, 'complete'))[0]!.outcome).toBe(
      'not_found',
    );
    expect(await report('no-such-token', ids.job!, l!.lease_id, 'complete')).toEqual([]);
    expect((await report('token-a', ids.job!, randomUUID(), 'complete'))[0]!.outcome).toBe(
      'lease_lost',
    );
    const renewed = (await report('token-a', ids.job!, l!.lease_id, 'renew'))[0]!;
    expect(renewed.outcome).toBe('accepted');
    expect(renewed.lease_expires_at).toBeInstanceOf(Date);
    expect((await report('token-a', ids.job!, l!.lease_id, 'complete'))[0]!.outcome).toBe(
      'accepted',
    );
    // Exactly once.
    expect((await report('token-a', ids.job!, l!.lease_id, 'complete'))[0]!.outcome).toBe(
      'finished',
    );
    expect((await report('token-a', ids.job!, l!.lease_id, 'fail'))[0]!.outcome).toBe('finished');
    expect(await status(ids.job!)).toEqual({ status: 'completed', attempts: 1 });
    // A finished job never changes, even for the owner.
    expect(
      await sqlState(
        db.su.query(`UPDATE pool_jobs SET status = 'queued' WHERE id = $1`, [ids.job]),
      ),
    ).toBe('23514');
  });

  it('an expired lease is leased again, at most three times, then the job expires', async () => {
    const job = await insertJob(a, ids.run2!, ids.pool!);
    const first = (await lease('token-a'))[0]!;
    expect(first).toMatchObject({ job_id: job, attempt: 1 });
    await expireLease(job);
    // A result under an expired lease is refused.
    expect((await report('token-a', job, first.lease_id, 'complete'))[0]!.outcome).toBe(
      'lease_lost',
    );
    const second = (await lease('token-a'))[0]!;
    expect(second).toMatchObject({ job_id: job, attempt: 2 });
    expect(second.lease_id).not.toBe(first.lease_id);
    await expireLease(job);
    expect((await lease('token-a'))[0]).toMatchObject({ job_id: job, attempt: 3 });
    await expireLease(job);
    expect((await lease('token-a'))[0]).toMatchObject({ job_id: null });
    const r = await db.su.query(
      `SELECT status, attempts, error_type, error_message FROM pool_jobs WHERE id = $1`,
      [job],
    );
    expect(r.rows[0]).toMatchObject({
      status: 'expired',
      attempts: 3,
      error_type: 'PoolJobExpired',
    });
  });

  it('a cancelled job is never leased and refuses results', async () => {
    const job = await insertJob(a, ids.run3!, ids.pool!);
    const l = (await lease('token-a'))[0]!;
    expect(l.job_id).toBe(job);
    // As the API does when the run is cancelled (committed).
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      const r = await c.query(
        `UPDATE pool_jobs SET status = 'cancelled', lease_expires_at = NULL, finished_at = now()
         WHERE run_id = $1 AND status IN ('queued','leased')`,
        [ids.run3],
      );
      expect(r.rowCount).toBe(1);
      await c.query('COMMIT');
    });
    expect((await report('token-a', job, l.lease_id, 'complete'))[0]!.outcome).toBe('cancelled');
    expect((await lease('token-a'))[0]).toMatchObject({ job_id: null });
  });

  it('a revoked pool token leases and reports nothing', async () => {
    const job = await insertJob(b, ids.betaRun!, ids.betaPool!);
    const l = (await lease('token-b'))[0]!;
    expect(l.job_id).toBe(job);
    await db.su.query(
      `UPDATE worker_pools SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE id = $1`,
      [ids.betaPool, b.userId],
    );
    expect(await lease('token-b')).toEqual([]);
    expect(await report('token-b', job, l.lease_id, 'complete')).toEqual([]);
  });
});

describe('pool hardening (0038)', () => {
  it('the run-bound worker cannot set a lease id or a retry verdict', async () => {
    for (const set of [`lease_id = gen_random_uuid()`, `retryable = true`])
      expect(
        await sqlState(
          asWorker(ids.run3!, a.tenantId, (c) => c.query(`UPDATE pool_jobs SET ${set}`)),
        ),
        set,
      ).toBe('42501');
    // What it still needs (re-queue, expire, cancel) remains.
    expect(
      await sqlState(
        asWorker(ids.run3!, a.tenantId, (c) =>
          c.query(`UPDATE pool_jobs SET status = status, error_type = error_type`),
        ),
      ),
    ).toBeUndefined();
  });

  it('members may only cancel an open job (0041)', async () => {
    const job = await insertJob(a, ids.run3!, ids.pool!, 20);
    const l = (await lease('token-a'))[0]!;
    expect(l.job_id).toBe(job);
    const asMember = (text: string) =>
      asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
        const r = await c.query(text, [job]);
        await c.query('COMMIT');
        return r;
      });
    // Re-queueing a leased job or forging a lease expiry is refused by the policy.
    for (const set of [
      `status = 'queued', lease_expires_at = NULL`,
      `lease_expires_at = now() + interval '1 day'`,
    ])
      expect(await sqlState(asMember(`UPDATE pool_jobs SET ${set} WHERE id = $1`)), set).toBe(
        '42501',
      );
    expect(await status(job)).toMatchObject({ status: 'leased' });
    // Another tenant's member matches no row.
    const other = await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, (c) =>
      c.query(
        `UPDATE pool_jobs SET status = 'cancelled', lease_expires_at = NULL, finished_at = now()
           WHERE id = $1`,
        [job],
      ),
    );
    expect(other.rowCount).toBe(0);
    // Cancelling remains, once; a finished job is no longer updatable by members.
    const cancel = `UPDATE pool_jobs SET status = 'cancelled', lease_expires_at = NULL,
                           finished_at = now() WHERE id = $1`;
    expect((await asMember(cancel)).rowCount).toBe(1);
    expect(await status(job)).toMatchObject({ status: 'cancelled' });
    expect((await asMember(cancel)).rowCount).toBe(0);
  });

  it('a lease records the pool as seen at most once per 5 seconds', async () => {
    const seen = async () =>
      (
        await db.su.query<{ last_seen_at: Date; last_version: string }>(
          `SELECT last_seen_at, last_version FROM worker_pools WHERE id = $1`,
          [ids.pool2],
        )
      ).rows[0]!;
    await db.su.query(
      `UPDATE worker_pools SET last_seen_at = now() - interval '1 minute' WHERE id = $1`,
      [ids.pool2],
    );
    await lease('token-a2');
    const first = await seen();
    expect(Date.now() - first.last_seen_at.getTime()).toBeLessThan(5_000);
    await lease('token-a2');
    await lease('token-a2');
    expect((await seen()).last_seen_at).toEqual(first.last_seen_at);
    // A new version is recorded at once.
    await anon(`SELECT * FROM auth.worker_pool_lease($1, 'v2', 'unknown')`, [sha('token-a2')]);
    expect((await seen()).last_version).toBe('v2');
    // Malformed or unknown tokens still return nothing.
    expect(await anon(`SELECT * FROM auth.worker_pool_lease('x', 'v1', 'unknown')`, [])).toEqual(
      [],
    );
    expect(await lease('no-such-token')).toEqual([]);
    // ADR-0129: a version verdict outside the policy's three values leases nothing.
    for (const status of ['bogus', ''])
      expect(
        await anon(`SELECT * FROM auth.worker_pool_lease($1, 'v1', $2)`, [sha('token-a2'), status]),
      ).toEqual([]);
    // Both versions this pool's worker reported are recorded (ADR-0129).
    const versions = await db.su.query<{ version: string }>(
      `SELECT version FROM worker_pool_versions WHERE pool_id = $1 ORDER BY version`,
      [ids.pool2],
    );
    expect(versions.rows.map((r) => r.version)).toEqual(['v1', 'v2']);
  });
});
