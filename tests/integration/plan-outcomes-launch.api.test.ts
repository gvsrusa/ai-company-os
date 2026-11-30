import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkflowNotFoundError } from '@temporalio/client';
import type { Logger } from 'pino';
import { ModelError, type ModelRequest, type ModelResponse } from '@aicos/agent-runtime';
import {
  ExecutionPolicy,
  InvitationCreated,
  MonthlyUsage,
  Objective,
  PlanDraft,
  PlanDraftLaunchResult,
  PlanDraftLaunchView,
  Project,
} from '@aicos/contracts';
import {
  PlanDraftReconciler,
  runNativePlanReconcile,
} from '../../apps/api/src/planning/plan-draft.reconciler.js';
import { LOGGER } from '../../apps/api/src/tokens.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0062: planning spend in the monthly usage report, a definitive outcome for stranded plan
 * drafts, and launching an applied plan in one pass. Real Keycloak users, real PostgreSQL with
 * RLS, real Temporal and the real planning activities. Scripted models only make answers, prices
 * and failures deterministic; the reconciler is given a stand-in Temporal client only where the
 * test needs Temporal to be unavailable or a completion to race it.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
let paidPlanner: string;
let slowPlanner: string;
let builder: string;
let paused: string;
let answer = '';

const SCRIPTED = 'test:scripted';
const PAID = 'test:paid';
const TIMEOUT = 'test:timeout';
const reply = () => ({ content: answer, promptTokens: 40, completionTokens: 60 });
const free = new ScriptedModel(reply);
// 40 prompt tokens at 1000/1k + 60 completion tokens at 2000/1k = 160 micro-dollars.
const paid = new ScriptedModel(reply, { promptPer1kMicros: 1000, completionPer1kMicros: 2000 });
/** A call that ends without a response: the provider may have billed it; usage is unknown. */
class TimeoutModel extends ScriptedModel {
  override async chat(_req: ModelRequest): Promise<ModelResponse> {
    throw new ModelError('model endpoint unreachable: TimeoutError', true);
  }
}
const timeout = new TimeoutModel(reply);
const taskQueue = `test-plan-launch-${randomUUID()}`;

const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const PLAN = JSON.stringify({
  tasks: [
    { key: 'schema', title: 'Design the order schema' },
    { key: 'docs', title: 'Write the API guide' },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
    { key: 'ui', title: 'Order history screen', dependsOn: ['api'] },
  ],
});

async function waitDraft(id: string) {
  const until = Date.now() + 30_000;
  for (;;) {
    const d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
    if (d.status !== 'draft' && d.status !== 'generating') return d;
    if (Date.now() > until) throw new Error(`draft ${id} still ${d.status}`);
    await new Promise((res) => setTimeout(res, 200));
  }
}
async function draft(text: string, agentId = planner) {
  answer = text;
  const r = await alice
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId },
      h,
    )
    .expect(201);
  return waitDraft(PlanDraft.parse(r.body).id);
}
const month = (d: Date) => d.toISOString().slice(0, 7);
async function usage(m: string) {
  const u = MonthlyUsage.parse(
    (await alice.get(`/v1/tenants/${tenant}/usage?month=${m}`).expect(200)).body,
  );
  return u.items.find((i) => i.projectId === p.commerceProject)!;
}
const nativePass = (namespace = api.deps.env.TEMPORAL_NAMESPACE) =>
  runNativePlanReconcile(db.runtimeUrl, api.deps.env.TEMPORAL_ADDRESS, namespace);
/** A reconciler whose Temporal lookup is replaced (unavailable, or racing a completion). */
const reconcilerWith = (describe: () => Promise<unknown>) =>
  new PlanDraftReconciler(
    api.deps.db,
    { workflow: { getHandle: () => ({ describe }) } } as never,
    api.app.get<Logger>(LOGGER),
  );
/**
 * A draft the API recorded as generating whose workflow never started (the API stopped between
 * the two), with its dispatch deadline `deadlineSeconds` from now.
 */
async function stranded(like: string, deadlineSeconds = -60) {
  const r = await db.su.query<{ id: string; planning_run_id: string }>(
    `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
       objective_description, project_id, project_name, agent_id, agent_version, planner_name,
       planner_instructions, model_routes, limits, status, planning_run_id, created_by, updated_by,
       dispatch_deadline)
     SELECT tenant_id, company_id, objective_id, objective_version, objective_title,
       objective_description, project_id, project_name, agent_id, agent_version, planner_name,
       planner_instructions, model_routes, limits, 'generating', gen_random_uuid(), created_by,
       updated_by, now() + make_interval(secs => $2)
       FROM plan_drafts WHERE id = $1
     RETURNING id, planning_run_id`,
    [like, deadlineSeconds],
  );
  return r.rows[0]!;
}
const getDraft = async (id: string) =>
  PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
  api = await startApi(db, { taskQueue });
  const models = { [SCRIPTED]: free, [PAID]: paid, [TIMEOUT]: timeout } as const;
  worker = await startTestWorker(db, taskQueue, (route) => {
    const m = models[route as keyof typeof models];
    if (!m) throw new Error(`no model for ${route}`);
    return m;
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-launch-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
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
        allowedModelRoutes: [SCRIPTED, PAID, TIMEOUT],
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
  const agent = async (slug: string, route: string) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Engineer',
            instructions: 'Work carefully.',
            allowedTools: ['task_details'],
            modelRoutes: [route],
          },
          h,
        )
        .expect(201)
    ).body as { id: string; version: number };
  planner = (await agent('planner', SCRIPTED)).id;
  paidPlanner = (await agent('paid-planner', PAID)).id;
  slowPlanner = (await agent('slow-planner', TIMEOUT)).id;
  builder = (await agent('builder', SCRIPTED)).id;
  const pa = await agent('resting', SCRIPTED);
  paused = pa.id;
  await alice.patch(`/v1/agents/${paused}`, { status: 'paused' }, ifm(pa.version)).expect(200);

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
  const bobTenant = await createTenant(bob, 'plan-launch-other');
  bh = { 'X-Tenant-Id': bobTenant };
});
afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('planning spend in the monthly usage report', () => {
  it('counts each planning run once: paid, measured zero, unknown; other months apart', async () => {
    const now = new Date();
    const before = await usage(month(now));
    expect(before).toMatchObject({ planningRuns: 0, planningCostMicros: 0, totalCostMicros: 0 });

    // A paid call whose answer is malformed: the draft fails, the call was made and is spend.
    const bad = await draft('I would start with the schema.', paidPlanner);
    expect(bad).toMatchObject({ status: 'failed', usageMeasured: true });
    expect(bad.usage.costMicros).toBe(160);
    // A verified free local call: measured zero.
    const ok = await draft(PLAN);
    expect(ok).toMatchObject({ status: 'ready', usageMeasured: true });
    expect(ok.usage.costMicros).toBe(0);
    // A timeout: the provider may have billed it, so the usage is unknown, never zero.
    const slow = await draft(PLAN, slowPlanner);
    expect(slow).toMatchObject({ status: 'failed', usageMeasured: false });
    expect(slow.failureReason).toMatch(/could not be reached/);
    // A draft from last month belongs to last month.
    const old = await draft('Not JSON', paidPlanner);
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15, 12));
    await db.su.query(
      `BEGIN; SET LOCAL session_replication_role = replica;
       UPDATE plan_drafts SET created_at = '${lastMonth.toISOString()}' WHERE id = '${old.id}';
       COMMIT;`,
    );

    expect(await usage(month(now))).toMatchObject({
      runs: 0,
      costMicros: 0,
      planningRuns: 3,
      planningCostMicros: 160,
      planningRunsWithoutCost: 1,
      totalCostMicros: 160,
    });
    expect(await usage(month(lastMonth))).toMatchObject({
      planningRuns: 1,
      planningCostMicros: 160,
      planningRunsWithoutCost: 0,
      totalCostMicros: 160,
    });
    // Cost per accepted task stays execution runs only (no accepted tasks, no planning in it).
    const dc = (await alice.get(`/v1/tenants/${tenant}/delivery-cost`).expect(200)).body as {
      totals: { knownCostMicros: number };
    };
    expect(dc.totals.knownCostMicros).toBe(0);
  });

  it('other tenants get 404 for the report', async () => {
    await bob.get(`/v1/tenants/${tenant}/usage`).expect(404);
    await bob.get(`/v1/tenants/${tenant}/usage`, bh).expect(404);
  });
});

describe('stranded plan drafts get a definitive outcome', () => {
  let base: string;
  beforeAll(async () => {
    base = (await draft(PLAN)).id;
  });

  it('a crash between generating and the workflow start fails the draft after its deadline', async () => {
    const early = await stranded(base, 600);
    const late = await stranded(base);
    expect(await nativePass()).toMatchObject({ claimed: 1, failed: 1 });
    const d = await getDraft(late.id);
    expect(d).toMatchObject({ status: 'failed', usageMeasured: true });
    expect(d.failureReason).toMatch(/never started/);
    // Before its deadline a draft is left alone.
    expect((await getDraft(early.id)).status).toBe('generating');
    const audit = await db.su.query(
      `SELECT actor_type FROM audit_events WHERE resource_id = $1 AND action = 'plan_draft.failed'`,
      [late.id],
    );
    expect(audit.rows).toEqual([{ actor_type: 'service' }]);
    await db.su.query(
      `UPDATE plan_drafts SET status = 'failed', failure_reason = 'test cleanup' WHERE id = $1`,
      [early.id],
    );
  });

  it('a workflow that ended without a result fails the draft; its usage is unknown', async () => {
    // A finished draft whose (completed) workflow exists, put back to generating past deadline.
    const d0 = await draft(PLAN);
    await db.su.query(
      `BEGIN; SET LOCAL session_replication_role = replica;
       UPDATE plan_drafts SET status = 'generating', usage_measured = false,
              dispatch_deadline = now() - interval '1 minute' WHERE id = '${d0.id}';
       COMMIT;`,
    );
    expect(await nativePass()).toMatchObject({ claimed: 1, failed: 1 });
    const d = await getDraft(d0.id);
    expect(d).toMatchObject({ status: 'failed', usageMeasured: false });
    expect(d.failureReason).toMatch(/ended \(completed\).*usage is unknown/);
  });

  it('a late completion racing reconciliation survives as ready', async () => {
    const s = await stranded(base);
    const racing = reconcilerWith(async () => {
      // The worker records its result while the reconciler looks the workflow up.
      await db.su.query(
        `UPDATE plan_drafts SET status = 'ready', usage_measured = true, generated_at = now()
          WHERE id = $1`,
        [s.id],
      );
      throw new WorkflowNotFoundError('not found', `plan-draft-${s.planning_run_id}`, undefined);
    });
    expect(await racing.runOnce()).toMatchObject({ claimed: 1, failed: 0, skipped: 1 });
    expect(await getDraft(s.id)).toMatchObject({ status: 'ready', failureReason: null });
  });

  it('a superseded claim cannot fail the draft or append a failure audit', async () => {
    const s = await stranded(base);
    const racing = reconcilerWith(async () => {
      await db.su.query(
        'UPDATE plan_drafts SET reconcile_claim_token = gen_random_uuid() WHERE id = $1',
        [s.id],
      );
      throw new WorkflowNotFoundError('not found', `plan-draft-${s.planning_run_id}`, undefined);
    });
    expect(await racing.runOnce()).toEqual({ claimed: 1, failed: 0, skipped: 1, inconclusive: 0 });
    expect((await getDraft(s.id)).status).toBe('generating');
    expect(
      (
        await db.su.query(
          "SELECT 1 FROM audit_events WHERE resource_id=$1 AND action='plan_draft.failed'",
          [s.id],
        )
      ).rowCount,
    ).toBe(0);
    await db.su.query(
      "UPDATE plan_drafts SET status='failed',failure_reason='test cleanup' WHERE id=$1",
      [s.id],
    );
  });

  it('a missing Temporal namespace leaves the outcome and spend unknown', async () => {
    const s = await stranded(base);
    const before = await getDraft(s.id);
    expect(await nativePass(`missing-${randomUUID()}`)).toEqual({
      claimed: 1,
      failed: 0,
      skipped: 0,
      inconclusive: 1,
    });
    expect(await getDraft(s.id)).toEqual(before);
    await db.su.query(
      "UPDATE plan_drafts SET reconcile_claimed_until=now()-interval '1 second' WHERE id=$1",
      [s.id],
    );
    expect(await nativePass()).toMatchObject({ claimed: 1, failed: 1 });
  });

  it('a failed draft stays final', async () => {
    const s = await stranded(base);
    await db.su.query(
      `UPDATE plan_drafts SET status = 'failed', failure_reason = 'The planner could not be reached.'
        WHERE id = $1`,
      [s.id],
    );
    const before = await getDraft(s.id);
    expect(await nativePass()).toMatchObject({ claimed: 0 });
    expect(await getDraft(s.id)).toEqual(before);
    // Nor can anyone revive it.
    await expect(
      db.su.query(`UPDATE plan_drafts SET status = 'generating' WHERE id = $1`, [s.id]),
    ).rejects.toThrow(/final/);
  });

  it('Temporal unavailable: inconclusive, the draft is unchanged and retried after the lease', async () => {
    const s = await stranded(base);
    const before = await getDraft(s.id);
    const down = reconcilerWith(async () => {
      throw new Error('14 UNAVAILABLE: No connection established');
    });
    expect(await down.runOnce()).toMatchObject({ claimed: 1, inconclusive: 1, failed: 0 });
    const after = await getDraft(s.id);
    // The lease is not a change of the draft: same status and version.
    expect(after).toEqual(before);
    expect(await nativePass()).toMatchObject({ claimed: 0 });
    // Once the lease lapses, a later pass (Temporal back) gives it its outcome.
    await db.su.query(
      `UPDATE plan_drafts SET reconcile_claimed_until = now() - interval '1 second' WHERE id = $1`,
      [s.id],
    );
    expect(await nativePass()).toMatchObject({ claimed: 1, failed: 1 });
    expect((await getDraft(s.id)).status).toBe('failed');
  });
});

describe('launching an applied plan in one pass', () => {
  let d: ReturnType<typeof PlanDraft.parse>;
  let view: ReturnType<typeof PlanDraftLaunchView.parse>;
  const ids = () => Object.fromEntries(view.tasks.map((t) => [t.key, t]));
  const count = async (table: string) =>
    Number(
      (
        await db.su.query<{ n: string }>(
          `SELECT count(*) AS n FROM ${table} WHERE task_id = ANY($1)`,
          [view.tasks.map((t) => t.taskId)],
        )
      ).rows[0]!.n,
    );
  const loadView = async () =>
    PlanDraftLaunchView.parse(
      await compareApiRead(alice.at(native.publicUrl), alice, `/v1/plan-drafts/${d.id}/launch`, h),
    );

  beforeAll(async () => {
    const ready = await draft(PLAN);
    d = PlanDraft.parse(
      (await alice.post(`/v1/plan-drafts/${ready.id}/apply`, {}, ifm(ready.version)).expect(200))
        .body,
    );
    view = await loadView();
  });

  it('applying a draft alone starts nothing', async () => {
    expect(view.tasks.map((t) => [t.key, t.state, t.launch])).toEqual([
      ['schema', 'proposed', null],
      ['docs', 'proposed', null],
      ['api', 'proposed', null],
      ['ui', 'proposed', null],
    ]);
    expect(ids().api!.waitsFor.map((w) => w.taskId)).toEqual([ids().schema!.taskId]);
    expect(await count('agent_runs')).toBe(0);
    expect(await count('task_run_intents')).toBe(0);
  });

  it('auditors get 403, other tenants 404, a launch before apply 409', async () => {
    const t = ids().schema!;
    const body = { items: [{ taskId: t.taskId, agentId: builder, expectedVersion: t.version }] };
    await carol.at(native.publicUrl).post(`/v1/plan-drafts/${d.id}/launch`, body, h).expect(403);
    await bob.at(native.publicUrl).post(`/v1/plan-drafts/${d.id}/launch`, body, bh).expect(404);
    await bob.at(native.publicUrl).post(`/v1/plan-drafts/${d.id}/launch`, body, h).expect(404);
    await bob.at(native.publicUrl).get(`/v1/plan-drafts/${d.id}/launch`, bh).expect(404);
    const other = await draft(PLAN);
    const r = await alice
      .at(native.publicUrl)
      .post(`/v1/plan-drafts/${other.id}/launch`, body, h)
      .expect(409);
    expect(r.body.detail).toMatch(/Only an applied plan/);
    expect(await count('agent_runs')).toBe(0);
  });

  it('refuses a task changed since it was reviewed (412) and launches nothing', async () => {
    const t = ids();
    const r = await alice
      .at(native.publicUrl)
      .post(
        `/v1/plan-drafts/${d.id}/launch`,
        {
          items: [
            { taskId: t.schema!.taskId, agentId: builder, expectedVersion: t.schema!.version },
            { taskId: t.api!.taskId, agentId: builder, expectedVersion: t.api!.version + 1 },
          ],
        },
        h,
      )
      .expect(412);
    expect(r.body.detail).toMatch(/changed since you reviewed it/);
    expect(await count('agent_runs')).toBe(0);
    expect(await count('task_run_intents')).toBe(0);
    expect(await count('plan_draft_launches')).toBe(0);
  });

  it('starts independent tasks, authorizes dependents, reports per-item readiness; replay is a no-op', async () => {
    const t = ids();
    const body = {
      items: [
        { taskId: t.schema!.taskId, agentId: builder, expectedVersion: t.schema!.version },
        { taskId: t.docs!.taskId, agentId: paused, expectedVersion: t.docs!.version },
        { taskId: t.api!.taskId, agentId: builder, expectedVersion: t.api!.version },
        {
          taskId: t.ui!.taskId,
          agentId: builder,
          expectedVersion: t.ui!.version,
          expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        },
      ],
    };
    const key = { ...h, 'Idempotency-Key': `launch-${randomUUID()}` };
    const res = PlanDraftLaunchResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(`/v1/plan-drafts/${d.id}/launch`, body, key)
          .expect(200)
      ).body,
    );
    const by = Object.fromEntries(res.items.map((i) => [i.taskId, i]));
    expect(by[t.schema!.taskId]).toMatchObject({ outcome: 'started', intentId: null });
    expect(by[t.schema!.taskId]!.runId).toBeTruthy();
    expect(by[t.docs!.taskId]).toMatchObject({ outcome: 'refused', runId: null });
    expect(by[t.docs!.taskId]!.reasons.map((r) => r.code)).toEqual(['agent_paused']);
    for (const k of ['api', 'ui'] as const) {
      expect(by[t[k]!.taskId]).toMatchObject({ outcome: 'authorized', runId: null });
      expect(by[t[k]!.taskId]!.intentId).toBeTruthy();
    }
    expect(await count('agent_runs')).toBe(1);
    expect(await count('task_run_intents')).toBe(2);
    // Each intent is bound to the reviewed version of its task.
    const intents = await db.su.query<{ task_id: string; task_version: number; state: string }>(
      `SELECT task_id, task_version, state FROM task_run_intents WHERE task_id = ANY($1)`,
      [[t.api!.taskId, t.ui!.taskId]],
    );
    for (const i of intents.rows)
      expect(i).toMatchObject({
        state: 'active',
        task_version: i.task_id === t.api!.taskId ? t.api!.version : t.ui!.version,
      });
    view = await loadView();
    expect(ids().schema!.launch).toMatchObject({ outcome: 'started', agentId: builder });
    expect(ids().api!.launch).toMatchObject({ outcome: 'authorized', intentState: 'active' });
    expect(ids().docs!.launch).toBeNull();
    expect(ids().docs!.state).toBe('proposed');

    // Replay with the same key: the stored answer, nothing new.
    const again = await alice.post(`/v1/plan-drafts/${d.id}/launch`, body, key).expect(200);
    expect(again.body).toEqual(res);
    // Replay without a key, even with the old versions: already launched, nothing new.
    const plain = PlanDraftLaunchResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(
            `/v1/plan-drafts/${d.id}/launch`,
            { items: body.items.slice(0, 1).concat(body.items.slice(2)) },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(plain.items.map((i) => i.outcome)).toEqual([
      'already_launched',
      'already_launched',
      'already_launched',
    ]);
    expect(plain.items[0]!.runId).toBe(by[t.schema!.taskId]!.runId);
    expect(await count('agent_runs')).toBe(1);
    expect(await count('task_run_intents')).toBe(2);
    expect(await count('plan_draft_launches')).toBe(3);

    // The refused task is launched once fixed (another employee); it waits for nothing.
    const docs = ids().docs!;
    const fixed = PlanDraftLaunchResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(
            `/v1/plan-drafts/${d.id}/launch`,
            { items: [{ taskId: docs.taskId, agentId: builder, expectedVersion: docs.version }] },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(fixed.items[0]).toMatchObject({ outcome: 'started' });
    expect(await count('agent_runs')).toBe(2);
  });
});
