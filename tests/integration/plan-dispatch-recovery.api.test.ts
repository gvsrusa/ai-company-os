import { runNativeDispatchReconcile } from '../../apps/api/src/operations/native-reconcile.js';
import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServiceError, WorkflowNotFoundError, type Client } from '@temporalio/client';
import type { Logger } from 'pino';
import { ExecutionPolicy, Objective, PlanDraft, Project } from '@aicos/contracts';
import { withTenantTx } from '@aicos/database';
import { PlanningService, type Ctx } from '../../apps/api/src/planning/planning.service.js';
import { PlanDispatchReconciler } from '../../apps/api/src/planning/plan-dispatch.reconciler.js';
import { PlanDraftReconciler } from '../../apps/api/src/planning/plan-draft.reconciler.js';
import { ENV, LOGGER } from '../../apps/api/src/tokens.js';
import type { Env } from '../../apps/api/src/config/env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * Durable planning dispatch (ADR-0086). Real Keycloak users, real PostgreSQL with RLS, real
 * Temporal and the real planning worker; the planner's model is a paid scripted model so every
 * billable call is counted. A crash is the draft-creation transaction committed through the
 * API's own PlanningService without the after-commit dispatch (or with only part of it); a lost
 * Temporal answer and an outage are a PlanningService whose Temporal client is wrapped.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let otherTenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
const ids: Record<string, string> = {};
const leftRunning: string[] = [];

const PAID = 'test:paid';
const PLAN = JSON.stringify({ tasks: [{ key: 'schema', title: 'Design the order schema' }] });
const paid = new ScriptedModel(() => ({ content: PLAN, promptTokens: 40, completionTokens: 60 }), {
  promptPer1kMicros: 1000,
  completionPer1kMicros: 2000,
});
const taskQueue = `test-plan-dispatch-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

const env = () => api.app.get<Env>(ENV);
const log = () => api.app.get<Logger>(LOGGER);
const planning = () => api.app.get(PlanningService);
const nativePass = () => runNativeDispatchReconcile(env(), undefined, 'plan');
const ctx = (): Ctx => ({
  scope: { tenantId: tenant, userId: ids.alice! },
  correlationId: randomUUID(),
});
/** The same service with its Temporal client replaced (lost answers, an outage). */
const planningWith = (temporal: Pick<Client, 'workflow'>) =>
  new PlanningService(api.deps.db, env(), log(), temporal as Client);
const reconcilerWith = (svc: PlanningService) =>
  new PlanDispatchReconciler(api.deps.db, svc, log());
const wf = (planningRunId: string) =>
  api.deps.temporal.workflow.getHandle(`plan-draft-${planningRunId}`);
async function missing(planningRunId: string) {
  try {
    await wf(planningRunId).describe();
    return false;
  } catch (e) {
    if (e instanceof WorkflowNotFoundError) return true;
    throw e;
  }
}

const getDraft = async (id: string) =>
  PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
async function waitDraft(id: string) {
  const until = Date.now() + 30_000;
  for (;;) {
    const d = await getDraft(id);
    if (d.status !== 'draft' && d.status !== 'generating') return d;
    if (Date.now() > until) throw new Error(`draft ${id} still ${d.status}`);
    await new Promise((res) => setTimeout(res, 200));
  }
}
/** The draft-creation transaction commits; the process dies before the after-commit dispatch. */
async function crashAfterCommit() {
  const c = ctx();
  return withTenantTx(api.deps.db, c.scope, (trx) =>
    planning().createDraft(trx, c, objective.id, {
      projectId: p.commerceProject,
      agentId: planner,
    }),
  );
}
/** …or right after marking it generating, before the workflow start. */
async function crashAfterGenerating() {
  const d = await crashAfterCommit();
  await db.su.query(
    `UPDATE plan_drafts SET status = 'generating', dispatch_deadline = now() + interval '1 hour'
      WHERE id = $1`,
    [d.id],
  );
  return d;
}
const dispatchRow = async (draftId: string) =>
  (
    await db.su.query<{ state: string; attempts: number; due_future: boolean }>(
      `SELECT state, attempts, due_at > now() AS due_future FROM plan_dispatches WHERE draft_id = $1`,
      [draftId],
    )
  ).rows[0];
/** Due now (and any earlier lease lapsed, as after LEASE_SECONDS). */
const overdue = (draftId: string) =>
  db.su.query(
    `UPDATE plan_dispatches SET due_at = now() - interval '1 second',
            claimed_until = CASE WHEN claimed_until IS NULL THEN NULL ELSE now() - interval '1 second' END
      WHERE draft_id = $1`,
    [draftId],
  );
/** Bypasses the guards (test set-up only): past the retry window / the dispatch deadline. */
const force = (q: string) =>
  db.su.query(`BEGIN; SET LOCAL session_replication_role = replica; ${q}; COMMIT;`);
const audits = async (id: string, like: string) =>
  (
    await db.su.query<{ action: string; actor_type: string }>(
      `SELECT action, actor_type FROM audit_events WHERE resource_id = $1 AND action LIKE $2 ORDER BY created_at`,
      [id, like],
    )
  ).rows;
const draftCount = async () =>
  Number(
    (
      await db.su.query<{ n: string }>(
        `SELECT count(*) AS n FROM plan_drafts WHERE tenant_id = $1`,
        [tenant],
      )
    ).rows[0]!.n,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
  api = await startApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, (route) => {
    if (route !== PAID) throw new Error(`no model for ${route}`);
    return paid;
  });
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-dispatch-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  ids.bob = await me(bob);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [PAID],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 60,
        maxCostMicros: Math.max(cur.maxCostMicros, 10_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  planner = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'planner',
          name: 'Planner',
          roleTitle: 'Engineer',
          instructions: 'Plan carefully.',
          allowedTools: ['task_details'],
          modelRoutes: [PAID],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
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
  otherTenant = await createTenant(bob, 'plan-dispatch-other');
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  for (const id of leftRunning)
    await wf(id)
      .terminate('test cleanup')
      .catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('the plan dispatch record', () => {
  it('is written with the draft and settled by the normal after-commit dispatch', async () => {
    const calls = paid.calls;
    const r = await alice
      .post(
        `/v1/objectives/${objective.id}/plan-drafts`,
        { projectId: p.commerceProject, agentId: planner },
        h,
      )
      .expect(201);
    const created = PlanDraft.parse(r.body);
    expect(created.dispatch).toEqual({ state: 'started', attempts: 0 });
    const d = await waitDraft(created.id);
    expect(d.status).toBe('ready');
    expect(paid.calls - calls).toBe(1);
    expect((await nativePass()).claimed).toBe(0);
    // A settled record is final.
    await expect(overdue(d.id)).rejects.toThrow(/a started plan dispatch is final/);
    // The draft's run id and route are bound: a record can never point elsewhere.
    await expect(
      db.su.query(`UPDATE plan_dispatches SET execution_route = 'legacy' WHERE draft_id = $1`, [
        d.id,
      ]),
    ).rejects.toThrow();
  });

  it('is invisible to other tenants and to non-members', async () => {
    const d = await crashAfterCommit();
    const asNonMember = await withTenantTx(
      api.deps.db,
      { tenantId: tenant, userId: ids.bob! },
      (trx) => trx.selectFrom('plan_dispatches').select('draft_id').execute(),
    );
    expect(asNonMember).toEqual([]);
    const fromOther = await withTenantTx(
      api.deps.db,
      { tenantId: otherTenant, userId: ids.bob! },
      (trx) =>
        trx.selectFrom('plan_dispatches').select('draft_id').where('draft_id', '=', d.id).execute(),
    );
    expect(fromOther).toEqual([]);
    await bob.get(`/v1/plan-drafts/${d.id}`, { 'X-Tenant-Id': otherTenant }).expect(404);
    await bob.get(`/v1/plan-drafts/${d.id}`, h).expect(404);
    // Recover it so it does not linger for later tests.
    await overdue(d.id);
    expect(await nativePass()).toMatchObject({ started: 1 });
    await waitDraft(d.id);
  });
});

describe('recovery after a crash', () => {
  it('killed after the draft commit: one workflow on the ledger queue, one paid call', async () => {
    const calls = paid.calls;
    const d = await crashAfterCommit();
    expect(await getDraft(d.id)).toMatchObject({
      status: 'draft',
      dispatch: { state: 'pending', attempts: 0 },
    });
    // Not yet due: the after-commit dispatch has its grace period.
    expect((await nativePass()).claimed).toBe(0);
    await overdue(d.id);
    expect(await nativePass()).toMatchObject({ claimed: 1, started: 1 });
    const first = await wf(d.planningRunId).describe();
    // A ledger-routed draft is recovered onto the spend-ledger queue, never the legacy one.
    expect(first.taskQueue).toBe(env().SPEND_LEDGER_TASK_QUEUE);
    expect(first.taskQueue).not.toBe(env().TEMPORAL_TASK_QUEUE);
    expect(await waitDraft(d.id)).toMatchObject({
      status: 'ready',
      dispatch: { state: 'started' },
      usageMeasured: true,
    });
    expect(paid.calls - calls).toBe(1);
    expect(await audits(d.id, 'plan_draft.dispatch_%')).toEqual([
      { action: 'plan_draft.dispatch_recovered', actor_type: 'service' },
    ]);
    // A late after-commit dispatch, and another pass, change nothing.
    expect(await planning().dispatch({ ...ctx(), actorType: 'human' }, d.id, 'now')).toEqual({
      state: 'settled',
    });
    expect((await nativePass()).claimed).toBe(0);
    expect((await wf(d.planningRunId).describe()).runId).toBe(first.runId);
    expect(paid.calls - calls).toBe(1);
  });

  it('killed after marking it generating: described as missing, started once', async () => {
    const calls = paid.calls;
    const d = await crashAfterGenerating();
    expect(await missing(d.planningRunId)).toBe(true);
    await overdue(d.id);
    expect(await nativePass()).toMatchObject({ claimed: 1, started: 1 });
    expect((await waitDraft(d.id)).status).toBe('ready');
    expect(paid.calls - calls).toBe(1);
  });

  it('killed after Temporal accepted the start: the answer is lost, confirmed, never repeated', async () => {
    const calls = paid.calls;
    const d = await crashAfterCommit();
    let starts = 0;
    const lossy = planningWith({
      workflow: {
        getHandle: (id: string) => api.deps.temporal.workflow.getHandle(id),
        start: async (...a: Parameters<Client['workflow']['start']>) => {
          starts += 1;
          await api.deps.temporal.workflow.start(...a);
          throw new Error('Deadline exceeded while waiting for the response');
        },
      } as never,
    });
    expect(await lossy.dispatch({ ...ctx(), actorType: 'human' }, d.id, 'now')).toEqual({
      state: 'pending',
    });
    // The founder is told the hand-off is being confirmed, not asked to draft again.
    const shown = await getDraft(d.id);
    expect(shown.dispatch).toEqual({ state: 'pending', attempts: 1 });
    expect(['generating', 'ready']).toContain(shown.status);
    const accepted = await wf(d.planningRunId).describe();
    await overdue(d.id);
    expect(await nativePass()).toMatchObject({ claimed: 1, started: 1 });
    expect(await dispatchRow(d.id)).toMatchObject({ state: 'started' });
    expect((await waitDraft(d.id)).status).toBe('ready');
    expect(starts).toBe(1);
    expect((await wf(d.planningRunId).describe()).runId).toBe(accepted.runId);
    expect(paid.calls - calls).toBe(1);
  });

  it('two reconcilers racing a client replay: one draft, one execution, one paid call', async () => {
    const calls = paid.calls;
    const before = await draftCount();
    const key = randomUUID();
    const body = { projectId: p.commerceProject, agentId: planner };
    // The API dies after the create commits (its after-commit dispatch never runs).
    const svc = planning();
    const real = svc.dispatch.bind(svc);
    svc.dispatch = async () => ({ state: 'pending' });
    const first = PlanDraft.parse(
      (
        await alice
          .post(`/v1/objectives/${objective.id}/plan-drafts`, body, {
            ...h,
            'Idempotency-Key': key,
          })
          .expect(201)
      ).body,
    );
    svc.dispatch = real;
    expect(first.dispatch).toEqual({ state: 'pending', attempts: 0 });
    await overdue(first.id);
    const [a, b, replay] = await Promise.all([
      nativePass(),
      reconcilerWith(planning()).runOnce(),
      alice.at(native.publicUrl).post(`/v1/objectives/${objective.id}/plan-drafts`, body, {
        ...h,
        'Idempotency-Key': key,
      }),
    ]);
    expect(replay.status).toBe(201);
    expect(PlanDraft.parse(replay.body).id).toBe(first.id);
    expect(a.claimed + b.claimed).toBeLessThanOrEqual(1);
    expect(await waitDraft(first.id)).toMatchObject({
      status: 'ready',
      dispatch: { state: 'started' },
    });
    expect(await draftCount()).toBe(before + 1);
    expect(paid.calls - calls).toBe(1);
    expect(await nativePass()).toMatchObject({ claimed: 0 });
  });
});

describe('uncertainty and the retry window', () => {
  it('a Temporal outage preserves uncertainty, even past the window and the deadline', async () => {
    const calls = paid.calls;
    const d = await crashAfterGenerating();
    const unavailable = async () => {
      throw new Error('14 UNAVAILABLE: Connection dropped');
    };
    const down = reconcilerWith(
      planningWith({
        workflow: { getHandle: () => ({ describe: unavailable }), start: unavailable } as never,
      }),
    );
    await force(
      `UPDATE plan_dispatches SET expires_at = now() - interval '1 minute', due_at = now() - interval '1 second'
        WHERE draft_id = '${d.id}';
       UPDATE plan_drafts SET dispatch_deadline = now() - interval '1 minute' WHERE id = '${d.id}'`,
    );
    const before = await getDraft(d.id);
    expect(await down.runOnce()).toMatchObject({ claimed: 1, pending: 1 });
    expect(await dispatchRow(d.id)).toMatchObject({
      state: 'pending',
      attempts: 1,
      due_future: true,
    });
    expect(await getDraft(d.id)).toMatchObject({
      status: 'generating',
      version: before.version,
      dispatch: { state: 'pending', attempts: 1 },
    });
    // The outcome reconciler leaves an unconfirmed hand-off alone, though its deadline passed.
    await api.app.get(PlanDraftReconciler).runOnce();
    expect((await getDraft(d.id)).status).toBe('generating');
    // Temporal back: the workflow is confirmed missing past the window, so it is not started.
    await overdue(d.id);
    expect(await nativePass()).toMatchObject({ claimed: 1, refused: 1 });
    const failed = await getDraft(d.id);
    expect(failed).toMatchObject({
      status: 'failed',
      usageMeasured: true,
      dispatch: { state: 'refused' },
    });
    expect(failed.failureReason).toMatch(/never started/);
    expect(await missing(d.planningRunId)).toBe(true);
    expect(paid.calls - calls).toBe(0);
  });

  it('a draft stranded before the hand-off past the window fails without a workflow', async () => {
    const d = await crashAfterCommit();
    await force(
      `UPDATE plan_dispatches SET expires_at = now() - interval '1 minute', due_at = now() - interval '1 second'
        WHERE draft_id = '${d.id}'`,
    );
    // It was never handed over, so past the window it fails at once, even on a replay.
    expect(await planning().dispatch({ ...ctx(), actorType: 'human' }, d.id, 'now')).toEqual({
      state: 'refused',
    });
    const f = await getDraft(d.id);
    expect(f).toMatchObject({
      status: 'failed',
      usageMeasured: true,
      dispatch: { state: 'refused' },
    });
    expect(await missing(d.planningRunId)).toBe(true);
  });

  it('a finished workflow is confirmed, never restarted; its outcome belongs to the outcome reconciler', async () => {
    const d = await crashAfterGenerating();
    // Temporal accepted the start on a queue nobody polls; the answer was lost; it then ended.
    const lost = planningWith({
      workflow: {
        getHandle: (id: string) => api.deps.temporal.workflow.getHandle(id),
        start: async (name: string, o: Record<string, unknown>) => {
          await api.deps.temporal.workflow.start(name, {
            ...o,
            taskQueue: `nobody-${randomUUID()}`,
          } as never);
          throw new Error('Deadline exceeded while waiting for the response');
        },
      } as never,
    });
    // Generating already: the dispatch looks the workflow up first, finds none, starts it.
    expect(await lost.dispatch({ ...ctx(), actorType: 'human' }, d.id, 'now')).toEqual({
      state: 'pending',
    });
    await wf(d.planningRunId).terminate('ended before anyone recorded the hand-off');
    const ended = await wf(d.planningRunId).describe();
    expect(ended.status.name).toBe('TERMINATED');
    await overdue(d.id);
    expect(await nativePass()).toMatchObject({ claimed: 1, started: 1 });
    const after = await wf(d.planningRunId).describe();
    expect(after.runId).toBe(ended.runId);
    expect(after.status.name).toBe('TERMINATED');
    expect((await getDraft(d.id)).status).toBe('generating');
    // Past its deadline, the outcome reconciler gives it its definitive outcome.
    await force(
      `UPDATE plan_drafts SET dispatch_deadline = now() - interval '1 minute' WHERE id = '${d.id}'`,
    );
    await api.app.get(PlanDraftReconciler).runOnce();
    const f = await getDraft(d.id);
    expect(f.status).toBe('failed');
    expect(f.failureReason).toMatch(/ended \(terminated\)/);
  });

  it('a definitive refusal fails the draft at once; nothing was generated', async () => {
    const d = await crashAfterCommit();
    const refusing = planningWith({
      workflow: {
        getHandle: (id: string) => api.deps.temporal.workflow.getHandle(id),
        start: async () => {
          throw new ServiceError('invalid argument', {
            cause: Object.assign(new Error('bad request'), { code: 3 }),
          });
        },
      } as never,
    });
    expect(await refusing.dispatch({ ...ctx(), actorType: 'human' }, d.id, 'now')).toEqual({
      state: 'refused',
    });
    const f = await getDraft(d.id);
    expect(f).toMatchObject({
      status: 'failed',
      usageMeasured: true,
      dispatch: { state: 'refused' },
    });
    expect(f.failureReason).toMatch(/could not be handed/);
    expect(await audits(d.id, 'plan_draft.failed')).toEqual([
      { action: 'plan_draft.failed', actor_type: 'human' },
    ]);
  });
});
