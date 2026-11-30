import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { NativeConnection, Worker } from '@temporalio/worker';
import { ApplicationFailure } from '@temporalio/client';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  Project,
  ProjectSpendLimit,
} from '@aicos/contracts';
import { createDb, withTenantTx } from '@aicos/database';
import { verifyEnvelope } from '@aicos/agent-runtime';
import { spendLedgerTaskQueue } from '@aicos/domain';
import { createActivities } from '../../apps/worker/src/activities.js';
import { createPlanningActivities } from '../../apps/worker/src/planning.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { RuntimeService, type Ctx } from '../../apps/api/src/runtime/runtime.service.js';
import { runNativeDispatchReconcile } from '../../apps/api/src/operations/native-reconcile.js';
import { planWorkflowId } from '../../apps/api/src/planning/planning.service.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { pgUrl } from '../support/env.js';
import {
  client,
  createTenant,
  startApi,
  TEST_ENVELOPE_KEY,
  type ApiClient,
  type TestApi,
} from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * Fencing pre-ledger workers during a rolling upgrade (ADR-0081). Real PostgreSQL with RLS, real
 * Keycloak users, real Temporal and the real worker against a local model stand-in that counts
 * every request it receives.
 *
 * TEST-ONLY "pre-ledger worker": a Temporal worker on the base task queue with the real
 * workflows and every activity replaced by what code from before the spend ledger did — open a
 * run-bound aicos_worker transaction (tenant and run only; no capability declaration), read its
 * run or planning run and, if it can, send a paid request with no reservation. It is never used
 * outside this file.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let standIn: Server;
let ids: { alice: string };
let ledger: TestWorker | null = null;
const calls: Record<string, number> = {};
const hanging: (() => void)[] = [];
const taskQueue = `test-fence-${randomUUID()}`;
const ledgerQueue = spendLedgerTaskQueue(taskQueue);
const registry = modelRegistry('http://127.0.0.1:9');
const R = { paid: 'openai-compatible:paid:m', paid2: 'openai-compatible:paid2:m' };
const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const runtime = () => api.app.get(RuntimeService);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the pre-ledger worker
interface OldWorker {
  /** Activities it was handed, and of those, how many found their run. */
  handed: number;
  sawRun: number;
  stop(): Promise<void>;
}
let old: OldWorker | null = null;

async function startPreLedgerWorker(port: number): Promise<OldWorker> {
  const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 2 });
  const state = { handed: 0, sawRun: 0 };
  const visibleRun = async (tenantId: string, runId: string) => {
    const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await c.connect();
    try {
      await c.query('BEGIN');
      // What withRunTx set before ADR-0081: no app.spend_ledger.
      await c.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
        [tenantId, runId],
      );
      const r = await c.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM agent_runs) + (SELECT count(*) FROM plan_drafts) AS n`,
      );
      await c.query('COMMIT');
      return Number(r.rows[0]?.n ?? 0) > 0;
    } finally {
      await c.end();
    }
  };
  const emulate = (name: string) => async (arg: unknown) => {
    state.handed += 1;
    const token = typeof arg === 'string' ? arg : (arg as { token: string }).token;
    const env = verifyEnvelope(token, TEST_ENVELOPE_KEY);
    if (!(await visibleRun(env.tenantId, env.runId)))
      throw ApplicationFailure.nonRetryable('run not found', 'RunNotFound');
    state.sawRun += 1;
    if (name === 'startRun' || name === 'generatePlanDraft')
      // An unreserved paid request: the hazard this fence exists for.
      await fetch(`http://127.0.0.1:${port}/legacy/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
      });
    throw ApplicationFailure.nonRetryable('pre-ledger emulation stops here', 'Emulated');
  };
  const names = Object.keys({
    ...createActivities({
      db: wdb,
      envelopeKey: TEST_ENVELOPE_KEY,
      modelFor: registry,
      log: pino({ level: 'silent' }),
    } as Parameters<typeof createActivities>[0]),
    ...createPlanningActivities({
      db: wdb,
      envelopeKey: TEST_ENVELOPE_KEY,
      modelFor: registry,
      log: pino({ level: 'silent' }),
    } as Parameters<typeof createPlanningActivities>[0]),
  });
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
  });
  const worker = await Worker.create({
    connection,
    namespace: 'aicos',
    taskQueue, // the base queue only: it never knew the ledger queue
    workflowsPath,
    activities: Object.fromEntries(names.map((n) => [n, emulate(n)])),
    shutdownGraceTime: '2 seconds',
  });
  const running = worker.run();
  return {
    get handed() {
      return state.handed;
    },
    get sawRun() {
      return state.sawRun;
    },
    async stop() {
      worker.shutdown();
      await running;
      await connection.close();
      await wdb.destroy();
    },
  };
}

// ------------------------------------------------------------------ helpers
async function project(slug: string): Promise<string> {
  return Project.parse(
    (await alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h).expect(201))
      .body,
  ).id;
}
async function readyTask(projectId: string): Promise<string> {
  const t = await alice
    .post(
      `/v1/projects/${projectId}/tasks`,
      { title: `Task ${randomUUID().slice(0, 8)}`, description: 'Answer briefly.' },
      h,
    )
    .expect(201);
  await alice
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return t.body.id;
}
async function agent(slug: string, modelRoutes: string[]) {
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
          modelRoutes,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
const limit = async (projectId: string, who = rustAlice) =>
  ProjectSpendLimit.parse(
    (await who.get(`/v1/projects/${projectId}/spend-limit`, h).expect(200)).body,
  );
async function setLimit(projectId: string, limitMicros: number | null) {
  const cur = await limit(projectId);
  return ProjectSpendLimit.parse(
    (
      await rustAlice
        .put(`/v1/projects/${projectId}/spend-limit`, { limitMicros }, ifm(cur.version))
        .expect(200)
    ).body,
  );
}
const ctx = (): Ctx => ({
  scope: { tenantId: h['X-Tenant-Id']!, userId: ids.alice },
  correlationId: randomUUID(),
});
/** The run-creation transaction commits; the process dies before the after-commit dispatch. */
const crashAfterCommit = async (taskId: string, agentId: string) => {
  const r = await withTenantTx(api.deps.db, ctx().scope, (trx) =>
    runtime().createRun(trx, ctx(), taskId, agentId),
  );
  return { id: r.id, workflow_id: `agent-run-${r.id}` };
};
const queueOf = async (workflowId: string) =>
  (await api.deps.temporal.workflow.getHandle(workflowId).describe()).taskQueue;
const route = async (table: 'agent_runs' | 'plan_drafts', id: string) =>
  (
    await db.su.query<{ execution_route: string }>(
      `SELECT execution_route FROM ${table} WHERE id = $1`,
      [id],
    )
  ).rows[0]!.execution_route;
async function plannerDraft(projectId: string, plannerId: string) {
  const objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: `Objective ${projectId}` }, h)
        .expect(201)
    ).body,
  );
  const proj = Project.parse((await alice.get(`/v1/projects/${projectId}`, h).expect(200)).body);
  await alice
    .patch(`/v1/projects/${projectId}`, { objectiveId: objective.id }, ifm(proj.version))
    .expect(200);
  return PlanDraft.parse(
    (
      await alice
        .post(`/v1/objectives/${objective.id}/plan-drafts`, { projectId, agentId: plannerId }, h)
        .expect(201)
    ).body,
  );
}
async function until(f: () => Promise<boolean>, what: string, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}
/** What the run-bound worker role sees of one run, with or without the capability. */
async function workerSees(runId: string, capable: boolean) {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
              set_config('app.spend_ledger', $3, true)`,
      [h['X-Tenant-Id'], runId, capable ? '1' : ''],
    );
    const r = await c.query<{ runs: number; drafts: number; endpoints: number }>(
      `SELECT (SELECT count(*)::int FROM agent_runs) AS runs,
              (SELECT count(*)::int FROM plan_drafts) AS drafts,
              (SELECT count(*)::int FROM model_endpoints) AS endpoints`,
    );
    await c.query('ROLLBACK');
    return r.rows[0]!;
  } finally {
    await c.end();
  }
}
/** Superuser change with triggers off: what an older API process wrote, or the clock moving. */
async function arrange(sql: string, args: unknown[]) {
  await db.su.query('BEGIN');
  try {
    await db.su.query('SET LOCAL session_replication_role = replica');
    await db.su.query(sql, args);
    await db.su.query('COMMIT');
  } catch (e) {
    await db.su.query('ROLLBACK');
    throw e;
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'fence-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids = { alice: (await alice.get('/v1/me').expect(200)).body.id as string };
  const bobTenant = await createTenant(bob, 'fence-other');
  bh = { 'X-Tenant-Id': bobTenant };

  // /<mode>/v1/chat/completions, counted per mode on arrival; `legacy` answers when released.
  standIn = createServer((req, res) => {
    const mode = req.url?.split('/')[1] ?? '';
    calls[mode] = (calls[mode] ?? 0) + 1;
    req.resume();
    req.on('end', () => {
      const answer = () => {
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Done.' } }],
            usage: { prompt_tokens: 30, completion_tokens: 10 },
          }),
        );
      };
      if (mode === 'legacy') hanging.push(answer);
      else answer();
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => standIn.once('listening', r));
  const port = (standIn.address() as AddressInfo).port;
  for (const alias of ['paid', 'paid2'])
    await alice
      .post(
        `/v1/companies/${p.company}/model-endpoints`,
        {
          alias,
          baseUrl: `http://127.0.0.1:${port}/${alias}/v1`,
          pricePer1kPromptMicros: 0,
          pricePer1kCompletionMicros: 1000,
        },
        h,
      )
      .expect(201);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: Object.values(R),
        maxSteps: 5,
        maxToolCalls: 5,
        maxTotalTokens: 20_000,
        maxDurationSeconds: 120,
        maxCostMicros: 1_000_000,
        routing: 'ordered',
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  old = await startPreLedgerWorker(port);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  for (const release of hanging.splice(0)) release();
  await ledger?.stop();
  await old?.stop();
  await api?.close();
  standIn?.close();
  await db?.drop();
});

describe('new work goes only to spend-ledger workers', () => {
  let pr: string;
  let runner: string;
  let run: { id: string; workflowId: string };
  let recovered: { id: string; workflow_id: string };
  let draft: { id: string; planningRunId: string };

  it('with only a pre-ledger worker running, a task run and a plan stay queued: no request', async () => {
    pr = await project('fence-zero');
    runner = await agent('fence-runner', [R.paid, R.paid2]); // a paid fallback too
    const planner = await agent('fence-planner', [R.paid]);
    const before = { ...calls };
    const started = AgentRun.parse(
      (
        await alice
          .post(`/v1/tasks/${await readyTask(pr)}/runs`, { agentId: runner }, h)
          .expect(202)
      ).body,
    );
    run = { id: started.id, workflowId: `agent-run-${started.id}` };
    const d = await plannerDraft(pr, planner);
    draft = { id: d.id, planningRunId: d.planningRunId };
    // A crash after commit: the reconciler will hand this one over later.
    const c = await crashAfterCommit(await readyTask(pr), runner);
    recovered = { id: c.id, workflow_id: c.workflow_id };

    // The routing decision is persisted on the run, its dispatch record and the draft.
    expect(await route('agent_runs', run.id)).toBe('ledger');
    expect(await route('agent_runs', recovered.id)).toBe('ledger');
    expect(await route('plan_drafts', draft.id)).toBe('ledger');
    const rec = await db.su.query<{ execution_route: string }>(
      `SELECT execution_route FROM run_dispatches WHERE run_id = $1`,
      [recovered.id],
    );
    expect(rec.rows[0]?.execution_route).toBe('ledger');
    expect(await queueOf(run.workflowId)).toBe(ledgerQueue);
    expect(await queueOf(planWorkflowId(draft.planningRunId))).toBe(ledgerQueue);

    // A zero cap set while the work waits: nothing earlier can send outside the ledger, so it
    // is active at once.
    const set = await setLimit(pr, 0);
    expect(set).toMatchObject({
      limitMicros: 0,
      activeThisMonth: true,
      enforcedThisMonth: true,
      deferral: null,
      unfencedWork: [],
      unfencedWorkTotal: 0,
      availableMicros: 0,
    });
    // No spend-ledger worker polls: the reason is exposed, the work waits.
    expect(set.ledgerWorkers).toEqual({
      state: 'offline',
      waitingTaskRuns: 2,
      waitingPlanningRuns: 1,
    });
    await sleep(3_000);
    const r = AgentRun.parse((await alice.get(`/v1/agent-runs/${run.id}`, h).expect(200)).body);
    expect(r.state).toBe('queued');
    const dd = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${draft.id}`, h)).body);
    expect(dd.status).toBe('generating');
    expect(old!.handed).toBe(0);
    expect({ ...calls }).toEqual(before);
  });

  it('a member reads the reason; another tenant sees nothing', async () => {
    expect((await limit(pr, dave)).ledgerWorkers.state).toBe('offline');
    await bob.get(`/v1/projects/${pr}/spend-limit`, bh).expect(404);
    await bob.get(`/v1/projects/${pr}/spend-limit`, h).expect(404);
  });

  it('a recovered dispatch stays on the ledger queue; an older API process cannot recover it', async () => {
    await db.su.query(
      `UPDATE run_dispatches SET due_at = now() - interval '1 second' WHERE run_id = $1`,
      [recovered.id],
    );
    // The claim an older API process calls (it would start the workflow on the base queue).
    const legacyClaim = await asRuntime(db.runtimeUrl, {}, (c) =>
      c.query(`SELECT run_id FROM auth.claim_pending_run_dispatches(100, 10)`),
    );
    expect(legacyClaim.rows).toEqual([]);
    const pass = await runNativeDispatchReconcile(api.deps.env);
    expect(pass).toMatchObject({ claimed: 1, started: 1 });
    expect(await queueOf(recovered.workflow_id)).toBe(ledgerQueue);
    await sleep(1_000);
    expect(old!.handed).toBe(0);
  });

  it('a misrouted pre-ledger worker would see no ledger run, endpoint or planning run', async () => {
    expect(await workerSees(run.id, false)).toEqual({ runs: 0, drafts: 0, endpoints: 0 });
    expect(await workerSees(run.id, true)).toMatchObject({ runs: 1, endpoints: 2 });
    expect(await workerSees(draft.planningRunId, false)).toEqual({
      runs: 0,
      drafts: 0,
      endpoints: 0,
    });
    expect(await workerSees(draft.planningRunId, true)).toMatchObject({ drafts: 1, endpoints: 1 });
    // Nor can it change one.
    const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
        [h['X-Tenant-Id'], run.id],
      );
      const u = await c.query(`UPDATE agent_runs SET state = 'running' WHERE id = $1`, [run.id]);
      expect(u.rowCount).toBe(0);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });

  it('the spend-ledger worker refuses all of it under the zero cap, across a restart: zero requests', async () => {
    const before = { paid: calls.paid ?? 0, paid2: calls.paid2 ?? 0, legacy: calls.legacy ?? 0 };
    ledger = await startTestWorker(db, taskQueue, registry);
    // Restarted at once: whatever it had begun is picked up again by the next process.
    await ledger.stop();
    ledger = await startTestWorker(db, taskQueue, registry);
    const done = (id: string) =>
      waitForRun(
        alice,
        h['X-Tenant-Id']!,
        id,
        (x) => x.state !== 'queued' && x.state !== 'running',
      );
    const [a, b] = (await Promise.all([done(run.id), done(recovered.id)])).map((x) =>
      AgentRun.parse(x),
    );
    for (const x of [a!, b!]) {
      expect(x.outcome).toBe('budget_exhausted');
      expect(x.failureReason).toMatch(/project_spend_limit_exceeded/);
    }
    let d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${draft.id}`, h)).body);
    await until(async () => {
      d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${draft.id}`, h)).body);
      return d.status !== 'generating';
    }, 'the draft');
    expect(d.status).toBe('failed');
    expect(d.failureReason).toMatch(/project_spend_limit_exceeded/);
    expect({
      paid: (calls.paid ?? 0) - before.paid,
      paid2: (calls.paid2 ?? 0) - before.paid2,
      legacy: (calls.legacy ?? 0) - before.legacy,
    }).toEqual({ paid: 0, paid2: 0, legacy: 0 });
    expect(old!.handed).toBe(0);
    // The worker is now seen polling its queue.
    await until(
      async () => {
        const views = await Promise.all([limit(pr), limit(pr, alice)]);
        return views.every((view) => view.ledgerWorkers.state === 'online');
      },
      'both API processes to refresh their poller observations',
      25_000,
    );
    expect((await limit(pr)).ledgerWorkers).toMatchObject({
      waitingTaskRuns: 0,
      waitingPlanningRuns: 0,
    });
  });
});

describe('activation accounts for work outside the ledger', () => {
  it('a legacy run in flight on a pre-ledger worker defers activation until it ends', async () => {
    // Only the pre-ledger worker polls now (the current one also drains the base queue).
    await ledger?.stop();
    ledger = null;
    const pr = await project('fence-legacy');
    const a = await agent('legacy-runner', [R.paid]);
    // An older API process created and started this run: legacy route, base queue.
    const created = await crashAfterCommit(await readyTask(pr), a);
    await arrange(`UPDATE agent_runs SET execution_route = 'legacy' WHERE id = $1`, [created.id]);
    await arrange(`UPDATE run_dispatches SET execution_route = 'legacy' WHERE run_id = $1`, [
      created.id,
    ]);
    const before = calls.legacy ?? 0;
    // Our recovery keeps it on the queue it was created for.
    await db.su.query(
      "UPDATE run_dispatches SET due_at = now() - interval '1 second' WHERE run_id = $1",
      [created.id],
    );
    expect(await runNativeDispatchReconcile(api.deps.env)).toMatchObject({
      claimed: 1,
      started: 1,
    });
    expect(await queueOf(created.workflow_id)).toBe(taskQueue);
    // The pre-ledger worker takes it, sends without a reservation and waits for the answer.
    await until(async () => (calls.legacy ?? 0) > before, 'the legacy request');

    const set = await setLimit(pr, 1_000_000);
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
      .toISOString()
      .slice(0, 7);
    expect(set).toMatchObject({
      effectiveMonth: next,
      activeThisMonth: false,
      enforcedThisMonth: false,
      availableMicros: null,
      deferral: { code: 'spend_history_unresolved' },
      unfencedWorkTotal: 1,
      unfencedWork: [{ kind: 'task_run', runId: created.id, state: 'queued' }],
    });
    expect(set.deferral?.message).toMatch(/started outside the spend ledger/);

    // The next month arrives while it is still in flight: enforced, but not declared active.
    await arrange(
      `UPDATE project_spend_limits
          SET effective_month = date_trunc('month', now() AT TIME ZONE 'UTC')::date
        WHERE project_id = $1`,
      [pr],
    );
    const draining = await limit(pr);
    const reference = await limit(pr, alice);
    // Each process samples Temporal on its own clock. The persisted limit and work must match.
    expect({ ...draining, ledgerWorkers: { ...draining.ledgerWorkers, state: null } }).toEqual({
      ...reference,
      ledgerWorkers: { ...reference.ledgerWorkers, state: null },
    });
    expect(draining).toMatchObject({
      enforcedThisMonth: true,
      activeThisMonth: false,
      availableMicros: 1_000_000,
      deferral: { code: 'spend_work_unfenced' },
      unfencedWorkTotal: 1,
    });
    expect(draining.deferral?.message).toMatch(/can still send model requests outside the ledger/);

    // It drains (the old worker's call answers; the run ends): now the limit is active.
    for (const release of hanging.splice(0)) release();
    await api.deps.temporal.workflow
      .getHandle(created.workflow_id)
      .terminate('drained')
      .catch(() => undefined);
    await arrange(
      `UPDATE agent_runs SET state = 'failed', outcome = 'failed', failure_reason = 'drained',
              ended_at = now() WHERE id = $1`,
      [created.id],
    );
    expect(await limit(pr)).toMatchObject({
      activeThisMonth: true,
      enforcedThisMonth: true,
      deferral: null,
      unfencedWork: [],
      unfencedWorkTotal: 0,
    });
  });

  it('an already-dispatched paid private-pool job defers activation', async () => {
    const pr = await project('fence-pool');
    const a = await agent('pool-runner', [R.paid]);
    const created = await crashAfterCommit(await readyTask(pr), a);
    const poolId = (
      await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Laptop' }, h).expect(201)
    ).body.id as string;
    // A paid pool call was reserved (zero hold: unbounded) and its job leased by the pool.
    await arrange(
      `INSERT INTO model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
         agent_run_id, attempt_key, step, attempt, route, prompt_per_1k_micros, completion_per_1k_micros,
         private_pool, reserved_micros, state, settled_micros, resolved_at)
       VALUES ($1, $2, $3, date_trunc('month', now() AT TIME ZONE 'UTC')::date, 'task_run', $4, $4,
               $6, '3', 1, $5, 0, 1000, true, 0, 'settled', 0, now())`,
      [h['X-Tenant-Id'], p.company, pr, created.id, R.paid, `${created.id}:3:1:1`],
    );
    const job = await db.su.query<{ id: string }>(
      `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
       VALUES ($1, $2, $3, $4, 3, 'model_step', '{}') RETURNING id`,
      [h['X-Tenant-Id'], p.company, poolId, created.id],
    );
    const set = await setLimit(pr, 1_000_000);
    expect(set).toMatchObject({
      activeThisMonth: false,
      deferral: { code: 'spend_history_unresolved' },
      unfencedWorkTotal: 1,
      unfencedWork: [{ kind: 'pool_job', jobId: job.rows[0]!.id, runId: created.id }],
    });
    expect(set.deferral?.message).toMatch(/paid private-pool job that can still send/);
    // The pool reports it finished: nothing outside the ledger is left.
    await arrange(
      `UPDATE pool_jobs SET status = 'completed', result = '{}', finished_at = now(), attempts = 1
        WHERE id = $1`,
      [job.rows[0]!.id],
    );
    expect(await limit(pr)).toMatchObject({ unfencedWork: [], unfencedWorkTotal: 0 });
  });
});
