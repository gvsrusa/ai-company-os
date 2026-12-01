import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  RunPoolTimeline,
  WorkerPoolIssued,
  WorkerPoolJob,
} from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED } from '@aicos/domain';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient, type TestUser } from '../support/api.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0196: durable phase timings of private pool jobs. One run's path (queued → leased →
 * renewed → completed → observed by the hosted activity) is read back from the database alone,
 * also after the API restarts; each phase says who observed it, and a worker's own claim (its
 * stop report) is labeled worker-reported with the worker's clock kept apart. A lease that runs
 * out three times shows its expiry; a pickup timeout shows that the job waited for pickup. Real
 * PostgreSQL, Keycloak tokens, Temporal, platform worker and the HTTPS pool endpoints; the pool is
 * a sequence of plain HTTP requests driven by the test.
 */
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const VERSION = PRIVATE_WORKER_REQUIRED;
const env = { POOL_HEARTBEAT_LIMIT_PER_MIN: '5000', POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000' };
const taskQueue = `pool-timeline-${randomUUID()}`;

let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const scriptedOutcome = (content: string) => ({
  ok: true,
  adapter: { id: 'scripted-test@1', provider: 'test', model: 'scripted' },
  response: { content, toolCalls: [], promptTokens: 3, completionTokens: 2, durationMs: 1 },
  latencyMs: 1,
});

async function pool(name: string) {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  const token = issued.token ?? '';
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: VERSION })
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  return { id: issued.id, token };
}
const asPool = (token: string) => ({
  lease: (waitSeconds = 0) =>
    api.anon
      .post('/v1/worker-pools/jobs/lease', { version: VERSION, waitSeconds })
      .set('Authorization', `Bearer ${token}`),
  renew: (jobId: string, leaseId: string) =>
    api.anon
      .post(`/v1/worker-pools/jobs/${jobId}/renew`, { leaseId })
      .set('Authorization', `Bearer ${token}`),
  result: (jobId: string, leaseId: string, result: object) =>
    api.anon
      .post(`/v1/worker-pools/jobs/${jobId}/result`, { leaseId, result })
      .set('Authorization', `Bearer ${token}`),
  stopped: (jobId: string, body: Record<string, unknown>) =>
    api.anon
      .post(`/v1/worker-pools/jobs/${jobId}/stopped`, body)
      .set('Authorization', `Bearer ${token}`),
});
async function leaseNext(token: string, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = await asPool(token).lease(2);
    if (r.status === 200) return WorkerPoolJob.parse(r.body);
    expect(r.status).toBe(204);
    if (Date.now() > until) throw new Error('no job was dispatched to the pool');
  }
}

async function agent(slug: string, workerPoolId: string) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Analyst',
          instructions: 'Answer in one short sentence.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function startRun(
  agentId: string,
  title: string,
  headers: Record<string, string> = {},
  who: ApiClient = alice,
) {
  const t = (
    await who
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        { title, description: 'Answer briefly.', acceptanceCriteria: ['One sentence'] },
        h,
      )
      .expect(201)
  ).body;
  await who
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  const started = await who.post(`/v1/tasks/${t.id}/runs`, { agentId }, { ...h, ...headers });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  return AgentRun.parse(started.body).id;
}
const finished = (id: string) =>
  waitForRun(alice, tenant, id, (r) => r.state !== 'queued' && r.state !== 'running').then((r) =>
    AgentRun.parse(r),
  );
const timeline = async (runId: string, user: TestUser = 'alice@alpha.test') =>
  RunPoolTimeline.parse(
    (await (await api.as(user)).get(`/v1/agent-runs/${runId}/pool-timeline`, h).expect(200)).body,
  );
const metrics = async () => (await fetch(api.managementUrl + '/metrics')).text();
const sample = (text: string, series: string) => {
  const line = text.split('\n').find((l) => l.startsWith(series + ' '));
  return line ? Number(line.slice(series.length + 1)) : 0;
};

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue, env: { ...env, WORKER_POOLS_ENABLED: 'true' } });
  // The platform worker has no scripted model: `test:scripted` can only be served by a pool.
  worker = await startTestWorker(db, taskQueue, modelRegistry(OLLAMA), { poolPickupSeconds: 3 });
  alice = await api.as('alice@alpha.test');
  const carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'pool-timeline');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'pool-timeline-other') };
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
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('private pool job phases (ADR-0196)', () => {
  it('one run: queued → leased → renewed → completed → observed, in order, after an API restart; auditor reads, other tenant 404', async () => {
    const pl = await pool('timeline-fast');
    const agentId = await agent('timeline-fast', pl.id);
    const requestId = randomUUID();
    const runId = await startRun(agentId, 'Timeline run', { 'X-Request-Id': requestId });
    const job = await leaseNext(pl.token);
    expect(job).toMatchObject({ kind: 'model_step', attempt: 1 });
    await asPool(pl.token).renew(job.jobId, job.leaseId).expect(200);
    await asPool(pl.token)
      .result(job.jobId, job.leaseId, scriptedOutcome('From the pool.'))
      .expect(204);
    expect((await finished(runId)).state).toBe('succeeded');

    const t = await timeline(runId);
    // The run's correlation id is the request that queued it, on the run and on every phase.
    expect(t.correlationId).toBe(requestId);
    expect(t.jobCount).toBe(1);
    const [j] = t.jobs;
    expect(j).toMatchObject({ jobId: job.jobId, kind: 'model_step', status: 'completed' });
    expect(j!.historyComplete).toBe(true);
    expect(j!.phases.map((ph) => [ph.phase, ph.attempt, ph.observer, ph.source])).toEqual([
      ['queued', null, 'hosted_activity', 'platform'],
      ['leased', 1, 'pool_api', 'platform'],
      ['renewed', 1, 'pool_api', 'platform'],
      ['completed', 1, 'pool_api', 'platform'],
      ['observed', 1, 'hosted_activity', 'platform'],
    ]);
    for (const ph of j!.phases) {
      expect(ph.correlationId).toBe(requestId);
      expect(ph.workerReportedAt).toBeNull();
    }
    const at = j!.phases.map((ph) => Date.parse(ph.at));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const observed = j!.phases.at(-1)!;
    expect(observed.detail).toBe('completed');
    expect(observed.polls).toBeGreaterThanOrEqual(1);
    expect(observed.durationMs).toBeGreaterThanOrEqual(0);
    expect(j!.waits.pickupMs).toBe(j!.phases[1]!.durationMs);
    expect(j!.waits.leaseHeldMs).toBe(j!.phases[3]!.durationMs);
    expect(j!.waits.observationLagMs).toBe(observed.durationMs);
    // The phase rows themselves carry the job id (effect id) and the correlation id.
    const rows = await q<{ phase: string; job_id: string; correlation_id: string }>(
      `SELECT phase, job_id, correlation_id FROM pool_job_phases WHERE run_id = $1 ORDER BY at, id`,
      [runId],
    );
    expect(rows.every((r) => r.job_id === job.jobId && r.correlation_id === requestId)).toBe(true);

    // Metrics: bounded labels, no ids.
    const m = await metrics();
    expect(sample(m, 'aicos_pool_job_pickup_wait_seconds_count{kind="model_step"}')).toBe(1);
    expect(
      sample(m, 'aicos_pool_job_lease_held_seconds_count{kind="model_step",outcome="completed"}'),
    ).toBe(1);
    expect(
      sample(m, 'aicos_pool_job_completion_observation_lag_seconds_count{kind="model_step"}'),
    ).toBe(1);
    expect(sample(m, 'aicos_pool_job_renewals_total{kind="model_step"}')).toBe(1);
    expect(m).toMatch(/^aicos_pool_activity_slots_waiting\{state="queued"\} \d+$/m);
    expect(m).not.toContain(runId);
    expect(m).not.toContain(job.jobId);
    expect(m).not.toContain(tenant);

    // After a restart the same path is read back from the database alone.
    await api.restart();
    expect(await timeline(runId)).toEqual(t);
    expect(
      sample(await metrics(), 'aicos_pool_job_pickup_wait_seconds_count{kind="model_step"}'),
    ).toBe(1);
    // Auditor (run.read) reads it; another tenant does not see the run.
    expect(await timeline(runId, 'carol@alpha.test')).toEqual(t);
    await bob.get(`/v1/agent-runs/${runId}/pool-timeline`, bh).expect(404);
    const cross = await bob.get(`/v1/agent-runs/${runId}/pool-timeline`, h);
    expect([403, 404]).toContain(cross.status);
  }, 120_000);

  it('a job nobody leases waited for pickup: pickup_timeout (no_worker) by the hosted activity, then cancelled', async () => {
    const pl = await pool('timeline-unleased');
    const agentId = await agent('timeline-unleased', pl.id);
    const runId = await startRun(agentId, 'Unleased run');
    const run = await finished(runId);
    expect(run.state).toBe('failed');
    expect(run.failureReason).toMatch(/pool_offline/);
    const [j] = (await timeline(runId)).jobs;
    expect(j!.phases.map((ph) => [ph.phase, ph.observer, ph.detail])).toEqual([
      ['queued', 'hosted_activity', null],
      ['pickup_timeout', 'hosted_activity', 'no_worker'],
      ['cancelled', 'hosted_activity', null],
    ]);
    expect(j!.phases[1]!.durationMs).toBeGreaterThanOrEqual(3000);
    expect(j!.waits).toEqual({
      pickupMs: j!.phases[1]!.durationMs,
      leaseHeldMs: null,
      observationLagMs: null,
    });
    expect(
      sample(await metrics(), 'aicos_pool_job_pickup_timeouts_total{reason="no_worker"}'),
    ).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('leases that run out: expiry phases, a refused renewal, and a worker-reported stop kept apart from the platform clock', async () => {
    const pl = await pool('timeline-expiry');
    const w = asPool(pl.token);
    // A run on a task queue no platform worker polls (it stays queued); the job is placed as
    // the platform worker would place it.
    const agentId = await agent('timeline-expiry', pl.id);
    const idle = await startRustApi(db, { env });
    let runId: string;
    try {
      runId = await startRun(agentId, 'Expiring run', {}, await idle.as('alice@alpha.test'));
    } finally {
      await idle.close();
    }
    const [placed] = await q<{ id: string }>(
      `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
       VALUES ($1, $2, $3, $4, 40, 'publish', '{}'::jsonb) RETURNING id`,
      [tenant, p.company, pl.id, runId],
    );
    const jobId = placed!.id;
    const runOut = () =>
      q(`UPDATE pool_jobs SET lease_expires_at = clock_timestamp() WHERE id = $1`, [jobId]);
    const lease = async (attempt: number) => {
      const r = await w.lease();
      expect(r.status).toBe(200);
      const leased = WorkerPoolJob.parse(r.body);
      expect(leased).toMatchObject({ jobId, attempt });
      return leased;
    };

    const a1 = await lease(1);
    await runOut();
    await lease(2);
    // The old lease's renewal is refused (lease_lost), recorded once per attempt.
    await w.renew(jobId, a1.leaseId).expect(409);
    await w.renew(jobId, a1.leaseId).expect(409);
    // A renewal under a lease id that is not one of the job's attempts grants nothing either.
    await w.renew(jobId, randomUUID()).expect(409);
    // Another pool's token cannot touch the job at all: nothing is recorded.
    const other = await pool('timeline-other');
    await asPool(other.token).renew(jobId, a1.leaseId).expect(404);
    // The first worker reports it stopped; its confirmed deadline is its own clock.
    const claimed = '2020-01-01T00:00:00.000Z';
    await w
      .stopped(jobId, {
        leaseId: a1.leaseId,
        reason: 'lease_expired',
        confirmedLeaseExpiresAt: claimed,
        mutations: [],
        version: VERSION,
      })
      .expect(200);
    await runOut();
    await lease(3);
    await runOut();
    // The third lease ran out: the next poll expires the job.
    expect((await w.lease()).status).toBe(204);

    const t = await timeline(runId);
    const j = t.jobs.find((x) => x.jobId === jobId)!;
    expect(j.status).toBe('expired');
    expect(j.historyComplete).toBe(true);
    expect(j.phases.map((ph) => [ph.phase, ph.attempt, ph.observer, ph.source, ph.detail])).toEqual(
      [
        ['queued', null, 'platform', 'platform', null],
        ['leased', 1, 'pool_api', 'platform', null],
        ['lease_ran_out', 1, 'pool_api', 'platform', null],
        ['leased', 2, 'pool_api', 'platform', null],
        ['renewal_refused', 1, 'pool_api', 'platform', 'lease_lost'],
        ['renewal_refused', null, 'pool_api', 'platform', 'lease_lost'],
        ['worker_stopped', 1, 'pool_api', 'worker', 'lease_expired'],
        ['lease_ran_out', 2, 'pool_api', 'platform', null],
        ['leased', 3, 'pool_api', 'platform', null],
        ['lease_ran_out', 3, 'pool_api', 'platform', null],
        ['expired', null, 'pool_api', 'platform', 'lease_limit'],
      ],
    );
    const stop = j.phases.find((ph) => ph.phase === 'worker_stopped')!;
    expect(stop.workerReportedAt).toBe(claimed);
    expect(stop.at).not.toBe(claimed);
    // Only the worker's own claim carries a worker clock.
    expect(j.phases.filter((ph) => ph.workerReportedAt !== null)).toEqual([stop]);
    // Lease ids are never exposed.
    expect(JSON.stringify(t)).not.toContain(a1.leaseId);

    const m = await metrics();
    expect(sample(m, 'aicos_pool_job_lease_expiries_total{kind="publish"}')).toBe(3);
    expect(
      sample(m, 'aicos_pool_job_renewals_refused_total{reason="lease_lost"}'),
    ).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it('only the platform writes phases: members cannot, the run-bound worker only for its own run', async () => {
    const [someJob] = await q<{ id: string; run_id: string }>(
      `SELECT id, run_id FROM pool_jobs WHERE tenant_id = $1 AND run_id IS NOT NULL LIMIT 1`,
      [tenant],
    );
    const runtime = new pg.Client({ connectionString: db.runtimeUrl });
    await runtime.connect();
    try {
      await expect(
        runtime.query(`SELECT auth.pool_job_observed($1, 'observed', 1, NULL)`, [someJob!.id]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query(`INSERT INTO pool_job_phases (tenant_id) VALUES ($1)`, [tenant]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await runtime.end();
    }
    const wk = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await wk.connect();
    try {
      await wk.query('BEGIN');
      // Scoped to another run of the tenant: the job is not its own, nothing is recorded.
      await wk.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
        [tenant, randomUUID()],
      );
      const r = await wk.query<{ ok: boolean }>(
        `SELECT auth.pool_job_observed($1, 'observed', 1, NULL) AS ok`,
        [someJob!.id],
      );
      expect(r.rows[0]!.ok).toBe(false);
      await expect(
        wk.query(`INSERT INTO pool_job_phases (tenant_id) VALUES ($1)`, [tenant]),
      ).rejects.toThrow(/permission denied/);
      await wk.query('ROLLBACK');
    } finally {
      await wk.end();
    }
    // Phase rows never change.
    await expect(
      q(`UPDATE pool_job_phases SET detail = 'x' WHERE job_id = $1`, [someJob!.id]),
    ).rejects.toThrow();
  });
});
