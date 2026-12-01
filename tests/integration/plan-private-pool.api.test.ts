import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  Project,
  WorkerPoolIssued,
  WorkerPoolJob,
} from '@aicos/contracts';
import type { ModelAdapter, ModelRequest, ModelResponse } from '@aicos/agent-runtime';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, TEST_ENVELOPE_KEY, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startNativeWorkflows } from '../support/native-workflows.js';
import { pgUrl } from '../support/env.js';
import { createServer } from 'node:http';
import { once } from 'node:events';

/**
 * ADR-0143: a plan draft whose planner runs on a private worker pool is generated there by one
 * tool-free planning call (`plan_step` pool job) and then follows the existing validation, human
 * review and apply flow. Real PostgreSQL with RLS, Keycloak users, Temporal and the platform
 * planning worker (aicos_worker); the pool is the real HTTPS lease protocol, either the private
 * worker's own job loop and activities in this process or plain HTTP requests driving it
 * step by step. The platform's own model registry fails every call, so a passing test also
 * proves that nothing was called on the platform (zero hosted calls).
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let stopWorker: (() => Promise<void>) | undefined;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bobTenant: string;
let objective: ReturnType<typeof Objective.parse>;
const taskQueue = `test-plan-pool-${randomUUID()}`;
const ROUTE = 'ollama:scripted';
const PICKUP_SECONDS = 6;
const V_OLD = 'aicos-private-worker/0.5.0';
const stops: (() => Promise<void>)[] = [];
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

/** The platform worker's own registry: any call here is a hosted call, which must never happen. */
let hostedCalls = 0;
const forbiddenModel = createServer((_req, res) => {
  hostedCalls++;
  res.writeHead(503).end();
});

const PLAN = JSON.stringify({
  tasks: [
    {
      key: 'schema',
      title: 'Design the order schema',
      description: 'Tables for orders.',
      acceptanceCriteria: ['Reviewed'],
    },
    {
      key: 'api',
      title: 'Build the orders API',
      acceptanceCriteria: ['Lists orders'],
      dependsOn: ['schema'],
    },
  ],
});

/** The pool's own model (a scripted stand-in for the customer's endpoint). */
class PoolModel implements ModelAdapter {
  readonly id = 'pool-scripted@1';
  readonly provider = 'test';
  readonly model = 'scripted';
  readonly pricing = { promptPer1kMicros: 0, completionPer1kMicros: 0 };
  readonly boundsOutput = true;
  calls = 0;
  requests: ModelRequest[] = [];
  answer: Partial<ModelResponse> = { content: PLAN, finishReason: 'stop' };
  async chat(req: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    this.requests.push(req);
    return {
      content: '',
      toolCalls: [],
      promptTokens: 120,
      completionTokens: 80,
      durationMs: 3,
      ...this.answer,
    };
  }
}
const poolModel = new PoolModel();

async function createPool(name: string) {
  return WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
}
const heartbeat = (token: string, version = PRIVATE_WORKER_VERSION) =>
  api.anon
    .post('/v1/worker-pools/heartbeat', { version })
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
const lease = (token: string, version = PRIVATE_WORKER_VERSION, waitSeconds = 0) =>
  api.anon
    .post('/v1/worker-pools/jobs/lease', { version, waitSeconds })
    .set('Authorization', `Bearer ${token}`);
async function leaseNext(token: string, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = await lease(token, PRIVATE_WORKER_VERSION, 2);
    if (r.status === 200) return WorkerPoolJob.parse(r.body);
    expect(r.status).toBe(204);
    if (Date.now() > until) throw new Error('no planning call was dispatched to the pool');
  }
}
const report = (
  token: string,
  jobId: string,
  path: 'result' | 'renew' | 'fail',
  body: Record<string, unknown>,
) =>
  api.anon
    .post(`/v1/worker-pools/jobs/${jobId}/${path}`, body)
    .set('Authorization', `Bearer ${token}`);
const outcome = (content: string, extra: Record<string, unknown> = {}) => ({
  ok: true,
  adapter: { id: 'pool-scripted@1', provider: 'test', model: 'scripted' },
  response: {
    content,
    toolCalls: [],
    promptTokens: 100,
    completionTokens: 50,
    durationMs: 2,
    ...extra,
  },
  latencyMs: 2,
});

async function agent(slug: string, workerPoolId: string | null) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Planner',
          instructions: 'Plan carefully.',
          allowedTools: ['task_details'],
          modelRoutes: [ROUTE],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
const draftReq = (agentId: string, who: ApiClient = alice) =>
  who
    .at(native.publicUrl)
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId },
      { ...h, 'Idempotency-Key': randomUUID() },
    );
const create = async (agentId: string) =>
  PlanDraft.parse((await draftReq(agentId).expect(201)).body);
const getDraft = async (id: string) =>
  PlanDraft.parse(
    (await client(native.publicUrl, 'alice@alpha.test').get(`/v1/plan-drafts/${id}`, h).expect(200))
      .body,
  );
async function until(id: string, done: (d: ReturnType<typeof PlanDraft.parse>) => boolean) {
  const end = Date.now() + 45_000;
  for (;;) {
    const d = await getDraft(id);
    if (done(d)) return d;
    if (Date.now() > end) throw new Error(`the plan did not settle (${d.status})`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
const settled = (id: string) => until(id, (d) => d.status !== 'generating' && d.status !== 'draft');

const jobsOf = async (draftId: string) =>
  (
    await db.su.query<{
      id: string;
      kind: string;
      status: string;
      attempts: number;
      error_type: string | null;
      needs: string[];
      run_id: string | null;
      pool_id: string;
      input: Record<string, unknown>;
    }>(
      `SELECT id, kind, status, attempts, error_type, needs, run_id, pool_id, input
         FROM pool_jobs WHERE plan_draft_id = $1 ORDER BY created_at`,
      [draftId],
    )
  ).rows;
const holdsOf = async (draftId: string) =>
  (
    await db.su.query<{ state: string; private_pool: boolean; attempt_key: string }>(
      `SELECT state, private_pool, attempt_key FROM model_spend_reservations
        WHERE plan_draft_id = $1 ORDER BY created_at`,
      [draftId],
    )
  ).rows;
const proposedTasks = async (draftId: string) =>
  (
    await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM tasks WHERE source = 'plan_draft' AND source_ref = $1`,
      [draftId],
    )
  ).rows[0]!.n;
const announced = async (draftId: string) =>
  (
    await db.su.query<{ event_type: string }>(
      `SELECT event_type FROM outbox_events WHERE aggregate_id = $1
          AND event_type IN ('PlanDraftReady', 'PlanDraftFailed') ORDER BY created_at`,
      [draftId],
    )
  ).rows.map((r) => r.event_type);

/** A private worker in this process: its real HTTPS job loop and activities, no database. */
function inProcessPool(token: string) {
  const client = createPoolClient({
    apiUrl: api.server,
    token,
    version: PRIVATE_WORKER_VERSION,
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: (route) => {
        if (route !== ROUTE) throw new Error(`no route ${route} on this pool`);
        return poolModel;
      },
      log: pino({ level: 'silent' }),
    }),
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 1,
  });
  const running = client.run();
  stops.push(async () => {
    client.stop();
    await running;
  });
}

let poolA: ReturnType<typeof WorkerPoolIssued.parse>; // in-process private worker
let poolM: ReturnType<typeof WorkerPoolIssued.parse>; // driven by hand
let poolOther: ReturnType<typeof WorkerPoolIssued.parse>; // another pool of the same company
let poolPlanner = '';
let manualPlanner = '';
let platformPlanner = '';

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
  api = await startRustApi(db, { taskQueue });
  forbiddenModel.listen(0, '127.0.0.1');
  await once(forbiddenModel, 'listening');
  const modelAddr = forbiddenModel.address();
  if (!modelAddr || typeof modelAddr === 'string') throw Error('model fixture unavailable');
  stopWorker = await startNativeWorkflows(taskQueue, undefined, undefined, {
    workerDatabaseUrl: pgUrl('aicos_worker', db.name),
    envelopeKey: TEST_ENVELOPE_KEY,
    poolPickupSeconds: PICKUP_SECONDS,
    modelTransport: {
      ollamaUrl: 'http://127.0.0.1:' + modelAddr.port,
      allowLoopbackEndpoints: true,
    },
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-pool');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  bobTenant = await createTenant(bob, 'plan-pool-other');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [ROUTE],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: 4000,
        maxDurationSeconds: 60,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order history' }, h)
        .expect(201)
    ).body,
  );
  const commerce = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(
      `/v1/projects/${p.commerceProject}`,
      { objectiveId: objective.id },
      ifm(commerce.version),
    )
    .expect(200);
  poolA = await createPool('Planning pool');
  poolM = await createPool('Manual pool');
  poolOther = await createPool('Other pool');
  poolPlanner = await agent('pool-planner', poolA.id);
  manualPlanner = await agent('manual-planner', poolM.id);
  platformPlanner = await agent('platform-planner', null);
  inProcessPool(poolA.token!);
  await heartbeat(poolA.token!);
  await heartbeat(poolM.token!);
  await heartbeat(poolOther.token!);
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  for (const s of stops) await s();
  await stopWorker?.();
  forbiddenModel.closeAllConnections();
  forbiddenModel.close();
  await api?.close();
  await db?.drop();
});

describe('a planner on a private worker pool drafts a plan there (ADR-0143)', () => {
  it('generates a valid draft through a real private-worker lease; edited and applied once', async () => {
    const d = await create(poolPlanner);
    expect(d.workerPool).toEqual({ id: poolA.id, name: 'Planning pool' });
    const ready = await settled(d.id);
    expect(ready.status).toBe('ready');
    expect(ready.usageMeasured).toBe(true);
    expect(ready.usage).toMatchObject({ promptTokens: 120, completionTokens: 80, costMicros: 0 });
    expect(ready.modelRoute).toBe(ROUTE);
    expect(ready.tasks.map((t) => t.key)).toEqual(['schema', 'api']);
    expect(hostedCalls).toBe(0);
    // The pool's call: the planner's two messages, no tool at all, the output allowance.
    expect(poolModel.calls).toBe(1);
    const req = poolModel.requests[0]!;
    expect(req.tools).toEqual([]);
    expect(req.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(req.maxOutputTokens).toBeGreaterThan(0);
    expect(req.maxOutputTokens).toBeLessThanOrEqual(4000);
    const [job, ...more] = await jobsOf(d.id);
    expect(more).toEqual([]);
    expect(job).toMatchObject({
      kind: 'plan_step',
      status: 'completed',
      attempts: 1,
      run_id: null,
      pool_id: poolA.id,
      needs: ['plan_call'],
    });
    // A verified planning-run identity, the pinned route, no credential value, no tools field.
    expect(job!.input).toMatchObject({
      tenantId: tenant,
      planningRunId: d.planningRunId,
      draftId: d.id,
      route: ROUTE,
      endpoint: null,
    });
    expect(Object.keys(job!.input)).not.toContain('tools');
    expect(await holdsOf(d.id)).toEqual([
      { state: 'settled', private_pool: true, attempt_key: `${d.planningRunId}:plan:1:1` },
    ]);
    // Nothing exists until a person applies it.
    expect(await proposedTasks(d.id)).toBe(0);

    // Other tenant: the draft does not exist for them; an auditor cannot draft or apply.
    await bob.get(`/v1/plan-drafts/${d.id}`, { 'X-Tenant-Id': bobTenant }).expect(404);
    await draftReq(poolPlanner, carol).expect(403);
    await carol.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(ready.version)).expect(403);

    const edited = PlanDraft.parse(
      (
        await alice
          .patch(
            `/v1/plan-drafts/${d.id}`,
            { tasks: [{ key: 'api', title: 'Build the paged orders API' }] },
            ifm(ready.version),
          )
          .expect(200)
      ).body,
    );
    // A stale version is refused.
    await alice.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(ready.version)).expect(412);
    const applied = PlanDraft.parse(
      (await alice.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(edited.version)).expect(200)).body,
    );
    expect(applied.status).toBe('applied');
    expect(await proposedTasks(d.id)).toBe(2);
    const again = PlanDraft.parse(
      (await alice.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(edited.version)).expect(200)).body,
    );
    expect(again.tasks.map((t) => t.createdTaskId)).toEqual(
      applied.tasks.map((t) => t.createdTaskId),
    );
    expect(await proposedTasks(d.id)).toBe(2);
    const titles = (
      await db.su.query<{ title: string }>(
        `SELECT title FROM tasks WHERE source_ref = $1 ORDER BY title`,
        [d.id],
      )
    ).rows.map((r) => r.title);
    expect(titles).toEqual(['Build the paged orders API', 'Design the order schema']);
    expect(await announced(d.id)).toEqual(['PlanDraftReady']);
  });

  it('an incomplete answer from the pool proposes nothing (finish reason "length")', async () => {
    poolModel.answer = { content: PLAN, finishReason: 'length' };
    try {
      const d = await settled((await create(poolPlanner)).id);
      expect(d.status).toBe('failed');
      expect(d.failureReason).toMatch(/output limit \(finish reason "length"\)/);
      expect(d.tasks).toEqual([]);
      expect(d.usageMeasured).toBe(true);
      expect(await proposedTasks(d.id)).toBe(0);
      expect(await announced(d.id)).toEqual(['PlanDraftFailed']);
    } finally {
      poolModel.answer = { content: PLAN, finishReason: 'stop' };
    }
    expect(hostedCalls).toBe(0);
  });

  it('a platform planner is unaffected: it plans on the platform (and here fails there)', async () => {
    const d = await settled((await create(platformPlanner)).id);
    expect(d.workerPool).toBeNull();
    expect(d.status).toBe('failed');
    expect(await jobsOf(d.id)).toEqual([]);
    expect(hostedCalls).toBe(1);
    hostedCalls = 0;
  });

  it('only another pool, never this one: a wrong pool sees no job and cannot answer it', async () => {
    const d = await create(manualPlanner);
    // poolOther is active and online but is not the draft's pool: it never gets the call.
    expect((await lease(poolOther.token!, PRIVATE_WORKER_VERSION, 1)).status).toBe(204);
    const job = await leaseNext(poolM.token!);
    expect(job.kind).toBe('plan_step');
    await report(poolOther.token!, job.jobId, 'result', {
      leaseId: job.leaseId,
      result: outcome(PLAN),
    }).expect(404);
    // Another tenant's pool token cannot reach it either.
    const foreign = WorkerPoolIssued.parse(
      (
        await bob
          .post(
            `/v1/companies/${(await seedPortfolio(bob, bobTenant)).company}/worker-pools`,
            { name: 'Foreign' },
            { 'X-Tenant-Id': bobTenant },
          )
          .expect(201)
      ).body,
    );
    await report(foreign.token!, job.jobId, 'result', {
      leaseId: job.leaseId,
      result: outcome(PLAN),
    }).expect(404);

    // Duplicate completion: the first answer is taken once; the repeat is refused.
    await report(poolM.token!, job.jobId, 'result', {
      leaseId: job.leaseId,
      result: outcome(PLAN, { finishReason: 'stop' }),
    }).expect(204);
    await report(poolM.token!, job.jobId, 'result', {
      leaseId: job.leaseId,
      result: outcome(JSON.stringify({ tasks: [{ key: 'other', title: 'Other' }] })),
    }).expect(409);
    const ready = await settled(d.id);
    expect(ready.status).toBe('ready');
    expect(ready.tasks.map((t) => t.key)).toEqual(['schema', 'api']);
    expect(await announced(d.id)).toEqual(['PlanDraftReady']);
    expect(await proposedTasks(d.id)).toBe(0);
    expect(hostedCalls).toBe(0);
  });

  it('cancellation during inference fences the late answer; usage unknown, no task', async () => {
    const d = await create(manualPlanner);
    const job = await leaseNext(poolM.token!);
    const generating = await until(d.id, (x) => x.status === 'generating');
    await client(native.publicUrl, 'alice@alpha.test')
      .post(`/v1/plan-drafts/${d.id}/cancel`, {}, ifm(generating.version))
      .expect(200);
    // The draft's open job was cancelled with it: renewal and the late answer are refused.
    await report(poolM.token!, job.jobId, 'renew', { leaseId: job.leaseId }).expect(409);
    await report(poolM.token!, job.jobId, 'result', {
      leaseId: job.leaseId,
      result: outcome(PLAN),
    }).expect(409);
    const done = await until(d.id, (x) => x.status === 'cancelled' && x.generatedAt !== null);
    expect(done.cancellation).toMatchObject({ afterCall: true });
    expect(done.usageMeasured).toBe(false);
    expect(done.tasks).toEqual([]);
    expect((await jobsOf(d.id)).map((j) => j.status)).toEqual(['cancelled']);
    expect((await holdsOf(d.id)).map((x) => x.state)).toEqual(['ambiguous']);
    expect(await proposedTasks(d.id)).toBe(0);
  });

  it('a lease lost after dispatch: usage unknown, never sent a second time', async () => {
    const d = await create(manualPlanner);
    const job = await leaseNext(poolM.token!);
    // The worker that took it disappears: its lease runs out (moved to the past here).
    await db.su.query(
      `UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [job.jobId],
    );
    const failed = await settled(d.id);
    expect(failed.status).toBe('failed');
    expect(failed.failureReason).toMatch(/stopped answering .*not sent again/);
    expect(failed.usageMeasured).toBe(false);
    // Not offered again to any worker of the pool, and the late answer is refused.
    expect((await lease(poolM.token!, PRIVATE_WORKER_VERSION, 1)).status).toBe(204);
    await report(poolM.token!, job.jobId, 'result', {
      leaseId: job.leaseId,
      result: outcome(PLAN),
    }).expect(409);
    const jobs = await jobsOf(d.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      status: 'expired',
      attempts: 1,
      error_type: 'PoolJobLeaseLost',
    });
    // One authorized call, kept in full as ambiguous: no second paid call.
    expect(await holdsOf(d.id)).toEqual([
      { state: 'ambiguous', private_pool: true, attempt_key: `${d.planningRunId}:plan:1:1` },
    ]);
    expect(await proposedTasks(d.id)).toBe(0);
    expect(hostedCalls).toBe(0);
  });

  it('a planning call is never leased twice, even by the database (guard)', async () => {
    const d = await create(manualPlanner);
    const job = await leaseNext(poolM.token!);
    await expect(
      db.su.query(`UPDATE pool_jobs SET status = 'queued', lease_expires_at = NULL WHERE id = $1`, [
        job.jobId,
      ]),
    ).rejects.toThrow(/never offered again/);
    await report(poolM.token!, job.jobId, 'result', {
      leaseId: job.leaseId,
      result: outcome(PLAN, { finishReason: 'stop' }),
    }).expect(204);
    expect((await settled(d.id)).status).toBe('ready');
  });

  it('an incompatible worker: refused at draft time, and passed over at lease time', async () => {
    // Only an old release online: the draft is refused before it exists.
    const old = await createPool('Old pool');
    const oldPlanner = await agent('old-planner', old.id);
    await heartbeat(old.token!, V_OLD);
    const r = await draftReq(oldPlanner).expect(409);
    expect(r.body.code).toBe('pool_worker_outdated');
    expect(r.body.detail).toMatch(/aicos-private-worker\/0\.6\.0 or later/);
    // Never seen: offline.
    const silent = await createPool('Silent pool');
    const silentPlanner = await agent('silent-planner', silent.id);
    expect((await draftReq(silentPlanner).expect(503)).body.code).toBe('pool_offline');
    // An unrecognized version cannot plan either.
    await heartbeat(silent.token!, 'test-pool/1');
    expect((await draftReq(silentPlanner).expect(409)).body.code).toBe('pool_worker_outdated');

    // A compatible worker was seen, but only an old one polls: the call is passed over, nothing
    // is leased, and after the pickup window the draft fails naming the release it needs.
    const mixed = await createPool('Mixed pool');
    const mixedPlanner = await agent('mixed-planner', mixed.id);
    await heartbeat(mixed.token!);
    const d = await create(mixedPlanner);
    const end = Date.now() + 15_000;
    while ((await jobsOf(d.id)).length === 0 && Date.now() < end)
      await new Promise((res) => setTimeout(res, 200));
    expect((await lease(mixed.token!, V_OLD, 1)).status).toBe(204);
    expect((await lease(mixed.token!, 'test-pool/1', 1)).status).toBe(204);
    const failed = await settled(d.id);
    expect(failed.status).toBe('failed');
    expect(failed.failureReason).toMatch(
      /pool_worker_outdated: .*aicos-private-worker\/0\.6\.0 or later .*no model was called/,
    );
    expect(failed.usageMeasured).toBe(true);
    const [job] = await jobsOf(d.id);
    expect(job).toMatchObject({ status: 'cancelled', attempts: 0 });
    expect((await holdsOf(d.id)).map((x) => x.state)).toEqual(['released']);
    expect(hostedCalls).toBe(0);
  });

  it('the pinned pool and the planning job are fenced by the database', async () => {
    const d = await create(manualPlanner);
    const job = await leaseNext(poolM.token!);
    await expect(
      db.su.query(`UPDATE plan_drafts SET worker_pool_id = $2 WHERE id = $1`, [d.id, poolOther.id]),
    ).rejects.toThrow(/keeps the worker pool/);
    // No planning call can be created for a draft that is no longer generating.
    await report(poolM.token!, job.jobId, 'result', {
      leaseId: job.leaseId,
      result: outcome('not json'),
    }).expect(204);
    const failed = await settled(d.id);
    expect(failed.status).toBe('failed');
    await expect(
      db.su.query(
        `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, plan_draft_id, seq, kind, input)
         VALUES ($1, $2, $3, $4, 9, 'plan_step', '{}'::jsonb)`,
        [tenant, p.company, poolM.id, d.id],
      ),
    ).rejects.toThrow(/plan_generation_stopped/);
    expect(await proposedTasks(d.id)).toBe(0);
  });
});
