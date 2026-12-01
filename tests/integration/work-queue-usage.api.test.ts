import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalList,
  InvitationCreated,
  MonthlyUsage,
  ProjectSpendTarget,
  Task,
  WorkQueuePage,
} from '@aicos/contracts';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * One work queue across companies and monthly spend by project (ADR-0051). Tasks, companies,
 * projects, memberships and targets go through the public API with real Keycloak tokens; the
 * states only an agent run reaches (in review, failed) and runs with exact cost figures and
 * creation times are arranged directly, since the read models only read those records.
 */
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let globex: string;
let globexProject: string;
let agent: string;
const ids: Record<string, string> = {};
const tasks: Record<string, string> = {};
const ifm = (v: number | string, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const queue = async (who: ApiClient, query = '') =>
  WorkQueuePage.parse(
    (await who.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue${query}`).expect(200))
      .body,
  );
const usage = async (month: string, who = rustAlice) =>
  MonthlyUsage.parse(
    (await who.get(`/v1/tenants/${tenant}/usage?month=${month}`).expect(200)).body,
  );

async function task(title: string, by: ApiClient, project: string, reviewerUserId?: string) {
  return Task.parse(
    (
      await by
        .post(
          `/v1/projects/${project}/tasks`,
          { title, ...(reviewerUserId ? { reviewerUserId } : {}) },
          h,
        )
        .expect(201)
    ).body,
  );
}
/** Moves a task along the states only a run reaches (the database still checks each step). */
async function runTo(taskId: string, ...states: string[]) {
  for (const s of states)
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
}
async function run(
  taskId: string,
  project: string,
  company: string,
  opts: { by: string; at: string; usage: object; state?: string; reason?: string },
) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, created_at, state, failure_reason, ended_at, outcome)
     VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{}','{}',$8,$9,$10,$11,$12,$10,$13) RETURNING id`,
    [
      tenant,
      company,
      project,
      taskId,
      agent,
      `sha256:${'a'.repeat(64)}`,
      `wf-${taskId}-${opts.at}`,
      opts.by,
      JSON.stringify(opts.usage),
      opts.at,
      opts.state ?? 'succeeded',
      opts.reason ?? null,
      opts.state === 'failed' ? 'failed' : 'completed_unverified',
    ],
  );
  return r.rows[0]!.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'queue-tenant');
  bobTenant = await createTenant(bob, 'queue-bob');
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
  p = await seedPortfolio(alice, tenant);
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
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  agent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'dev','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;
  const globexAgent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'dev','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, globex, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;

  // ---- work queue arrangement
  // Dave's work in review with no reviewer named: any reviewer but dave.
  tasks.reviewAny = (await task('Refund API', dave, p.commerceProject)).id;
  await runTo(tasks.reviewAny, 'ready', 'running', 'in_review');
  // Alice's work with dave as the named reviewer: only dave.
  tasks.reviewDave = (await task('Orders schema', alice, p.commerceProject, ids.dave)).id;
  await runTo(tasks.reviewDave, 'ready', 'running', 'in_review');
  // Dave's task whose last run alice started failed: alice decides on a retry.
  tasks.failed = (await task('Nightly export', dave, p.analyticsProject)).id;
  await runTo(tasks.failed, 'ready', 'running', 'failed');
  ids.failedRun = await run(tasks.failed, p.analyticsProject, p.company, {
    by: ids.alice,
    at: '2026-10-20T10:00:00Z',
    usage: { steps: 1, toolCalls: 0, promptTokens: 1, completionTokens: 1, costMicros: 250_000 },
    state: 'failed',
    reason: 'budget exhausted',
  });
  // A task alice blocked herself (through the API).
  const blocked = await task('Vendor contract', alice, p.commerceProject);
  tasks.blocked = blocked.id;
  await alice
    .post(
      `/v1/tasks/${blocked.id}/transitions`,
      { to: 'ready', reason: 'go' },
      ifm(blocked.version),
    )
    .expect(200);
  await alice
    .post(
      `/v1/tasks/${blocked.id}/transitions`,
      { to: 'blocked', reason: 'waiting for legal' },
      ifm(blocked.version + 1),
    )
    .expect(200);
  // Review in the second company.
  tasks.globexReview = (await task('Ledger close', dave, globexProject)).id;
  await runTo(tasks.globexReview, 'ready', 'running', 'in_review');
  // A gated action dave asked for: owners/admins decide (approver role admin).
  ids.gated = (
    await db.su.query<{ id: string }>(
      `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, reason, policy_version, required_approvals, approver_role, expires_at, correlation_id)
       VALUES ($1,$2,'pull_request.merge',$4,'sha256:' || repeat('b', 64),'human',$3,'ship it',0,1,'admin',now() + interval '1 day',gen_random_uuid())
       RETURNING id`,
      [
        tenant,
        globex,
        ids.dave,
        JSON.stringify({
          pullRequestId: '00000000-0000-4000-8000-000000000001',
          repositoryId: '00000000-0000-4000-8000-000000000002',
          owner: 'acme',
          repo: 'ledger',
          number: 7,
          headSha: 'c'.repeat(40),
          baseBranch: 'main',
        }),
      ],
    )
  ).rows[0]!.id;

  // ---- usage arrangement: exact costs and creation times (UTC month boundaries)
  const c = (n: number) => ({
    steps: 1,
    toolCalls: 0,
    promptTokens: 10,
    completionTokens: 5,
    costMicros: n,
  });
  const t = tasks.reviewAny;
  await run(t, p.commerceProject, p.company, {
    by: ids.alice,
    at: '2026-10-01T00:00:00Z',
    usage: c(1_500_000),
  });
  await run(t, p.commerceProject, p.company, {
    by: ids.alice,
    at: '2026-10-15T12:00:00Z',
    usage: c(0),
  });
  await run(t, p.commerceProject, p.company, {
    by: ids.alice,
    at: '2026-10-16T12:00:00Z',
    usage: { steps: 1, toolCalls: 0, promptTokens: 10, completionTokens: 5 },
  });
  await run(t, p.commerceProject, p.company, {
    by: ids.alice,
    at: '2026-10-31T23:59:59.999Z',
    usage: c(700_000),
  });
  await run(t, p.commerceProject, p.company, {
    by: ids.alice,
    at: '2026-11-01T00:00:00Z',
    usage: c(5),
  });
  await run(t, p.commerceProject, p.company, {
    by: ids.alice,
    at: '2026-09-30T23:59:59Z',
    usage: c(9_000_000),
  });
  const gt = tasks.globexReview;
  agent = globexAgent;
  await run(gt, globexProject, globex, { by: ids.alice, at: '2026-10-05T08:00:00Z', usage: c(40) });
});
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('work queue (ADR-0051)', () => {
  it('lists what the owner can act on across companies, once each, with links and names', async () => {
    const q = await queue(alice);
    const got = q.items.map((i) => `${i.kind}:${i.record.id}`).sort();
    expect(got).toEqual(
      [
        `task_review:${tasks.reviewAny}`,
        `task_review:${tasks.globexReview}`,
        `failed_run:${tasks.failed}`,
        `blocked_task:${tasks.blocked}`,
        `approval:${ids.gated}`,
      ].sort(),
    );
    // Not dave's named review, not alice's own work.
    expect(got.some((g) => g.endsWith(tasks.reviewDave!))).toBe(false);
    const by = Object.fromEntries(q.items.map((i) => [i.record.id, i]));
    expect(by[tasks.reviewAny!]).toMatchObject({
      actor: { type: 'role', role: 'member' },
      company: { id: p.company, name: 'Acme' },
      project: { id: p.commerceProject, name: 'Commerce' },
      link: { resource: 'task', id: tasks.reviewAny, tab: null },
      approvalKind: null,
    });
    expect(by[tasks.failed!]).toMatchObject({
      kind: 'failed_run',
      actor: { type: 'you' },
      runId: ids.failedRun,
      waitingSince: '2026-10-20T10:00:00.000Z',
      project: { name: 'Analytics' },
    });
    expect(by[tasks.failed!]!.detail).toContain('budget exhausted');
    expect(by[tasks.blocked!]!.detail).toContain('waiting for legal');
    expect(by[ids.gated!]).toMatchObject({
      kind: 'approval',
      approvalKind: 'gated_action',
      actor: { type: 'role', role: 'admin' },
      company: { id: globex, name: 'Globex' },
      project: null,
      link: { resource: 'approval_request', id: ids.gated, tab: null },
    });
    // Oldest waiting first.
    const since = q.items.map((i) => i.waitingSince);
    expect([...since].sort()).toEqual(since);
    expect(q.nextCursor).toBeNull();
  });

  it('deduplicates a review the approval center also lists', async () => {
    const center = ApprovalList.parse(
      (await alice.get(`/v1/tenants/${tenant}/approvals`).expect(200)).body,
    );
    expect(center.items.some((a) => a.kind === 'task_review' && a.id === tasks.reviewAny)).toBe(
      true,
    );
    const q = await queue(alice);
    expect(q.items.filter((i) => i.record.id === tasks.reviewAny)).toHaveLength(1);
  });

  it('applies each record’s own rule: the named reviewer sees it, the creator never does', async () => {
    const q = await queue(dave);
    // Dave created reviewAny/globexReview/failed; alice blocked her own task; admins decide the
    // gated action dave raised.
    expect(q.items.map((i) => `${i.kind}:${i.record.id}`)).toEqual([
      `task_review:${tasks.reviewDave}`,
    ]);
    expect(q.items[0]!.actor).toEqual({ type: 'you' });
  });

  it('an auditor may read the queue but nothing in it is theirs to act on', async () => {
    expect((await queue(carol)).items).toEqual([]);
  });

  it('filters by company, project and kind', async () => {
    const g = await queue(alice, `?company=${globex}`);
    expect(g.items.map((i) => i.record.id).sort()).toEqual([ids.gated, tasks.globexReview].sort());
    const f = await queue(alice, '?kind=failed_run');
    expect(f.items.map((i) => i.record.id)).toEqual([tasks.failed]);
    const a = await queue(alice, '?kind=approval');
    expect(a.items.map((i) => i.record.id)).toEqual([ids.gated]);
    const pr = await queue(alice, `?project=${p.commerceProject}`);
    expect(pr.items.map((i) => i.record.id).sort()).toEqual(
      [tasks.reviewAny, tasks.blocked].sort(),
    );
    await alice
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/work-queue?kind=everything`)
      .expect(400);
    await alice.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue?owner=me`).expect(400);
  });

  it('pages with a cursor bound to the filters', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: ReturnType<typeof WorkQueuePage.parse> = await queue(
        alice,
        `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      seen.push(...page.items.map((i) => i.record.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(5);
    const first = await queue(alice, '?limit=2');
    const r = await alice
      .at(native.publicUrl)
      .get(
        `/v1/tenants/${tenant}/work-queue?limit=2&kind=approval&cursor=${encodeURIComponent(first.nextCursor!)}`,
      )
      .expect(400);
    expect(r.body.code).toBe('invalid_cursor');
  });

  it('is not disclosed to another tenant or to a suspended member', async () => {
    await bob.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue`).expect(404);
    await api.anon.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue`).expect(401);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, tenant],
    );
    try {
      await dave.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue`).expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, tenant],
      );
    }
  });
});

describe('monthly spend by project (ADR-0051)', () => {
  it('sums recorded cost per project for the UTC calendar month and counts missing costs apart', async () => {
    const u = await usage('2026-10');
    expect({ ...u, generatedAt: null }).toEqual({
      ...(await usage('2026-10', alice)),
      generatedAt: null,
    });
    expect(u).toMatchObject({
      month: '2026-10',
      periodStart: '2026-10-01T00:00:00.000Z',
      periodEnd: '2026-11-01T00:00:00.000Z',
      inProgress: false,
    });
    const by = Object.fromEntries(u.items.map((i) => [i.projectId, i]));
    // 1.5 + 0 (measured) + none + 0.7 (last millisecond of October); not Nov 1 or Sep 30.
    expect(by[p.commerceProject]).toMatchObject({
      companyName: 'Acme',
      projectName: 'Commerce',
      runs: 4,
      costMicros: 2_200_000,
      runsWithoutCost: 1,
      monthlyTargetMicros: null,
      targetVersion: 0,
    });
    expect(by[p.analyticsProject]).toMatchObject({
      runs: 1,
      costMicros: 250_000,
      runsWithoutCost: 0,
    });
    expect(by[globexProject]).toMatchObject({ companyName: 'Globex', runs: 1, costMicros: 40 });
    expect(u.totals).toEqual({
      runs: 6,
      costMicros: 2_450_040,
      runsWithoutCost: 1,
      // No plan drafts in this tenant (ADR-0062): total = execution.
      planningRuns: 0,
      planningCostMicros: 0,
      planningRunsWithoutCost: 0,
      totalCostMicros: 2_450_040,
    });
  });

  it('filters by month', async () => {
    const sep = await usage('2026-09');
    const commerce = sep.items.find((i) => i.projectId === p.commerceProject);
    expect(commerce).toMatchObject({ runs: 1, costMicros: 9_000_000, runsWithoutCost: 0 });
    const nov = await usage('2026-11');
    expect(nov.items.find((i) => i.projectId === p.commerceProject)).toMatchObject({
      runs: 1,
      costMicros: 5,
    });
    // Projects without runs are listed with zeros, so a target can be set before any spend.
    const old = await usage('2020-01');
    expect(old.items.every((i) => i.runs === 0 && i.costMicros === 0)).toBe(true);
    expect(old.items).toHaveLength(3);
    for (const bad of ['2026-13', '2026-1', 'october', '2026-10-01'])
      await rustAlice.get(`/v1/tenants/${tenant}/usage?month=${bad}`).expect(400);
    // The current month is month-to-date.
    const now = MonthlyUsage.parse(
      (await rustAlice.get(`/v1/tenants/${tenant}/usage`).expect(200)).body,
    );
    expect(now.inProgress).toBe(true);
  });

  it('auditors read usage; other tenants and suspended members get 404', async () => {
    await usage('2026-10', carol);
    await bob.get(`/v1/tenants/${tenant}/usage?month=2026-10`).expect(404);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, tenant],
    );
    try {
      await dave.get(`/v1/tenants/${tenant}/usage?month=2026-10`).expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, tenant],
      );
    }
  });

  it('owners and admins set, change and clear a target with If-Match; each change is audited', async () => {
    const path = `/v1/projects/${p.commerceProject}/spend-target`;
    await rustAlice.put(path, { monthlyTargetMicros: 2_000_000 }, h).expect(428);
    const attempts = await Promise.all(
      [alice, rustAlice].map((who) => who.put(path, { monthlyTargetMicros: 2_000_000 }, ifm(0))),
    );
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 412]);
    const created = attempts.find((r) => r.status === 200)!;
    expect(created.headers.etag).toBe('"1"');
    expect(ProjectSpendTarget.parse(created.body)).toMatchObject({
      projectId: p.commerceProject,
      companyId: p.company,
      monthlyTargetMicros: 2_000_000,
      version: 1,
      updatedBy: ids.alice,
    });
    // Stale: "0" after it exists, and an old version later.
    const stale = await alice.put(path, { monthlyTargetMicros: 1 }, ifm(0)).expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    const cleared = await rustAlice.put(path, { monthlyTargetMicros: null }, ifm(1)).expect(200);
    expect(cleared.body).toMatchObject({ monthlyTargetMicros: null, version: 2 });
    await rustAlice.put(path, { monthlyTargetMicros: 3_000_000 }, ifm(1)).expect(412);
    await rustAlice.put(path, { monthlyTargetMicros: 3_000_000 }, ifm(2)).expect(200);
    const u = await usage('2026-10');
    expect(u.items.find((i) => i.projectId === p.commerceProject)).toMatchObject({
      monthlyTargetMicros: 3_000_000,
      targetVersion: 3,
    });
    const audit = await db.su.query<{ m: { from: number; to: number } }>(
      `SELECT event_metadata AS m FROM audit_events WHERE tenant_id = $1 AND action = 'project_spend_target.updated' AND resource_id = $2 ORDER BY created_at`,
      [tenant, p.commerceProject],
    );
    expect(audit.rows.map((r) => [r.m.from, r.m.to])).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
    ]);
  });

  it('validates the body strictly', async () => {
    const path = `/v1/projects/${p.analyticsProject}/spend-target`;
    for (const body of [
      { monthlyTargetMicros: -1 },
      { monthlyTargetMicros: 1.5 },
      { monthlyTargetMicros: -1.5 },
      { monthlyTargetMicros: 2 ** 53 },
      { monthlyTargetMicros: '100' },
      { monthlyTargetMicros: 1, note: 'x' },
      {},
    ]) {
      const [a, b] = await Promise.all(
        [alice, rustAlice].map((who) => who.put(path, body, ifm(0)).expect(400)),
      );
      expect(b.body.errors).toBeDefined();
      expect(b.body.errors).toEqual(a.body.errors);
    }
  });

  it('members and auditors cannot set targets (403); other tenants get 404', async () => {
    const path = `/v1/projects/${p.analyticsProject}/spend-target`;
    await dave.put(path, { monthlyTargetMicros: 1 }, ifm(0)).expect(403);
    await carol.put(path, { monthlyTargetMicros: 1 }, ifm(0)).expect(403);
    await bob.put(path, { monthlyTargetMicros: 1 }, ifm(0)).expect(404);
    // Bob in his own tenant cannot reach alice's project either.
    await bob
      .put(path, { monthlyTargetMicros: 1 }, { 'X-Tenant-Id': bobTenant, 'If-Match': '"0"' })
      .expect(404);
    await alice
      .put(
        `/v1/projects/00000000-0000-4000-8000-000000000000/spend-target`,
        { monthlyTargetMicros: 1 },
        ifm(0),
      )
      .expect(404);
    const none = await db.su.query(`SELECT 1 FROM project_spend_targets WHERE project_id = $1`, [
      p.analyticsProject,
    ]);
    expect(none.rowCount).toBe(0);
  });
});
