import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  Project,
  Requirement,
  RequirementCarryForward,
  RequirementSupersedeResult,
  RequirementTrace,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0121: a plan was applied, and later its requirement was replaced and the successor agreed.
 * On the successor, the founder links chosen unstarted tasks of the predecessor to it as well.
 * The decision is recorded (person, both versions, task ids); the predecessor links, the plan's
 * snapshot and its task mapping stay. Eligibility (same project, proposed or ready, no run, no
 * active run intent, no acceptance) and the immediate, agreed successor are rechecked under lock.
 * Real Keycloak, PostgreSQL with RLS, Temporal and the planning worker (scripted model).
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
let aliceId: string;
let daveId: string;

const SCRIPTED = 'test:scripted';
let answer = '';
const model = new ScriptedModel(() => ({
  content: answer,
  promptTokens: 40,
  completionTokens: 60,
}));
const taskQueue = `test-carry-forward-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
type Req = ReturnType<typeof Requirement.parse>;
type View = ReturnType<typeof RequirementCarryForward.parse>;

async function requirement(project: string, s: string) {
  return Requirement.parse(
    (await alice.post(`/v1/projects/${project}/requirements`, { statement: s }, h).expect(201))
      .body,
  );
}
async function agree(r: { id: string; version: number }) {
  return Requirement.parse(
    (
      await alice
        .patch(`/v1/requirements/${r.id}`, { status: 'agreed' }, ifm(r.version))
        .expect(200)
    ).body,
  );
}
const agreed = async (project: string, s: string) => agree(await requirement(project, s));
const traceOf = async (id: string) =>
  RequirementTrace.parse((await alice.get(`/v1/requirements/${id}/trace`, h).expect(200)).body);
async function replace(id: string, statement: string) {
  const cur = (await traceOf(id)).requirement;
  return RequirementSupersedeResult.parse(
    (
      await alice
        .post(
          `/v1/requirements/${id}/supersede`,
          { kind: 'replace', reason: 'Scope changed', statement },
          ifm(cur.version),
        )
        .expect(200)
    ).body,
  ).successor!;
}
/**
 * A task linked to the requirement. A superseded requirement's trace is closed to new links, so
 * a link to one is arranged directly, as if it was made before the replacement.
 */
async function task(project: string, title: string, link: string[] = []) {
  const id = (await alice.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body
    .id as string;
  for (const r of link)
    await db.su.query(
      `INSERT INTO requirement_links (tenant_id, company_id, requirement_id, subject_type, subject_id, created_by)
       SELECT tenant_id, company_id, id, 'task', $2, $3 FROM requirements WHERE id = $1`,
      [r, id, aliceId],
    );
  return id;
}
const view = async (id: string, as: ApiClient = alice) =>
  RequirementCarryForward.parse(
    await compareApiRead(as.at(native.publicUrl), as, `/v1/requirements/${id}/carry-forward`, h),
  );
const carry = (
  id: string,
  version: number,
  taskIds: string[],
  opts: { as?: ApiClient; key?: string; th?: Record<string, string>; original?: boolean } = {},
) =>
  (opts.original ? (opts.as ?? dave) : (opts.as ?? dave).at(native.publicUrl)).post(
    `/v1/requirements/${id}/carry-forward`,
    { taskIds },
    {
      ...(opts.th ?? h),
      'If-Match': `"${version}"`,
      ...(opts.key ? { 'Idempotency-Key': opts.key } : {}),
    },
  );
const linksOf = async (taskId: string) =>
  (
    await db.su.query<{ key: string }>(
      `SELECT r.key FROM requirement_links l JOIN requirements r ON r.id = l.requirement_id
        WHERE l.subject_type = 'task' AND l.subject_id = $1 ORDER BY r.seq`,
      [taskId],
    )
  ).rows.map((r) => r.key);
const records = async (successor: string) =>
  (
    await db.su.query(
      `SELECT * FROM requirement_carry_forwards WHERE successor_id = $1 ORDER BY created_at`,
      [successor],
    )
  ).rows;
const eligibility = (v: View) =>
  Object.fromEntries(v.candidates.map((c) => [c.taskId, c.eligibility]));
/** Inserts a queued run of the task (a run start that committed). */
const runOf = (c: pg.Client | pg.ClientBase, taskId: string) =>
  c.query(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5
       FROM tasks t WHERE t.id = $1`,
    [taskId, planner, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, aliceId],
  );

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
  tenant = await createTenant(alice, 'carry-forward-tenant');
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
  aliceId = (await alice.get('/v1/me').expect(200)).body.id;
  daveId = (await dave.get('/v1/me').expect(200)).body.id;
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
  bobTenant = await createTenant(bob, 'carry-forward-other');
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('a plan applied against a requirement that is replaced afterwards', () => {
  let old: Req;
  let next: Req;
  let draftId: string;
  let page: string; // task "Paginate the list"
  let docs: string; // task "Document paging"
  let snapshot: unknown[];
  let mapping: unknown[];

  beforeAll(async () => {
    old = await agreed(p.commerceProject, 'Paginate the orders list by page number.');
    answer = JSON.stringify({
      tasks: [
        { key: 'page', title: 'Paginate the list', requirements: [old.key] },
        { key: 'docs', title: 'Document paging', requirements: [old.key] },
      ],
    });
    const created = await dave
      .post(
        `/v1/objectives/${objective.id}/plan-drafts`,
        { projectId: p.commerceProject, agentId: planner, requirementIds: [old.id] },
        h,
      )
      .expect(201);
    draftId = PlanDraft.parse(created.body).id;
    let d = PlanDraft.parse(created.body);
    const until = Date.now() + 30_000;
    while (d.status === 'generating' || d.status === 'draft') {
      if (Date.now() > until) throw new Error('plan never finished');
      await new Promise((res) => setTimeout(res, 150));
      d = PlanDraft.parse((await dave.get(`/v1/plan-drafts/${draftId}`, h).expect(200)).body);
    }
    expect(d.status).toBe('ready');
    await dave
      .post(
        `/v1/plan-drafts/${draftId}/apply`,
        {},
        { ...ifm(d.version), 'Idempotency-Key': randomUUID() },
      )
      .expect(200);
    const tasks = await db.su.query<{ key: string; created_task_id: string }>(
      `SELECT key, created_task_id FROM plan_draft_tasks WHERE draft_id = $1`,
      [draftId],
    );
    page = tasks.rows.find((t) => t.key === 'page')!.created_task_id;
    docs = tasks.rows.find((t) => t.key === 'docs')!.created_task_id;
    snapshot = (
      await db.su.query(`SELECT * FROM plan_draft_requirements WHERE draft_id = $1`, [draftId])
    ).rows;
    mapping = (
      await db.su.query(
        `SELECT key, requirement_ids FROM plan_draft_tasks WHERE draft_id = $1 ORDER BY key`,
        [draftId],
      )
    ).rows;
    next = await replace(old.id, 'Paginate the orders list with cursors.');
  });

  it('a draft successor lists the tasks but cannot take them yet', async () => {
    const v = await view(next.id);
    expect(v.predecessor).toMatchObject({ id: old.id, key: old.key, status: 'superseded' });
    expect(v.successor).toMatchObject({ id: next.id, status: 'draft' });
    expect(eligibility(v)).toEqual({ [page]: 'eligible', [docs]: 'eligible' });
    const r = await carry(next.id, next.version, [page]).expect(409);
    expect(r.body.code).toBe('requirement_successor_unavailable');
    expect(r.body.detail).toContain('is draft');
    expect(await records(next.id)).toEqual([]);
    next = await agree(next);
  });

  it('refuses the wrong role, another tenant, a stale or missing version and bad input', async () => {
    await carry(next.id, next.version, [page], { as: carol }).expect(403);
    await carry(next.id, next.version, [page], {
      as: bob,
      th: { 'X-Tenant-Id': bobTenant },
    }).expect(404);
    await bob
      .get(`/v1/requirements/${next.id}/carry-forward`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
    expect((await carry(next.id, next.version - 1, [page]).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    await dave
      .post(`/v1/requirements/${next.id}/carry-forward`, { taskIds: [page] }, h)
      .expect(428);
    await carry(next.id, next.version, []).expect(400);
    await carry(next.id, next.version, [page, page]).expect(400);
    await dave
      .post(
        `/v1/requirements/${next.id}/carry-forward`,
        { taskIds: [page], projectId: p.commerceProject },
        ifm(next.version),
      )
      .expect(400);
    // An unknown id reads like a task that is not linked to the predecessor.
    const unknown = await carry(next.id, next.version, [randomUUID()]).expect(409);
    expect(unknown.body.code).toBe('carry_forward_task_ineligible');
    expect(await records(next.id)).toEqual([]);
    // An auditor may read the list.
    expect((await view(next.id, carol)).candidates).toHaveLength(2);
  });

  it('carries one of two tasks forward and records the decision; history stays', async () => {
    const key = randomUUID();
    const res = await carry(next.id, next.version, [page], { key }).expect(200);
    const v = RequirementCarryForward.parse(res.body);
    expect(eligibility(v)).toEqual({ [docs]: 'eligible' });
    expect(v.records).toEqual([
      expect.objectContaining({
        predecessorId: old.id,
        predecessorVersion: (await traceOf(old.id)).requirement.version,
        successorId: next.id,
        successorVersion: next.version,
        taskIds: [page],
        createdBy: daveId,
      }),
    ]);
    // Both links: the predecessor keeps its trace, the successor gains one.
    expect(await linksOf(page)).toEqual([old.key, next.key]);
    expect(await linksOf(docs)).toEqual([old.key]);
    expect((await traceOf(old.id)).tasks.map((t) => t.id).sort()).toEqual([page, docs].sort());
    const succ = await traceOf(next.id);
    expect(succ.tasks.map((t) => t.id)).toEqual([page]);
    expect(succ.status).toBe('unverified');
    // The plan's snapshot and its task mapping are unchanged.
    expect(
      (await db.su.query(`SELECT * FROM plan_draft_requirements WHERE draft_id = $1`, [draftId]))
        .rows,
    ).toEqual(snapshot);
    expect(
      (
        await db.su.query(
          `SELECT key, requirement_ids FROM plan_draft_tasks WHERE draft_id = $1 ORDER BY key`,
          [draftId],
        )
      ).rows,
    ).toEqual(mapping);
    const audit = await db.su.query(
      `SELECT actor_id, event_metadata FROM audit_events
        WHERE action = 'requirement.tasks_carried_forward' AND resource_id = $1`,
      [next.id],
    );
    expect(audit.rows).toEqual([
      {
        actor_id: daveId,
        event_metadata: expect.objectContaining({
          predecessorId: old.id,
          successorVersion: next.version,
          taskIds: [page],
        }),
      },
    ]);
    // The same submission again: replayed with its key, refused without; one link.
    const replay = await carry(next.id, next.version, [page], { key, original: true }).expect(200);
    expect(replay.body).toEqual(res.body);
    const again = await carry(next.id, next.version, [page]).expect(409);
    expect(again.body.code).toBe('carry_forward_task_ineligible');
    expect(again.body.detail).toContain('already linked');
    expect(await linksOf(page)).toEqual([old.key, next.key]);
    expect(await records(next.id)).toHaveLength(1);
  });

  it('refuses started, authorized, accepted and other-project tasks, all or nothing', async () => {
    const ran = await task(p.commerceProject, 'Ran already', [old.id]);
    await runOf(db.su, ran);
    const authorized = await task(p.commerceProject, 'Authorized to start', [old.id]);
    await db.su.query(
      `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, created_by)
       SELECT tenant_id, company_id, id, $2, version, now() + interval '1 day', $3 FROM tasks WHERE id = $1`,
      [authorized, planner, aliceId],
    );
    const accepted = await task(p.commerceProject, 'Accepted earlier', [old.id]);
    // Arrange an accepted task directly (the review flow is covered elsewhere).
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [accepted]);
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const foreign = await task(p.analyticsProject, 'Analytics work', [old.id]);
    const v = await view(next.id);
    expect(eligibility(v)).toEqual({
      [docs]: 'eligible',
      [ran]: 'has_run',
      [authorized]: 'launch_authorized',
      [accepted]: 'task_state',
      [foreign]: 'other_project',
    });
    for (const bad of [ran, authorized, accepted, foreign]) {
      const r = await carry(next.id, next.version, [docs, bad]).expect(409);
      expect(r.body.code).toBe('carry_forward_task_ineligible');
      expect(r.body.errors).toEqual([expect.objectContaining({ path: 'taskIds.1' })]);
    }
    expect(await linksOf(docs)).toEqual([old.key]);
    expect(await records(next.id)).toHaveLength(1);
    // The accepted task's prior evidence never reaches the successor through this action.
    expect((await traceOf(next.id)).criterionCoverage.acceptances).toBe(0);
    // The database refuses such a record too.
    for (const bad of [ran, authorized, accepted, foreign])
      await expect(
        db.su.query(
          `INSERT INTO requirement_carry_forwards (tenant_id, company_id, project_id, predecessor_id,
             predecessor_version, successor_id, successor_version, task_ids, created_by)
           SELECT r.tenant_id, r.company_id, r.project_id, o.id, o.version, r.id, r.version,
                  ARRAY[$3::uuid], $4
             FROM requirements r JOIN requirements o ON o.id = $2 WHERE r.id = $1`,
          [next.id, old.id, bad, aliceId],
        ),
      ).rejects.toThrow(/unstarted tasks of the project/);
  });

  it('a run start that commits first wins: the waiting carry forward is refused', async () => {
    const racer = await task(p.commerceProject, 'Racing a run', [old.id]);
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE`, [racer]);
      await runOf(c, racer);
      const pending = carry(next.id, next.version, [racer]).then((r) => r);
      await new Promise((res) => setTimeout(res, 500));
      const waiting = await db.su.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(waiting.rows[0]!.n).toBeGreaterThan(0);
      await c.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('carry_forward_task_ineligible');
      expect(r.body.detail).toContain('already been run');
    } finally {
      await c.end();
    }
    expect(await linksOf(racer)).toEqual([old.key]);
  });
});

describe('the successor must be the agreed, immediate successor', () => {
  it('a second supersession of the successor that commits first refuses the carry forward', async () => {
    const prev = await agreed(p.commerceProject, 'Show order notes.');
    const t = await task(p.commerceProject, 'Notes', [prev.id]);
    const succ = await agree(await replace(prev.id, 'Show order notes and authors.'));
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM requirements WHERE id = $1 FOR UPDATE`, [succ.id]);
      const pending = carry(succ.id, succ.version, [t]).then((r) => r);
      await new Promise((res) => setTimeout(res, 500));
      // Replaced again meanwhile: a successor of the successor, and the successor superseded.
      await c.query(
        `INSERT INTO requirements (tenant_id, company_id, project_id, statement, created_by, replaces_id)
         SELECT tenant_id, company_id, project_id, 'Show order notes, authors and times.', $2, id
           FROM requirements WHERE id = $1`,
        [succ.id, aliceId],
      );
      await c.query(
        `UPDATE requirements SET status = 'superseded', supersession = 'replaced', supersession_reason = 'Again'
          WHERE id = $1`,
        [succ.id],
      );
      await c.query('COMMIT');
      const r = await pending;
      expect([409, 412]).toContain(r.status);
      expect(['requirement_successor_unavailable', 'precondition_failed']).toContain(r.body.code);
    } finally {
      await c.end();
    }
    expect(await linksOf(t)).toEqual([prev.key]);
    expect(await records(succ.id)).toEqual([]);
    // At the new version it is refused as superseded.
    const now = (await traceOf(succ.id)).requirement;
    const r = await carry(succ.id, now.version, [t]).expect(409);
    expect(r.body.code).toBe('requirement_successor_unavailable');
  });

  it('a dropped requirement and a requirement that replaces none have nothing to carry', async () => {
    const gone = await agreed(p.commerceProject, 'Export orders as CSV.');
    const t = await task(p.commerceProject, 'CSV', [gone.id]);
    await alice
      .post(
        `/v1/requirements/${gone.id}/supersede`,
        { kind: 'drop', reason: 'No longer needed' },
        ifm((await traceOf(gone.id)).requirement.version),
      )
      .expect(200);
    const dropped = (await traceOf(gone.id)).requirement;
    const v = await view(gone.id);
    expect(v).toMatchObject({ predecessor: null, candidates: [], records: [] });
    const r = await carry(gone.id, dropped.version, [t]).expect(409);
    expect(r.body.code).toBe('requirement_successor_unavailable');
    const plain = await agreed(p.commerceProject, 'Show order totals.');
    const r2 = await carry(plain.id, plain.version, [t]).expect(409);
    expect(r2.body.code).toBe('requirement_successor_unavailable');
    expect(await linksOf(t)).toEqual([gone.key]);
  });
});
