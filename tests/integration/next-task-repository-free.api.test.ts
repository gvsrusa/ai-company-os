import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  CodingSetup,
  ExecutionPolicy,
  FirstDeliverableResume,
  InvitationCreated,
  ProjectNextTask,
  RunPreview,
  Task,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0191: start the chosen Next task without connecting a repository. A chosen task naming no
 * repository offers "Find an employee for this task"; asked, the ordinary run preview judges the
 * company's employees with a model route (any tools) and shows the eligible one, its tools and
 * limits, and the start that opens its run preview; a run starts only on the explicit start. An
 * offline pool, no eligible employee on the first page, a teammate's change of choice, a pending
 * run authorization and a delivery already in review are covered; a task naming another
 * project's repository has its own error and never takes this path. Browsing creates no run,
 * authorization, reservation or pool job. Real PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const q = (o: Record<string, string | undefined>) => {
  const s = new URLSearchParams(
    Object.entries(o).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])),
  ).toString();
  return s ? `?${s}` : '';
};
const next = async (project: string, o: { find?: boolean; cursor?: string } = {}, who = alice) =>
  ProjectNextTask.parse(
    (
      await who
        .at(native.publicUrl)
        .get(
          `/v1/projects/${project}/next-task${q({
            find: o.find ? 'employee' : undefined,
            cursor: o.cursor,
          })}`,
          h,
        )
        .expect(200)
    ).body,
  );
const setup = async (project: string) =>
  CodingSetup.parse(
    (await alice.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, h).expect(200))
      .body,
  );
const home = async (project: string) =>
  FirstDeliverableResume.parse(
    (
      await alice
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/first-deliverable?project=${project}`, h)
        .expect(200)
    ).body,
  );
const choose = async (project: string, taskId: string | null, who = alice) => {
  const cur = await next(project);
  return ProjectNextTask.parse(
    (
      await who
        .at(native.publicUrl)
        .put(`/v1/projects/${project}/next-task`, { taskId }, ifm(cur.version))
        .expect(200)
    ).body,
  );
};
const ready = (taskId: string) =>
  db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [taskId]);
const sideEffects = async () =>
  (
    await db.su.query(
      `SELECT (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT count(*)::int FROM task_run_intents WHERE tenant_id = $1) AS intents,
              (SELECT count(*)::int FROM model_spend_reservations WHERE tenant_id = $1) AS reservations,
              (SELECT count(*)::int FROM pool_jobs WHERE tenant_id = $1) AS jobs,
              (SELECT string_agg(id || ':' || version || ':' || state, ',' ORDER BY id) FROM tasks WHERE tenant_id = $1) AS versions`,
      [tenant],
    )
  ).rows[0];

async function task(project: string, title: string, repositoryId?: string) {
  return Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${project}/tasks`,
          { title, ...(repositoryId ? { repositoryId } : {}) },
          h,
        )
        .expect(201)
    ).body,
  ).id;
}
const agent = (company: string, slug: string, extra: Record<string, unknown> = {}) =>
  alice
    .post(
      `/v1/companies/${company}/agents`,
      {
        slug,
        name: slug.charAt(0).toUpperCase() + slug.slice(1),
        roleTitle: 'Designer',
        instructions: 'Describe the design. /no_think',
        allowedTools: ['task_details'],
        modelRoutes: ['ollama:qwen3:4b'],
        ...extra,
      },
      h,
    )
    .expect(201)
    .then((r) => r.body.id as string);

async function companyWith(slug: string) {
  const company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)
  ).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write'],
        allowedModelRoutes: ['ollama:qwen3:4b'],
        maxSteps: 8,
        maxToolCalls: 12,
        maxTotalTokens: 200_000,
        maxDurationSeconds: 900,
        maxCostMicros: Math.max(cur.maxCostMicros, 100_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  return company;
}
const project = async (company: string, slug: string) =>
  (await alice.post(`/v1/companies/${company}/projects`, { slug, name: slug }, h).expect(201)).body
    .id as string;

/** A project owning an application with a verified repository on an active GitHub connection. */
async function projectWithRepo(company: string, slug: string) {
  const p = await project(company, slug);
  const product = (
    await alice.post(`/v1/companies/${company}/products`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const app = (
    await alice
      .post(
        `/v1/companies/${company}/applications`,
        { slug, name: `${slug} app`, productId: product, owningProjectId: p },
        h,
      )
      .expect(201)
  ).body.id as string;
  const conn = (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
       VALUES ($1,$2,'github',$3,'env:T_X_GH','active',$4,'acme-bot',now()) RETURNING id`,
      [tenant, company, `${slug} GitHub`, ids.alice],
    )
  ).rows[0]!.id;
  const repo = (
    await alice
      .post(`/v1/applications/${app}/repositories`, { url: `https://github.com/acme/${slug}` }, h)
      .expect(201)
  ).body.id as string;
  await db.su.query(
    `UPDATE repositories SET verification_status = 'verified', observed_at = now(), connection_id = $2 WHERE id = $1`,
    [repo, conn],
  );
  return { project: p, repo };
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'next-task-free');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'next-task-free-other') };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;

  // "studio": no repository anywhere. Rae (task_details only, platform worker) can run its
  // ready design task.
  ids.company = await companyWith('studio');
  ids.rae = await agent(ids.company, 'rae');
  ids.studio = await project(ids.company, 'studio');
  ids.logo = await task(ids.studio, 'Design the logo');
  await ready(ids.logo);
  ids.brief = await task(ids.studio, 'Investigate the churn');
  await ready(ids.brief);
  ids.held = await task(ids.studio, 'Write the style guide');
  await ready(ids.held);
  await db.su.query(
    `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, created_by)
     SELECT tenant_id, company_id, id, $2, version, now() + interval '1 day', $3 FROM tasks WHERE id = $1`,
    [ids.held, ids.rae, ids.alice],
  );
  // A task naming a repository of another project's application.
  const web = await projectWithRepo(ids.company, 'web');
  ids.web = web.project;
  ids.webRepo = web.repo;
  ids.foreign = await task(ids.studio, 'Borrow the web repository');
  await db.su.query(`UPDATE tasks SET repository_id = $2 WHERE id = $1`, [
    ids.foreign,
    ids.webRepo,
  ]);

  // "deep": eight employees on private pools that never connected, then Zed on the platform
  // worker: the only eligible employee is the ninth, beyond the first page of eight previews.
  ids.deepCompany = await companyWith('deep');
  for (const name of ['Ada box', 'Crew box']) {
    const p = WorkerPoolIssued.parse(
      (await alice.post(`/v1/companies/${ids.deepCompany}/worker-pools`, { name }, h).expect(201))
        .body,
    );
    ids[name] = p.id;
  }
  ids.ada = await agent(ids.deepCompany, 'ada', { workerPoolId: ids['Ada box'] });
  for (const slug of ['bea', 'cyd', 'dot', 'eli', 'fay', 'gus', 'hal'])
    await agent(ids.deepCompany, slug, { workerPoolId: ids['Crew box'] });
  ids.zed = await agent(ids.deepCompany, 'zed');
  ids.deep = await project(ids.deepCompany, 'deep');
  ids.deepTask = await task(ids.deep, 'Sketch the onboarding');
  await ready(ids.deepTask);
  ids.deepOther = await task(ids.deep, 'Map the competitors');
  await ready(ids.deepOther);

  // "live": a coding first deliverable already in review; the founder then chooses a
  // repository-free task.
  ids.sam = await agent(ids.company, 'sam', {
    allowedTools: ['workspace_read', 'workspace_write'],
  });
  const live = await projectWithRepo(ids.company, 'live');
  ids.live = live.project;
  ids.liveTask = await task(ids.live, 'Add the pricing page', live.repo);
  ids.livePost = await task(ids.live, 'Write the launch post');
  await ready(ids.livePost);
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [ids.liveTask, s]);
  ids.liveRun = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{}',ARRAY['workspace_write'],$8,'{}','succeeded',now(),'completed_unverified') RETURNING id`,
      [
        tenant,
        ids.company,
        ids.live,
        ids.liveTask,
        ids.sam,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
      ],
    )
  ).rows[0]!.id;
}, 240_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('the chosen Next task started without a repository (ADR-0191)', () => {
  it('offers the employee check, finds the eligible employee and opens its run preview', async () => {
    const before = await sideEffects();
    const chosen = await choose(ids.studio!, ids.logo!);
    // Only offered until asked: no preview has run.
    expect(chosen.readiness).toMatchObject({
      kind: 'not_coding',
      judged: 0,
      employee: {
        searched: false,
        findLabel: 'Find an employee for this task',
        match: null,
        best: null,
      },
    });
    // Home and the checklist keep the coding checklist and name the repository-free choice.
    const s = await setup(ids.studio!);
    expect(s.nextTask).toMatchObject({ taskId: ids.logo, notFollowed: 'not_coding' });
    expect((await home(ids.studio!)).selected?.nextTask).toMatchObject({
      taskId: ids.logo,
      notFollowed: 'not_coding',
    });

    const found = await next(ids.studio!, { find: true });
    expect(found.readiness).toMatchObject({
      kind: 'not_coding',
      match: null,
      best: null,
      // Rae and Sam (who can change code but needs no repository here); Rae is first.
      candidates: 2,
      complete: true,
      cursor: null,
      employee: {
        searched: true,
        best: null,
        match: {
          task: { id: ids.logo, title: 'Design the logo' },
          agent: { id: ids.rae, name: 'Rae' },
          workerPool: null,
          modelRoutes: ['ollama:qwen3:4b'],
          effectiveTools: ['task_details'],
          limits: { maxSteps: 8, maxToolCalls: 12, maxTotalTokens: 200_000 },
          startPermitted: true,
          startLabel: "Open Rae's run preview",
        },
      },
    });
    // The match is the ordinary run preview's judgement of that pair.
    const pv = RunPreview.parse(
      (await alice.get(`/v1/tasks/${ids.logo}/run-preview?agentId=${ids.rae}`, h).expect(200)).body,
    );
    expect(pv).toMatchObject({ ready: true, effectiveTools: ['task_details'], workerPool: null });
    expect(found.readiness?.employee?.match?.policyVersion).toBe(pv.policyVersion);
    // `find` is a closed value; other tenants see nothing.
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.studio}/next-task?find=all`, h)
      .expect(400);
    await bob
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.studio}/next-task?find=employee`, bh)
      .expect(404);
    // Browsing created nothing.
    expect(await sideEffects()).toEqual(before);
  });

  it('a pending run authorization keeps its own rules; no employee check is offered', async () => {
    const before = await sideEffects();
    await choose(ids.studio!, ids.held!);
    const r = await next(ids.studio!, { find: true });
    expect(r.readiness).toMatchObject({ kind: 'authorized', match: null, best: null });
    expect(r.readiness?.employee ?? null).toBeNull();
    expect(await sideEffects()).toEqual(before);
  });

  it('a task naming another project’s repository has its own error and never takes this path', async () => {
    const before = await sideEffects();
    await choose(ids.studio!, ids.foreign!);
    const r = await next(ids.studio!);
    expect(r.readiness).toMatchObject({ kind: 'repository_outside_project', judged: 0 });
    expect(r.readiness?.employee ?? null).toBeNull();
    const refused = await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.studio}/next-task?find=employee`, h)
      .expect(409);
    expect(refused.body.code).toBe('next_task_repository_outside_project');
    const s = await setup(ids.studio!);
    expect(s.nextTask).toMatchObject({
      taskId: ids.foreign,
      followed: false,
      notFollowed: 'repository_outside_project',
    });
    expect(await sideEffects()).toEqual(before);
  });

  it('an offline pool hides no one: the ninth employee is found on the next page', async () => {
    const before = await sideEffects();
    await choose(ids.deep!, ids.deepTask!);
    const one = (await next(ids.deep!, { find: true })).readiness;
    expect(one).toMatchObject({
      kind: 'not_coding',
      judged: 8,
      candidates: 9,
      complete: false,
      continued: false,
      employee: {
        searched: true,
        match: null,
        best: {
          agent: { id: ids.ada },
          workerPool: { id: ids['Ada box'] },
          blockers: [expect.objectContaining({ code: 'pool_offline' })],
          remedy: { kind: 'configure_employee', target: { type: 'agent', id: ids.ada } },
        },
      },
    });
    const cursor = one?.cursor;
    expect(cursor).toEqual(expect.any(String));
    if (!cursor) return;
    // Bound to the reader and project: a teammate, another project, another tenant or an
    // altered cursor is refused.
    for (const [who, p] of [
      [dave, ids.deep!],
      [alice, ids.studio!],
    ] as const)
      expect(
        (
          await who
            .at(native.publicUrl)
            .get(
              `/v1/projects/${p}/next-task?find=employee&cursor=${encodeURIComponent(cursor)}`,
              h,
            )
            .expect(400)
        ).body.code,
      ).toBe('invalid_cursor');
    await bob
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.deep}/next-task?cursor=${encodeURIComponent(cursor)}`, bh)
      .expect(404);
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.deep}/next-task?cursor=${encodeURIComponent(`${cursor}x`)}`, h)
      .expect(400);

    const two = (await next(ids.deep!, { find: true, cursor })).readiness;
    expect(two).toMatchObject({
      kind: 'not_coding',
      continued: true,
      restarted: false,
      complete: true,
      cursor: null,
      employee: {
        match: { agent: { id: ids.zed, name: 'Zed' }, workerPool: null, startPermitted: true },
        best: null,
      },
    });
    // A member may start runs too.
    const asDave = (await next(ids.deep!, { find: true, cursor: undefined }, dave)).readiness;
    expect(asDave?.employee?.best?.agent.id).toBe(ids.ada);
    expect(await sideEffects()).toEqual(before);
  });

  it('a teammate changing the Next task between pages restarts the check on the new choice', async () => {
    const before = await sideEffects();
    await choose(ids.deep!, ids.deepTask!);
    const one = (await next(ids.deep!, { find: true })).readiness;
    const cursor = one?.cursor;
    expect(cursor).toEqual(expect.any(String));
    if (!cursor) return;
    await choose(ids.deep!, ids.deepOther!, dave);
    const two = await next(ids.deep!, { find: true, cursor });
    expect(two.task?.id).toBe(ids.deepOther);
    expect(two.readiness).toMatchObject({
      kind: 'not_coding',
      continued: false,
      restarted: true,
      judged: 8,
      employee: { best: { task: { id: ids.deepOther } } },
    });
    // Choosing the first task again is a new version: the old cursor still restarts.
    await choose(ids.deep!, ids.deepTask!, dave);
    expect((await next(ids.deep!, { cursor })).readiness?.restarted).toBe(true);
    expect(await sideEffects()).toEqual(before);
  });

  it('a coding delivery already in review keeps its review; the panel still finds the employee', async () => {
    const before = await sideEffects();
    await choose(ids.live!, ids.livePost!);
    const s = await setup(ids.live!);
    expect(s.nextTask).toMatchObject({
      taskId: ids.livePost,
      followed: false,
      notFollowed: 'delivery',
    });
    expect(s.steps.find((x) => x.key === 'review_decision')).toMatchObject({
      state: 'todo',
      nextAction: { kind: 'review_task', target: { type: 'task', id: ids.liveTask } },
    });
    const r = await home(ids.live!);
    expect(r.selected).toMatchObject({
      delivering: true,
      nextTask: { notFollowed: 'delivery' },
      actionStep: { key: 'review_decision', nextAction: { kind: 'review_task' } },
    });
    // Sam (coding only) still runs a repository-free task: the ordinary preview judges it.
    const found = (await next(ids.live!, { find: true })).readiness;
    expect(found?.employee?.match?.task.id).toBe(ids.livePost);
    expect(await sideEffects()).toEqual(before);
  });

  it('starts only on the explicit start', async () => {
    await choose(ids.studio!, ids.brief!);
    const found = (await next(ids.studio!, { find: true })).readiness?.employee?.match;
    expect(found?.agent.id).toBe(ids.rae);
    const before = await sideEffects();
    expect(before?.runs).toBe(1);
    const run = AgentRun.parse(
      (
        await alice
          .post(
            `/v1/tasks/${ids.brief}/runs`,
            { agentId: found?.agent.id },
            { ...h, 'Idempotency-Key': randomUUID() },
          )
          .expect(202)
      ).body,
    );
    expect(run).toMatchObject({ taskId: ids.brief, agentId: ids.rae });
    expect((await sideEffects())?.runs).toBe(2);
  });
});
