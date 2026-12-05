import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  AgentRunHistory,
  InvitationCreated,
  ProjectSpendLimit,
  Task,
  TaskDetail,
  TaskTransitionResult,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * ADR-0216: the map's reads and its "Give <agent> a task" flow, through the public API with real
 * PostgreSQL (RLS), real Keycloak tokens and a real Temporal worker (TEST-ONLY scripted model).
 *  - GET /v1/agents/{agentId}/runs: one agent's runs across projects, paged, with totals.
 *  - The give-a-task steps the map composes: create, ready (If-Match), start.
 *  - The spend-limit read's month figures (the enforced UTC month).
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant, no membership in alice's
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const taskQueue = `map-reads-${randomUUID()}`;
let model = new ScriptedModel(() => ({ content: 'done', promptTokens: 100, completionTokens: 20 }));
const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });

/** The map's give-a-task steps, as a member would take them. */
const give = async (who: ApiClient, project: string, title: string, agent = ids.agent!) => {
  const t = Task.parse(
    (await who.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body,
  );
  const ready = TaskTransitionResult.parse(
    (
      await who
        .post(
          `/v1/tasks/${t.id}/transitions`,
          { to: 'ready', reason: 'From the map' },
          ifm(t.version),
        )
        .expect(200)
    ).body,
  );
  expect(ready.state).toBe('ready');
  const run = AgentRun.parse(
    (await who.post(`/v1/tasks/${t.id}/runs`, { agentId: agent }, h).expect(202)).body,
  );
  return { task: t, run };
};
const finish = async (runId: string, state: string) =>
  AgentRun.parse(await waitForRun(alice, tenant, runId, (r) => r.state === state));
const history = async (who: ApiClient, agent: string, query = '', headers = h) =>
  AgentRunHistory.parse(
    (await who.get(`/v1/agents/${agent}/runs${query}`, headers).expect(200)).body,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'map-reads-tenant');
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
  const hire = async (slug: string, name: string) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name,
            roleTitle: 'Engineer',
            instructions: 'Do the task.',
            allowedTools: ['task_details'],
            modelRoute: 'test:scripted',
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  ids.agent = await hire('devi', 'Devi');
  ids.other = await hire('otto', 'Otto');

  // Devi: two finished runs in Commerce, one failed run in Analytics. Otto: one run.
  const a = await give(dave, p.commerceProject, 'Schema');
  ids.firstRun = (await finish(a.run.id, 'succeeded')).id;
  model = new ScriptedModel(() => ({ toolCalls: [call('task_details')] }));
  const b = await give(dave, p.analyticsProject, 'Flaky');
  ids.failedRun = (await finish(b.run.id, 'failed')).id;
  model = new ScriptedModel(() => ({ content: 'done', promptTokens: 100, completionTokens: 20 }));
  const c = await give(alice, p.commerceProject, 'API');
  ids.lastRun = (await finish(c.run.id, 'succeeded')).id;
  const o = await give(alice, p.commerceProject, 'Docs', ids.other);
  await finish(o.run.id, 'succeeded');

  ids.bobTenant = await createTenant(bob, 'map-reads-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  const bc = (
    await bob.post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'other-co', name: 'O' })
  ).body.id;
  ids.bobProject = (
    await bob.post(`/v1/companies/${bc}/projects`, { slug: 'their-proj', name: 'T' }, bh)
  ).body.id;
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 180_000);
afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('agent run history (ADR-0216)', () => {
  it('lists the agent’s runs across projects, newest first, with totals over all of them', async () => {
    const all = await history(alice, ids.agent!);
    expect(all.agentId).toBe(ids.agent);
    expect(all.items.map((r) => r.id)).toEqual([ids.lastRun, ids.failedRun, ids.firstRun]);
    expect(all.items.map((r) => r.projectName)).toEqual(['Commerce', 'Analytics', 'Commerce']);
    expect(all.items.map((r) => r.taskTitle)).toEqual(['API', 'Flaky', 'Schema']);
    expect(all.nextCursor).toBeNull();
    // Totals are summed from the run records, so they match each run's own usage exactly.
    const runs = await Promise.all(
      all.items.map(async (r) =>
        AgentRun.parse((await alice.get(`/v1/agent-runs/${r.id}`, h).expect(200)).body),
      ),
    );
    const sum = (f: (r: (typeof runs)[number]) => number) => runs.reduce((s, r) => s + f(r), 0);
    expect(all.totals).toMatchObject({
      runs: 3,
      succeeded: 2,
      failed: 1,
      cancelled: 0,
      live: 0,
      ended: 3,
      projects: 2,
      promptTokens: sum((r) => r.usage.promptTokens),
      completionTokens: sum((r) => r.usage.completionTokens),
      costMicros: sum((r) => r.usage.costMicros),
    });
    expect(all.totals.averageSeconds).not.toBeNull();
    // Otto's run is not Devi's.
    const otto = await history(alice, ids.other!);
    expect(otto.totals.runs).toBe(1);
    expect(otto.items.map((r) => r.taskTitle)).toEqual(['Docs']);
  });

  it('pages with a cursor bound to the tenant and the agent', async () => {
    const first = await history(alice, ids.agent!, '?limit=2');
    expect(first.items.map((r) => r.id)).toEqual([ids.lastRun, ids.failedRun]);
    expect(first.totals.runs).toBe(3);
    const cursor = encodeURIComponent(first.nextCursor!);
    const second = await history(alice, ids.agent!, `?limit=2&cursor=${cursor}`);
    expect(second.items.map((r) => r.id)).toEqual([ids.firstRun]);
    expect(second.nextCursor).toBeNull();
    // The cursor cannot page another agent's list.
    const res = await alice.get(`/v1/agents/${ids.other}/runs?cursor=${cursor}`, h).expect(400);
    expect(res.body.code).toBe('invalid_cursor');
    await alice.get(`/v1/agents/${ids.agent}/runs?limit=0`, h).expect(400);
    await alice.get(`/v1/agents/${ids.agent}/runs?limit=101`, h).expect(400);
    await alice.get(`/v1/agents/${ids.agent}/runs?project=${p.commerceProject}`, h).expect(400);
    await alice.get(`/v1/agents/not-a-uuid/runs`, h).expect(400);
  });

  it('is read by every member role that may read runs, the same list for each', async () => {
    const owner = await history(alice, ids.agent!);
    for (const who of [carol, dave]) expect(await history(who, ids.agent!)).toEqual(owner);
  });

  it('isolates tenants and non-members with a uniform 404', async () => {
    // Bob has no membership in alice's tenant, and alice's agent is not in bob's tenant.
    for (const headers of [h, bh])
      await bob.get(`/v1/agents/${ids.agent}/runs`, headers).expect(404);
    // An unknown agent is the same 404.
    await alice.get(`/v1/agents/${randomUUID()}/runs`, h).expect(404);
    // Without a token there is nothing to read.
    await api.anon.get(`/v1/agents/${ids.agent}/runs`, h).expect(401);
  });
});

describe('give an agent a task: the steps the map composes (ADR-0216)', () => {
  it('creates, readies and starts a run for a member', async () => {
    const { task, run } = await give(dave, p.commerceProject, `Map task ${randomUUID()}`);
    expect(run.agentId).toBe(ids.agent);
    expect(run.taskId).toBe(task.id);
    const done = await finish(run.id, 'succeeded');
    const detail = TaskDetail.parse((await dave.get(`/v1/tasks/${task.id}`, h).expect(200)).body);
    expect(detail.runs.map((r) => r.id)).toContain(done.id);
    expect((await history(dave, ids.agent!)).items[0]!.id).toBe(done.id);
  });

  it('refuses an auditor (wrong role) at every step', async () => {
    await carol.post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'No' }, h).expect(403);
    const t = Task.parse(
      (await dave.post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Ready me' }, h)).body,
    );
    await carol
      .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'x' }, ifm(t.version))
      .expect(403);
    await alice
      .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'x' }, ifm(t.version))
      .expect(200);
    await carol.post(`/v1/tasks/${t.id}/runs`, { agentId: ids.agent }, h).expect(403);
  });

  it('refuses a stale version when making the task ready', async () => {
    const t = Task.parse(
      (await dave.post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Stale' }, h)).body,
    );
    await dave
      .patch(`/v1/tasks/${t.id}`, { description: 'Edited by someone else' }, ifm(t.version))
      .expect(200);
    const stale = await dave
      .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'x' }, ifm(t.version))
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    const now = TaskDetail.parse((await dave.get(`/v1/tasks/${t.id}`, h).expect(200)).body);
    expect(now.task.state).toBe('proposed');
  });

  it('isolates tenants and non-members with a uniform 404', async () => {
    for (const headers of [h, bh])
      await bob
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Theirs' }, headers)
        .expect(404);
    const t = Task.parse(
      (await dave.post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Mine' }, h)).body,
    );
    for (const headers of [h, bh]) {
      await bob
        .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'x' }, ifm(1, headers))
        .expect(404);
      await bob.post(`/v1/tasks/${t.id}/runs`, { agentId: ids.agent }, headers).expect(404);
    }
    // Bob's own project cannot start alice's agent.
    const theirs = Task.parse(
      (await bob.post(`/v1/projects/${ids.bobProject}/tasks`, { title: 'T' }, bh).expect(201)).body,
    );
    await bob
      .post(`/v1/tasks/${theirs.id}/transitions`, { to: 'ready', reason: 'x' }, ifm(1, bh))
      .expect(200);
    await bob.post(`/v1/tasks/${theirs.id}/runs`, { agentId: ids.agent }, bh).expect(404);
  });
});

describe('month-to-date spend against the limit (ADR-0216)', () => {
  it('reports the current UTC month the limit is enforced in, to every member role', async () => {
    const path = `/v1/projects/${p.commerceProject}/spend-limit`;
    const cur = ProjectSpendLimit.parse((await alice.get(path, h).expect(200)).body);
    const set = ProjectSpendLimit.parse(
      (await alice.put(path, { limitMicros: 5_000_000 }, ifm(cur.version)).expect(200)).body,
    );
    expect(set.month).toBe(new Date().toISOString().slice(0, 7));
    for (const who of [carol, dave]) {
      const read = ProjectSpendLimit.parse((await who.get(path, h).expect(200)).body);
      expect(read.month).toBe(set.month);
      if (read.enforcedThisMonth)
        expect(read.availableMicros).toBe(
          Math.max(0, 5_000_000 - read.settledMicros - read.heldMicros),
        );
    }
    // Setting it is policy.manage: a member may read it but not change it.
    await dave.put(path, { limitMicros: 1 }, ifm(set.version)).expect(403);
    for (const headers of [h, bh]) await bob.get(path, headers).expect(404);
  });
});
