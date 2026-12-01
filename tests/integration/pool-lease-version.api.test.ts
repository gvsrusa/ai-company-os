import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  RunPreview,
  WorkerPool,
  WorkerPoolIssued,
  WorkerPoolJob,
  WorkerPoolList,
} from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED } from '@aicos/domain';
import { modelRegistry } from '../../apps/worker/src/models.js';
import {
  createPoolActivities,
  PoolJobError,
  type PoolActivities,
  type PoolDeps,
} from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { firstIssue, PoolModelInput } from '../../apps/worker/src/pool-contract.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, tokenFor, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startTestWorker, waitForRun } from '../support/runtime.js';
import { startOllamaStub, type OllamaStub } from '../support/ollama-stub.js';

/**
 * ADR-0129: a private pool job is matched to the worker that takes the lease. A worker of a
 * known-old release never leases a model step that carries the output allowance; inside the same
 * atomic claim it takes the next job it can do, and the skipped job keeps its attempts and is
 * marked as passed over. An unrecognized version still leases it (the worker-side refusal
 * decides), the run deadline still holds, a revoked pool leases nothing, a cancelled job is not
 * offered again. Readiness and the pool list judge every version seen in the online window.
 *
 * Real PostgreSQL, Keycloak tokens, the HTTPS lease endpoint, Temporal, the platform worker and
 * the in-process pool client; only the Ollama server is a stand-in so every model call is seen.
 * `api` has no platform worker on its queue (its runs stay queued and jobs are placed directly);
 * `wapi` dispatches to a real platform worker.
 */
let db: TestDatabase;
let api: RustTestApi;
let wapi: RustTestApi;
let poolUrl: string;
let alice: ApiClient; // owner (api)
let walice: ApiClient; // owner (wapi)
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let stub: OllamaStub;
const stops: (() => Promise<void>)[] = [];
const taskQueue = `pool-lease-version-${randomUUID()}`;
const idleQueue = `pool-lease-version-idle-${randomUUID()}`;
const ROUTE = 'ollama:stub';
const OLD = 'aicos-private-worker/0.2.0';
const NEW = PRIVATE_WORKER_REQUIRED;
const env = { POOL_HEARTBEAT_LIMIT_PER_MIN: '5000', POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000' };

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

async function pool(name: string) {
  return WorkerPoolIssued.parse(
    (
      await request(poolUrl)
        .post(`/v1/companies/${p.company}/worker-pools`)
        .set(h)
        .set('authorization', 'Bearer ' + (await tokenFor('alice@alpha.test')))
        .send({ name })
        .expect(201)
    ).body,
  );
}
const heartbeat = (token: string, version: string) =>
  request(poolUrl)
    .post('/v1/worker-pools/heartbeat')
    .send({ version })
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
const lease = (token: string, version: string, waitSeconds = 0) =>
  request(poolUrl)
    .post('/v1/worker-pools/jobs/lease')
    .send({ version, waitSeconds })
    .set('Authorization', `Bearer ${token}`);
async function leased(token: string, version: string) {
  const r = await lease(token, version);
  if (r.status === 204) return null;
  expect(r.status).toBe(200);
  return WorkerPoolJob.parse(r.body);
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
          instructions: 'Answer the task in one sentence. /no_think',
          allowedTools: ['task_details'],
          modelRoutes: [ROUTE],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function readyTask(title: string) {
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
  return t.id as string;
}
/** A queued run on `api` (no platform worker): its jobs are placed by the test. */
async function queuedRun(agentId: string, title: string) {
  const t = await readyTask(title);
  return AgentRun.parse((await alice.post(`/v1/tasks/${t}/runs`, { agentId }, h).expect(202)).body)
    .id;
}
/** Places one open job for a run, as the platform worker would (through the run fence). */
async function placeJob(
  runId: string,
  poolId: string,
  kind: 'model_step' | 'workspace_tool' | 'run_tests' | 'publish',
  input: Record<string, unknown>,
) {
  const [r] = await q<{ id: string }>(
    `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
     VALUES ($1, $2, $3, $4, 1, $5, $6) RETURNING id`,
    [tenant, p.company, poolId, runId, kind, JSON.stringify(input)],
  );
  return r!.id;
}
const modelInput = (allowance: boolean) => ({
  route: ROUTE,
  messages: [{ role: 'user', content: 'hi' }],
  ...(allowance ? { maxOutputTokens: 200 } : {}),
});
const job = async (id: string) =>
  (
    await q<{
      status: string;
      attempts: number;
      passed_over_version: string | null;
      passed_over_at: Date | null;
      leased_at: Date | null;
    }>(
      `SELECT status, attempts, passed_over_version, passed_over_at, leased_at
         FROM pool_jobs WHERE id = $1`,
      [id],
    )
  )[0]!;
const poolList = async (c: ApiClient = alice, hh = h) =>
  WorkerPoolList.parse(
    (await c.get(`/v1/companies/${p.company}/worker-pools`, hh).expect(200)).body,
  );
const preview = async (taskId: string, agentId: string) =>
  RunPreview.parse(
    (await alice.get(`/v1/tasks/${taskId}/run-preview?agentId=${agentId}`, h).expect(200)).body,
  );
const poolReasons = (r: { reasons: { code: string; blocking: boolean }[] }) =>
  r.reasons.filter((x) => x.code.startsWith('pool_'));

/** A pool worker as released before ADR-0119: it refuses the output allowance field. */
const LegacyPoolModelInput = PoolModelInput.omit({ maxOutputTokens: true }).strict();
function counted(deps: PoolDeps, legacy: boolean) {
  const current = createPoolActivities(deps);
  const calls = { model: 0 };
  const activities: PoolActivities = {
    ...current,
    async poolModelCall(raw, signal) {
      calls.model++;
      if (legacy) {
        const r = LegacyPoolModelInput.safeParse(raw);
        if (!r.success)
          throw new PoolJobError(
            'PoolInputInvalid',
            `invalid pool job input: ${firstIssue(r.error)}`,
          );
      }
      return current.poolModelCall(raw, signal);
    },
  };
  return { activities, calls };
}
function startClient(token: string, version: string, legacy: boolean) {
  const { activities, calls } = counted(
    { tenantId: tenant, modelFor: modelRegistry(stub.url), log: pino({ level: 'silent' }) },
    legacy,
  );
  const client = createPoolClient({
    apiUrl: poolUrl,
    token,
    version,
    activities,
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 1,
  });
  const polling = client.run();
  const stop = async () => {
    client.stop();
    await polling;
  };
  stops.push(stop);
  return { calls, stop };
}
async function until<T>(f: () => Promise<T | null | undefined | false>, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 250));
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: idleQueue, env });
  wapi = await startRustApi(db, { taskQueue, env });
  const native = await startNative(db.runtimeUrl, { ...env, WORKER_POOLS_ENABLED: 'true' });
  poolUrl = native.publicUrl;
  stops.push(() => stopNative(native.child));
  stub = await startOllamaStub(() => ({ content: 'Done.' }));
  stops.push(() => stub.close());
  alice = await api.as('alice@alpha.test');
  walice = await wapi.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'pool-lease-version');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'pool-lease-version-other') };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: [ROUTE],
        maxSteps: 4,
        maxToolCalls: 4,
        maxTotalTokens: 2000,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const worker = await startTestWorker(db, taskQueue, modelRegistry(stub.url), {
    poolPickupSeconds: 8,
  });
  stops.push(() => worker.stop());
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await api?.close();
  await wapi?.close();
  await db?.drop();
});

describe('the lease claim matches the job to the polling worker (ADR-0129)', () => {
  it('a known-old worker passes over a constrained model step and takes the next eligible job', async () => {
    const pl = await pool('Mixed claim');
    const a = await agent('lease-mixed', pl.id);
    await heartbeat(pl.token!, NEW);
    const constrained = await placeJob(
      await queuedRun(a, 'Constrained'),
      pl.id,
      'model_step',
      modelInput(true),
    );
    const eligible = await placeJob(await queuedRun(a, 'Eligible'), pl.id, 'workspace_tool', {
      tool: 'read_file',
      args: {},
    });
    // The old worker gets the younger, eligible job; the older constrained one stays queued.
    const got = await leased(pl.token!, OLD);
    expect(got).toMatchObject({ jobId: eligible, kind: 'workspace_tool', attempt: 1 });
    expect(await job(constrained)).toMatchObject({
      status: 'queued',
      attempts: 0,
      leased_at: null,
      passed_over_version: OLD,
    });
    // Nothing else for the old worker; passing over again consumes no attempt.
    expect(await leased(pl.token!, OLD)).toBeNull();
    expect((await job(constrained)).attempts).toBe(0);
    // The pool shows the job waiting, and both versions online.
    const shown = (await poolList()).items.find((x) => x.id === pl.id)!;
    const readHeaders = { ...h, authorization: 'Bearer ' + (await tokenFor('alice@alpha.test')) };
    const migrated = await request(poolUrl)
      .get('/v1/worker-pools/' + pl.id)
      .set(readHeaders)
      .expect(200);
    expect(migrated.body).toEqual(shown);
    const list = await request(poolUrl)
      .get('/v1/companies/' + p.company + '/worker-pools')
      .set(readHeaders)
      .expect(200);
    expect(WorkerPoolList.parse(list.body)).toEqual(await poolList());
    expect(shown.waitingJobs).toEqual([
      expect.objectContaining({ jobId: constrained, kind: 'model_step', passedOverVersion: OLD }),
    ]);
    expect(shown.onlineVersions.map((v) => [v.version, v.versionStatus]).sort()).toEqual(
      [
        [NEW, 'compatible'],
        [OLD, 'outdated'],
      ].sort(),
    );
    expect(shown.versionStatus).toBe('compatible');
    // The auditor reads the same; another tenant reads nothing.
    expect((await poolList(carol)).items.find((x) => x.id === pl.id)!.waitingJobs).toHaveLength(1);
    await bob.get(`/v1/companies/${p.company}/worker-pools`, bh).expect(404);
    await bob.get(`/v1/worker-pools/${pl.id}`, bh).expect(404);
    // A compatible worker receives it, once.
    expect(await leased(pl.token!, NEW)).toMatchObject({ jobId: constrained, attempt: 1 });
    expect(await leased(pl.token!, NEW)).toBeNull();
    expect(
      WorkerPool.parse((await alice.get(`/v1/worker-pools/${pl.id}`, h).expect(200)).body)
        .waitingJobs,
    ).toEqual([]);
  });

  it('concurrent old and compatible polls: each constrained job goes to the compatible worker exactly once', async () => {
    const pl = await pool('Concurrent claim');
    const a = await agent('lease-concurrent', pl.id);
    await heartbeat(pl.token!, NEW);
    const pairs: { constrained: string; eligible: string }[] = [];
    for (let i = 0; i < 4; i++)
      pairs.push({
        constrained: await placeJob(
          await queuedRun(a, `C${i}`),
          pl.id,
          'model_step',
          modelInput(true),
        ),
        eligible: await placeJob(await queuedRun(a, `E${i}`), pl.id, 'workspace_tool', {
          tool: 'read_file',
          args: {},
        }),
      });
    const byOld: string[] = [];
    const byNew: string[] = [];
    for (let i = 0; i < 4; i++) {
      const [o, n] = await Promise.all([leased(pl.token!, OLD), leased(pl.token!, NEW)]);
      if (o) byOld.push(o.jobId);
      if (n) byNew.push(n.jobId);
    }
    // Drain whatever is left with the compatible worker (it can do both kinds).
    for (;;) {
      const n = await leased(pl.token!, NEW);
      if (!n) break;
      byNew.push(n.jobId);
    }
    const constrained = pairs.map((x) => x.constrained);
    expect(byOld.filter((id) => constrained.includes(id))).toEqual([]);
    expect(byNew.filter((id) => constrained.includes(id)).sort()).toEqual([...constrained].sort());
    expect(byOld.length).toBeGreaterThan(0);
    expect(new Set([...byOld, ...byNew]).size).toBe(byOld.length + byNew.length);
    for (const id of constrained) expect((await job(id)).attempts).toBe(1);
  });

  it('an unrecognized version still leases a constrained step; a step without the allowance goes to any worker', async () => {
    const pl = await pool('Unknown claim');
    const a = await agent('lease-unknown', pl.id);
    await heartbeat(pl.token!, NEW);
    const plain = await placeJob(
      await queuedRun(a, 'Plain'),
      pl.id,
      'model_step',
      modelInput(false),
    );
    expect(await leased(pl.token!, OLD)).toMatchObject({ jobId: plain });
    expect((await job(plain)).passed_over_version).toBeNull();
    for (const v of ['acme-fork/7', `${PRIVATE_WORKER_REQUIRED}-rc.1`]) {
      const id = await placeJob(
        await queuedRun(a, `Unknown ${v}`),
        pl.id,
        'model_step',
        modelInput(true),
      );
      expect(await leased(pl.token!, v)).toMatchObject({ jobId: id, attempt: 1 });
      expect((await job(id)).passed_over_version).toBeNull();
    }
  });

  it('only old workers: no lease, no attempt, nothing leased at or after the deadline', async () => {
    const pl = await pool('Old only claim');
    const a = await agent('lease-old-deadline', pl.id);
    await heartbeat(pl.token!, NEW);
    const run = await queuedRun(a, 'Deadline');
    // The run started 117 s ago with a 120 s limit: its deadline is 3 s away.
    await q(
      `UPDATE agent_runs SET state = 'running', started_at = now() - interval '117 seconds' WHERE id = $1`,
      [run],
    );
    const id = await placeJob(run, pl.id, 'model_step', modelInput(true));
    for (let i = 0; i < 3; i++) expect(await leased(pl.token!, OLD)).toBeNull();
    const first = await job(id);
    expect(first).toMatchObject({ status: 'queued', attempts: 0, leased_at: null });
    expect(first.passed_over_version).toBe(OLD);
    await new Promise((r) => setTimeout(r, 3_500));
    expect(await leased(pl.token!, OLD)).toBeNull();
    const after = await job(id);
    expect(after).toMatchObject({ status: 'queued', attempts: 0, leased_at: null });
    // Past the deadline the job is no longer marked as waiting.
    expect(after.passed_over_at!.getTime()).toBe(first.passed_over_at!.getTime());
    // A compatible worker arriving late is refused by the deadline: it gets no work.
    expect(await leased(pl.token!, NEW)).toBeNull();
    expect((await job(id)).status).toBe('expired');
  });

  it('a cancelled job is neither offered nor shown as waiting; a revoked pool leases nothing', async () => {
    const pl = await pool('Cancel claim');
    const a = await agent('lease-cancel', pl.id);
    await heartbeat(pl.token!, NEW);
    const run = await queuedRun(a, 'Cancel while waiting');
    const id = await placeJob(run, pl.id, 'model_step', modelInput(true));
    expect(await leased(pl.token!, OLD)).toBeNull();
    expect((await poolList()).items.find((x) => x.id === pl.id)!.waitingJobs).toHaveLength(1);
    // Another tenant cannot cancel it; an auditor may not.
    await bob.post(`/v1/agent-runs/${run}/cancel`, {}, bh).expect(404);
    await carol.post(`/v1/agent-runs/${run}/cancel`, {}, h).expect(403);
    await alice.post(`/v1/agent-runs/${run}/cancel`, {}, h).expect(202);
    expect((await job(id)).status).toBe('cancelled');
    expect(await leased(pl.token!, NEW)).toBeNull();
    expect((await poolList()).items.find((x) => x.id === pl.id)!.waitingJobs).toEqual([]);

    // Revocation: neither worker leases, and nothing is marked as passed over afterwards.
    const id2 = await placeJob(
      await queuedRun(a, 'Before revoke'),
      pl.id,
      'model_step',
      modelInput(true),
    );
    await carol.post(`/v1/worker-pools/${pl.id}/revoke`, {}, h).expect(403);
    await bob.post(`/v1/worker-pools/${pl.id}/revoke`, {}, bh).expect(404);
    await alice.post(`/v1/worker-pools/${pl.id}/revoke`, {}, h).expect(200);
    await lease(pl.token!, OLD).expect(401);
    await lease(pl.token!, NEW).expect(401);
    expect(await job(id2)).toMatchObject({
      status: 'queued',
      attempts: 0,
      passed_over_version: null,
    });
    const revoked = (await poolList()).items.find((x) => x.id === pl.id)!;
    expect(revoked).toMatchObject({ status: 'revoked', onlineVersions: [], waitingJobs: [] });
  });

  it('readiness judges every version seen recently; versions per pool are bounded', async () => {
    const pl = await pool('Readiness');
    const a = await agent('lease-ready', pl.id);
    const t = await readyTask('Readiness');
    await heartbeat(pl.token!, OLD);
    const old = await preview(t, a);
    expect(old.ready).toBe(false);
    expect(old.workerPool).toMatchObject({ versionStatus: 'outdated', lastVersion: OLD });
    expect(poolReasons(old)).toEqual([
      expect.objectContaining({ code: 'pool_worker_outdated', blocking: true }),
    ]);
    // A compatible worker joins: not blocked, but the older one is named.
    await heartbeat(pl.token!, NEW);
    const mixed = await preview(t, a);
    expect(mixed.ready).toBe(true);
    expect(mixed.workerPool).toMatchObject({ versionStatus: 'compatible' });
    const reasons = poolReasons(mixed);
    expect(reasons).toEqual([
      expect.objectContaining({ code: 'pool_worker_versions_mixed', blocking: false }),
    ]);
    expect(
      (mixed.reasons.find((r) => r.code === 'pool_worker_versions_mixed') as { message: string })
        .message,
    ).toContain(OLD);
    // The old heartbeat is the LAST one, but a compatible worker is still online: not blocked.
    await heartbeat(pl.token!, OLD);
    const lastOld = await preview(t, a);
    expect(lastOld.workerPool).toMatchObject({ lastVersion: OLD, versionStatus: 'compatible' });
    expect(lastOld.ready).toBe(true);
    // Once the compatible worker has not been seen within the online window, it blocks again.
    await q(
      `UPDATE worker_pool_versions SET last_seen_at = now() - interval '10 minutes'
        WHERE pool_id = $1 AND version = $2`,
      [pl.id, NEW],
    );
    expect((await preview(t, a)).workerPool).toMatchObject({ versionStatus: 'outdated' });
    // A pool's workers cannot grow the version list without bound.
    for (let i = 0; i < 25; i++) await heartbeat(pl.token!, `acme-fork/${i}`);
    const [n] = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM worker_pool_versions WHERE pool_id = $1`,
      [pl.id],
    );
    expect(n!.n).toBeLessThanOrEqual(20);
    // The runtime role reads only under its tenant context (RLS) and never writes versions.
    const runtime = new pg.Client({ connectionString: db.runtimeUrl });
    await runtime.connect();
    try {
      // Without a tenant context nothing is visible; writes are not granted at all.
      const seen = await runtime.query(`SELECT count(*)::int AS n FROM worker_pool_versions`);
      expect(seen.rows[0].n).toBe(0);
      await expect(
        runtime.query(
          `INSERT INTO worker_pool_versions (tenant_id, company_id, pool_id, version)
           VALUES ($1, $2, $3, 'forged')`,
          [tenant, p.company, pl.id],
        ),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await runtime.end();
    }
  });
});

describe('a run on a rolling-upgrade pool (ADR-0129)', () => {
  it('old and compatible workers polling together: the model step goes to the compatible one, the old one still works', async () => {
    const pl = await pool('Rolling');
    const a = await agent('rolling-run', pl.id);
    await heartbeat(pl.token!, NEW);
    // An eligible job of another (idle) run, waiting at the head of the queue.
    const eligible = await placeJob(
      await queuedRun(a, 'Eligible for old'),
      pl.id,
      'workspace_tool',
      { tool: 'read_file', args: {} },
    );
    const old = startClient(pl.token!, OLD, true);
    await until(async () => (await job(eligible)).status !== 'queued');
    expect((await job(eligible)).attempts).toBe(1);
    const fresh = startClient(pl.token!, NEW, false);
    stub.reset();
    const t = await readyTask('Rolling run');
    const queued = AgentRun.parse(
      (await walice.post(`/v1/tasks/${t}/runs`, { agentId: a }, h).expect(202)).body,
    );
    const r = AgentRun.parse(
      await waitForRun(
        walice,
        tenant,
        queued.id,
        (x) => x.state !== 'queued' && x.state !== 'running',
        90_000,
      ),
    );
    expect(r.state).toBe('succeeded');
    const jobs = await q<{ kind: string; attempts: number; status: string }>(
      `SELECT kind, attempts, status FROM pool_jobs WHERE run_id = $1 ORDER BY seq`,
      [queued.id],
    );
    const steps = jobs.filter((j) => j.kind === 'model_step');
    expect(steps.length).toBeGreaterThan(0);
    for (const s of steps) expect(s).toMatchObject({ attempts: 1, status: 'completed' });
    expect(old.calls.model).toBe(0);
    expect(fresh.calls.model).toBe(steps.length);
    expect(stub.requests).toHaveLength(steps.length);
    await old.stop();
    await fresh.stop();
  }, 120_000);

  it('only old workers: the run fails as outdated with no model call, attempt or charge', async () => {
    const pl = await pool('Old only');
    const a = await agent('old-only-run', pl.id);
    // Readiness passed with a compatible heartbeat; only an old worker is left to poll.
    await heartbeat(pl.token!, NEW);
    const old = startClient(pl.token!, OLD, true);
    stub.reset();
    const t = await readyTask('Old only run');
    const queued = AgentRun.parse(
      (await walice.post(`/v1/tasks/${t}/runs`, { agentId: a }, h).expect(202)).body,
    );
    // While it waits, the founder sees the job waiting for a compatible worker.
    const waiting = await until(async () => {
      const x = (await poolList()).items.find((y) => y.id === pl.id)!;
      return x.waitingJobs.length > 0 && x.waitingJobs;
    });
    expect(waiting[0]).toMatchObject({ runId: queued.id, passedOverVersion: OLD });
    const r = AgentRun.parse(
      await waitForRun(
        walice,
        tenant,
        queued.id,
        (x) => x.state !== 'queued' && x.state !== 'running',
        60_000,
      ),
    );
    expect(r.state).toBe('failed');
    expect(r.failureReason).toContain(
      `PoolWorkerOutdated: pool_worker_outdated: no private worker of the pool at ${PRIVATE_WORKER_REQUIRED} or later took the model step`,
    );
    expect(r.failureReason).toContain(OLD);
    expect(old.calls.model).toBe(0);
    expect(stub.requests).toEqual([]);
    expect(r.usage).toMatchObject({ steps: 0, promptTokens: 0, completionTokens: 0 });
    const jobs = await q<{ attempts: number; status: string; leased_at: Date | null }>(
      `SELECT attempts, status, leased_at FROM pool_jobs WHERE run_id = $1`,
      [queued.id],
    );
    // One job, never leased (no retry churn), closed with its run.
    expect(jobs).toEqual([{ attempts: 0, status: 'cancelled', leased_at: null }]);
    // Nothing is charged: a pool call is held at zero (ADR-0069) and none was settled.
    const holds = await q<{ state: string; reserved_micros: string }>(
      `SELECT state, reserved_micros FROM model_spend_reservations WHERE agent_run_id = $1`,
      [queued.id],
    );
    expect(holds.every((x) => x.state !== 'settled' && Number(x.reserved_micros) === 0)).toBe(true);
    expect(r.usage.costMicros).toBe(0);
    await old.stop();
  }, 120_000);
});

/**
 * ADR-0132: every version-sensitive kind is matched in the claim, by the one predicate
 * `pool_jobs.needs`: a 0.3.x worker never takes a workspace_tool/run_tests job carrying the
 * committed state or a publish carrying the files, and a 0.4.x worker never takes a same-worker
 * recovery. Legacy jobs without the fields go to any worker; a pass-over uses no attempt.
 */
describe('every version-sensitive pool job is matched at lease time (ADR-0132)', () => {
  const V03 = 'aicos-private-worker/0.3.4';
  const V04 = PRIVATE_WORKER_REQUIRED;
  const V05 = 'aicos-private-worker/0.5.0';
  const STATE = `sha256:${'a'.repeat(64)}`;
  const tool = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    arguments: { path: 'src/value.mjs' },
    workspaceState: STATE,
    ...extra,
  });
  const recovery = {
    baseSha: 'b'.repeat(40),
    tarballSha256: `sha256:${'c'.repeat(64)}`,
    writes: [],
    operation: { seq: 7 },
  };
  const needs = async (id: string) =>
    (
      await q<{ needs: string[]; operation: string }>(
        'SELECT needs, operation FROM pool_jobs WHERE id = $1',
        [id],
      )
    )[0]!;

  it('a 0.3.x worker passes over all three kinds, takes a legacy job and an allowance step behind them; racing a 0.4.x worker, each constrained job goes to it exactly once', async () => {
    const pl = await pool('Kinds claim');
    const a = await agent('lease-kinds', pl.id);
    await heartbeat(pl.token!, V04);
    const read = await placeJob(
      await queuedRun(a, 'K read'),
      pl.id,
      'workspace_tool',
      tool('workspace_read'),
    );
    const tests = await placeJob(
      await queuedRun(a, 'K tests'),
      pl.id,
      'run_tests',
      tool('run_tests'),
    );
    const publish = await placeJob(await queuedRun(a, 'K publish'), pl.id, 'publish', {
      paths: ['src/value.mjs'],
      files: [{ path: 'src/value.mjs', content: 'x' }],
    });
    const legacy = await placeJob(await queuedRun(a, 'K legacy'), pl.id, 'workspace_tool', {
      name: 'workspace_read',
      arguments: {},
    });
    const step = await placeJob(
      await queuedRun(a, 'K step'),
      pl.id,
      'model_step',
      modelInput(true),
    );
    expect(await needs(read)).toEqual({ needs: ['workspace_state'], operation: 'workspace_read' });
    expect(await needs(tests)).toEqual({ needs: ['workspace_state'], operation: 'run_tests' });
    expect(await needs(publish)).toEqual({ needs: ['publish_files'], operation: 'publish' });
    expect(await needs(legacy)).toEqual({ needs: [], operation: 'workspace_read' });
    expect(await needs(step)).toEqual({ needs: ['output_allowance'], operation: 'model_step' });

    // The legacy job behind the constrained ones, then the step a 0.3.x worker can enforce.
    expect(await leased(pl.token!, V03)).toMatchObject({ jobId: legacy, attempt: 1 });
    expect(await leased(pl.token!, V03)).toMatchObject({ jobId: step, attempt: 1 });
    expect(await leased(pl.token!, V03)).toBeNull();
    for (const id of [read, tests, publish])
      expect(await job(id)).toMatchObject({
        status: 'queued',
        attempts: 0,
        leased_at: null,
        passed_over_version: V03,
      });
    // The founder sees the actual waiting operation and the release it needs.
    const shown = (await poolList()).items.find((x) => x.id === pl.id)!;
    expect(shown.waitingJobs.map((w) => [w.jobId, w.kind, w.operation, w.requiredVersion])).toEqual(
      [
        [read, 'workspace_tool', 'workspace_read', V04],
        [tests, 'run_tests', 'run_tests', V04],
        [publish, 'publish', 'publish', V04],
      ],
    );
    // Race the two pollers until the queue is empty.
    const byOld: string[] = [];
    const byNew: string[] = [];
    for (let i = 0; i < 4; i++) {
      const [o, n] = await Promise.all([leased(pl.token!, V03), leased(pl.token!, V04)]);
      if (o) byOld.push(o.jobId);
      if (n) byNew.push(n.jobId);
    }
    expect(byOld).toEqual([]);
    expect(byNew.sort()).toEqual([read, tests, publish].sort());
    for (const id of [read, tests, publish]) expect((await job(id)).attempts).toBe(1);
    expect((await poolList()).items.find((x) => x.id === pl.id)!.waitingJobs).toEqual([]);
  });

  it('a recovery job waits for 0.5.0: 0.4.x passes it over; an unrecognized version still leases it', async () => {
    const pl = await pool('Recovery claim');
    const a = await agent('lease-recovery', pl.id);
    await heartbeat(pl.token!, V04);
    const rec = await placeJob(
      await queuedRun(a, 'R'),
      pl.id,
      'workspace_tool',
      tool('workspace_read', { recovery }),
    );
    expect(await needs(rec)).toEqual({
      needs: ['workspace_state', 'workspace_recovery'],
      operation: 'workspace_read',
    });
    expect(await leased(pl.token!, V04)).toBeNull();
    expect(await job(rec)).toMatchObject({ attempts: 0, passed_over_version: V04 });
    expect(
      (await poolList()).items
        .find((x) => x.id === pl.id)!
        .waitingJobs.map((w) => w.requiredVersion),
    ).toEqual([V05]);
    expect(await leased(pl.token!, V05)).toMatchObject({ jobId: rec, attempt: 1 });
    const unknown = await placeJob(
      await queuedRun(a, 'R unknown'),
      pl.id,
      'run_tests',
      tool('run_tests', { recovery }),
    );
    expect(await leased(pl.token!, 'acme-fork/7')).toMatchObject({ jobId: unknown, attempt: 1 });
  });

  it('an expired lease is offered again only to a capable worker, within the attempt limit', async () => {
    const pl = await pool('Expired claim');
    const a = await agent('lease-expired', pl.id);
    await heartbeat(pl.token!, V04);
    const id = await placeJob(await queuedRun(a, 'E'), pl.id, 'publish', {
      paths: ['a'],
      files: [{ path: 'a', content: 'x' }],
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await leased(pl.token!, V03)).toBeNull();
      expect(await leased(pl.token!, V04)).toMatchObject({ jobId: id, attempt });
      await q(`UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [
        id,
      ]);
    }
    // The third lease ran out: the job expires and is offered to nobody.
    expect(await leased(pl.token!, V04)).toBeNull();
    expect(await job(id)).toMatchObject({ status: 'expired', attempts: 3 });
  });

  it("a cancelled run's constrained job is neither offered nor waiting; another pool's token gets nothing", async () => {
    const pl = await pool('Cancelled kinds');
    const other = await pool('Other pool');
    const a = await agent('lease-kinds-cancel', pl.id);
    await heartbeat(pl.token!, V04);
    const run = await queuedRun(a, 'C');
    const id = await placeJob(run, pl.id, 'run_tests', tool('run_tests'));
    expect(await leased(pl.token!, V03)).toBeNull();
    // Another pool's compatible worker never sees it.
    expect(await leased(other.token!, V05)).toBeNull();
    expect((await job(id)).attempts).toBe(0);
    await alice.post(`/v1/agent-runs/${run}/cancel`, {}, h).expect(202);
    expect(await leased(pl.token!, V05)).toBeNull();
    expect(await job(id)).toMatchObject({ status: 'cancelled', attempts: 0 });
    expect((await poolList()).items.find((x) => x.id === pl.id)!.waitingJobs).toEqual([]);
  });

  it('the lease function refuses an unknown feature name and keeps the 0116 meaning without one', async () => {
    const pl = await pool('Lacks arg');
    const a = await agent('lease-lacks', pl.id);
    await heartbeat(pl.token!, V04);
    const id = await placeJob(await queuedRun(a, 'L'), pl.id, 'run_tests', tool('run_tests'));
    const digest = `sha256:${(await import('node:crypto')).createHash('sha256').update(pl.token!).digest('hex')}`;
    const runtime = new pg.Client({ connectionString: db.runtimeUrl });
    await runtime.connect();
    try {
      const bogus = await runtime.query(
        `SELECT * FROM auth.worker_pool_lease($1, 'x/1', 'unknown', ARRAY['root'])`,
        [digest],
      );
      expect(bogus.rows).toEqual([]);
      // An API from before 0119 (three arguments): a known-old worker lacks every feature.
      const old = await runtime.query(
        `SELECT job_id FROM auth.worker_pool_lease($1, $2, 'outdated')`,
        [digest, V03],
      );
      expect(old.rows).toEqual([{ job_id: null }]);
      const unknown = await runtime.query(
        `SELECT job_id FROM auth.worker_pool_lease($1, 'x/1', 'unknown')`,
        [digest],
      );
      expect(unknown.rows).toEqual([{ job_id: id }]);
    } finally {
      await runtime.end();
    }
  });
});

/**
 * ADR-0159 (migration 0142): a guarded whole-file write and a compact rebuild need a 1.0.0
 * worker. A 0.9.0 worker passes both over without an attempt; a 1.0.0 worker takes them.
 */
describe('guarded writes and compact rebuilds are matched at lease time (ADR-0159)', () => {
  const V09 = 'aicos-private-worker/0.9.0';
  const V10 = 'aicos-private-worker/1.0.0';
  const STATE = `sha256:${'a'.repeat(64)}`;
  const DIGEST = `sha256:${'d'.repeat(64)}`;
  const needs = async (id: string) =>
    (await q<{ needs: string[] }>('SELECT needs FROM pool_jobs WHERE id = $1', [id]))[0]!.needs;

  it('a 0.9.0 worker passes both over; a 1.0.0 worker takes each once', async () => {
    const pl = await pool('Guard claim');
    const a = await agent('lease-guard', pl.id);
    await heartbeat(pl.token!, V10);
    const write = await placeJob(await queuedRun(a, 'G write'), pl.id, 'workspace_tool', {
      name: 'workspace_write',
      arguments: { path: 'src/value.mjs', content: 'x', revision: DIGEST },
      workspaceState: STATE,
      writeGuard: { revision: DIGEST },
    });
    const compact = await placeJob(await queuedRun(a, 'G compact'), pl.id, 'run_tests', {
      name: 'run_tests',
      arguments: {},
      workspaceState: STATE,
      recovery: {
        baseSha: 'b'.repeat(40),
        tarballSha256: DIGEST,
        files: [{ path: 'src/value.mjs', content: 'x' }],
        manifest: {
          v: 1,
          baseSha: 'b'.repeat(40),
          state: STATE,
          history: [{ path: 'src/value.mjs', sha256: DIGEST }],
          files: [{ path: 'src/value.mjs', sha256: DIGEST }],
        },
        operation: { seq: 7 },
      },
    });
    const full = await placeJob(await queuedRun(a, 'G full'), pl.id, 'run_tests', {
      name: 'run_tests',
      arguments: {},
      workspaceState: STATE,
      recovery: {
        baseSha: 'b'.repeat(40),
        tarballSha256: DIGEST,
        writes: [],
        operation: { seq: 7 },
      },
    });
    expect(await needs(write)).toEqual(['workspace_state', 'write_precondition']);
    expect(await needs(compact)).toEqual([
      'workspace_state',
      'workspace_recovery',
      'compact_recovery',
    ]);
    expect(await needs(full)).toEqual(['workspace_state', 'workspace_recovery']);
    // The 0.9.0 worker takes only the full-history recovery.
    expect(await leased(pl.token!, V09)).toMatchObject({ jobId: full, attempt: 1 });
    expect(await leased(pl.token!, V09)).toBeNull();
    for (const id of [write, compact])
      expect(await job(id)).toMatchObject({
        status: 'queued',
        attempts: 0,
        leased_at: null,
        passed_over_version: V09,
      });
    expect(await leased(pl.token!, V10)).toMatchObject({ jobId: write, attempt: 1 });
    expect(await leased(pl.token!, V10)).toMatchObject({ jobId: compact, attempt: 1 });
    expect(await leased(pl.token!, V10)).toBeNull();
  });
});

it('keeps the pool address limit ahead of authentication and scopes lease limits to matched pools', async () => {
  const pl = await pool('Rate-limited pool');
  const api = await startNative(db.runtimeUrl, {
    WORKER_POOLS_ENABLED: 'true',
    POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '5',
    POOL_HEARTBEAT_LIMIT_PER_MIN: '1',
  });
  const url = api.publicUrl;
  const client = request(url);
  const heartbeat = (token: string) =>
    client
      .post('/v1/worker-pools/heartbeat')
      .set('Authorization', 'Bearer ' + token)
      .send({ version: NEW });
  try {
    await heartbeat('bad').set('x-forwarded-for', '192.0.2.1').expect(401);
    await heartbeat(pl.token!).expect(200);
    await heartbeat(pl.token!).expect(429);
    const body = { version: NEW, waitSeconds: 0 };
    await client
      .post('/v1/worker-pools/jobs/lease')
      .set('Authorization', 'Bearer ' + pl.token!)
      .send(body)
      .expect(204);
    await client
      .post('/v1/worker-pools/jobs/lease')
      .set('Authorization', 'Bearer ' + pl.token!)
      .send(body)
      .expect(429);
    await heartbeat('bad').set('x-forwarded-for', '192.0.2.2').expect(429);
  } finally {
    await stopNative(api.child);
  }
});

it('preserves validation messages and the disabled private-worker response', async () => {
  const pl = await pool('Private validation');
  const path = '/v1/worker-pools/jobs/' + randomUUID();
  const cases: [string, object][] = [
    ['/v1/worker-pools/heartbeat', { version: 'bad version', extra: 1 }],
    ['/v1/worker-pools/jobs/lease', { version: null, waitSeconds: 21 }],
    [path + '/renew', { leaseId: 'bad' }],
    [path + '/result', { leaseId: null, result: [] }],
    [path + '/fail', { errorType: 'unknown', message: '', retryable: 0 }],
    [
      path + '/stopped',
      {
        reason: 'x',
        confirmedLeaseExpiresAt: '2025-02-29T10:00:00Z',
        mutations: [{ method: 3, other: true }],
        version: null,
      },
    ],
  ];
  for (const [route, body] of cases) {
    const h = { Authorization: 'Bearer ' + pl.token, 'x-request-id': randomUUID() };
    const old = await api.anon.post(route, body, h).expect(400);
    const next = await request(poolUrl).post(route).set(h).send(body).expect(400);
    expect(next.body).toEqual(old.body);
  }
  const off = await startNative(db.runtimeUrl, { WORKER_POOLS_ENABLED: 'false' });
  try {
    const r = await request(off.publicUrl)
      .post('/v1/worker-pools/heartbeat')
      .send({ version: NEW })
      .expect(409);
    expect(r.body.code).toBe('conflict');
  } finally {
    await stopNative(off.child);
  }
});

it('replays a pool create across runtimes without disclosing the issued token twice', async () => {
  const path = '/v1/companies/' + p.company + '/worker-pools';
  const owner = { ...h, authorization: 'Bearer ' + (await tokenFor('alice@alpha.test')) };
  for (const nativeFirst of [true, false]) {
    const headers = { ...owner, 'idempotency-key': randomUUID() };
    const data = { name: '  Interop pool  ' };
    const create = (rust: boolean) =>
      rust ? request(poolUrl).post(path).set(headers).send(data) : alice.post(path, data, headers);
    const original = await create(nativeFirst).expect(201);
    const replay = await create(!nativeFirst).expect(201);
    expect(original.body.token).toMatch(/^aicos_pool_/);
    expect(replay.body).toEqual({ ...original.body, token: null });
    const token = original.body.token as string;
    const poolPath = '/v1/worker-pools/' + original.body.id;
    const unrelated = await request(poolUrl)
      .get(poolPath)
      .set({ ...bh, authorization: 'Bearer ' + (await tokenFor('bob@beta.test')) })
      .expect(404);
    expect(unrelated.body.code).toBe('not_found');
    const revoke = (auth: string) =>
      request(poolUrl)
        .post(poolPath + '/revoke')
        .set({ ...h, authorization: 'Bearer ' + auth });
    await revoke(await tokenFor('carol@alpha.test')).expect(403);
    const rr = await revoke(await tokenFor('alice@alpha.test')).expect(200);
    expect(rr.body).toMatchObject({
      status: 'revoked',
      online: false,
      waitingJobs: [],
      onlineVersions: [],
    });
    await revoke(await tokenFor('alice@alpha.test')).expect(409);
    await request(poolUrl)
      .post('/v1/worker-pools/heartbeat')
      .set('authorization', 'Bearer ' + token)
      .send({ version: NEW })
      .expect(401);
    const stored = await q('SELECT response_body FROM idempotency_keys WHERE key=$1', [
      headers['idempotency-key'],
    ]);
    expect(stored[0]?.response_body.token).toBeNull();
  }
});
