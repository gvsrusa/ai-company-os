import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  PlanDraftList,
  PlanDraftQueueDismissal,
  Project,
  WorkQueuePage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0095: a generated plan waits in its creator's work queue (or, when the creator can no
 * longer apply plans, owners' and admins'), links to that exact draft, and closes when applied.
 * A recipient dismisses it for one draft version, for themselves only; reading the queue writes
 * nothing; nothing starts a task. Real Keycloak users, PostgreSQL with RLS, Temporal and the
 * planning worker (a scripted model makes the plan deterministic).
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member: drafts the plans
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
const ids: Record<string, string> = {};

const SCRIPTED = 'test:scripted';
const PLAN = JSON.stringify({
  tasks: [
    { key: 'schema', title: 'Design the order schema' },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
  ],
});
const model = new ScriptedModel(() => ({ content: PLAN, promptTokens: 40, completionTokens: 60 }));
const taskQueue = `test-plan-queue-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

const queue = async (c: ApiClient) =>
  WorkQueuePage.parse(
    (
      await c
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/work-queue?kind=plan_ready&limit=100`)
        .expect(200)
    ).body,
  ).items;
const itemFor = async (c: ApiClient, draftId: string) =>
  (await queue(c)).find((i) => i.record.id === draftId);
const getDraft = async (id: string) =>
  PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
const dismiss = (c: ApiClient, id: string, version: number) =>
  c.at(native.publicUrl).post(`/v1/plan-drafts/${id}/queue-dismissal`, {}, ifm(version));

/** Dave asks for a plan and goes away: nobody reads the draft; his queue shows it when ready. */
async function delegate(): Promise<string> {
  const r = await dave
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId: planner },
      h,
    )
    .expect(201);
  const id = PlanDraft.parse(r.body).id;
  const until = Date.now() + 30_000;
  while (!(await itemFor(dave, id))) {
    if (Date.now() > until) throw new Error(`plan ${id} never reached the queue`);
    await new Promise((res) => setTimeout(res, 200));
  }
  return id;
}

const sideEffects = async () =>
  (
    await db.su.query<{ audits: number; dismissals: number; runs: number; versions: string }>(
      `SELECT (SELECT count(*)::int FROM audit_events WHERE tenant_id = $1) AS audits,
              (SELECT count(*)::int FROM plan_draft_queue_dismissals WHERE tenant_id = $1) AS dismissals,
              (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT string_agg(id || ':' || version, ',' ORDER BY id) FROM plan_drafts WHERE tenant_id = $1) AS versions`,
      [tenant],
    )
  ).rows[0]!;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, (route) => {
    if (route !== SCRIPTED) throw new Error(`no model for ${route}`);
    return model;
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-queue-tenant');
  h = { 'X-Tenant-Id': tenant };
  for (const [c, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await c.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.dave = await me(dave);
  p = await seedPortfolio(alice, tenant);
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
        maxCostMicros: Math.max(cur.maxCostMicros, 10_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  planner = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'planner',
          name: 'Planner',
          roleTitle: 'Engineer',
          instructions: 'Plan carefully.',
          allowedTools: ['task_details'],
          modelRoutes: [SCRIPTED],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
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
  bobTenant = await createTenant(bob, 'plan-queue-other');
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('a ready plan in the work queue', () => {
  it('reaches its creator while away, linked to that exact draft; owners do not get it', async () => {
    ids.first = await delegate();
    const d = await getDraft(ids.first);
    expect(d.status).toBe('ready');
    const item = await itemFor(dave, ids.first);
    expect(item).toMatchObject({
      kind: 'plan_ready',
      record: { type: 'plan_draft', id: ids.first, title: 'Task plan for Ship order history' },
      actor: { type: 'you' },
      company: { id: p.company },
      project: { id: p.commerceProject },
      link: { resource: 'objective', id: objective.id, tab: null, anchor: 'plan' },
      dismissVersion: d.version,
    });
    expect(item!.link.draftId).toBe(ids.first);
    expect(item!.detail).toContain('2 tasks included');
    // The creator can act, so the item is theirs alone.
    expect(await itemFor(alice, ids.first)).toBeUndefined();
    expect(await itemFor(carol, ids.first)).toBeUndefined();
  });

  it('reading the queue writes nothing and starts nothing', async () => {
    const before = await sideEffects();
    await queue(dave);
    await queue(alice);
    await queue(dave);
    expect(await sideEffects()).toEqual(before);
    expect(before.runs).toBe(0);
  });

  it('keeps leading to the exact draft when it is older than the newest 50', async () => {
    await db.su.query(
      `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, status, failure_reason, planning_run_id,
         created_by, updated_by, created_at)
       SELECT tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, 'failed', 'filler', gen_random_uuid(),
         created_by, updated_by, now() + make_interval(secs => n)
         FROM plan_drafts, generate_series(1, 51) n WHERE id = $1`,
      [ids.first],
    );
    const list = PlanDraftList.parse(
      (await alice.get(`/v1/objectives/${objective.id}/plan-drafts`, h).expect(200)).body,
    );
    expect(list.items).toHaveLength(50);
    expect(list.items.map((x) => x.id)).not.toContain(ids.first);
    // The queue still links to it, and it is read by id, on this objective.
    const item = await itemFor(dave, ids.first);
    expect(item?.link).toMatchObject({ id: objective.id, draftId: ids.first });
    const d = await getDraft(ids.first);
    expect(d).toMatchObject({ id: ids.first, objectiveId: objective.id, status: 'ready' });
    // Failed drafts are not decisions waiting for anyone.
    expect((await queue(dave)).map((i) => i.record.id)).toEqual([ids.first]);
  });

  it('lists two ready drafts of one objective as two items, each linking to its own draft', async () => {
    ids.second = await delegate();
    const items = await queue(dave);
    expect(items.map((i) => [i.record.id, i.link.draftId])).toEqual(
      expect.arrayContaining([
        [ids.first, ids.first],
        [ids.second, ids.second],
      ]),
    );
    expect(items).toHaveLength(2);
  });

  it('never lists a cancelled generation', async () => {
    const r = await db.su.query<{ id: string }>(
      `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, status, planning_run_id, created_by, updated_by,
         dispatch_deadline)
       SELECT tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, 'generating', gen_random_uuid(), created_by, updated_by,
         now() + interval '10 minutes'
         FROM plan_drafts WHERE id = $1 RETURNING id`,
      [ids.first],
    );
    const id = r.rows[0]!.id;
    const g = await getDraft(id);
    const c = PlanDraft.parse(
      (await dave.post(`/v1/plan-drafts/${id}/cancel`, {}, ifm(g.version)).expect(200)).body,
    );
    expect(c.status).toBe('cancelled');
    expect((await queue(dave)).map((i) => i.record.id)).not.toContain(id);
    // A cancelled draft cannot be dismissed either: nothing waits.
    expect((await dismiss(dave, id, c.version).expect(409)).body.code).toBe('conflict');
  });
});

describe('dismissal (negative cases first)', () => {
  it('refuses anyone the item is not for, a stale version, another tenant and a missing If-Match', async () => {
    const d = await getDraft(ids.first);
    // Dave can act, so the owner is not a recipient.
    expect((await dismiss(alice, ids.first, d.version).expect(403)).body.code).toBe('forbidden');
    expect((await dismiss(dave, ids.first, d.version - 1).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    await bob
      .post(
        `/v1/plan-drafts/${ids.first}/queue-dismissal`,
        {},
        { 'X-Tenant-Id': bobTenant, 'If-Match': `"${d.version}"` },
      )
      .expect(404);
    expect(
      (await dave.post(`/v1/plan-drafts/${ids.first}/queue-dismissal`, {}, h).expect(428)).body
        .code,
    ).toBe('precondition_required');
    await dave
      .post(`/v1/plan-drafts/${ids.first}/queue-dismissal`, { force: true }, ifm(d.version))
      .expect(400);
    expect(await itemFor(dave, ids.first)).toBeDefined();
  });

  it('removes only that draft version from the dismisser’s own queue, idempotently', async () => {
    const d = await getDraft(ids.first);
    const once = PlanDraftQueueDismissal.parse(
      (await dismiss(dave, ids.first, d.version).expect(200)).body,
    );
    expect(once).toMatchObject({ draftId: ids.first, draftVersion: d.version });
    const again = PlanDraftQueueDismissal.parse(
      (await dismiss(dave, ids.first, d.version).expect(200)).body,
    );
    expect(again).toEqual(once);
    expect(await itemFor(dave, ids.first)).toBeUndefined();
    expect(await itemFor(dave, ids.second)).toBeDefined();
    // The draft is untouched: still ready at the same version, no task created.
    const after = await getDraft(ids.first);
    expect(after).toMatchObject({ status: 'ready', version: d.version });
    expect(after.tasks.every((t) => t.createdTaskId === null)).toBe(true);
  });

  it('offers the draft again once it is edited (a new version)', async () => {
    const d = await getDraft(ids.first);
    await dave
      .patch(
        `/v1/plan-drafts/${ids.first}`,
        { tasks: [{ key: 'api', selected: false }] },
        ifm(d.version),
      )
      .expect(200);
    const item = await itemFor(dave, ids.first);
    expect(item?.dismissVersion).toBe(d.version + 1);
    expect(item?.detail).toContain('1 task included');
  });
});

describe('routing when the creator can no longer apply', () => {
  it('falls to owners and admins; one admin dismissing leaves it for the other', async () => {
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.dave],
    );
    try {
      const a = await itemFor(alice, ids.second);
      const c = await itemFor(carol, ids.second);
      expect(a).toMatchObject({ actor: { type: 'role', role: 'admin' } });
      expect(a?.detail).toContain('falls to admins and owners');
      expect(c).toBeDefined();
      await dismiss(alice, ids.second, a!.dismissVersion!).expect(200);
      expect(await itemFor(alice, ids.second)).toBeUndefined();
      expect(await itemFor(carol, ids.second)).toBeDefined();
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, ids.dave],
      );
    }
    // Back with the creator, who never dismissed it.
    expect(await itemFor(dave, ids.second)).toBeDefined();
    expect(await itemFor(carol, ids.second)).toBeUndefined();
  });
});

describe('applying closes the item; a stale objective explains itself', () => {
  it('closes for everyone when applied in another session, creating proposed tasks only', async () => {
    const other = await api.as('dave@alpha.test');
    const d = await getDraft(ids.second);
    const applied = PlanDraft.parse(
      (
        await other
          .post(
            `/v1/plan-drafts/${ids.second}/apply`,
            {},
            {
              ...ifm(d.version),
              'Idempotency-Key': randomUUID(),
            },
          )
          .expect(200)
      ).body,
    );
    expect(applied.status).toBe('applied');
    expect(await itemFor(dave, ids.second)).toBeUndefined();
    const created = await db.su.query<{ state: string }>(
      `SELECT state FROM tasks WHERE source = 'plan_draft' AND source_ref = $1`,
      [ids.second],
    );
    expect(created.rows.map((r) => r.state)).toEqual(['proposed', 'proposed']);
    expect((await sideEffects()).runs).toBe(0);
    // An applied plan waits for nobody: dismissing it is refused.
    expect((await dismiss(dave, ids.second, applied.version).expect(409)).body.code).toBe(
      'conflict',
    );
  });

  it('keeps a plan whose objective changed, with the redraft explanation; apply is refused', async () => {
    const o = Objective.parse(
      (await alice.get(`/v1/objectives/${objective.id}`, h).expect(200)).body.objective,
    );
    await alice
      .patch(`/v1/objectives/${objective.id}`, { title: 'Ship order history v2' }, ifm(o.version))
      .expect(200);
    const item = await itemFor(dave, ids.first);
    expect(item?.detail).toContain('The objective changed since this plan was drafted');
    expect(item?.detail).toContain('draft a new plan from the current objective');
    expect(item?.record.title).toBe('Task plan for Ship order history v2');
    const d = await getDraft(ids.first);
    const r = await dave
      .post(
        `/v1/plan-drafts/${ids.first}/apply`,
        {},
        {
          ...ifm(d.version),
          'Idempotency-Key': randomUUID(),
        },
      )
      .expect(409);
    // ADR-0148: its own code; the plan can be kept through "Review objective changes".
    expect(r.body.code).toBe('plan_objective_changed');
    // It can still be dismissed.
    await dismiss(dave, ids.first, d.version).expect(200);
    expect(await queue(dave)).toEqual([]);
  });

  it('the database refuses a dismissal of another version or of a draft that is not ready', async () => {
    const d = await getDraft(ids.second);
    await expect(
      db.su.query(
        `INSERT INTO plan_draft_queue_dismissals (tenant_id, company_id, draft_id, draft_version, user_id)
         VALUES ($1,$2,$3,$4,$5)`,
        [tenant, p.company, ids.second, d.version, ids.dave],
      ),
    ).rejects.toThrow(/only at its current version while ready/);
  });
});
