import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AgentRun,
  CoworkRosterPage,
  ExecutionPolicy,
  InvitationCreated,
  ProjectSpendLimit,
  Task,
  TaskDetail,
  TaskTransitionResult,
  type CoworkRosterEntry,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * Cowork 02 — company roster (docs/design/cowork/DECISIONS.md §4), through the public API with
 * real PostgreSQL (RLS), real Keycloak tokens and a real Temporal worker (TEST-ONLY scripted
 * model) for the run that finishes into review. The worker is then stopped, so later runs stay
 * queued exactly as the API recorded them; one is marked running in the database (arranging
 * state the worker would write).
 *
 *  - Ada: one finished run in review (Commerce, several run events), one queued run in Commerce
 *    and one running run in Analytics → working (1 queued, 1 running), 1 review wait, eligible.
 *  - Ben: one queued run, then paused → the in-flight run stays visible; not eligible (paused).
 *  - Cy: nothing → a known zero, eligible.
 *  - Dex: a model route the policy does not allow → not eligible.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker | undefined;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const taskQueue = `cowork-roster-${randomUUID()}`;
const model = new ScriptedModel(() => ({ content: 'done', promptTokens: 10, completionTokens: 2 }));
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const give = async (project: string, title: string, agent: string) => {
  const t = Task.parse(
    (await alice.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body,
  );
  TaskTransitionResult.parse(
    (
      await alice
        .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'Roster' }, ifm(t.version))
        .expect(200)
    ).body,
  );
  const run = AgentRun.parse(
    (await alice.post(`/v1/tasks/${t.id}/runs`, { agentId: agent }, h).expect(202)).body,
  );
  return { task: t, run };
};
const roster = async (who: ApiClient, query = '', company = p.company) =>
  CoworkRosterPage.parse(
    (await who.get(`/v1/companies/${company}/cowork/roster${query}`, h).expect(200)).body,
  );
const byName = (page: CoworkRosterPage) =>
  Object.fromEntries(page.items.map((e) => [e.name, e])) as Record<string, CoworkRosterEntry>;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'cowork-roster');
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
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 2,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
      },
      ifm(0),
    )
    .expect(200);
  const hire = async (slug: string, name: string, modelRoute = 'test:scripted') =>
    Agent.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/agents`,
            {
              slug,
              name,
              roleTitle: 'Analyst',
              instructions: 'Do the task.',
              allowedTools: ['task_details'],
              modelRoute,
            },
            h,
          )
          .expect(201)
      ).body,
    );
  ids.ada = (await hire('ada', 'Ada')).id;
  const ben = await hire('ben', 'Ben');
  ids.ben = ben.id;
  ids.cy = (await hire('cy-1', 'Cy')).id;
  ids.dex = (await hire('dex', 'Dex', 'ollama:qwen3:4b')).id;

  // Ada finishes one task; it waits in review for a person.
  const done = await give(p.commerceProject, 'Summarize orders', ids.ada);
  ids.doneRun = done.run.id;
  ids.doneTask = done.task.id;
  await waitForRun(alice, tenant, done.run.id, (r) => r.state === 'succeeded');
  await worker.stop();
  worker = undefined;

  // Later runs stay as the API queued them (no worker); one is running in Analytics.
  ids.queuedRun = (await give(p.commerceProject, 'Export orders', ids.ada)).run.id;
  ids.runningRun = (await give(p.analyticsProject, 'Ingest events', ids.ada)).run.id;
  await db.su.query(`UPDATE agent_runs SET state='running', started_at=now() WHERE id=$1`, [
    ids.runningRun,
  ]);
  ids.benRun = (await give(p.commerceProject, 'Index catalog', ids.ben)).run.id;
  await alice.patch(`/v1/agents/${ids.ben}`, { status: 'paused' }, ifm(ben.version)).expect(200);
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 180_000);
afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('Cowork company roster', () => {
  it('keeps working now, waiting for a person and eligible to start apart', async () => {
    const detail = TaskDetail.parse(
      (await alice.get(`/v1/tasks/${ids.doneTask}`, h).expect(200)).body,
    );
    expect(detail.task.state).toBe('in_review');
    // The finished run has several events; it is still one run and one review episode.
    const events = await db.su.query(`SELECT count(*)::int AS n FROM run_events WHERE run_id=$1`, [
      ids.doneRun,
    ]);
    expect(events.rows[0].n).toBeGreaterThan(1);

    const page = await roster(alice);
    expect(page.companyId).toBe(p.company);
    expect(page.projectId).toBeNull();
    expect(Date.parse(page.observedAt)).toBeLessThanOrEqual(Date.now() + 1000);
    expect(page.items.map((e) => e.name)).toEqual(['Ada', 'Ben', 'Cy', 'Dex']);
    const { Ada, Ben, Cy, Dex } = byName(page);
    expect(Ada).toMatchObject({ status: 'active', queued: 1, running: 1, waiting: 1 });
    expect(Ada!.eligibility).toEqual({ state: 'eligible', scope: 'company', projectId: null });
    expect(Ada!.runs.map((r) => [r.runId, r.state, r.taskTitle, r.projectName])).toEqual([
      [ids.runningRun, 'running', 'Ingest events', 'Analytics'],
      [ids.queuedRun, 'queued', 'Export orders', 'Commerce'],
    ]);
    expect(Ada!.waits).toHaveLength(1);
    expect(Ada!.waits[0]).toMatchObject({
      kind: 'task_review',
      taskId: ids.doneTask,
      taskTitle: 'Summarize orders',
      projectId: p.commerceProject,
      runId: ids.doneRun,
    });
    // A paused employee's in-flight run stays visible; the pause is the eligibility fact.
    expect(Ben).toMatchObject({ status: 'paused', queued: 1, running: 0, waiting: 0 });
    expect(Ben!.runs.map((r) => r.runId)).toEqual([ids.benRun]);
    expect(Ben!.eligibility).toMatchObject({ state: 'ineligible', reason: 'paused' });
    // A known zero.
    expect(Cy).toMatchObject({ queued: 0, running: 0, waiting: 0, runs: [], waits: [] });
    expect(Cy!.eligibility.state).toBe('eligible');
    expect(Dex!.eligibility).toMatchObject({ state: 'ineligible', reason: 'model_not_allowed' });
  });

  it('counts the same across pages as in one page', async () => {
    const whole = await roster(alice);
    const first = await roster(alice, '?limit=2');
    expect(first.items.map((e) => e.name)).toEqual(['Ada', 'Ben']);
    expect(first.nextCursor).not.toBeNull();
    const second = await roster(alice, `?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect(second.items.map((e) => e.name)).toEqual(['Cy', 'Dex']);
    expect(second.nextCursor).toBeNull();

    expect([...first.items, ...second.items]).toEqual(whole.items);
  });

  it('narrows every count, title and wait to the chosen project', async () => {
    const page = await roster(alice, `?projectId=${p.analyticsProject}`);
    expect(page.projectId).toBe(p.analyticsProject);
    const { Ada, Ben } = byName(page);
    expect(Ada).toMatchObject({ queued: 0, running: 1, waiting: 0, waits: [] });
    expect(Ada!.runs.map((r) => r.taskTitle)).toEqual(['Ingest events']);
    expect(Ada!.eligibility).toEqual({
      state: 'eligible',
      scope: 'project',
      projectId: p.analyticsProject,
    });
    expect(Ben).toMatchObject({ queued: 0, running: 0, runs: [] });
    // Nothing of the other project enters the response.
    const body = JSON.stringify(page);
    for (const hidden of ['Commerce', 'Summarize orders', 'Export orders', 'Index catalog'])
      expect(body).not.toContain(hidden);
    for (const hidden of [p.commerceProject, ids.doneTask, ids.queuedRun, ids.benRun])
      expect(body).not.toContain(hidden);
  });

  it('is the same roster for an auditor, who may read runs', async () => {
    const owner = await roster(alice);
    const auditor = await roster(carol);
    expect(auditor.items).toEqual(owner.items);
    const member = await roster(dave);
    expect(member.items).toEqual(owner.items);
  });

  it('drops a retired employee once nothing of theirs is in flight or waiting', async () => {
    const cy = Agent.parse((await alice.get(`/v1/agents/${ids.cy}`, h).expect(200)).body);
    await alice.patch(`/v1/agents/${ids.cy}`, { status: 'retired' }, ifm(cy.version)).expect(200);
    expect((await roster(alice)).items.map((e) => e.name)).toEqual(['Ada', 'Ben', 'Dex']);
  });

  it('assesses the project spend limit only in project scope', async () => {
    // Pia may only use a paid route; Commerce's monthly limit is set to zero (used up).
    await alice
      .post(
        `/v1/companies/${p.company}/model-endpoints`,
        {
          alias: 'paid',
          baseUrl: 'http://127.0.0.1:9/paid/v1',
          pricePer1kPromptMicros: 1000,
          pricePer1kCompletionMicros: 1000,
        },
        h,
      )
      .expect(201);
    const policy = ExecutionPolicy.parse(
      (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
    );
    await alice
      .put(
        `/v1/companies/${p.company}/execution-policy`,
        {
          allowedTools: ['task_details'],
          allowedModelRoutes: ['test:scripted', 'openai-compatible:paid:m'],
          maxSteps: 3,
          maxToolCalls: 2,
          maxTotalTokens: 50_000,
          maxDurationSeconds: 120,
        },
        ifm(policy.version),
      )
      .expect(200);
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'pia',
          name: 'Pia',
          roleTitle: 'Analyst',
          instructions: 'Do the task.',
          allowedTools: ['task_details'],
          modelRoute: 'openai-compatible:paid:m',
        },
        h,
      )
      .expect(201);
    const limit = ProjectSpendLimit.parse(
      (await alice.get(`/v1/projects/${p.commerceProject}/spend-limit`, h).expect(200)).body,
    );
    await alice
      .put(`/v1/projects/${p.commerceProject}/spend-limit`, { limitMicros: 0 }, ifm(limit.version))
      .expect(200);
    const commerce = byName(await roster(alice, `?projectId=${p.commerceProject}`));
    expect(commerce.Pia!.eligibility).toMatchObject({
      state: 'ineligible',
      scope: 'project',
      projectId: p.commerceProject,
      reason: 'spend_limit_used_up',
    });
    // A free route still plans there; without a project no spend limit is assessed.
    expect(commerce.Ada!.eligibility.state).toBe('eligible');
    expect(byName(await roster(alice)).Pia!.eligibility).toEqual({
      state: 'eligible',
      scope: 'company',
      projectId: null,
    });
    const analytics = byName(await roster(alice, `?projectId=${p.analyticsProject}`));
    expect(analytics.Pia!.eligibility.state).toBe('eligible');
  });
});
