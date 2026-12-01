import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  BlockerImpact,
  CodingSetup,
  DeliveryCost,
  InvitationCreated,
  Task,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Blocker impact across a company, model cost per accepted task, and the coding setup checklist.
 * Companies, projects, applications, repositories, tasks, dependencies, agents and policies go
 * through the public API with real Keycloak tokens. What only a run, a provider or another team
 * produces (task states past ready, acceptances at exact times, runs with exact costs, capability
 * requests, a verified repository and its GitHub connection) is arranged directly, since these
 * read models only read those records.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let globex: string;
let globexProject: string;
let agent: string;
const ids: Record<string, string> = {};
const t: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

async function task(project: string, title: string, body: Record<string, unknown> = {}) {
  return Task.parse(
    (await alice.post(`/v1/projects/${project}/tasks`, { title, ...body }, h).expect(201)).body,
  );
}
async function ready(id: string) {
  await alice
    .post(`/v1/tasks/${id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
}
const dep = (waiting: string, on: string) =>
  alice
    .post(`/v1/tasks/${waiting}/dependencies`, { dependsOnTaskId: on, reason: 'needs it' }, h)
    .expect(201);
/** Moves a task along the states only a run or a review reaches (the database checks each). */
async function runTo(taskId: string, ...states: string[]) {
  for (const s of states)
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
}
/** Accepts a task at an exact time: in review, then the reviewer's transition. */
async function acceptAt(taskId: string, company: string, at: string) {
  await runTo(taskId, 'ready', 'running', 'in_review', 'accepted');
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id, created_at)
     VALUES ($1,$2,$3,'in_review','accepted','human',$4,'meets the criteria',$5,$6)`,
    [tenant, company, taskId, ids.alice, randomUUID(), at],
  );
}
async function run(
  taskId: string,
  project: string,
  at: string,
  usage: object,
  opts: { state?: string; tools?: string[]; company?: string; agentId?: string } = {},
) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, created_at, state, ended_at, outcome)
     VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{}',$8,$9,$10,$11,$12,$11,$13) RETURNING id`,
    [
      tenant,
      opts.company ?? p.company,
      project,
      taskId,
      opts.agentId ?? agent,
      `sha256:${'a'.repeat(64)}`,
      `wf-${randomUUID()}`,
      opts.tools ?? [],
      ids.alice,
      JSON.stringify(usage),
      at,
      opts.state ?? 'succeeded',
      opts.state === 'failed' ? 'failed' : 'completed_unverified',
    ],
  );
  return r.rows[0]!.id;
}
const cost = (n?: number) => ({
  steps: 1,
  toolCalls: 0,
  promptTokens: 10,
  completionTokens: 5,
  ...(n === undefined ? {} : { costMicros: n }),
});

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'impact-tenant');
  bobTenant = await createTenant(bob, 'impact-bob');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': bobTenant };
  p = await seedPortfolio(alice, tenant);
  ids.alice = await me(alice);
  globex = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
      .expect(201)
  ).body.id;
  globexProject = (
    await alice
      .post(`/v1/companies/${globex}/projects`, { slug: 'ledger', name: 'Ledger' }, h)
      .expect(201)
  ).body.id;
  agent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'dev','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('blocker impact (WORK-001)', () => {
  const impact = async (who = alice, company = p.company) => {
    const path = `/v1/companies/${company}/blocker-impact`;
    const [nativeResult, legacy] = await Promise.all(
      [who.at(native.publicUrl), who].map((c) => c.get(path, h).expect(200)),
    );
    const result = BlockerImpact.parse(nativeResult.body);
    expect(result.items).toEqual(legacy.body.items);
    expect(result.partial).toEqual(legacy.body.partial);
    return result;
  };
  const item = (r: BlockerImpact, id: string) =>
    r.items.find((i) =>
      i.blocker.kind === 'task' ? i.blocker.task.id === id : i.blocker.request.id === id,
    );
  type BlockerImpact = ReturnType<typeof BlockerImpact.parse>;

  beforeAll(async () => {
    const c = p.commerceProject;
    const a = p.analyticsProject;
    for (const [k, proj] of [
      ['B', c],
      ['C', a],
      ['D1', c],
      ['D2', a],
      ['E', a],
      ['F', c],
      ['G', c],
      ['P', a],
      ['Done', c],
      ['AfterDone', c],
    ] as const)
      t[k] = (await task(proj, `Task ${k}`)).id;
    // B holds D1 and D2; C also holds D2; E waits on both D1 and D2 (converging); F waits on E.
    await dep(t.D1!, t.B!);
    await dep(t.D2!, t.B!);
    await dep(t.D2!, t.C!);
    await dep(t.E!, t.D1!);
    await dep(t.E!, t.D2!);
    await dep(t.F!, t.E!);
    // B is in review with a named reviewer: that reviewer acts next.
    await db.su.query(`UPDATE tasks SET reviewer_user_id = $2 WHERE id = $1`, [t.B, ids.alice]);
    await runTo(t.B!, 'ready', 'running', 'in_review');
    // An accepted dependency no longer holds anyone back.
    await dep(t.AfterDone!, t.Done!);
    await runTo(t.Done!, 'ready', 'running', 'in_review', 'accepted');
    // G waits on the provider task P through an open capability request: the request's edge.
    await dep(t.G!, t.P!);
    ids.request = (
      await db.su.query<{ id: string }>(
        `INSERT INTO capability_requests (tenant_id, company_id, requester_project_id, consumer_application_id, provider_application_id, provider_project_id, title, requested_outcome, acceptance_criteria, gap_evidence, target_environment, data_classification, priority, requested_by, state, provider_task_id)
         VALUES ($1,$2,$3,$4,$5,$6,'Order export feed','outcome','["x"]','gap','staging','internal',3,$7,'provider_in_progress',$8) RETURNING id`,
        [tenant, p.company, c, p.commerceApp, p.analyticsApp, a, ids.alice, t.P],
      )
    ).rows[0]!.id;
    await db.su.query(
      `INSERT INTO capability_request_links (tenant_id, company_id, request_id, blocked_task_id) VALUES ($1,$2,$3,$4)`,
      [tenant, p.company, ids.request, t.G],
    );
    // Another company's chain must never show here.
    t.X = (await task(globexProject, 'Globex blocker')).id;
    t.Y = (await task(globexProject, 'Globex waiter')).id;
    await dep(t.Y, t.X);
  });

  it('counts distinct downstream work once across converging paths, with projects', async () => {
    const r = await impact();
    expect(r.partial).toBe(false);
    const b = item(r, t.B!)!;
    expect(b).toMatchObject({
      directTasks: 2,
      downstreamTasks: 4,
      soleBlockerTasks: 1,
      partial: false,
      owner: { type: 'user', userId: ids.alice },
      nextAction: 'Review and accept "Task B".',
    });
    expect(b.downstream.map((x) => x.id).sort()).toEqual([t.D1, t.D2, t.E, t.F].sort());
    // Nearest first: the direct dependents lead.
    expect(
      b.downstream
        .slice(0, 2)
        .map((x) => x.id)
        .sort(),
    ).toEqual([t.D1, t.D2].sort());
    expect(b.projects.map((x) => x.id).sort()).toEqual(
      [p.commerceProject, p.analyticsProject].sort(),
    );
    // D2 also waits on C, so only D1 has B as its last blocker.
    expect(b.soleBlocker.map((x) => x.id)).toEqual([t.D1]);
    const c = item(r, t.C!)!;
    expect(c).toMatchObject({ directTasks: 1, downstreamTasks: 3, soleBlockerTasks: 0 });
    expect(c.owner).toEqual({
      type: 'project',
      projectId: p.analyticsProject,
      projectName: 'Analytics',
    });
    // E waits on two tasks, so neither is its sole blocker; F waits only on E.
    expect(item(r, t.D1!)).toMatchObject({
      directTasks: 1,
      downstreamTasks: 2,
      soleBlockerTasks: 0,
    });
    expect(item(r, t.E!)).toMatchObject({
      directTasks: 1,
      downstreamTasks: 1,
      soleBlockerTasks: 1,
    });
    // Most downstream work first.
    expect(r.items[0]!.blocker).toMatchObject({ kind: 'task', task: { id: t.B } });
  });

  it('lists the capability request, not its provider task, and skips finished work', async () => {
    const r = await impact();
    const req = item(r, ids.request!)!;
    expect(req).toMatchObject({
      blocker: {
        kind: 'capability_request',
        request: { title: 'Order export feed', providerProjectId: p.analyticsProject },
      },
      directTasks: 1,
      downstreamTasks: 1,
      soleBlockerTasks: 1,
      owner: { type: 'project', projectId: p.analyticsProject },
    });
    expect(req.soleBlocker.map((x) => x.id)).toEqual([t.G]);
    expect(item(r, t.P!)).toBeUndefined();
    expect(item(r, t.Done!)).toBeUndefined();
    for (const k of ['F', 'G', 'AfterDone']) expect(item(r, t[k]!)).toBeUndefined();
  });

  it('excludes other companies, and the auditor and member read it', async () => {
    const r = await impact();
    expect(item(r, t.X!)).toBeUndefined();
    const g = await impact(alice, globex);
    expect(g.items.map((i) => i.blocker.kind === 'task' && i.blocker.task.id)).toEqual([t.X]);
    expect((await impact(carol)).items).toHaveLength(r.items.length);
    expect((await impact(dave)).items).toHaveLength(r.items.length);
  });

  it('is 404 for another tenant and for an unknown company', async () => {
    await bob.at(native.publicUrl).get(`/v1/companies/${p.company}/blocker-impact`, bh).expect(404);
    await bob.at(native.publicUrl).get(`/v1/companies/${p.company}/blocker-impact`, h).expect(404);
    await alice
      .at(native.publicUrl)
      .get(`/v1/companies/${randomUUID()}/blocker-impact`, h)
      .expect(404);
    await alice.at(native.publicUrl).get(`/v1/companies/not-a-uuid/blocker-impact`, h).expect(400);
  });
});

describe('model cost per accepted task (OPS-002)', () => {
  const delivery = async (query: string, who = alice) =>
    DeliveryCost.parse(
      (await who.get(`/v1/tenants/${tenant}/delivery-cost?${query}`).expect(200)).body,
    );

  beforeAll(async () => {
    const c = p.commerceProject;
    const a = p.analyticsProject;
    for (const [k, proj] of [
      ['T1', c],
      ['T2', c],
      ['T3', c],
      ['T4', a],
      ['T5', a],
      ['G1', globexProject],
    ] as const)
      t[k] = (await task(proj, `Deliver ${k}`)).id;
    // T1: a failed attempt and a successful one, both priced; a later run is not counted.
    ids.t1a = await run(t.T1!, c, '2026-09-03T10:00:00Z', cost(100_000), { state: 'failed' });
    ids.t1b = await run(t.T1!, c, '2026-09-04T10:00:00Z', cost(250_000));
    await acceptAt(t.T1!, p.company, '2026-09-05T00:00:00Z');
    await run(t.T1!, c, '2026-09-06T10:00:00Z', cost(999));
    // T2: one priced run, one with no cost figure: not fully priced.
    await run(t.T2!, c, '2026-09-08T10:00:00Z', cost(50_000));
    await run(t.T2!, c, '2026-09-09T10:00:00Z', cost());
    await acceptAt(t.T2!, p.company, '2026-09-10T00:00:00Z');
    // T3: done by people, no run at all.
    await acceptAt(t.T3!, p.company, '2026-09-12T00:00:00Z');
    // T4: a measured zero is a price; accepted in the last millisecond of September.
    await run(t.T4!, a, '2026-09-20T10:00:00Z', cost(0));
    await acceptAt(t.T4!, p.company, '2026-09-30T23:59:59.999Z');
    // T5: accepted at the first instant of October.
    await acceptAt(t.T5!, p.company, '2026-10-01T00:00:00Z');
    // Another company of the same tenant, accepted in September with a priced run.
    const gAgent = (
      await db.su.query<{ id: string }>(
        `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
         VALUES ($1,$2,'dev','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
        [tenant, globex, `sha256:${'a'.repeat(64)}`, ids.alice],
      )
    ).rows[0]!.id;
    await run(t.G1!, globexProject, '2026-09-14T10:00:00Z', cost(30), {
      company: globex,
      agentId: gAgent,
    });
    await acceptAt(t.G1!, globex, '2026-09-15T00:00:00Z');
  });

  it('sums every attempt through acceptance and averages over fully priced tasks only', async () => {
    const r = await delivery('month=2026-09');
    expect(r).toMatchObject({
      month: '2026-09',
      periodStart: '2026-09-01T00:00:00.000Z',
      periodEnd: '2026-10-01T00:00:00.000Z',
      inProgress: false,
      drillDown: null,
    });
    const by = Object.fromEntries(r.items.map((i) => [i.projectId, i]));
    expect(by[p.commerceProject]).toEqual({
      companyId: p.company,
      companyName: 'Acme',
      projectId: p.commerceProject,
      projectName: 'Commerce',
      accepted: 3,
      fullyPriced: 1,
      withoutRuns: 1,
      knownCostMicros: 400_000,
      runsWithoutCost: 1,
      unresolvedExposureMicros: 0,
      averageCostMicros: 350_000,
    });
    expect(by[p.analyticsProject]).toMatchObject({
      accepted: 1,
      fullyPriced: 1,
      knownCostMicros: 0,
      averageCostMicros: 0,
    });
    expect(by[globexProject]).toMatchObject({ companyName: 'Globex', knownCostMicros: 30 });
    expect(r.totals).toEqual({
      accepted: 5,
      fullyPriced: 3,
      withoutRuns: 1,
      knownCostMicros: 400_030,
      runsWithoutCost: 1,
      unresolvedExposureMicros: 0,
      averageCostMicros: Math.round(350_030 / 3),
    });
  });

  it('puts an acceptance in the UTC month it happened; no fully priced task means no average', async () => {
    const oct = await delivery('month=2026-10');
    expect(oct.items).toHaveLength(1);
    expect(oct.items[0]).toMatchObject({
      projectId: p.analyticsProject,
      accepted: 1,
      fullyPriced: 0,
      withoutRuns: 1,
      averageCostMicros: null,
    });
    const aug = await delivery('month=2026-08');
    expect(aug.items).toEqual([]);
    expect(aug.totals.averageCostMicros).toBeNull();
  });

  it('drills down into a project’s tasks with their attempts and cost', async () => {
    const r = await delivery(`month=2026-09&projectId=${p.commerceProject}`);
    const d = r.drillDown!;
    expect(d).toMatchObject({ projectId: p.commerceProject, truncated: false });
    expect(d.tasks.map((x) => x.taskId)).toEqual([t.T3, t.T2, t.T1]);
    const t1 = d.tasks.find((x) => x.taskId === t.T1)!;
    expect(t1).toMatchObject({
      title: 'Deliver T1',
      acceptedAt: '2026-09-05T00:00:00.000Z',
      fullyPriced: true,
      knownCostMicros: 350_000,
      runsWithoutCost: 0,
    });
    // Runs from before the spend ledger are priced from their recorded summary (ADR-0090).
    const summary = {
      costSource: 'run_summary',
      accounted: true,
      unresolvedCalls: 0,
      exposureMicros: 0,
      exposureUnbounded: false,
      ledgerMonths: [],
      corrections: [],
    };
    expect(t1.attempts).toEqual([
      {
        id: ids.t1a,
        state: 'failed',
        createdAt: '2026-09-03T10:00:00.000Z',
        costMicros: 100_000,
        ...summary,
      },
      {
        id: ids.t1b,
        state: 'succeeded',
        createdAt: '2026-09-04T10:00:00.000Z',
        costMicros: 250_000,
        ...summary,
      },
    ]);
    const t2 = d.tasks.find((x) => x.taskId === t.T2)!;
    expect(t2.attempts.map((x) => x.costMicros)).toEqual([50_000, null]);
    expect(d.tasks.find((x) => x.taskId === t.T3)!.attempts).toEqual([]);
  });

  it('auditors and members read it; another tenant and bad input are refused', async () => {
    const audit = await delivery('month=2026-09', carol);
    expect(audit.totals.accepted).toBe(5);
    expect((await delivery('month=2026-09', dave)).totals.knownCostMicros).toBe(400_030);
    await bob.get(`/v1/tenants/${tenant}/delivery-cost?month=2026-09`).expect(404);
    const own = await bob.get(`/v1/tenants/${bobTenant}/delivery-cost?month=2026-09`).expect(200);
    expect(own.body.items).toEqual([]);
    // Another tenant's project id is unknown here.
    await bob
      .get(`/v1/tenants/${bobTenant}/delivery-cost?month=2026-09&projectId=${p.commerceProject}`)
      .expect(404);
    await alice.get(`/v1/tenants/${tenant}/delivery-cost?month=2026-13`).expect(400);
    await alice.get(`/v1/tenants/${tenant}/delivery-cost?month=2026-09&extra=1`).expect(400);
  });
});

describe('coding setup (RUN-013)', () => {
  let project: string;
  const setup = async (who = alice) =>
    CodingSetup.parse(
      (await who.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, h).expect(200))
        .body,
    );
  const states = (s: ReturnType<typeof CodingSetup.parse>) =>
    Object.fromEntries(s.steps.map((x) => [x.key, x.state]));
  const stepOf = (s: ReturnType<typeof CodingSetup.parse>, key: string) =>
    s.steps.find((x) => x.key === key)!;

  beforeAll(async () => {
    project = (
      await alice
        .post(`/v1/companies/${p.company}/projects`, { slug: 'storefront', name: 'Storefront' }, h)
        .expect(201)
    ).body.id;
  });

  it('walks the prerequisites in order as the records appear, until a run can start', async () => {
    let s = await setup();
    expect(s.steps.map((x) => x.key)).toEqual([
      'application',
      'repository_registered',
      'repository_verified',
      'github_connection',
      'coding_employee',
      'execution_policy',
      'ready_task',
      'run_preview',
      'inspect_result',
      'review_decision',
      'first_deliverable_accepted',
    ]);
    expect(states(s)).toEqual({
      application: 'todo',
      repository_registered: 'waiting',
      repository_verified: 'waiting',
      github_connection: 'waiting',
      coding_employee: 'todo',
      execution_policy: 'waiting',
      ready_task: 'waiting',
      run_preview: 'waiting',
      inspect_result: 'waiting',
      review_decision: 'waiting',
      first_deliverable_accepted: 'waiting',
    });
    expect(s).toMatchObject({
      ready: false,
      firstSuccessfulRun: null,
      activation: null,
      companyId: p.company,
    });
    expect(stepOf(s, 'application').nextAction).toEqual({
      kind: 'register_application',
      label: 'Register an application',
      permitted: true,
      target: { type: 'project', id: project },
    });

    // An application this project owns, then a repository on it.
    const product = (
      await alice
        .post(`/v1/companies/${p.company}/products`, { slug: 'shop', name: 'Shop' }, h)
        .expect(201)
    ).body.id;
    const app = (
      await alice
        .post(
          `/v1/companies/${p.company}/applications`,
          {
            slug: 'storefront',
            name: 'Storefront Web',
            productId: product,
            owningProjectId: project,
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    s = await setup();
    expect(states(s)).toMatchObject({ application: 'done', repository_registered: 'todo' });
    expect(stepOf(s, 'repository_registered').nextAction?.target).toEqual({
      type: 'application',
      id: app,
    });
    const repo = (
      await alice
        .post(
          `/v1/applications/${app}/repositories`,
          { url: 'https://github.com/acme/storefront' },
          h,
        )
        .expect(201)
    ).body.id as string;
    s = await setup();
    expect(states(s)).toMatchObject({
      repository_registered: 'done',
      repository_verified: 'todo',
      github_connection: 'todo',
    });
    expect(stepOf(s, 'repository_verified')).toMatchObject({
      evidence: 'acme/storefront has never been verified.',
      nextAction: {
        kind: 'verify_repository',
        target: { type: 'repository', id: repo, applicationId: app },
      },
    });

    // Verified by the provider (arranged), still without a connection, then with one.
    await db.su.query(
      `UPDATE repositories SET verification_status = 'verified', observed_at = '2026-11-20T09:00:00Z' WHERE id = $1`,
      [repo],
    );
    s = await setup();
    expect(stepOf(s, 'repository_verified')).toMatchObject({
      state: 'done',
      observedAt: '2026-11-20T09:00:00.000Z',
    });
    expect(stepOf(s, 'github_connection').state).toBe('todo');
    const conn = (
      await db.su.query<{ id: string }>(
        `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
         VALUES ($1,$2,'github','Acme GitHub','env:T_X_GH','active',$3,'acme-bot',now()) RETURNING id`,
        [tenant, p.company, ids.alice],
      )
    ).rows[0]!.id;
    await db.su.query(`UPDATE repositories SET connection_id = $2 WHERE id = $1`, [repo, conn]);
    s = await setup();
    expect(stepOf(s, 'github_connection')).toMatchObject({
      state: 'done',
      subject: { type: 'connection', id: conn },
    });
    expect(stepOf(s, 'github_connection').evidence).toContain('acme-bot');

    // An AI employee who can change code; the default policy does not allow it.
    const coder = Agent.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/agents`,
            {
              slug: 'coder',
              name: 'Cody',
              roleTitle: 'Engineer',
              instructions: 'Change the code.',
              allowedTools: ['workspace_read', 'workspace_write'],
              modelRoute: 'ollama:qwen3:4b',
            },
            h,
          )
          .expect(201)
      ).body,
    );
    s = await setup();
    expect(stepOf(s, 'coding_employee')).toMatchObject({
      state: 'done',
      subject: { type: 'agent', id: coder.id },
    });
    expect(stepOf(s, 'execution_policy')).toMatchObject({
      state: 'todo',
      evidence: 'The default execution policy does not allow workspace_write.',
      nextAction: { kind: 'edit_policy', permitted: true },
    });
    // A member sees the same step, with who may take the action instead.
    const forDave = stepOf(await setup(dave), 'execution_policy').nextAction!;
    expect(forDave).toMatchObject({ permitted: false });
    expect(forDave.label).toMatch(/^Owners and admins can: /);
    await alice
      .put(
        `/v1/companies/${p.company}/execution-policy`,
        {
          allowedTools: ['task_details', 'workspace_read', 'workspace_write'],
          allowedModelRoutes: ['ollama:qwen3:4b'],
          maxSteps: 8,
          maxToolCalls: 12,
          maxTotalTokens: 200_000,
          maxDurationSeconds: 900,
        },
        { ...h, 'If-Match': '"0"' },
      )
      .expect(200);
    s = await setup();
    expect(stepOf(s, 'execution_policy').state).toBe('done');
    expect(stepOf(s, 'ready_task')).toMatchObject({
      state: 'todo',
      nextAction: { kind: 'create_task', target: { type: 'project', id: project } },
    });

    // A task naming the repository: proposed first, then ready.
    const work = await task(project, 'Add a checkout button', { repositoryId: repo });
    s = await setup();
    expect(stepOf(s, 'ready_task')).toMatchObject({
      state: 'todo',
      nextAction: { kind: 'prepare_task', target: { type: 'task', id: work.id } },
    });
    await ready(work.id);
    s = await setup();
    expect(stepOf(s, 'ready_task')).toMatchObject({
      state: 'done',
      subject: { type: 'task', id: work.id },
    });
    expect(stepOf(s, 'run_preview')).toMatchObject({
      state: 'done',
      nextAction: { kind: 'start_run', permitted: true, target: { type: 'task', id: work.id } },
    });
    expect(s.ready).toBe(true);
    expect(s.firstSuccessfulRun).toBeNull();

    // Pausing the employee is caught by the preview's own checks.
    await db.su.query(`UPDATE agents SET status = 'paused' WHERE id = $1`, [coder.id]);
    s = await setup();
    expect(stepOf(s, 'coding_employee').state).toBe('todo');
    expect(s.ready).toBe(false);
    await db.su.query(`UPDATE agents SET status = 'active' WHERE id = $1`, [coder.id]);

    // A succeeded run without workspace_write is not a coding run; one with it is.
    await run(work.id, project, '2026-11-21T10:00:00Z', cost(10), { tools: ['task_details'] });
    expect((await setup()).firstSuccessfulRun).toBeNull();
    const first = await run(work.id, project, '2026-11-22T10:00:00Z', cost(10), {
      tools: ['workspace_write'],
      agentId: coder.id,
    });
    s = await setup();
    expect(s.firstSuccessfulRun).toEqual({
      id: first,
      taskId: work.id,
      endedAt: '2026-11-22T10:00:00.000Z',
    });
    // A succeeded coding run alone is not the first deliverable (ADR-0094).
    expect(s.activation).toBeNull();
    expect(stepOf(s, 'first_deliverable_accepted').state).not.toBe('done');
  });

  it('members and auditors read it; another tenant gets 404', async () => {
    const forCarol = await setup(carol);
    expect(forCarol.steps).toHaveLength(11);
    expect(forCarol.steps.every((x) => !x.nextAction || !x.nextAction.permitted)).toBe(true);
    await setup(dave);
    await bob.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, bh).expect(404);
    await bob.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, h).expect(404);
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${randomUUID()}/coding-setup`, h)
      .expect(404);
  });
});
