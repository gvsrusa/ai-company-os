import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkflowNotFoundError, type Client } from '@temporalio/client';
import type { Logger } from 'pino';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  Project,
} from '@aicos/contracts';
import { withTenantTx } from '@aicos/database';
import {
  ModelError,
  type ModelPricing,
  type ModelRequest,
  type ModelResponse,
} from '@aicos/agent-runtime';
import { PlanningService, type Ctx } from '../../apps/api/src/planning/planning.service.js';
import { PlanDispatchReconciler } from '../../apps/api/src/planning/plan-dispatch.reconciler.js';
import { ENV, LOGGER } from '../../apps/api/src/tokens.js';
import type { Env } from '../../apps/api/src/config/env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { pgUrl } from '../support/env.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * Cancel generation of a plan (ADR-0091). Real Keycloak users, real PostgreSQL with RLS, real
 * Temporal and the real planning worker. Every planner model is paid, so each billable call is
 * counted. A crash after the draft commit is the creation transaction committed without the
 * after-commit dispatch; a lost Temporal answer is a PlanningService whose client starts the
 * workflow and then throws; a provider call in flight is a model held at a gate.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let otherTenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string; // one route: test:paid
let gatedPlanner: string; // test:gated, then fallback test:fallback
const ids: Record<string, string> = {};
const started: string[] = [];

const PAID = 'test:paid';
const GATED = 'test:gated';
const FALLBACK = 'test:fallback';
const PRICE: ModelPricing = { promptPer1kMicros: 1000, completionPer1kMicros: 2000 };
const PLAN = JSON.stringify({ tasks: [{ key: 'schema', title: 'Design the order schema' }] });
const paid = new ScriptedModel(
  () => ({ content: PLAN, promptTokens: 40, completionTokens: 60 }),
  PRICE,
);
const fallback = new ScriptedModel(
  () => ({ content: PLAN, promptTokens: 40, completionTokens: 60 }),
  PRICE,
);

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
/** A paid model whose call is held in flight until released, then answers or fails. */
class GatedModel extends ScriptedModel {
  entered = deferred();
  gate = deferred();
  outcome: () => ModelResponse | Error = () => ({
    content: PLAN,
    toolCalls: [],
    promptTokens: 40,
    completionTokens: 60,
    durationMs: 1,
  });
  constructor() {
    super(() => ({}), PRICE);
  }
  reset() {
    this.entered = deferred();
    this.gate = deferred();
  }
  override async chat(_req: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    this.entered.resolve();
    await this.gate.promise;
    const o = this.outcome();
    if (o instanceof Error) throw o;
    return o;
  }
}
const gated = new GatedModel();
const models = (route: string) => {
  if (route === PAID) return paid;
  if (route === GATED) return gated;
  if (route === FALLBACK) return fallback;
  throw new Error(`no model for ${route}`);
};

const taskQueue = `test-plan-cancel-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const env = () => api.app.get<Env>(ENV);
const log = () => api.app.get<Logger>(LOGGER);
const planning = () => api.app.get(PlanningService);
const reconciler = () => api.app.get(PlanDispatchReconciler);
const ctx = (): Ctx => ({
  scope: { tenantId: tenant, userId: ids.alice! },
  correlationId: randomUUID(),
});
const planningWith = (temporal: Pick<Client, 'workflow'>) =>
  new PlanningService(api.deps.db, env(), log(), temporal as Client);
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
const reader = (who: ApiClient) =>
  client(native.publicUrl, who === dave ? 'dave@alpha.test' : 'alice@alpha.test');
const getDraft = async (id: string, c: ApiClient = alice) =>
  PlanDraft.parse((await reader(c).get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
const cancel = (id: string, version: number, c: ApiClient = alice) =>
  reader(c).post(`/v1/plan-drafts/${id}/cancel`, {}, ifm(version));
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, what: string) {
  const end = Date.now() + 30_000;
  for (;;) {
    const v = await f();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
/** The draft-creation transaction commits; the process dies before the after-commit dispatch. */
async function crashAfterCommit(agentId = planner) {
  const c = ctx();
  return withTenantTx(api.deps.db, c.scope, (trx) =>
    planning().createDraft(trx, c, objective.id, { projectId: p.commerceProject, agentId }),
  );
}
const reservations = async (draftId: string) =>
  (
    await db.su.query<{ route: string; state: string }>(
      `SELECT route, state FROM model_spend_reservations WHERE plan_draft_id = $1 ORDER BY created_at`,
      [draftId],
    )
  ).rows;
const taskRows = async (draftId: string) =>
  Number(
    (
      await db.su.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM plan_draft_tasks WHERE draft_id = $1`,
        [draftId],
      )
    ).rows[0]!.n,
  );
const dispatchState = async (draftId: string) =>
  (
    await db.su.query<{ state: string }>(`SELECT state FROM plan_dispatches WHERE draft_id = $1`, [
      draftId,
    ])
  ).rows[0]?.state;
const audits = async (id: string) =>
  (
    await db.su.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE resource_id = $1 AND action = 'plan_draft.cancelled'`,
      [id],
    )
  ).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, models);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-cancel-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.dave = await me(dave);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [PAID, GATED, FALLBACK],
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
  const agent = async (slug: string, modelRoutes: string[]) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Engineer',
            instructions: 'Plan carefully.',
            allowedTools: ['task_details'],
            modelRoutes,
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  planner = await agent('planner', [PAID]);
  gatedPlanner = await agent('gated-planner', [GATED, FALLBACK]);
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
  otherTenant = await createTenant(bob, 'plan-cancel-other');
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  gated.gate.resolve();
  for (const id of started)
    await wf(id)
      .terminate('test cleanup')
      .catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('cancel before any call is authorized: zero provider calls', () => {
  it('after the draft commit: the hand-off is withdrawn; replays and reconcilers start nothing', async () => {
    const calls = paid.calls;
    const d = await crashAfterCommit();
    expect(d).toMatchObject({ status: 'draft', dispatch: { state: 'pending' } });
    const r = await cancel(d.id, d.version).expect(200);
    const c = PlanDraft.parse(r.body);
    expect(r.headers.etag).toBe(`"${c.version}"`);
    expect(c).toMatchObject({
      status: 'cancelled',
      usageMeasured: true,
      dispatch: { state: 'cancelled' },
      cancellation: {
        cancelledBy: ids.alice,
        afterCall: false,
        calls: 0,
        settledMicros: 0,
        unresolvedMicros: 0,
      },
    });
    // A client replay of the dispatch and the reconciler (even once overdue) start nothing.
    expect(await planning().dispatch({ ...ctx(), actorType: 'human' }, d.id, 'now')).toEqual({
      state: 'settled',
    });
    await db.su.query(
      `BEGIN; SET LOCAL session_replication_role = replica;
       UPDATE plan_dispatches SET due_at = now() - interval '1 second' WHERE draft_id = '${d.id}'; COMMIT;`,
    );
    expect((await reconciler().runOnce()).claimed).toBe(0);
    expect(await missing(d.planningRunId)).toBe(true);
    expect(paid.calls - calls).toBe(0);
    expect(await reservations(d.id)).toEqual([]);
    expect(await audits(d.id)).toHaveLength(1);
    // Cancelling again returns it unchanged; the cancelled draft is final.
    const again = PlanDraft.parse((await cancel(d.id, d.version).expect(200)).body);
    expect(again.version).toBe(c.version);
    expect(await audits(d.id)).toHaveLength(1);
    await expect(
      db.su.query(`UPDATE plan_drafts SET status = 'generating' WHERE id = $1`, [d.id]),
    ).rejects.toThrow(/cancelled plan draft is final/);
  });

  it('after Temporal accepted a start whose answer was lost: the worker observes it before spending', async () => {
    const calls = paid.calls;
    const d = await crashAfterCommit();
    // Temporal accepts the start on a queue no worker polls yet; the answer is lost.
    const laterQueue = `test-plan-cancel-later-${randomUUID()}`;
    const lossy = planningWith({
      workflow: {
        getHandle: (id: string) => api.deps.temporal.workflow.getHandle(id),
        start: async (name: string, o: Record<string, unknown>) => {
          await api.deps.temporal.workflow.start(name, { ...o, taskQueue: laterQueue } as never);
          throw new Error('Deadline exceeded while waiting for the response');
        },
      } as never,
    });
    expect(await lossy.dispatch({ ...ctx(), actorType: 'human' }, d.id, 'now')).toEqual({
      state: 'pending',
    });
    started.push(d.planningRunId);
    const shown = await getDraft(d.id);
    expect(shown).toMatchObject({ status: 'generating', dispatch: { state: 'pending' } });
    // "Confirming dispatch": the founder withdraws the instruction.
    const c = PlanDraft.parse((await cancel(d.id, shown.version).expect(200)).body);
    expect(c).toMatchObject({
      status: 'cancelled',
      usageMeasured: true,
      dispatch: { state: 'cancelled' },
      cancellation: { afterCall: false, calls: 0 },
    });
    // The worker comes back and runs the accepted workflow: it sees the cancellation first.
    const late = await startTestWorker(db, laterQueue, models);
    try {
      const res = await wf(d.planningRunId).result();
      expect(res).toBe('already-finished');
    } finally {
      await late.stop();
    }
    expect(paid.calls - calls).toBe(0);
    expect(await reservations(d.id)).toEqual([]);
    expect(await taskRows(d.id)).toBe(0);
    expect(await getDraft(d.id)).toMatchObject({ status: 'cancelled', version: c.version });
    // Nobody settles or restarts a cancelled hand-off.
    expect(await planning().dispatch({ ...ctx(), actorType: 'service' }, d.id, 'recover')).toEqual({
      state: 'settled',
    });
    expect(await dispatchState(d.id)).toBe('cancelled');
  });
});

describe('cancel while a provider call is in flight', () => {
  it('keeps its one charge, never makes the late result a plan', async () => {
    gated.reset();
    gated.outcome = () => ({
      content: PLAN,
      toolCalls: [],
      promptTokens: 40,
      completionTokens: 60,
      durationMs: 1,
    });
    const g = gated.calls;
    const f = fallback.calls;
    const d = PlanDraft.parse(
      (
        await alice
          .post(
            `/v1/objectives/${objective.id}/plan-drafts`,
            { projectId: p.commerceProject, agentId: gatedPlanner },
            h,
          )
          .expect(201)
      ).body,
    );
    started.push(d.planningRunId);
    await gated.entered.promise;
    expect(await reservations(d.id)).toEqual([{ route: GATED, state: 'held' }]);
    const now = await getDraft(d.id);
    const c = PlanDraft.parse((await cancel(d.id, now.version).expect(200)).body);
    expect(c).toMatchObject({
      status: 'cancelled',
      usageMeasured: false,
      cancellation: { afterCall: true, calls: 1, settledMicros: 0 },
    });
    expect(c.cancellation!.unresolvedMicros).toBeGreaterThan(0);
    gated.gate.resolve();
    expect(await wf(d.planningRunId).result()).toBe('already-finished');
    const after = await until(
      () => getDraft(d.id),
      (x) => x.generatedAt !== null,
      'the in-flight usage',
    );
    // The actual charge is kept; the answer never became tasks; nothing else was called.
    expect(after).toMatchObject({
      status: 'cancelled',
      usageMeasured: true,
      tasks: [],
      modelRoute: GATED,
      cancellation: { afterCall: true, calls: 1, unresolvedMicros: 0 },
    });
    expect(after.usage).toMatchObject({ promptTokens: 40, completionTokens: 60 });
    expect(after.cancellation!.settledMicros).toBe(after.usage.costMicros);
    expect(after.cancellation!.settledMicros).toBeGreaterThan(0);
    expect(await reservations(d.id)).toEqual([{ route: GATED, state: 'settled' }]);
    expect(gated.calls - g).toBe(1);
    expect(fallback.calls - f).toBe(0);
    // Applying, editing and recording tasks on it are refused.
    await alice.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(after.version)).expect(409);
    await expect(
      db.su.query(
        `INSERT INTO plan_draft_tasks (tenant_id, company_id, draft_id, key, position, title)
         VALUES ($1, $2, $3, 'late', 0, 'Late')`,
        [tenant, p.company, d.id],
      ),
    ).rejects.toThrow(/only while the draft is generating/);
  });

  it('a transient failure of the in-flight call: no fallback, the ambiguous charge is kept', async () => {
    gated.reset();
    gated.outcome = () => new ModelError('upstream reset the connection', true, 'unknown');
    const g = gated.calls;
    const f = fallback.calls;
    const d = PlanDraft.parse(
      (
        await alice
          .post(
            `/v1/objectives/${objective.id}/plan-drafts`,
            { projectId: p.commerceProject, agentId: gatedPlanner },
            h,
          )
          .expect(201)
      ).body,
    );
    started.push(d.planningRunId);
    await gated.entered.promise;
    const c = PlanDraft.parse(
      (await cancel(d.id, (await getDraft(d.id)).version).expect(200)).body,
    );
    expect(c.cancellation).toMatchObject({ afterCall: true, calls: 1 });
    gated.gate.resolve();
    await wf(d.planningRunId).result();
    const after = await until(
      () => getDraft(d.id),
      (x) => x.generatedAt !== null,
      'the in-flight outcome',
    );
    expect(after).toMatchObject({ status: 'cancelled', usageMeasured: false, tasks: [] });
    expect(after.cancellation!.unresolvedMicros).toBeGreaterThan(0);
    expect(await reservations(d.id)).toEqual([{ route: GATED, state: 'ambiguous' }]);
    expect(gated.calls - g).toBe(1);
    expect(fallback.calls - f).toBe(0);
  });

  it('the database fence: an authorization racing the cancellation is refused once it commits', async () => {
    const d = await crashAfterCommit();
    await db.su.query(
      `UPDATE plan_drafts SET status = 'generating', dispatch_deadline = now() + interval '1 hour'
        WHERE id = $1`,
      [d.id],
    );
    const generating = await getDraft(d.id);
    // The worker (its own role, its run only) authorizes a call while a cancellation holds the
    // generation lock and has not committed: the reservation waits, then sees the cancellation.
    const canceller = new pg.Client({ connectionString: db.runtimeUrl });
    const workerConn = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await canceller.connect();
    await workerConn.connect();
    try {
      await canceller.query('BEGIN');
      await canceller.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`,
        [tenant, ids.alice],
      );
      await canceller.query(`SELECT plan_generation_lock($1::uuid)`, [d.id]);
      await canceller.query(
        `UPDATE plan_drafts SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2,
                cancelled_after_call = false, usage_measured = true, updated_by = $2 WHERE id = $1`,
        [d.id, ids.alice],
      );
      await workerConn.query('BEGIN');
      await workerConn.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
                set_config('app.spend_ledger', '1', true)`,
        [tenant, d.planningRunId],
      );
      const reserve = workerConn.query(
        `SELECT auth.model_spend_reserve('plan:1:1', 'plan', 1, '${PAID}', NULL, 1000, 2000, 10, 10, NULL, false) AS r`,
      );
      const settled = reserve.then(
        () => 'reserved',
        (e: Error) => e.message,
      );
      await new Promise((r) => setTimeout(r, 300));
      await canceller.query('COMMIT');
      expect(await settled).toMatch(/plan_generation_stopped/);
      await workerConn.query('ROLLBACK');
    } finally {
      await canceller.end();
      await workerConn.end();
    }
    expect(await reservations(d.id)).toEqual([]);
    expect((await getDraft(d.id)).version).toBeGreaterThan(generating.version);
  });
});

describe('races', () => {
  it('cancellation racing a client replay and two reconcilers: never a plan, at most one call', async () => {
    const calls = paid.calls;
    const key = randomUUID();
    const body = { projectId: p.commerceProject, agentId: planner };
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
    started.push(first.planningRunId);
    await db.su.query(
      `UPDATE plan_dispatches SET due_at = now() - interval '1 second' WHERE draft_id = $1`,
      [first.id],
    );
    const [cancelled, , , replay] = await Promise.all([
      cancel(first.id, first.version),
      reconciler().runOnce(),
      new PlanDispatchReconciler(api.deps.db, planning(), log()).runOnce(),
      alice.post(`/v1/objectives/${objective.id}/plan-drafts`, body, {
        ...h,
        'Idempotency-Key': key,
      }),
    ]);
    expect(replay.status).toBe(201);
    expect(PlanDraft.parse(replay.body).id).toBe(first.id);
    // The cancel either won (200) or lost to the hand-off's version bump (412): then retried.
    expect([200, 412]).toContain(cancelled.status);
    if (cancelled.status === 412) {
      const cur = await getDraft(first.id);
      if (cur.status === 'generating' || cur.status === 'draft')
        expect([200, 409, 412]).toContain((await cancel(first.id, cur.version)).status);
    }
    const end = await until(
      () => getDraft(first.id),
      (x) =>
        (x.status === 'cancelled' && (!x.cancellation!.afterCall || x.generatedAt !== null)) ||
        x.status === 'ready',
      'the race to settle',
    );
    expect(paid.calls - calls).toBeLessThanOrEqual(1);
    if (end.status === 'cancelled') {
      expect(await taskRows(first.id)).toBe(0);
      expect(end.tasks).toEqual([]);
      if (!end.cancellation!.afterCall) expect(paid.calls - calls).toBe(0);
    }
    expect((await reconciler().runOnce()).claimed).toBe(0);
    const n = await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM plan_drafts WHERE planning_run_id = $1`,
      [first.planningRunId],
    );
    expect(n.rows[0]!.n).toBe(1);
  });
});

describe('who may cancel, and when', () => {
  it('refuses a stale version, an applied draft, a member who did not draft it, other tenants', async () => {
    const d = await crashAfterCommit();
    // Stale version: 412 with the current ETag.
    const stale = await cancel(d.id, d.version + 5).expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    // A member who did not draft it: 403. The creator or an owner/admin may.
    const denied = await cancel(d.id, d.version, dave).expect(403);
    expect(denied.body.code).toBe('forbidden');
    // Another tenant, or a non-member naming this one: 404, nothing changed.
    await bob
      .post(`/v1/plan-drafts/${d.id}/cancel`, {}, { 'X-Tenant-Id': otherTenant, 'If-Match': '"1"' })
      .expect(404);
    await bob
      .post(`/v1/plan-drafts/${d.id}/cancel`, {}, { ...h, 'If-Match': `"${d.version}"` })
      .expect(404);
    // No If-Match: 428.
    await alice.post(`/v1/plan-drafts/${d.id}/cancel`, {}, h).expect(428);
    // An unknown body field is refused (strict contract).
    await alice.post(`/v1/plan-drafts/${d.id}/cancel`, { reason: 'x' }, ifm(d.version)).expect(400);
    expect(await getDraft(d.id)).toMatchObject({ status: 'draft', version: d.version });
    // The row-level policy refuses a cancellation recorded for someone else.
    await expect(
      withTenantTx(api.deps.db, { tenantId: tenant, userId: ids.dave! }, (trx) =>
        trx
          .updateTable('plan_drafts')
          .set({
            status: 'cancelled',
            cancelled_at: new Date(),
            cancelled_by: ids.dave!,
            cancelled_after_call: false,
            updated_by: ids.dave!,
          })
          .where('id', '=', d.id)
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    await cancel(d.id, d.version).expect(200);
  });

  it('a member cancels a plan they drafted; an applied draft cannot be cancelled', async () => {
    const mine = PlanDraft.parse(
      (
        await dave
          .post(
            `/v1/objectives/${objective.id}/plan-drafts`,
            { projectId: p.commerceProject, agentId: planner },
            h,
          )
          .expect(201)
      ).body,
    );
    started.push(mine.planningRunId);
    const ready = await until(
      () => getDraft(mine.id, dave),
      (x) => x.status === 'ready',
      'the plan',
    );
    // Ready: generation is over, nothing to cancel.
    expect((await cancel(mine.id, ready.version, dave).expect(409)).body.code).toBe('conflict');
    const applied = PlanDraft.parse(
      (await dave.post(`/v1/plan-drafts/${mine.id}/apply`, {}, ifm(ready.version)).expect(200))
        .body,
    );
    expect(applied.status).toBe('applied');
    const r = await cancel(mine.id, applied.version, dave).expect(409);
    expect(r.body.detail).toMatch(/applied/);
    // The member's own draft that is still pending is theirs to cancel.
    const c = ctx();
    const own = await withTenantTx(api.deps.db, { tenantId: tenant, userId: ids.dave! }, (trx) =>
      planning().createDraft(
        trx,
        { ...c, scope: { tenantId: tenant, userId: ids.dave! } },
        objective.id,
        { projectId: p.commerceProject, agentId: planner },
      ),
    );
    expect(
      PlanDraft.parse((await cancel(own.id, own.version, dave).expect(200)).body).cancellation,
    ).toMatchObject({ cancelledBy: ids.dave, afterCall: false });
  });
});
