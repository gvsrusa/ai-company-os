import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AgentRun,
  InvitationCreated,
  RunPreview,
  Task,
  TaskTransitionResult,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Task context before the first run (attach a repository or design brief), AI employees on
 * private pools, and run readiness (RUN-013). Real PostgreSQL, Keycloak tokens and Temporal; no
 * worker listens on the task queue, so a started run stays queued, which is all "after the first
 * run" needs.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const taskQueue = `test-readiness-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

async function task(project: string, title = 'Attach context'): Promise<Task> {
  const path = `/v1/projects/${project}/tasks`;
  const body = { title, acceptanceCriteria: ['Done'] };
  const headers = { ...h, 'Idempotency-Key': randomUUID() };
  const created = await rustAlice.post(path, body, headers).expect(201);
  expect((await alice.post(path, body, headers).expect(201)).body).toEqual(created.body);
  return Task.parse(created.body);
}
async function readyTask(project = p.analyticsProject): Promise<Task> {
  const t = await task(project, 'Ready work');
  return TaskTransitionResult.parse(
    (
      await alice
        .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'scope agreed' }, ifm(1))
        .expect(200)
    ).body,
  );
}
async function agent(slug: string, over: Record<string, unknown> = {}): Promise<Agent> {
  return Agent.parse(
    (
      await rustAlice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Analyst',
            instructions: 'Answer briefly.',
            allowedTools: ['task_details'],
            modelRoute: 'ollama:qwen3:4b',
            ...over,
          },
          h,
        )
        .expect(201)
    ).body,
  );
}
const preview = (taskId: string, agentId: string, who = rustAlice, headers = h) =>
  who.get(`/v1/tasks/${taskId}/run-preview?agentId=${agentId}`, headers);
const compared = (taskId: string, agentId: string) =>
  compareApiRead(rustAlice, alice, `/v1/tasks/${taskId}/run-preview?agentId=${agentId}`, h);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'readiness-tenant');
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
  const repo = (url: string, app: string) =>
    alice
      .post(`/v1/applications/${app}/repositories`, { url }, h)
      .expect(201)
      .then((r) => r.body.id as string);
  ids.commerceRepo = await repo('https://github.com/acme/orders', p.commerceApp);
  ids.analyticsRepo = await repo('https://github.com/acme/insights', p.analyticsApp);
  const brief = (project: string, title: string) =>
    alice
      .post(
        `/v1/projects/${project}/design-briefs`,
        {
          title,
          problem: 'People cannot see what they need.',
          audience: 'Analysts',
          journeys: ['Open the page'],
          acceptanceCriteria: ['Shows the totals'],
        },
        h,
      )
      .expect(201)
      .then((r) => r.body.id as string);
  ids.commerceBrief = await brief(p.commerceProject, 'Checkout');
  ids.analyticsBrief = await brief(p.analyticsProject, 'Insights');
  ids.otherCompany = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'other-co', name: 'Other' })
  ).body.id;
  ids.bobTenant = await createTenant(bob, 'readiness-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('attach a repository or design brief to a task (WORK-002)', () => {
  it('a member attaches context of the same project before the first run', async () => {
    const t = await task(p.commerceProject);
    const r = Task.parse(
      (
        await dave
          .patch(
            `/v1/tasks/${t.id}`,
            { repositoryId: ids.commerceRepo, designBriefId: ids.commerceBrief },
            ifm(t.version),
          )
          .expect(200)
      ).body,
    );
    expect(r).toMatchObject({
      repositoryId: ids.commerceRepo,
      designBriefId: ids.commerceBrief,
      version: t.version + 1,
    });
    // Detach again; an unchanged value is no change and makes no new version.
    const cleared = Task.parse(
      (
        await rustAlice
          .patch(`/v1/tasks/${t.id}`, { repositoryId: null }, ifm(r.version))
          .expect(200)
      ).body,
    );
    expect(cleared).toMatchObject({ repositoryId: null, designBriefId: ids.commerceBrief });
    const same = await rustAlice
      .patch(`/v1/tasks/${t.id}`, { designBriefId: ids.commerceBrief }, ifm(cleared.version))
      .expect(200);
    expect(same.body.version).toBe(cleared.version);
  });

  it('refuses another project’s repository or brief (404), stale versions and the auditor', async () => {
    const t = await task(p.commerceProject);
    for (const body of [
      { repositoryId: ids.analyticsRepo },
      { designBriefId: ids.analyticsBrief },
    ]) {
      const r = await rustAlice.patch(`/v1/tasks/${t.id}`, body, ifm(t.version)).expect(404);
      expect(r.body.code).toBe('not_found');
      expect(r.body.errors[0].path).toBe(Object.keys(body)[0]);
    }
    await rustAlice
      .patch(`/v1/tasks/${t.id}`, { repositoryId: randomUUID() }, ifm(t.version))
      .expect(404);
    await rustAlice
      .patch(`/v1/tasks/${t.id}`, { repositoryId: ids.commerceRepo }, ifm(t.version + 5))
      .expect(412);
    await rustAlice.patch(`/v1/tasks/${t.id}`, { repositoryId: ids.commerceRepo }, h).expect(428);
    await carol
      .patch(`/v1/tasks/${t.id}`, { repositoryId: ids.commerceRepo }, ifm(t.version))
      .expect(403);
    await bob
      .patch(`/v1/tasks/${t.id}`, { repositoryId: ids.commerceRepo }, { ...bh, 'If-Match': '"1"' })
      .expect(404);
    const unchanged = Task.parse((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body.task);
    expect(unchanged).toMatchObject({
      repositoryId: null,
      designBriefId: null,
      version: t.version,
    });
  });

  it('refuses a change after the first run (409 on the field); other edits still work', async () => {
    const a = await agent('runner');
    const t = await readyTask(p.commerceProject);
    const path = `/v1/tasks/${t.id}/runs`;
    const headers = { ...h, 'Idempotency-Key': randomUUID() };
    const started = AgentRun.parse(
      (await rustAlice.post(path, { agentId: a.id }, headers).expect(202)).body,
    );
    const replay = await alice.post(path, { agentId: a.id }, headers).expect(202);
    expect(replay.body).toEqual(started);
    const again = await rustAlice.post(path, { agentId: a.id }, headers).expect(202);
    expect(again.body).toEqual(started);
    const cur = Task.parse((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body.task);
    expect(cur.state).toBe('running');
    const r = await dave
      .patch(`/v1/tasks/${t.id}`, { repositoryId: ids.commerceRepo }, ifm(cur.version))
      .expect(409);
    expect(r.body).toMatchObject({ code: 'conflict' });
    expect(r.body.errors).toEqual([expect.objectContaining({ path: 'repositoryId' })]);
    await dave
      .patch(`/v1/tasks/${t.id}`, { designBriefId: ids.commerceBrief }, ifm(cur.version))
      .expect(409);
    // Sending the unchanged (null) context along with a title edit is fine.
    await dave
      .patch(
        `/v1/tasks/${t.id}`,
        { title: 'Renamed', repositoryId: null, designBriefId: null },
        ifm(cur.version),
      )
      .expect(200);
  });
});

describe('AI employees on private worker pools (RUN-012)', () => {
  it('assigns an active pool of the company; refuses another company’s pool and a revoked one', async () => {
    const pool = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Build box' }, h)
          .expect(201)
      ).body,
    );
    const foreign = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${ids.otherCompany}/worker-pools`, { name: 'Elsewhere' }, h)
          .expect(201)
      ).body,
    );
    const a = await agent('pooled', { workerPoolId: pool.id });
    expect(a.workerPoolId).toBe(pool.id);
    const foreignUpdate = await rustAlice
      .patch(`/v1/agents/${a.id}`, { workerPoolId: foreign.id }, ifm(a.version))
      .expect(404);
    expect(foreignUpdate.body.code).toBe('not_found');
    await rustAlice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'foreign-pool',
          name: 'Foreign',
          roleTitle: 'Analyst',
          instructions: 'x',
          modelRoute: 'ollama:qwen3:4b',
          workerPoolId: foreign.id,
        },
        h,
      )
      .expect(404);
    // Back to the platform worker, then a revoked pool is refused.
    const platform = Agent.parse(
      (
        await rustAlice
          .patch(`/v1/agents/${a.id}`, { workerPoolId: null }, ifm(a.version))
          .expect(200)
      ).body,
    );
    expect(platform.workerPoolId).toBeNull();
    await alice.post(`/v1/worker-pools/${pool.id}/revoke`, {}, h).expect(200);
    const revoked = await rustAlice
      .patch(`/v1/agents/${a.id}`, { workerPoolId: pool.id }, ifm(platform.version))
      .expect(409);
    expect(revoked.body.code).toBe('conflict');
    // A member cannot move an employee.
    await dave
      .patch(`/v1/agents/${a.id}`, { workerPoolId: null }, ifm(platform.version))
      .expect(403);
  });

  it('an agent whose pool was revoked can still be edited without moving it', async () => {
    const pool = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Old box' }, h)
          .expect(201)
      ).body,
    );
    const a = await agent('stranded', { workerPoolId: pool.id });
    await alice.post(`/v1/worker-pools/${pool.id}/revoke`, {}, h).expect(200);
    const r = Agent.parse(
      (
        await rustAlice
          .patch(`/v1/agents/${a.id}`, { status: 'paused', workerPoolId: pool.id }, ifm(a.version))
          .expect(200)
      ).body,
    );
    expect(r).toMatchObject({ status: 'paused', workerPoolId: pool.id });
  });
});

describe('run readiness before dispatch (RUN-013)', () => {
  it('ready: ordered routes, effective tools, limits, no pool', async () => {
    const a = await agent('ready-one', { allowedTools: ['task_details', 'workspace_read'] });
    const t = await readyTask();
    const r = RunPreview.parse(await compared(t.id, a.id));
    expect(r).toMatchObject({
      taskId: t.id,
      agentId: a.id,
      agentVersion: a.version,
      ready: true,
      routing: 'ordered',
      modelRoutes: ['ollama:qwen3:4b'],
      effectiveTools: ['task_details'],
      workerPool: null,
      policyVersion: 0,
      limits: { maxSteps: 8, maxToolCalls: 10 },
    });
    // workspace_read is granted but neither allowed by the default policy nor usable without a
    // repository: non-blocking notes only.
    // No spend-ledger worker polls this test's queue: that note (ADR-0083) is non-blocking too.
    expect(r.reasons.map((x) => [x.code, x.blocking])).toEqual([
      ['policy_denies_tool', false],
      ['ledger_worker_offline', false],
    ]);
    // The auditor may read the preview too; it does not start anything.
    await preview(t.id, a.id, client(native.publicUrl, 'carol@alpha.test')).expect(200);
  });

  it('names every blocking reason: paused agent, missing route, task not ready, offline pool', async () => {
    const paused = await agent('paused-one', { modelRoute: 'ollama:not-allowed' });
    await rustAlice
      .patch(`/v1/agents/${paused.id}`, { status: 'paused' }, ifm(paused.version))
      .expect(200);
    const proposed = await task(p.analyticsProject, 'Not ready yet');
    const r = RunPreview.parse(await compared(proposed.id, paused.id));
    expect(r.ready).toBe(false);
    expect(r.modelRoutes).toEqual([]);
    expect(r.reasons.filter((x) => x.blocking).map((x) => x.code)).toEqual([
      'agent_paused',
      'task_not_ready',
      'no_model_route',
    ]);
    // A start refuses with the first of them, exactly as before.
    const ready = await readyTask();
    const start = await rustAlice
      .post(`/v1/tasks/${ready.id}/runs`, { agentId: paused.id }, h)
      .expect(409);
    expect(start.body.detail).toContain('is paused');

    const pool = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Quiet box' }, h)
          .expect(201)
      ).body,
    );
    const pooled = await agent('quiet-pool', { workerPoolId: pool.id });
    const offline = RunPreview.parse(await compared(ready.id, pooled.id));
    expect(offline.workerPool).toMatchObject({ id: pool.id, online: false, lastSeenAt: null });
    expect(offline.reasons.filter((x) => !x.code.startsWith('ledger_worker_'))).toEqual([
      expect.objectContaining({ code: 'pool_offline', blocking: true }),
    ]);
    await alice.post(`/v1/worker-pools/${pool.id}/revoke`, {}, h).expect(200);
    const revoked = RunPreview.parse(await compared(ready.id, pooled.id));
    expect(
      revoked.reasons.map((x) => x.code).filter((c) => !c.startsWith('ledger_worker_')),
    ).toEqual(['pool_revoked']);
  });

  it('is 404 for another tenant, an agent of another company, and validates the query', async () => {
    const a = await agent('private-one');
    const t = await readyTask();
    await preview(t.id, a.id, client(native.publicUrl, 'bob@beta.test'), bh).expect(404);
    const foreign = Agent.parse(
      (
        await rustAlice
          .post(
            `/v1/companies/${ids.otherCompany}/agents`,
            {
              slug: 'elsewhere',
              name: 'Elsewhere',
              roleTitle: 'Analyst',
              instructions: 'x',
              modelRoute: 'ollama:qwen3:4b',
            },
            h,
          )
          .expect(201)
      ).body,
    );
    await preview(t.id, foreign.id).expect(404);
    await alice.get(`/v1/tasks/${t.id}/run-preview`, h).expect(400);
    await alice.get(`/v1/tasks/${t.id}/run-preview?agentId=nope`, h).expect(400);
  });
});
