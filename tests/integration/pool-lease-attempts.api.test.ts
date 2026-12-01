import pg from 'pg';
import request from 'supertest';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  RunLeaseAttempts,
  WorkerPoolIssued,
  WorkerPoolJob,
  WorkerPoolJobRenewed,
  WorkerPoolJobStopRecorded,
} from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED } from '@aicos/domain';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, type ApiClient, type TestUser } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0162: what is known after a private worker's lease ends. Every lease of a pool job is
 * recorded by the platform (attempt, last granted deadline, renewals, how it ended); a worker's
 * stop report is kept apart, append-only, one per attempt, whenever it arrives, and never
 * extends a lease or carries a result; only the run's verified publication event settles what
 * exists on the provider. Real PostgreSQL, Keycloak tokens and the HTTPS pool endpoints; the run
 * has no platform worker, so jobs are placed and their verified publication event recorded by
 * the test as the platform worker would (the full worker path is in
 * pool-lease-attempts-recovery.api.test.ts).
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
const poolPost = (path: string, body: object) => request(native.publicUrl).post(path).send(body);
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const VERSION = PRIVATE_WORKER_REQUIRED;
const env = { POOL_HEARTBEAT_LIMIT_PER_MIN: '5000', POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000' };

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

async function pool(name: string) {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  const token = issued.token ?? '';
  await poolPost('/v1/worker-pools/heartbeat', { version: VERSION })
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  return { id: issued.id, token };
}
const asPool = (token: string) => ({
  lease: async () => {
    const r = await poolPost('/v1/worker-pools/jobs/lease', {
      version: VERSION,
      waitSeconds: 0,
    }).set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    return WorkerPoolJob.parse(r.body);
  },
  renew: (jobId: string, leaseId: string) =>
    poolPost(`/v1/worker-pools/jobs/${jobId}/renew`, { leaseId }).set(
      'Authorization',
      `Bearer ${token}`,
    ),
  result: (jobId: string, leaseId: string) =>
    poolPost(`/v1/worker-pools/jobs/${jobId}/result`, {
      leaseId,
      result: { status: 'published' },
    }).set('Authorization', `Bearer ${token}`),
  stopped: (jobId: string, body: Record<string, unknown>) =>
    poolPost(`/v1/worker-pools/jobs/${jobId}/stopped`, body).set(
      'Authorization',
      `Bearer ${token}`,
    ),
});

async function agent(slug: string, workerPoolId: string) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Change it.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function queuedRun(agentId: string, title: string) {
  const t = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        { title, description: 'Do it.', acceptanceCriteria: ['Done'] },
        h,
      )
      .expect(201)
  ).body;
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  const started = await alice.post(`/v1/tasks/${t.id}/runs`, { agentId }, h);
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  return AgentRun.parse(started.body).id;
}
/** Places the run's publication job, as the platform worker would. */
async function placePublish(runId: string, poolId: string, seq = 4) {
  const [r] = await q<{ id: string }>(
    `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
     VALUES ($1, $2, $3, $4, $5, 'publish', '{}'::jsonb) RETURNING id`,
    [tenant, p.company, poolId, runId, seq],
  );
  return r!.id;
}
/** The platform's own lease runs out (as it would 60 s after the last renewal). */
const runOut = (jobId: string) =>
  q(`UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [jobId]);
const jobRow = async (jobId: string) =>
  (
    await q(
      `SELECT status, attempts, lease_id, lease_expires_at, finished_at, result FROM pool_jobs WHERE id = $1`,
      [jobId],
    )
  )[0];
const attemptRows = (jobId: string) =>
  q(`SELECT * FROM pool_job_attempts WHERE job_id = $1 ORDER BY attempt`, [jobId]);
const timeline = async (runId: string, user: TestUser = 'alice@alpha.test') => {
  const path = `/v1/agent-runs/${runId}/lease-attempts`;
  const legacy = await (await api.as(user)).get(path, h).expect(200);
  const rust = await client(native.publicUrl, user).get(path, h).expect(200);
  expect(rust.body).toEqual(legacy.body);
  expect(rust.headers.etag).toBe(legacy.headers.etag);
  return RunLeaseAttempts.parse(rust.body);
};

/** A pool and its engineer of their own, so no test leases another test's leftover job. */
async function fresh(slug: string) {
  const pl = await pool(slug);
  return { pl, agentId: await agent(slug, pl.id) };
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { env });
  native = await startNative(db.runtimeUrl, { ...env, WORKER_POOLS_ENABLED: 'true' });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'lease-attempts');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'lease-attempts-other') };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 4,
        maxToolCalls: 4,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('private worker lease history (ADR-0162)', () => {
  it('a renewal lost in transit, then a lost claim recovered by the next attempt: one late stop report, the current lease unchanged, one verified pull request', async () => {
    const { pl: shared, agentId } = await fresh('lost-claim');
    const runId = await queuedRun(agentId, 'Publish after a lost claim');
    const jobId = await placePublish(runId, shared.id);
    const w = asPool(shared.token);

    // Attempt 1: leased, then a renewal the platform grants but whose answer never arrives.
    const a1 = await w.lease();
    expect(a1).toMatchObject({ jobId, attempt: 1 });
    const granted = WorkerPoolJobRenewed.parse((await w.renew(jobId, a1.leaseId).expect(200)).body);
    expect(Date.parse(granted.leaseExpiresAt)).toBeGreaterThan(Date.parse(a1.leaseExpiresAt));
    // A healthy held lease needs no explaining.
    expect(await timeline(runId)).toEqual({ jobs: [], jobCount: 1, truncated: false });

    // The worker is partitioned (between branch and pull request creation); the platform's
    // lease runs out and no stop report has arrived.
    await runOut(jobId);
    let t = await timeline(runId);
    expect(t.jobs).toHaveLength(1);
    expect(t.jobs[0]).toMatchObject({
      jobId,
      kind: 'publish',
      attempts: 1,
      historyComplete: true,
      publication: null,
      externalEffect: 'unverified',
    });
    expect(t.jobs[0]?.timeline).toEqual([
      expect.objectContaining({
        attempt: 1,
        renewalsGranted: 1,
        grantedUntil: expect.any(String),
        lease: 'ran_out',
        stop: 'unconfirmed',
        workerStop: null,
      }),
    ]);

    // Attempt 2 (the next worker) recovers and answers; the platform records the verified
    // pull request it found instead of opening another.
    const a2 = await w.lease();
    expect(a2).toMatchObject({ jobId, attempt: 2 });
    await w.result(jobId, a2.leaseId).expect(204);
    await q(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,5,'PR_OPENED',$4)`,
      [
        tenant,
        p.company,
        runId,
        JSON.stringify({
          url: 'https://github.com/acme/insights/pull/7',
          number: 7,
          headSha: 'a'.repeat(40),
          treeSha: 'b'.repeat(40),
          branch: 'aicos/run-lost-claim',
          recovered: true,
          workerPool: true,
        }),
      ],
    );
    const before = await jobRow(jobId);
    const attemptsBefore = await attemptRows(jobId);
    expect(attemptsBefore.map((a) => [a.attempt, a.ended_as])).toEqual([
      [1, 'lease_ran_out'],
      [2, 'completed'],
    ]);

    // The old worker reconnects and reports attempt 1 — twice, after recovery.
    const report = {
      leaseId: a1.leaseId,
      reason: 'lease_expired',
      confirmedLeaseExpiresAt: a1.leaseExpiresAt,
      mutations: [
        { method: 'commitToNewBranch', acknowledged: true },
        { method: 'openPullRequest', acknowledged: false },
      ],
      version: VERSION,
    };
    expect(
      WorkerPoolJobStopRecorded.parse((await w.stopped(jobId, report).expect(200)).body),
    ).toEqual({ outcome: 'recorded' });
    expect((await w.stopped(jobId, report).expect(200)).body).toEqual({ outcome: 'duplicate' });
    expect(
      (await w.stopped(jobId, { ...report, mutations: [], reason: 'renewal_refused' }).expect(200))
        .body,
    ).toEqual({ outcome: 'duplicate' });
    // One historical observation; the job, its current lease and its attempts are unchanged.
    expect(await q(`SELECT * FROM pool_job_stop_reports WHERE job_id = $1`, [jobId])).toHaveLength(
      1,
    );
    expect(await jobRow(jobId)).toEqual(before);
    expect(await attemptRows(jobId)).toEqual(attemptsBefore);
    // The old lease stays lost: the report revived nothing.
    await w.renew(jobId, a1.leaseId).expect(409);
    await w.result(jobId, a1.leaseId).expect(409);

    t = await timeline(runId);
    const [job] = t.jobs;
    expect(job).toMatchObject({ attempts: 2, status: 'completed', externalEffect: 'verified' });
    expect(job?.publication).toEqual({
      outcome: 'pull_request',
      place: { seq: 5, position: expect.any(Number), pageAfter: -1 },
      number: 7,
      url: 'https://github.com/acme/insights/pull/7',
      branch: 'aicos/run-lost-claim',
      headSha: 'a'.repeat(40),
      verified: true,
      recovered: true,
      conflictKind: null,
    });
    const [first, second] = job?.timeline ?? [];
    expect(first).toMatchObject({ attempt: 1, lease: 'ran_out', stop: 'reported' });
    // The platform granted a renewal the worker never confirmed: the two stay apart.
    expect(first?.grantedUntil).toBe(new Date(granted.leaseExpiresAt).toISOString());
    expect(first?.workerStop).toEqual({
      reason: 'lease_expired',
      confirmedUntil: new Date(a1.leaseExpiresAt).toISOString(),
      mutations: report.mutations,
      workerVersion: VERSION,
      receivedAt: expect.any(String),
      leaseHeldAtReceipt: false,
    });
    expect(Date.parse(first?.workerStop?.confirmedUntil ?? '')).toBeLessThan(
      Date.parse(first?.grantedUntil ?? ''),
    );
    expect(second).toMatchObject({
      attempt: 2,
      lease: 'completed',
      stop: 'not_applicable',
      workerStop: null,
    });
    // No duplicate pull request.
    expect(
      await q(`SELECT 1 FROM run_events WHERE run_id = $1 AND type = 'PR_OPENED'`, [runId]),
    ).toHaveLength(1);
  });

  it('a worker that never reconnects: the lease ran out, the stop stays unconfirmed and the effect unverified', async () => {
    const { pl: shared, agentId } = await fresh('never-back');
    const runId = await queuedRun(agentId, 'Never reconnects');
    const jobId = await placePublish(runId, shared.id);
    const a1 = await asPool(shared.token).lease();
    await runOut(jobId);
    const [job] = (await timeline(runId)).jobs;
    expect(job?.externalEffect).toBe('unverified');
    expect(job?.timeline).toEqual([
      expect.objectContaining({
        attempt: 1,
        lease: 'ran_out',
        stop: 'unconfirmed',
        workerStop: null,
      }),
    ]);
    // It ran out when the platform's own lease did (here before its last granted deadline).
    expect(Date.parse(job?.timeline[0]?.endedAt ?? '')).toBeLessThanOrEqual(
      Date.parse(job?.timeline[0]?.grantedUntil ?? ''),
    );
    // Nothing leased it again: the platform's row still names attempt 1's lease.
    expect(await jobRow(jobId)).toMatchObject({
      status: 'leased',
      attempts: 1,
      lease_id: a1.leaseId,
    });
  });

  it('a report while the lease is still held is kept and changes nothing; it cannot be rewritten', async () => {
    const { pl: shared, agentId } = await fresh('while-held');
    const runId = await queuedRun(agentId, 'Report while held');
    const jobId = await placePublish(runId, shared.id);
    const w = asPool(shared.token);
    const a1 = await w.lease();
    const before = await jobRow(jobId);
    await w
      .stopped(jobId, {
        leaseId: a1.leaseId,
        reason: 'lease_expired',
        confirmedLeaseExpiresAt: a1.leaseExpiresAt,
        mutations: [],
      })
      .expect(200);
    expect(await jobRow(jobId)).toEqual(before);
    const [job] = (await timeline(runId)).jobs;
    expect(job?.timeline[0]).toMatchObject({
      lease: 'held',
      stop: 'reported',
      workerStop: { leaseHeldAtReceipt: true, mutations: [], workerVersion: null },
    });
    await expect(
      q(`UPDATE pool_job_stop_reports SET reason = 'renewal_refused' WHERE job_id = $1`, [jobId]),
    ).rejects.toThrow();
    await expect(
      q(`DELETE FROM pool_job_stop_reports WHERE job_id = $1`, [jobId]),
    ).rejects.toThrow();
    // The member role cannot write either table.
    const runtime = new pg.Client({ connectionString: db.runtimeUrl });
    await runtime.connect();
    try {
      await expect(
        runtime.query(`UPDATE pool_job_attempts SET renewals = 9 WHERE job_id = $1`, [jobId]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query(`DELETE FROM pool_job_stop_reports WHERE job_id = $1`, [jobId]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await runtime.end();
    }
  });

  it('refuses reports for another pool’s job, an unknown lease, a bad token or a malformed body', async () => {
    const { pl: shared, agentId } = await fresh('refused');
    const runId = await queuedRun(agentId, 'Refused reports');
    const jobId = await placePublish(runId, shared.id);
    const a1 = await asPool(shared.token).lease();
    const ok = {
      leaseId: a1.leaseId,
      reason: 'lease_expired',
      confirmedLeaseExpiresAt: null,
      mutations: [],
    };
    const other = await pool('Other pool');
    await asPool(other.token).stopped(jobId, ok).expect(404);
    await asPool(shared.token)
      .stopped(jobId, { ...ok, leaseId: '00000000-0000-4000-8000-000000000000' })
      .expect(404);
    await asPool('aicos_pool_not-a-real-token').stopped(jobId, ok).expect(401);
    await poolPost(`/v1/worker-pools/jobs/${jobId}/stopped`, ok).expect(401);
    const bad = async (body: Record<string, unknown>) =>
      expect((await asPool(shared.token).stopped(jobId, body).expect(400)).body.code).toBe(
        'validation_failed',
      );
    await bad({ ...ok, extra: true });
    await bad({ ...ok, reason: 'bored' });
    await bad({ ...ok, mutations: [{ method: 'deleteRepository', acknowledged: true }] });
    await bad({
      ...ok,
      mutations: Array.from({ length: 21 }, () => ({
        method: 'openPullRequest',
        acknowledged: true,
      })),
    });
    expect(await q(`SELECT 1 FROM pool_job_stop_reports WHERE job_id = $1`, [jobId])).toHaveLength(
      0,
    );
  });

  it('only members of the run’s tenant read the timeline', async () => {
    const { pl: shared, agentId } = await fresh('readers');
    const runId = await queuedRun(agentId, 'Readers');
    const jobId = await placePublish(runId, shared.id);
    await asPool(shared.token).lease();
    await runOut(jobId);
    expect((await timeline(runId, 'carol@alpha.test')).jobs).toHaveLength(1); // auditor (run.read)
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/agent-runs/${runId}/lease-attempts`, bh)
      .expect(404);
    const cross = await client(native.publicUrl, 'bob@beta.test').get(
      `/v1/agent-runs/${runId}/lease-attempts`,
      h,
    );
    expect([403, 404]).toContain(cross.status);
    expect(cross.body.jobs).toBeUndefined();
  });
});

it('records a private worker failure once under the active lease', async () => {
  const { pl, agentId } = await fresh('failed-attempt');
  const id = await placePublish(await queuedRun(agentId, 'Failed attempt'), pl.id);
  const leased = await asPool(pl.token).lease();
  const report = {
    leaseId: leased.leaseId,
    errorType: 'ProviderError',
    message: 'fixture unavailable',
    retryable: true,
  };
  const path = '/v1/worker-pools/jobs/' + id + '/fail';
  await poolPost(path, report)
    .set('Authorization', 'Bearer ' + pl.token)
    .expect(204);
  await poolPost(path, report)
    .set('Authorization', 'Bearer ' + pl.token)
    .expect(409);
  expect((await jobRow(id)).status).toBe('failed');
});
