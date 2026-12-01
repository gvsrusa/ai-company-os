import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  PlanDraftPreview,
  PlanReview,
  Project,
  Requirement,
  RequirementSupersedeResult,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0148: (1) a read-only verdict on whether the selected planner can draft a plan for the
 * selected project, enforced again on create and on "Generate again" under row locks; (2) a ready
 * plan kept, with its human edits, when its objective changes, through an explicit confirmation
 * bound to the draft version and both objective versions; (3) a "What needs review?" note carried
 * on the immutable handoff row. Real Keycloak users, PostgreSQL with RLS, Temporal and the
 * planning worker (scripted model).
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner = '';
const ids: Record<string, string> = {};

const SCRIPTED = 'test:scripted';
const VAULTED = 'openai-compatible:vaulted:m';
const ENVKEY = 'openai-compatible:envkey:m';
const V_OLD = 'aicos-private-worker/0.5.0';
const PLAN = (req?: string) =>
  JSON.stringify({
    tasks: [
      { key: 'schema', title: 'Design the order schema', ...(req ? { requirements: [req] } : {}) },
      { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
      { key: 'docs', title: 'Document the API', dependsOn: ['api'] },
    ],
  });
let answer = PLAN();
const model = new ScriptedModel(() => ({
  content: answer,
  promptTokens: 40,
  completionTokens: 60,
}));
const taskQueue = `test-plan-scope-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const getDraft = async (id: string, c: ApiClient = alice) =>
  PlanDraft.parse((await c.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
const getObjective = async (id = objective.id) =>
  Objective.parse((await alice.get(`/v1/objectives/${id}`, h).expect(200)).body.objective);
const preview = (projectId: string, agentId: string, c: ApiClient = alice, o = objective.id) =>
  c
    .at(native.publicUrl)
    .get(`/v1/objectives/${o}/plan-draft-preview?projectId=${projectId}&agentId=${agentId}`, h);
const draftReq = (agentId: string, projectId = p.commerceProject, o = objective.id, extra = {}) =>
  alice
    .at(native.publicUrl)
    .post(
      `/v1/objectives/${o}/plan-drafts`,
      { projectId, agentId, ...extra },
      { ...h, 'Idempotency-Key': randomUUID() },
    );
/** Everything a create or retry could have started: drafts, hand-offs, holds and pool jobs. */
const planningWork = async () =>
  (
    await db.su.query<{ d: number; x: number; s: number; j: number }>(
      `SELECT (SELECT count(*) FROM plan_drafts)::int AS d,
              (SELECT count(*) FROM plan_dispatches)::int AS x,
              (SELECT count(*) FROM model_spend_reservations)::int AS s,
              (SELECT count(*) FROM pool_jobs)::int AS j`,
    )
  ).rows[0]!;
const proposedTasks = async (draftId: string) =>
  (
    await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM tasks WHERE source = 'plan_draft' AND source_ref = $1`,
      [draftId],
    )
  ).rows[0]!.n;
async function until(what: string, check: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
/** Drafts a plan with the scripted planner and waits for it to settle. */
async function settledDraft(extra: Record<string, unknown> = {}, o = objective.id) {
  const r = await draftReq(planner, p.commerceProject, o, extra).expect(201);
  const id = PlanDraft.parse(r.body).id;
  await until(`plan ${id}`, async () => {
    const s = (
      await db.su.query<{ status: string }>(`SELECT status FROM plan_drafts WHERE id = $1`, [id])
    ).rows[0]?.status;
    return s === 'ready' || s === 'failed';
  });
  return getDraft(id);
}
async function patchObjective(id: string, body: Record<string, unknown>) {
  const o = await getObjective(id);
  return Objective.parse(
    (await alice.patch(`/v1/objectives/${id}`, body, ifm(o.version)).expect(200)).body,
  );
}
async function patchProject(id: string, body: Record<string, unknown>) {
  const cur = Project.parse((await alice.get(`/v1/projects/${id}`, h).expect(200)).body);
  return Project.parse(
    (await alice.patch(`/v1/projects/${id}`, body, ifm(cur.version)).expect(200)).body,
  );
}
async function agent(slug: string, routes: string[], workerPoolId: string | null = null) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Planner',
          instructions: 'Plan carefully.',
          allowedTools: ['task_details'],
          modelRoutes: routes,
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
const heartbeat = (token: string, version = PRIVATE_WORKER_VERSION) =>
  api.anon
    .post('/v1/worker-pools/heartbeat', { version })
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
async function pool(name: string) {
  return WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
}
const confirm = (c: ApiClient, id: string, version: number, from: number, to: number) =>
  c
    .at(native.publicUrl)
    .post(
      `/v1/plan-drafts/${id}/objective-confirmations`,
      { fromObjectiveVersion: from, toObjectiveVersion: to },
      ifm(version),
    );
const confirmations = async (draftId: string) =>
  (
    await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM plan_draft_objective_confirmations WHERE draft_id = $1`,
      [draftId],
    )
  ).rows[0]!.n;
const handOff = (
  c: ApiClient,
  id: string,
  v: number,
  assigneeId: string,
  rev: number,
  note?: string,
) =>
  c.post(
    `/v1/plan-drafts/${id}/review-handoffs`,
    { assigneeId, expectedRevision: rev, ...(note === undefined ? {} : { note }) },
    ifm(v),
  );

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, (route) => {
    if (route !== SCRIPTED) throw new Error(`no model for ${route}`);
    return model;
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-scope-tenant');
  bobTenant = await createTenant(bob, 'plan-scope-other');
  h = { 'X-Tenant-Id': tenant };
  for (const [c, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await c.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [n, c] of [
    ['alice', alice],
    ['dave', dave],
  ] as const)
    ids[n] = (await c.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant, 'beta');
  // Endpoints the pool planners name: one with a secret-store credential the pool never gets,
  // one with an env: credential only the pool host resolves.
  for (const [alias, ref] of [
    ['vaulted', 'vault:PLANNER_KEY'],
    ['envkey', 'env:POOL_MODEL_KEY'],
  ] as const)
    await db.su.query(
      `INSERT INTO model_endpoints (tenant_id, company_id, alias, base_url, credential_ref,
         price_per_1k_prompt_micros, price_per_1k_completion_micros, created_by)
       VALUES ($1, $2, $3, 'http://127.0.0.1:9/v1', $4, 0, 0, $5)`,
      [tenant, p.company, alias, ref, ids.alice],
    );
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [SCRIPTED, VAULTED, ENVKEY],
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
  planner = await agent('planner', [SCRIPTED]);
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order history' }, h)
        .expect(201)
    ).body,
  );
  await patchProject(p.commerceProject, { objectiveId: objective.id });
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('whether the selected planner can run (ADR-0148)', () => {
  it('previews a compatible planner without creating anything, then creates one draft', async () => {
    const before = await planningWork();
    await compareApiRead(
      alice.at(native.publicUrl),
      alice,
      `/v1/objectives/${objective.id}/plan-draft-preview?projectId=${p.commerceProject}&agentId=${planner}`,
      h,
    );
    const r = PlanDraftPreview.parse((await preview(p.commerceProject, planner).expect(200)).body);
    expect(r).toMatchObject({
      objectiveId: objective.id,
      projectId: p.commerceProject,
      agentId: planner,
      execution: 'platform',
      workerPool: null,
      eligible: true,
      blocking: null,
      routes: [{ route: SCRIPTED, state: 'usable', note: null }],
    });
    expect(await planningWork()).toEqual(before);
    const d = await settledDraft();
    expect(d.status).toBe('ready');
    const after = await planningWork();
    expect(after.d).toBe(before.d + 1);
    expect(after.x).toBe(before.x + 1);
    ids.first = d.id;
  });

  it('an outdated pool: the verdict names the release; the create is refused with nothing started', async () => {
    const old = await pool('Old pool');
    const oldPlanner = await agent('old-planner', [SCRIPTED], old.id);
    await heartbeat(old.token!, V_OLD);
    const before = await planningWork();
    const v = PlanDraftPreview.parse(
      (await preview(p.commerceProject, oldPlanner).expect(200)).body,
    );
    expect(v.eligible).toBe(false);
    expect(v.execution).toBe('pool');
    expect(v.workerPool).toEqual({ id: old.id, name: 'Old pool' });
    expect(v.blocking?.code).toBe('pool_worker_outdated');
    expect(v.blocking?.message).toMatch(/aicos-private-worker\/0\.6\.0 or later/);
    expect(v.blocking?.remedy).toMatch(/Upgrade a worker of the pool/);
    const c = await draftReq(oldPlanner).expect(409);
    expect(c.body.code).toBe('pool_worker_outdated');
    expect(await planningWork()).toEqual(before);
  });

  it('a route the execution policy does not allow is refused alike', async () => {
    const odd = await agent('odd-planner', ['test:other']);
    const before = await planningWork();
    const v = PlanDraftPreview.parse((await preview(p.commerceProject, odd).expect(200)).body);
    expect(v).toMatchObject({ eligible: false, routes: [] });
    expect(v.blocking?.code).toBe('conflict');
    expect(v.blocking?.message).toMatch(/not allowed by the company execution policy/);
    expect(v.blocking?.remedy).toMatch(/execution policy/);
    expect((await draftReq(odd).expect(409)).body.detail).toMatch(/not allowed by the company/);
    expect(await planningWork()).toEqual(before);
  });

  it('a private route with a platform-only credential: refused before any hold or job', async () => {
    const pl = await pool('Planning pool');
    await heartbeat(pl.token!);
    const vaulted = await agent('vaulted-planner', [VAULTED], pl.id);
    const before = await planningWork();
    const v = PlanDraftPreview.parse((await preview(p.commerceProject, vaulted).expect(200)).body);
    expect(v.eligible).toBe(false);
    expect(v.routes).toEqual([
      { route: VAULTED, state: 'skipped', note: expect.stringMatching(/vault:PLANNER_KEY/) },
    ]);
    expect(v.blocking).toMatchObject({ code: 'plan_route_unavailable' });
    expect(v.blocking?.remedy).toMatch(/env: credential/);
    const c = await draftReq(vaulted).expect(409);
    expect(c.body.code).toBe('plan_route_unavailable');
    expect(await planningWork()).toEqual(before);
    // An env: credential is reported as what the platform cannot verify, never as verified.
    const envPlanner = await agent('env-planner', [VAULTED, ENVKEY], pl.id);
    const e = PlanDraftPreview.parse(
      (await preview(p.commerceProject, envPlanner).expect(200)).body,
    );
    expect(e.eligible).toBe(true);
    expect(e.routes.map((r) => r.state)).toEqual(['skipped', 'usable']);
    expect(e.routes[1]!.note).toMatch(/must set POOL_MODEL_KEY; the platform cannot see whether/);
    expect(await planningWork()).toEqual(before);
  });

  it('a green preview raced by project archival: the create waits, then refuses', async () => {
    expect(
      PlanDraftPreview.parse((await preview(p.commerceProject, planner).expect(200)).body).eligible,
    ).toBe(true);
    const before = await planningWork();
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE projects SET status = 'archived' WHERE id = $1`, [p.commerceProject]);
      const pending = draftReq(planner).then((r) => r);
      await new Promise((res) => setTimeout(res, 500));
      const locked = await db.su.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(locked.rows[0]!.n).toBeGreaterThan(0);
      await c.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('plan_scope_unavailable');
      expect(r.body.detail).toMatch(/is archived/);
    } finally {
      await c.end();
    }
    expect(await planningWork()).toEqual(before);
    const v = PlanDraftPreview.parse((await preview(p.commerceProject, planner).expect(200)).body);
    expect(v.blocking?.code).toBe('plan_scope_unavailable');
    expect(v.blocking?.remedy).toMatch(/Restore the project/);
    // Generate again goes through the same checks: a failed draft is not regenerated here.
    await patchProject(p.commerceProject, { status: 'active' });
    answer = 'not a plan';
    const failed = await settledDraft();
    answer = PLAN();
    expect(failed.status).toBe('failed');
    await patchProject(p.commerceProject, { status: 'archived' });
    const mid = await planningWork();
    const retry = await alice
      .at(native.publicUrl)
      .post(
        `/v1/plan-drafts/${failed.id}/retry`,
        {},
        { ...ifm(failed.version), 'Idempotency-Key': randomUUID() },
      )
      .expect(409);
    expect(retry.body.code).toBe('plan_scope_unavailable');
    expect(await planningWork()).toEqual(mid);
    await patchProject(p.commerceProject, { status: 'active' });
  });

  it('a foreign, unlinked or unknown project is the same 404; a closed objective is refused', async () => {
    const before = await planningWork();
    for (const project of [p.analyticsProject, bp.commerceProject, randomUUID()]) {
      const v = await preview(project, planner).expect(404);
      const c = await draftReq(planner, project).expect(404);
      expect(c.body.detail).toBe(v.body.detail);
    }
    // Another tenant, a wrong role.
    await bob
      .at(native.publicUrl)
      .get(
        `/v1/objectives/${objective.id}/plan-draft-preview?projectId=${p.commerceProject}&agentId=${planner}`,
        { 'X-Tenant-Id': bobTenant },
      )
      .expect(404);
    await preview(p.commerceProject, planner, carol).expect(403);
    await alice
      .at(native.publicUrl)
      .get(`/v1/objectives/${objective.id}/plan-draft-preview?projectId=${p.commerceProject}`, h)
      .expect(400);
    // An achieved objective, called directly.
    const done = Objective.parse(
      (await alice.post(`/v1/companies/${p.company}/objectives`, { title: 'Done' }, h).expect(201))
        .body,
    );
    await patchProject(p.analyticsProject, { objectiveId: done.id });
    await patchObjective(done.id, { status: 'active' });
    await patchObjective(done.id, { status: 'achieved' });
    const v = PlanDraftPreview.parse(
      (await preview(p.analyticsProject, planner, alice, done.id).expect(200)).body,
    );
    expect(v.blocking?.code).toBe('plan_scope_unavailable');
    const c = await draftReq(planner, p.analyticsProject, done.id).expect(409);
    expect(c.body.code).toBe('plan_scope_unavailable');
    expect(c.body.detail).toMatch(/objective is achieved/);
    expect(await planningWork()).toEqual(before);
  });
});

describe('a reviewed plan kept when its objective changes (ADR-0148)', () => {
  it('edits, an objective change, a confirmation, and one apply of the preserved selection', async () => {
    const d0 = await settledDraft();
    const planned = (await getObjective()).title;
    // Human edits: a description, a left-out task and a rearranged dependency.
    const edited = PlanDraft.parse(
      (
        await alice
          .at(native.publicUrl)
          .patch(
            `/v1/plan-drafts/${d0.id}`,
            {
              tasks: [
                { key: 'api', description: 'Edited by Alice: cursor pagination.' },
                { key: 'docs', selected: false, dependsOn: ['schema'] },
              ],
            },
            ifm(d0.version),
          )
          .expect(200)
      ).body,
    );
    const o2 = await patchObjective(objective.id, { title: 'Ship order history with export' });
    // Apply is refused, naming the review, and creates nothing.
    const a = await alice
      .at(native.publicUrl)
      .post(`/v1/plan-drafts/${d0.id}/apply`, {}, ifm(edited.version))
      .expect(409);
    expect(a.body.code).toBe('plan_objective_changed');
    expect(a.body.detail).toMatch(/objective changed/);
    expect(a.body.detail).toMatch(/Review the objective changes/);
    expect(await proposedTasks(d0.id)).toBe(0);
    const seen = await getDraft(d0.id);
    expect(seen.servesObjectiveVersion).toBe(d0.objectiveVersion);
    expect(seen.plannedObjective.title).toBe(planned);

    // The objective changes again while the founder compares: refused, nothing recorded.
    const o3 = await patchObjective(objective.id, { description: 'Include CSV export.' });
    const again = await confirm(alice, d0.id, seen.version, d0.objectiveVersion, o2.version).expect(
      412,
    );
    expect(again.body.detail).toMatch(/changed again/);
    // The plan is edited from another tab: the confirmation of the old version is refused.
    const tab = PlanDraft.parse(
      (
        await dave
          .at(native.publicUrl)
          .patch(
            `/v1/plan-drafts/${d0.id}`,
            { tasks: [{ key: 'schema', title: 'Design the order tables' }] },
            ifm(seen.version),
          )
          .expect(200)
      ).body,
    );
    await confirm(alice, d0.id, seen.version, d0.objectiveVersion, o3.version).expect(412);
    // Wrong role, another tenant, an unknown field, a backwards range.
    await confirm(carol, d0.id, tab.version, d0.objectiveVersion, o3.version).expect(403);
    await bob
      .post(
        `/v1/plan-drafts/${d0.id}/objective-confirmations`,
        { fromObjectiveVersion: d0.objectiveVersion, toObjectiveVersion: o3.version },
        { 'X-Tenant-Id': bobTenant, 'If-Match': `"${tab.version}"` },
      )
      .expect(404);
    await alice
      .post(
        `/v1/plan-drafts/${d0.id}/objective-confirmations`,
        { fromObjectiveVersion: 1, toObjectiveVersion: o3.version, applied: true },
        ifm(tab.version),
      )
      .expect(400);
    await confirm(alice, d0.id, tab.version, o3.version, 1).expect(400);
    expect(await confirmations(d0.id)).toBe(0);

    const calls = model.calls;
    const ok = PlanDraft.parse(
      (await confirm(dave, d0.id, tab.version, d0.objectiveVersion, o3.version).expect(200)).body,
    );
    expect(ok.version).toBe(tab.version + 1);
    expect(ok.servesObjectiveVersion).toBe(o3.version);
    expect(ok.objectiveConfirmations).toEqual([
      {
        id: expect.any(String),
        draftVersion: tab.version,
        fromObjectiveVersion: d0.objectiveVersion,
        toObjectiveVersion: o3.version,
        objectiveTitle: 'Ship order history with export',
        objectiveDescription: 'Include CSV export.',
        confirmedBy: ids.dave,
        confirmedAt: expect.any(String),
      },
    ]);
    // The human edits are kept; what the planner saw is untouched; nothing was created or called.
    expect(ok.tasks.map((t) => [t.key, t.title, t.selected, t.dependsOn])).toEqual([
      ['schema', 'Design the order tables', true, []],
      ['api', 'Build the orders API', true, ['schema']],
      ['docs', 'Document the API', false, ['schema']],
    ]);
    expect(ok.tasks[1]!.description).toBe('Edited by Alice: cursor pagination.');
    expect(ok.plannedObjective).toEqual({ title: planned, description: '' });
    expect(ok.objectiveVersion).toBe(d0.objectiveVersion);
    expect(
      (
        await db.su.query(
          `SELECT objective_title, objective_version FROM plan_drafts WHERE id = $1`,
          [d0.id],
        )
      ).rows[0],
    ).toEqual({ objective_title: planned, objective_version: d0.objectiveVersion });
    expect(await proposedTasks(d0.id)).toBe(0);
    expect(model.calls).toBe(calls);
    // Confirming the same change again is refused (it already serves it).
    await confirm(alice, d0.id, ok.version, d0.objectiveVersion, o3.version).expect(412);
    // The record is immutable.
    await expect(
      db.su.query(
        `UPDATE plan_draft_objective_confirmations SET to_objective_version = 99 WHERE draft_id = $1`,
        [d0.id],
      ),
    ).rejects.toThrow();

    // Apply creates the preserved selection exactly once.
    const applied = PlanDraft.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(`/v1/plan-drafts/${d0.id}/apply`, {}, ifm(ok.version))
          .expect(200)
      ).body,
    );
    expect(applied.status).toBe('applied');
    expect(await proposedTasks(d0.id)).toBe(2);
    const titles = await db.su.query<{ title: string; description: string }>(
      `SELECT title, description FROM tasks WHERE source_ref = $1 ORDER BY title`,
      [d0.id],
    );
    expect(titles.rows).toEqual([
      { title: 'Build the orders API', description: 'Edited by Alice: cursor pagination.' },
      { title: 'Design the order tables', description: '' },
    ]);
    await alice
      .at(native.publicUrl)
      .post(`/v1/plan-drafts/${d0.id}/apply`, {}, ifm(ok.version))
      .expect(200);
    expect(await proposedTasks(d0.id)).toBe(2);
  });

  it('a mapped requirement superseded after the confirmation: apply refuses, nothing created', async () => {
    const r = Requirement.parse(
      (
        await alice
          .post(`/v1/projects/${p.commerceProject}/requirements`, { statement: 'List orders.' }, h)
          .expect(201)
      ).body,
    );
    const agreed = Requirement.parse(
      (
        await alice
          .patch(`/v1/requirements/${r.id}`, { status: 'agreed' }, ifm(r.version))
          .expect(200)
      ).body,
    );
    answer = PLAN(agreed.key);
    const d = await settledDraft({ requirementIds: [agreed.id] });
    answer = PLAN();
    expect(d.status).toBe('ready');
    const o = await patchObjective(objective.id, { description: 'Include CSV and PDF export.' });
    const ok = PlanDraft.parse(
      (await confirm(alice, d.id, d.version, d.servesObjectiveVersion, o.version).expect(200)).body,
    );
    const cur = Requirement.parse(
      (await alice.get(`/v1/requirements/${agreed.id}/trace`, h).expect(200)).body.requirement,
    );
    RequirementSupersedeResult.parse(
      (
        await alice
          .post(
            `/v1/requirements/${agreed.id}/supersede`,
            { kind: 'replace', reason: 'Scope changed', statement: 'List orders with cursors.' },
            ifm(cur.version),
          )
          .expect(200)
      ).body,
    );
    const a = await alice
      .at(native.publicUrl)
      .post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(ok.version))
      .expect(409);
    expect(a.body.code).toBe('plan_requirement_unavailable');
    expect(await proposedTasks(d.id)).toBe(0);
  });

  it('an unlinked project or a closed objective: neither confirmation nor apply creates anything', async () => {
    const d = await settledDraft();
    const o = await patchObjective(objective.id, { title: 'Ship order history, take two' });
    await patchProject(p.commerceProject, { objectiveId: null });
    const u = await confirm(alice, d.id, d.version, d.servesObjectiveVersion, o.version).expect(
      409,
    );
    expect(u.body.code).toBe('plan_scope_unavailable');
    expect(await confirmations(d.id)).toBe(0);
    await patchProject(p.commerceProject, { objectiveId: objective.id });
    // Confirmed, then the project is unlinked before apply.
    const ok = PlanDraft.parse(
      (await confirm(alice, d.id, d.version, d.servesObjectiveVersion, o.version).expect(200)).body,
    );
    await patchProject(p.commerceProject, { objectiveId: null });
    expect(
      (
        await alice
          .at(native.publicUrl)
          .post(`/v1/plan-drafts/${d.id}/apply`, {}, ifm(ok.version))
          .expect(409)
      ).body.detail,
    ).toMatch(/no longer linked/);
    expect(await proposedTasks(d.id)).toBe(0);
    await patchProject(p.commerceProject, { objectiveId: objective.id });

    // Another plan; the objective changes, then is closed.
    const d2 = await settledDraft();
    const o2 = await patchObjective(objective.id, { title: 'Ship order history, final' });
    await patchObjective(objective.id, { status: 'active' });
    const closed = await patchObjective(objective.id, { status: 'achieved' });
    const c = await confirm(
      alice,
      d2.id,
      d2.version,
      d2.servesObjectiveVersion,
      closed.version,
    ).expect(409);
    expect(c.body.code).toBe('plan_scope_unavailable');
    await confirm(alice, d2.id, d2.version, d2.servesObjectiveVersion, o2.version).expect(412);
    expect(await confirmations(d2.id)).toBe(0);
    expect(
      (
        await alice
          .at(native.publicUrl)
          .post(`/v1/plan-drafts/${d2.id}/apply`, {}, ifm(d2.version))
          .expect(409)
      ).body.code,
    ).toBe('plan_objective_changed');
    expect(await proposedTasks(d2.id)).toBe(0);
    ids.closedDraft = d2.id;
  });
});

describe('a handoff carries the reviewer’s question (ADR-0148)', () => {
  let draftId = '';
  let other: ReturnType<typeof Objective.parse>;
  beforeAll(async () => {
    other = Objective.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship refunds' }, h)
          .expect(201)
      ).body,
    );
    await patchProject(p.commerceProject, { objectiveId: other.id });
    draftId = (await settledDraft({}, other.id)).id;
  });

  it('Alice to Dave and back with different notes: both attributed, the current one shown', async () => {
    const d = await getDraft(draftId);
    const older = await alice.get(`/v1/plan-drafts/${draftId}/review`, h).expect(200);
    expect(PlanReview.parse(older.body).assignment).toBeNull();
    const note1 = 'Does <b>api</b> really depend on schema?\nCheck criterion 2.';
    const r1 = PlanReview.parse(
      (await handOff(alice, draftId, d.version, ids.dave!, 0, note1).expect(200)).body,
    );
    expect(r1.assignment).toMatchObject({ revision: 1, note: note1, draftVersion: d.version });
    // Dave edits; the note now refers to an earlier version of the plan.
    const e = PlanDraft.parse(
      (
        await dave
          .at(native.publicUrl)
          .patch(
            `/v1/plan-drafts/${draftId}`,
            { tasks: [{ key: 'docs', selected: false }] },
            ifm(d.version),
          )
          .expect(200)
      ).body,
    );
    const r1b = PlanReview.parse(
      (await dave.get(`/v1/plan-drafts/${draftId}/review`, h).expect(200)).body,
    );
    expect(r1b.assignment?.draftVersion).toBe(d.version);
    expect(r1b.draftVersion).toBe(e.version);
    const r2 = PlanReview.parse(
      (
        await handOff(dave, draftId, e.version, ids.alice!, 1, '  Left docs out; agree?  ').expect(
          200,
        )
      ).body,
    );
    expect(r2.assignment).toMatchObject({
      revision: 2,
      note: 'Left docs out; agree?',
      assignedBy: { userId: ids.dave },
    });
    const rows = await db.su.query(
      `SELECT revision, assigned_by, assignee_id, draft_version, note FROM plan_review_assignments
        WHERE draft_id = $1 ORDER BY revision`,
      [draftId],
    );
    expect(rows.rows).toEqual([
      {
        revision: 1,
        assigned_by: ids.alice,
        assignee_id: ids.dave,
        draft_version: d.version,
        note: note1,
      },
      {
        revision: 2,
        assigned_by: ids.dave,
        assignee_id: ids.alice,
        draft_version: e.version,
        note: 'Left docs out; agree?',
      },
    ]);
    // The note stays out of events (and so of notifications) and of the audit metadata.
    const leaks = await db.su.query(
      `SELECT (SELECT count(*) FROM outbox_events WHERE payload::text LIKE '%Left docs out%' OR payload::text LIKE '%criterion 2%')::int AS o,
              (SELECT count(*) FROM audit_events WHERE event_metadata::text LIKE '%Left docs out%' OR event_metadata::text LIKE '%criterion 2%')::int AS a`,
    );
    expect(leaks.rows[0]).toEqual({ o: 0, a: 0 });
    // Nor in planner instructions or anything a planning run reads.
    expect(
      (
        await db.su.query(
          `SELECT count(*)::int AS n FROM plan_drafts WHERE planner_instructions LIKE '%Left docs%'`,
        )
      ).rows[0],
    ).toEqual({ n: 0 });
  });

  it('a race: the losing handoff and its note are never attached', async () => {
    const d = await getDraft(draftId);
    const rev = PlanReview.parse(
      (await alice.get(`/v1/plan-drafts/${draftId}/review`, h).expect(200)).body,
    ).revision;
    const [x, y] = await Promise.all([
      handOff(alice, draftId, d.version, ids.dave!, rev, 'Winner or loser A').then((r) => r),
      handOff(alice, draftId, d.version, ids.dave!, rev, 'Winner or loser B').then((r) => r),
    ]);
    const statuses = [x.status, y.status].sort();
    expect(statuses).toEqual([200, 412]);
    const win = x.status === 200 ? 'Winner or loser A' : 'Winner or loser B';
    const lose = x.status === 200 ? 'Winner or loser B' : 'Winner or loser A';
    const notes = (
      await db.su.query<{ note: string | null }>(
        `SELECT note FROM plan_review_assignments WHERE draft_id = $1`,
        [draftId],
      )
    ).rows.map((r) => r.note);
    expect(notes).toContain(win);
    expect(notes).not.toContain(lose);
  });

  it('refuses oversized text and markup is kept literally; a handoff without a note has none', async () => {
    const d = await getDraft(draftId);
    const rev = PlanReview.parse(
      (await dave.get(`/v1/plan-drafts/${draftId}/review`, h).expect(200)).body,
    );
    const before = rev.revision;
    const big = await handOff(
      dave,
      draftId,
      d.version,
      ids.alice!,
      before,
      'x'.repeat(1001),
    ).expect(400);
    expect(big.body.code).toBe('validation_failed');
    await handOff(dave, draftId, d.version, ids.alice!, before, '   ').expect(400);
    const r = PlanReview.parse(
      (await handOff(dave, draftId, d.version, ids.alice!, before).expect(200)).body,
    );
    expect(r.assignment?.note).toBeNull();
    expect(r.revision).toBe(before + 1);
    await expect(
      db.su.query(`UPDATE plan_review_assignments SET note = 'changed' WHERE draft_id = $1`, [
        draftId,
      ]),
    ).rejects.toThrow();
  });

  it('a suspension takeover: an owner hands it on with a note of their own', async () => {
    const d = await getDraft(draftId);
    let rev = PlanReview.parse(
      (await alice.get(`/v1/plan-drafts/${draftId}/review`, h).expect(200)).body,
    ).revision;
    await handOff(
      alice,
      draftId,
      d.version,
      ids.dave!,
      rev,
      'Dave, please decide the docs task.',
    ).expect(200);
    rev += 1;
    const m = (await alice.get(`/v1/tenants/${tenant}/members/${ids.dave}/suspension`).expect(200))
      .body.member as { version: number };
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${m.version}"` },
      )
      .expect(200);
    const fallback = PlanReview.parse(
      (await alice.get(`/v1/plan-drafts/${draftId}/review`, h).expect(200)).body,
    );
    expect(fallback).toMatchObject({
      routing: 'fallback',
      fallback: 'assignee_ineligible',
      mayHandOff: true,
    });
    // The note of the handoff to Dave is still shown with its author while it falls to owners.
    expect(fallback.assignment?.note).toBe('Dave, please decide the docs task.');
    // Dave is suspended: he cannot be handed it, with or without a note.
    expect(
      (await handOff(alice, draftId, d.version, ids.dave!, rev, 'Again').expect(409)).body.code,
    ).toBe('plan_reviewer_ineligible');
    // The owner takes it over with a note of their own: a new handoff, a new note.
    const took = PlanReview.parse(
      (
        await handOff(
          alice,
          draftId,
          d.version,
          ids.alice!,
          rev,
          'Taking over while Dave is away.',
        ).expect(200)
      ).body,
    );
    expect(took).toMatchObject({ routing: 'assignee', recipient: { userId: ids.alice } });
    expect(took.assignment).toMatchObject({
      revision: rev + 1,
      note: 'Taking over while Dave is away.',
      assignedBy: { userId: ids.alice },
      previous: null,
    });
    const v = await alice
      .get(`/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`)
      .expect(200);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${v.body.member.version as number}"` },
      )
      .expect(200);
    const back = PlanReview.parse(
      (
        await handOff(alice, draftId, d.version, ids.dave!, rev + 1, 'Welcome back: docs?').expect(
          200,
        )
      ).body,
    );
    expect(back.assignment).toMatchObject({
      note: 'Welcome back: docs?',
      assignedBy: { userId: ids.alice },
      previous: { userId: ids.alice },
    });
  });
});
