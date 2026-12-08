import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, InvitationCreated, Objective, Project, Task, TeamBoard } from '@aicos/contracts';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { appliedPlan } from '../support/team-board.js';

/**
 * Cowork 16 security negatives: the objective Team board is read only by active members of the
 * owning tenant, resolves a plan only through its own objective, discloses nothing of another
 * plan's records, and changes none of the existing direct-URL protections: an auditor cannot
 * act, an implementer cannot review its own run and only an authorized person accepts work.
 * Real Keycloak tokens and real RLS; runs are queued on a task queue nobody polls.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
let mine: { draftId: string; tasks: Record<string, string> };
let unrelated: { draftId: string; tasks: Record<string, string> };
const sha = (c: string) => c.repeat(40);
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query(text, values)).rows as T[];
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const url = (objective: string, draftId?: string) =>
  `/v1/objectives/${objective}/team-board${draftId ? `?draftId=${draftId}` : ''}`;
const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    tenant,
    state,
  ]);
const version = async (id: string) =>
  Task.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body.task).version;

async function objectiveFor(project: string, title: string) {
  const id = Objective.parse(
    (await alice.post(`/v1/companies/${p.company}/objectives`, { title }, h).expect(201)).body,
  ).id;
  const pr = Project.parse((await alice.get(`/v1/projects/${project}`, h).expect(200)).body);
  await alice.patch(`/v1/projects/${project}`, { objectiveId: id }, ifm(pr.version)).expect(200);
  return id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `team-board-sec-idle-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'team-board-sec');
  h = { 'X-Tenant-Id': tenant };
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
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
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
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  for (const slug of ['ada', 'rex'])
    ids[slug] = (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Engineer',
            instructions: 'Do the task.',
            allowedTools: ['task_details'],
            modelRoutes: ['test:scripted'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/shop' },
        h,
      )
      .expect(201)
  ).body.id as string;
  ids.objective = await objectiveFor(p.commerceProject, 'Grow exports');
  ids.otherObjective = await objectiveFor(p.analyticsProject, 'Measure churn');
  const base = { tenant, company: p.company, planner: ids.ada, by: ids.alice };
  mine = await appliedPlan(db, alice, h, {
    ...base,
    objective: ids.objective,
    project: p.commerceProject,
    tasks: [
      { key: 'build', title: 'Build the export' },
      { key: 'ship', title: 'Ship it', dependsOn: ['build'] },
    ],
  });
  // An unrelated applied plan in the same tenant, with its own run, approval and evidence.
  unrelated = await appliedPlan(db, alice, h, {
    ...base,
    objective: ids.otherObjective,
    project: p.analyticsProject,
    tasks: [{ key: 'churn', title: 'Model churn' }],
  });
  const churn = unrelated.tasks.churn!;
  await alice
    .post(
      `/v1/tasks/${churn}/transitions`,
      { to: 'ready', reason: 'go' },
      ifm(await version(churn)),
    )
    .expect(200);
  ids.unrelatedRun = AgentRun.parse(
    (
      await alice
        .post(
          `/v1/tasks/${churn}/runs`,
          { agentId: ids.ada },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  ).id;
  await q(
    `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, run_id, reason, policy_version, required_approvals, approver_role, expires_at)
     VALUES ($1,$2,'pull_request.merge','{"pr":1}','sha256:' || repeat('9', 64),'agent',$3,$4,'merge',0,1,'admin',now() + interval '1 hour')`,
    [tenant, p.company, ids.ada, ids.unrelatedRun],
  );
  await q(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, verifier_id)
     VALUES ($1,$2,'task',$3,'ci_check','github',$4)`,
    [tenant, p.company, churn, ids.alice],
  );
  // The "build" task of my plan: implemented by ada, finished with a pull request, in review.
  const build = mine.tasks.build!;
  await alice
    .patch(`/v1/tasks/${build}`, { repositoryId: ids.repo }, ifm(await version(build)))
    .expect(200);
  await alice
    .post(
      `/v1/tasks/${build}/transitions`,
      { to: 'ready', reason: 'go' },
      ifm(await version(build)),
    )
    .expect(200);
  ids.run = AgentRun.parse(
    (
      await alice
        .post(
          `/v1/tasks/${build}/runs`,
          { agentId: ids.ada },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  ).id;
  await q(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
    [ids.run],
  );
  await q(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [build]);
  await q(
    `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
     VALUES ($1,$2,$3,$4,$5,3,'https://github.com/acme/shop/pull/3','work',$6,'main',$7,'open',now())`,
    [tenant, p.company, ids.repo, build, ids.run, sha('1'), sha('0')],
  );
  ids.bobTenant = await createTenant(bob, 'team-board-sec-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = (
    await bob
      .post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'other-co', name: 'O' })
      .expect(201)
  ).body.id as string;
  ids.bobObjective = Objective.parse(
    (await bob.post(`/v1/companies/${ids.bobCompany}/objectives`, { title: 'Bob' }, bh).expect(201))
      .body,
  ).id;
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('cowork team board isolation', () => {
  it('is not disclosed to an anonymous caller or another tenant', async () => {
    await api.anon.get(url(ids.objective), h).expect(401);
    await bob.get(url(ids.objective), bh).expect(404);
    await bob.get(url(ids.objective), h).expect(404);
    await bob.get(url(ids.objective, mine.draftId), bh).expect(404);
    await alice.get(url(ids.bobObjective), h).expect(404);
    await alice.get(url(randomUUID()), h).expect(404);
  });

  it('resolves a plan only through its own objective', async () => {
    // An unrelated applied draft of the same tenant, a random id and a draft not yet applied.
    await alice.get(url(ids.objective, unrelated.draftId), h).expect(404);
    await alice.get(url(ids.objective, randomUUID()), h).expect(404);
    const [pending] = await q<{ id: string }>(
      `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, status, planning_run_id, dispatch_deadline,
         created_by, updated_by)
       VALUES ($1,$2,$3,1,'Grow exports','',$4,'Commerce',$5,1,'Pia','Plan.',ARRAY['test:scripted'],
         '{"maxTotalTokens":1000,"maxCostMicros":1000,"maxDurationSeconds":60}','generating',
         gen_random_uuid(), now() + interval '1 hour', $6, $6) RETURNING id`,
      [tenant, p.company, ids.objective, p.commerceProject, ids.ada, ids.alice],
    );
    await alice.get(url(ids.objective, pending!.id), h).expect(404);
    // Malformed or unknown parameters are refused, not ignored.
    expect((await alice.get(url(ids.objective, 'nope'), h).expect(400)).body.code).toBeTruthy();
    await alice
      .get(`/v1/objectives/${ids.objective}/team-board?draft=${mine.draftId}`, h)
      .expect(400);
  });

  it('discloses no other plan’s tasks, approvals, evidence or counts', async () => {
    const b = TeamBoard.parse((await alice.get(url(ids.objective), h).expect(200)).body);
    expect(b.plan!.draftId).toBe(mine.draftId);
    expect(b.plans.map((x) => x.draftId)).toEqual([mine.draftId]);
    expect(b.tasks.map((t) => t.taskId).sort()).toEqual(Object.values(mine.tasks).sort());
    const text = JSON.stringify(b);
    for (const hidden of [unrelated.draftId, unrelated.tasks.churn!, ids.unrelatedRun])
      expect(text).not.toContain(hidden);
    for (const t of b.tasks) {
      expect(t.approvals).toEqual([]);
      expect(t.evidence).toEqual([]);
    }
  });

  it('denies a suspended member, including the detail records the board links to', async () => {
    const b = TeamBoard.parse((await dave.get(url(ids.objective), h).expect(200)).body);
    expect(b.viewer).toEqual({ canStart: true, canReview: true });
    await suspend(ids.dave, 'suspended');
    try {
      await dave.get(url(ids.objective), h).expect(404);
      await dave.get(`/v1/tasks/${mine.tasks.build}`, h).expect(404);
      await dave.get(`/v1/agent-runs/${ids.run}/reviews`, h).expect(404);
      await dave.get(`/v1/plan-drafts/${mine.draftId}/launch`, h).expect(404);
    } finally {
      await suspend(ids.dave, 'active');
    }
    await dave.get(url(ids.objective), h).expect(200);
  });

  it('lets an auditor read but not launch, review, transition or accept by direct URL', async () => {
    const b = TeamBoard.parse((await carol.get(url(ids.objective), h).expect(200)).body);
    expect(b.viewer).toEqual({ canStart: false, canReview: false });
    const ship = mine.tasks.ship!;
    await carol
      .post(
        `/v1/plan-drafts/${mine.draftId}/launch`,
        { items: [{ taskId: ship, agentId: ids.ada, expectedVersion: await version(ship) }] },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(403);
    await carol
      .post(
        `/v1/agent-runs/${ids.run}/reviews`,
        { agentId: ids.rex },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(403);
    const build = mine.tasks.build!;
    await carol
      .post(
        `/v1/tasks/${build}/transitions`,
        { to: 'accepted', reason: 'looks fine' },
        ifm(await version(build)),
      )
      .expect(403);
    const after = TeamBoard.parse((await alice.get(url(ids.objective), h).expect(200)).body);
    const row = after.tasks.find((t) => t.taskId === build)!;
    expect(row).toMatchObject({ state: 'in_review', acceptance: null, reviews: [] });
    expect(after.tasks.find((t) => t.taskId === ship)!.launch).toBeNull();
  });

  it('keeps review independent: the implementer cannot review its own run', async () => {
    const r = await alice
      .post(
        `/v1/agent-runs/${ids.run}/reviews`,
        { agentId: ids.ada },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(409);
    expect(r.body.code).toBe('reviewer_not_independent');
    const b = TeamBoard.parse((await alice.get(url(ids.objective), h).expect(200)).body);
    const build = b.tasks.find((t) => t.taskId === mine.tasks.build)!;
    expect(build.reviews).toEqual([]);
    expect(build.stage).toBe('completed_unverified');
  });

  it('a stale acceptance by direct URL is refused and claims nothing', async () => {
    const build = mine.tasks.build!;
    const stale = (await version(build)) - 1;
    await dave
      .post(`/v1/tasks/${build}/transitions`, { to: 'accepted', reason: 'stale' }, ifm(stale))
      .expect(412);
    const b = TeamBoard.parse((await alice.get(url(ids.objective), h).expect(200)).body);
    const row = b.tasks.find((t) => t.taskId === build)!;
    expect(row.acceptance).toBeNull();
    expect(row.stage).not.toBe('accepted');
    // The dependent stays waiting: a partial or refused action never promotes work.
    expect(b.tasks.find((t) => t.taskId === mine.tasks.ship)!.readiness.status).toBe('waiting');
  });
});
