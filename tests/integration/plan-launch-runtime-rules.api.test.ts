import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  Objective,
  PlanDraft,
  PlanDraftLaunchResult,
  PlanDraftLaunchView,
  Project,
  RunIntent,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * A plan launch follows the same rules as starting one task (ADR-0065 §3): it goes through the
 * runtime's transaction-taking steps (mark ready, start, authorize in advance), so a concurrent
 * manual start yields one run, an existing authorization is never replaced, a stale version
 * launches nothing and one refusal leaves the other items launchable. Real PostgreSQL,
 * Keycloak tokens, Temporal and the planning activities; only the model is scripted.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
let builder: string;

const SCRIPTED = 'test:scripted';
const PLAN = JSON.stringify({
  tasks: [
    { key: 'schema', title: 'Design the order schema' },
    { key: 'docs', title: 'Write the API guide' },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
  ],
});
const model = new ScriptedModel(() => ({ content: PLAN, promptTokens: 10, completionTokens: 10 }));
const taskQueue = `test-launch-rules-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

async function appliedPlan() {
  const r = await alice
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId: planner },
      h,
    )
    .expect(201);
  const id = PlanDraft.parse(r.body).id;
  const until = Date.now() + 30_000;
  let d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
  while (d.status === 'draft' || d.status === 'generating') {
    if (Date.now() > until) throw new Error(`draft ${id} still ${d.status}`);
    await new Promise((res) => setTimeout(res, 200));
    d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
  }
  await alice.post(`/v1/plan-drafts/${id}/apply`, {}, ifm(d.version)).expect(200);
  const view = PlanDraftLaunchView.parse(
    (await alice.get(`/v1/plan-drafts/${id}/launch`, h).expect(200)).body,
  );
  return { id, t: Object.fromEntries(view.tasks.map((x) => [x.key, x])) };
}
const runsOf = async (taskId: string) =>
  (await db.su.query('SELECT id FROM agent_runs WHERE task_id = $1', [taskId])).rows;
const intentsOf = async (taskId: string) =>
  (
    await db.su.query<{ id: string; state: string }>(
      'SELECT id, state FROM task_run_intents WHERE task_id = $1 ORDER BY created_at',
      [taskId],
    )
  ).rows;
const version = async (taskId: string) =>
  (await db.su.query<{ version: number }>('SELECT version FROM tasks WHERE id = $1', [taskId]))
    .rows[0]!.version;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'launch-rules');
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
        allowedModelRoutes: [SCRIPTED],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 60,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const agent = async (slug: string) =>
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
            modelRoutes: [SCRIPTED],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  planner = await agent('planner');
  builder = await agent('builder');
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
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('plan launch uses the runtime rules', () => {
  it('a manual start racing the launch yields exactly one run', async () => {
    const { id, t } = await appliedPlan();
    const schema = t.schema!;
    // Made ready by hand first, then started from the task page and from the launch at once.
    await alice
      .post(
        `/v1/tasks/${schema.taskId}/transitions`,
        { to: 'ready', reason: 'go' },
        ifm(schema.version),
      )
      .expect(200);
    const v = await version(schema.taskId);
    const [manual, launch] = await Promise.all([
      alice.post(`/v1/tasks/${schema.taskId}/runs`, { agentId: builder }, h),
      alice
        .at(native.publicUrl)
        .post(
          `/v1/plan-drafts/${id}/launch`,
          { items: [{ taskId: schema.taskId, agentId: builder, expectedVersion: v }] },
          h,
        ),
    ]);
    expect(await runsOf(schema.taskId)).toHaveLength(1);
    const launched =
      launch.status === 200 &&
      PlanDraftLaunchResult.parse(launch.body).items[0]!.outcome === 'started';
    // Whichever committed first started the run; the other was refused, never a second run.
    expect([manual.status === 202, launched].filter(Boolean)).toHaveLength(1);
    if (!launched) expect([200, 412]).toContain(launch.status);
    else expect(manual.status).toBe(409);
  });

  it('never replaces an existing authorization; one refusal leaves the others launchable', async () => {
    const { id, t } = await appliedPlan();
    const api_ = t.api!;
    // A person authorized a run on the waiting task from its page first.
    const own = RunIntent.parse(
      (
        await alice
          .put(
            `/v1/tasks/${api_.taskId}/run-intent`,
            { agentId: builder, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
            ifm(api_.version),
          )
          .expect(200)
      ).body,
    );
    const res = PlanDraftLaunchResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(
            `/v1/plan-drafts/${id}/launch`,
            {
              items: [
                { taskId: t.schema!.taskId, agentId: builder, expectedVersion: t.schema!.version },
                { taskId: api_.taskId, agentId: builder, expectedVersion: api_.version },
                { taskId: t.docs!.taskId, agentId: builder, expectedVersion: t.docs!.version },
              ],
            },
            h,
          )
          .expect(200)
      ).body,
    );
    const by = Object.fromEntries(res.items.map((i) => [i.taskId, i]));
    expect(by[api_.taskId]).toMatchObject({ outcome: 'refused', intentId: null });
    expect(by[api_.taskId]!.reasons[0]!.message).toMatch(/already has an active run authorization/);
    expect(by[t.schema!.taskId]).toMatchObject({ outcome: 'started' });
    expect(by[t.docs!.taskId]).toMatchObject({ outcome: 'started' });
    expect(await intentsOf(api_.taskId)).toEqual([{ id: own.id, state: 'active' }]);
    // The usual events of each step: the ready transition is audited with the plan it came from.
    const ready = await db.su.query<{ actor_id: string; event_metadata: Record<string, unknown> }>(
      `SELECT actor_id, event_metadata FROM audit_events WHERE resource_id = $1 AND action = 'task.ready'`,
      [t.schema!.taskId],
    );
    expect(ready.rows).toHaveLength(1);
    expect(ready.rows[0]!.event_metadata).toMatchObject({ from: 'proposed', draftId: id });
    const dispatch = await db.su.query<{ state: string }>(
      'SELECT state FROM run_dispatches WHERE run_id = $1',
      [by[t.schema!.taskId]!.runId],
    );
    expect(dispatch.rows).toEqual([{ state: 'started' }]);
  });

  it('a stale version launches nothing', async () => {
    const { id, t } = await appliedPlan();
    await alice
      .at(native.publicUrl)
      .post(
        `/v1/plan-drafts/${id}/launch`,
        {
          items: [
            { taskId: t.docs!.taskId, agentId: builder, expectedVersion: t.docs!.version },
            { taskId: t.api!.taskId, agentId: builder, expectedVersion: t.api!.version + 1 },
          ],
        },
        h,
      )
      .expect(412);
    expect(await runsOf(t.docs!.taskId)).toHaveLength(0);
    expect(await intentsOf(t.api!.taskId)).toEqual([]);
  });
});
