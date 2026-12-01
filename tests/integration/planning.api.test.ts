import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  PlanDraftList,
  Project,
  TaskDetail,
} from '@aicos/contracts';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * Task plan drafts from an objective (ADR-0059). Real Keycloak users, real PostgreSQL with RLS,
 * real Temporal and the real planning activities on the run-bound aicos_worker role. The
 * scripted model only makes the planner's answer deterministic; an endpoint on a closed port
 * shows the honest failure when the model cannot be reached.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
let downPlanner: string;
let bobObjective: string;
let answer = '';
const model = new ScriptedModel(() => ({
  content: answer,
  promptTokens: 40,
  completionTokens: 60,
}));
const taskQueue = `test-planning-${randomUUID()}`;
const registry = modelRegistry('http://127.0.0.1:9');
const SCRIPTED = 'test:scripted';
let DOWN = '';

const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const GOOD_PLAN = JSON.stringify({
  tasks: [
    {
      key: 'schema',
      title: 'Design the order schema',
      description: 'Tables and keys.',
      acceptanceCriteria: ['Reviewed by the team'],
    },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
    { key: 'ui', title: 'Order history screen', dependsOn: ['api'] },
  ],
});

async function waitDraft(id: string, who: ApiClient = alice) {
  const until = Date.now() + 30_000;
  for (;;) {
    const r = await who.get(`/v1/plan-drafts/${id}`, h).expect(200);
    const d = PlanDraft.parse(r.body);
    if (d.status !== 'draft' && d.status !== 'generating') return d;
    if (Date.now() > until) throw new Error(`draft ${id} still ${d.status}`);
    await new Promise((res) => setTimeout(res, 200));
  }
}
async function draft(text: string, agentId = planner, who: ApiClient = alice) {
  answer = text;
  const r = await who
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId },
      h,
    )
    .expect(201);
  return waitDraft(PlanDraft.parse(r.body).id, who);
}
const taskCount = async () =>
  Number(
    (
      await db.su.query<{ n: string }>(`SELECT count(*) AS n FROM tasks WHERE project_id = $1`, [
        p.commerceProject,
      ])
    ).rows[0]!.n,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, (route, ctx) =>
    route === SCRIPTED ? model : registry(route, ctx),
  );
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'planning-tenant');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };

  // A port nothing listens on: the planner's model cannot be reached.
  const probe = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const closed = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  await alice
    .post(
      `/v1/companies/${p.company}/model-endpoints`,
      {
        alias: 'down',
        baseUrl: `http://127.0.0.1:${closed}/v1`,
        pricePer1kPromptMicros: 0,
        pricePer1kCompletionMicros: 0,
      },
      h,
    )
    .expect(201);
  DOWN = 'openai-compatible:down:m';

  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [SCRIPTED, DOWN],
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
  const agent = async (slug: string, route: string) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Planner',
            instructions: 'Plan carefully.',
            allowedTools: ['task_details'],
            modelRoutes: [route],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  planner = await agent('planner', SCRIPTED);
  downPlanner = await agent('down-planner', DOWN);

  objective = Objective.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/objectives`,
          { title: 'Ship order history', description: 'Customers see their past orders.' },
          h,
        )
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

  const bobTenant = await createTenant(bob, 'planning-other');
  bh = { 'X-Tenant-Id': bobTenant };
  const bp = await seedPortfolio(bob, bobTenant, 'other');
  bobObjective = (await bob.post(`/v1/companies/${bp.company}/objectives`, { title: 'B' }, bh)).body
    .id;
});
afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('drafting a plan (generation is a real planning run)', () => {
  it('a member drafts; the planner proposes tasks with dependencies, metered', async () => {
    const d = await draft(GOOD_PLAN, planner, dave);
    expect(d).toMatchObject({
      status: 'ready',
      objectiveVersion: objective.version,
      projectId: p.commerceProject,
      plannerName: 'planner',
      modelRoutes: [SCRIPTED],
      modelRoute: SCRIPTED,
      usage: { promptTokens: 40, completionTokens: 60, costMicros: 0 },
      failureReason: null,
    });
    expect(d.tasks.map((t) => [t.key, t.dependsOn, t.selected, t.createdTaskId])).toEqual([
      ['schema', [], true, null],
      ['api', ['schema'], true, null],
      ['ui', ['api'], true, null],
    ]);
    // The planner got no tools; the objective arrived as data, not as instructions.
    const path = `/v1/objectives/${objective.id}/plan-drafts`;
    const auditor = client(native.publicUrl, 'carol@alpha.test');
    const list = PlanDraftList.parse((await auditor.get(path, h).expect(200)).body);
    expect(list).toEqual((await carol.get(path, h).expect(200)).body);
    const detail = await auditor.get(`/v1/plan-drafts/${d.id}`, h).expect(200);
    expect(detail.body).toEqual(d);
    await auditor
      .get(`/v1/plan-drafts/${d.id}`, { ...h, 'If-None-Match': detail.headers.etag })
      .expect(304);
    expect(list.items[0]).toMatchObject({ id: d.id, taskCount: 3 });
  });

  it.each([
    [
      'prose instead of JSON',
      'I would start with the schema.',
      /did not answer with a JSON object/,
    ],
    [
      'fields outside the format',
      JSON.stringify({ tasks: [{ key: 'a', title: 'A', command: 'deploy' }] }),
      /plan format/,
    ],
    [
      'a dependency cycle',
      JSON.stringify({
        tasks: [
          { key: 'a', title: 'A', dependsOn: ['b'] },
          { key: 'b', title: 'B', dependsOn: ['a'] },
        ],
      }),
      /cycle/,
    ],
  ])('invalid output (%s) fails the draft with the reason', async (_n, text, reason) => {
    const d = await draft(text);
    expect(d.status).toBe('failed');
    expect(d.failureReason).toMatch(reason);
    expect(d.tasks).toEqual([]);
    expect(d.usage.promptTokens).toBe(40); // the call was made and metered
  });

  it('an unreachable model fails the draft honestly', async () => {
    const d = await draft(GOOD_PLAN, downPlanner);
    expect(d.status).toBe('failed');
    expect(d.failureReason).toMatch(/could not be reached/);
    expect(d.tasks).toEqual([]);
  });

  it('refuses a project not linked to the objective (404) and other tenants’ records', async () => {
    const r = await alice
      .post(
        `/v1/objectives/${objective.id}/plan-drafts`,
        { projectId: p.analyticsProject, agentId: planner },
        h,
      )
      .expect(404);
    expect(r.body.code).toBe('not_found');
    await alice
      .post(
        `/v1/objectives/${bobObjective}/plan-drafts`,
        { projectId: p.commerceProject, agentId: planner },
        h,
      )
      .expect(404);
    await bob
      .post(
        `/v1/objectives/${objective.id}/plan-drafts`,
        { projectId: p.commerceProject, agentId: planner },
        bh,
      )
      .expect(404);
    await bob
      .post(
        `/v1/objectives/${objective.id}/plan-drafts`,
        { projectId: p.commerceProject, agentId: planner },
        h,
      )
      .expect(404);
    await alice
      .post(
        `/v1/objectives/${objective.id}/plan-drafts`,
        { projectId: p.commerceProject, agentId: planner, companyId: p.company },
        h,
      )
      .expect(400);
  });

  it('the auditor reads but cannot draft (403)', async () => {
    await carol
      .post(
        `/v1/objectives/${objective.id}/plan-drafts`,
        { projectId: p.commerceProject, agentId: planner },
        h,
      )
      .expect(403);
  });
});

describe('editing and applying', () => {
  it('edits with If-Match; stale 412, auditor 403, unknown key 400, cycle 409', async () => {
    const d = await draft(GOOD_PLAN);
    const path = `/v1/plan-drafts/${d.id}`;
    const same = { ...ifm(d.version), 'X-Request-Id': randomUUID() };
    const editor = client(native.publicUrl, 'alice@alpha.test');
    for (const body of [
      { tasks: [{ key: 'api' }, { key: 'api', description: 'ok' }] },
      { tasks: [{ key: 'ui', selected: 'yes', other: true }] },
      { tasks: [{ key: 'api', title: ' ', dependsOn: ['Invalid'] }] },
      { tasks: [{ key: 'api', dependsOn: ['api'] }] },
    ]) {
      const original = await alice.patch(path, body, same).expect(400);
      expect((await editor.patch(path, body, same).expect(400)).body).toEqual(original.body);
    }

    await client(native.publicUrl, 'alice@alpha.test')
      .patch(
        `/v1/plan-drafts/${d.id}`,
        { tasks: [{ key: 'ui', selected: false }] },
        ifm(d.version + 5),
      )
      .expect(412);
    await client(native.publicUrl, 'alice@alpha.test')
      .patch(`/v1/plan-drafts/${d.id}`, { tasks: [{ key: 'ui', selected: false }] }, h)
      .expect(428);
    await client(native.publicUrl, 'carol@alpha.test')
      .patch(`/v1/plan-drafts/${d.id}`, { tasks: [{ key: 'ui', selected: false }] }, ifm(d.version))
      .expect(403);
    await client(native.publicUrl, 'bob@beta.test')
      .patch(
        `/v1/plan-drafts/${d.id}`,
        { tasks: [{ key: 'ui', selected: false }] },
        ifm(d.version, bh),
      )
      .expect(404);
    await client(native.publicUrl, 'bob@beta.test').get(`/v1/plan-drafts/${d.id}`, bh).expect(404);
    await client(native.publicUrl, 'alice@alpha.test')
      .patch(
        `/v1/plan-drafts/${d.id}`,
        { tasks: [{ key: 'nope', selected: false }] },
        ifm(d.version),
      )
      .expect(400);
    const loop = await client(native.publicUrl, 'alice@alpha.test')
      .patch(
        `/v1/plan-drafts/${d.id}`,
        { tasks: [{ key: 'schema', dependsOn: ['ui'] }] },
        ifm(d.version),
      )
      .expect(409);
    expect(loop.body.detail).toMatch(/cycle/);
    const e = PlanDraft.parse(
      (
        await client(native.publicUrl, 'dave@alpha.test')
          .patch(
            `/v1/plan-drafts/${d.id}`,
            {
              tasks: [
                {
                  key: 'api',
                  title: 'Build the orders REST API',
                  acceptanceCriteria: ['Documented'],
                },
              ],
            },
            ifm(d.version),
          )
          .expect(200)
      ).body,
    );
    expect(e.version).toBe(d.version + 1);
    expect(e.tasks[1]).toMatchObject({
      title: 'Build the orders REST API',
      acceptanceCriteria: ['Documented'],
    });
  });

  it('applies selected tasks + dependencies atomically; a duplicate apply is idempotent', async () => {
    const d = await draft(GOOD_PLAN);
    await carol.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(d.version)).expect(403);
    await bob.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(d.version, bh)).expect(404);
    await alice.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(d.version + 1)).expect(412);

    // A selected task cannot depend on one that is left out.
    const left = PlanDraft.parse(
      (
        await client(native.publicUrl, 'alice@alpha.test')
          .patch(
            `/v1/plan-drafts/${d.id}`,
            { tasks: [{ key: 'api', selected: false }] },
            ifm(d.version),
          )
          .expect(200)
      ).body,
    );
    const before = await taskCount();
    const r = await client(native.publicUrl, 'alice@alpha.test')
      .post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(left.version))
      .expect(409);
    expect(r.body.detail).toMatch(/not selected/);
    // Include api again and leave out ui (nothing depends on it).
    const sel = PlanDraft.parse(
      (
        await client(native.publicUrl, 'alice@alpha.test')
          .patch(
            `/v1/plan-drafts/${d.id}`,
            {
              tasks: [
                { key: 'api', selected: true },
                { key: 'ui', selected: false },
              ],
            },
            ifm(left.version),
          )
          .expect(200)
      ).body,
    );
    const applyHeaders = { ...ifm(sel.version), 'Idempotency-Key': randomUUID() };
    const applyPath = `/v1/plan-drafts/${d.id}/apply`;
    const nativeMember = client(native.publicUrl, 'dave@alpha.test');
    const result = await nativeMember.post(applyPath, {}, applyHeaders).expect(200);
    const replay = await dave.post(applyPath, {}, applyHeaders).expect(200);
    expect(replay.body).toEqual(result.body);
    expect(replay.headers.etag).toEqual(result.headers.etag);
    const applied = PlanDraft.parse(result.body);
    expect(applied.status).toBe('applied');
    expect(await taskCount()).toBe(before + 2);
    const [schema, api_, ui] = applied.tasks;
    expect(ui!.createdTaskId).toBeNull();
    const created = TaskDetail.parse(
      (await alice.get(`/v1/tasks/${api_!.createdTaskId}`, h).expect(200)).body,
    );
    expect(created.task).toMatchObject({
      state: 'proposed',
      source: 'plan_draft',
      sourceRef: d.id,
      projectId: p.commerceProject,
      title: 'Build the orders API',
    });
    expect(created.dependsOn.map((x) => x.taskId)).toEqual([schema!.createdTaskId]);

    // Duplicate apply (even with the old version): same result, no new tasks.
    const again = PlanDraft.parse(
      (await alice.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(sel.version)).expect(200)).body,
    );
    expect(again.tasks.map((t) => t.createdTaskId)).toEqual(
      applied.tasks.map((t) => t.createdTaskId),
    );
    expect(await taskCount()).toBe(before + 2);
    // An applied draft is final.
    await client(native.publicUrl, 'alice@alpha.test')
      .patch(
        `/v1/plan-drafts/${d.id}`,
        { tasks: [{ key: 'ui', selected: true }] },
        ifm(again.version),
      )
      .expect(409);
  });

  it('refuses a cycle at apply and creates nothing', async () => {
    const d = await draft(GOOD_PLAN);
    // Arrange: a cycle the edit endpoint would refuse (superuser, the row is still editable).
    await db.su.query(
      `UPDATE plan_draft_tasks SET depends_on = '{ui}' WHERE draft_id = $1 AND key = 'schema'`,
      [d.id],
    );
    const before = await taskCount();
    const r = await alice.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(d.version)).expect(409);
    expect(r.body.detail).toMatch(/cycle/);
    expect(await taskCount()).toBe(before);
    expect(PlanDraft.parse((await alice.get(`/v1/plan-drafts/${d.id}`, h)).body).status).toBe(
      'ready',
    );
  });

  it('refuses a stale objective revision and an unlinked project (409), creating nothing', async () => {
    const d = await draft(GOOD_PLAN);
    const cur = Objective.parse(
      (await alice.get(`/v1/objectives/${objective.id}`, h)).body.objective,
    );
    objective = Objective.parse(
      (
        await alice
          .patch(
            `/v1/objectives/${objective.id}`,
            { description: 'Changed scope.' },
            ifm(cur.version),
          )
          .expect(200)
      ).body,
    );
    const before = await taskCount();
    const r = await alice.post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(d.version)).expect(409);
    expect(r.body.detail).toMatch(/objective changed/);
    expect(await taskCount()).toBe(before);

    // A fresh draft from the current objective, then the project is unlinked.
    const d3 = await draft(GOOD_PLAN);
    expect(d3.objectiveVersion).toBe(objective.version);
    const commerce = Project.parse((await alice.get(`/v1/projects/${p.commerceProject}`, h)).body);
    await alice
      .patch(`/v1/projects/${p.commerceProject}`, { objectiveId: null }, ifm(commerce.version))
      .expect(200);
    const u = await alice.post(`/v1/plan-drafts/${d3.id}/apply`, {}, ifm(d3.version)).expect(409);
    expect(u.body.detail).toMatch(/no longer linked/);
    expect(await taskCount()).toBe(before);
  });
});

describe('the planning run is bound to its own draft', () => {
  it('the worker role sees only the draft of its planning run', async () => {
    const rows = await db.su.query<{ planning_run_id: string }>(
      `SELECT planning_run_id FROM plan_drafts ORDER BY created_at LIMIT 2`,
    );
    const [a, b] = rows.rows;
    const pg = (await import('pg')).default;
    const { pgUrl } = await import('../support/env.js');
    const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        // The current worker's capability declaration (withRunTx, ADR-0081).
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
                set_config('app.spend_ledger', '1', true)`,
        [h['X-Tenant-Id'], a!.planning_run_id],
      );
      const seen = await c.query(`SELECT planning_run_id FROM plan_drafts`);
      expect(seen.rows).toEqual([{ planning_run_id: a!.planning_run_id }]);
      // Run-bound policies give a planning run no task, objective or project rows.
      for (const t of ['tasks', 'objectives', 'projects']) {
        await c.query('SAVEPOINT s');
        const n = await c.query(`SELECT 1 FROM ${t}`).then(
          (r) => r.rowCount,
          () => 'denied',
        );
        await c.query('ROLLBACK TO SAVEPOINT s');
        expect([0, 'denied']).toContain(n);
      }
      // It cannot add tasks to a draft of another planning run, nor move a draft it does not own.
      const other = await c.query(
        `UPDATE plan_drafts SET failure_reason = 'x' WHERE planning_run_id = $1`,
        [b!.planning_run_id],
      );
      expect(other.rowCount).toBe(0);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });
});
