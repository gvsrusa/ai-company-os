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
  RequirementSupersedeResult,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0114: a ready plan whose requirement was replaced while it was reviewed is repaired against
 * the agreed successor. The founder chooses which tasks move ("Use agreed successor"); the
 * decision is recorded (predecessor, successor as agreed, tasks, person, draft version) and the
 * planner's snapshot never changes. The successor must be the agreed requirement that replaced
 * the predecessor in the draft's project, checked under lock on remap and again at apply; a
 * refused apply creates no task and no link. Real Keycloak, PostgreSQL with RLS, Temporal and the
 * planning worker (scripted model).
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member: drafts and repairs plans
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
let foreign: ReturnType<typeof Requirement.parse>;

const SCRIPTED = 'test:scripted';
let answer = '';
const model = new ScriptedModel(() => ({
  content: answer,
  promptTokens: 40,
  completionTokens: 60,
}));
const taskQueue = `test-plan-successor-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
type Draft = ReturnType<typeof PlanDraft.parse>;
const getDraft = async (id: string) =>
  PlanDraft.parse(
    (await client(native.publicUrl, 'dave@alpha.test').get(`/v1/plan-drafts/${id}`, h).expect(200))
      .body,
  );

async function requirement(c: ApiClient, th: Record<string, string>, project: string, s: string) {
  return Requirement.parse(
    (await c.post(`/v1/projects/${project}/requirements`, { statement: s }, th).expect(201)).body,
  );
}
async function agree(c: ApiClient, th: Record<string, string>, r: { id: string; version: number }) {
  return Requirement.parse(
    (
      await c
        .patch(
          `/v1/requirements/${r.id}`,
          { status: 'agreed' },
          { ...th, 'If-Match': `"${r.version}"` },
        )
        .expect(200)
    ).body,
  );
}
const agreed = async (project: string, s: string) =>
  agree(alice, h, await requirement(alice, h, project, s));
async function current(id: string) {
  return Requirement.parse(
    (await alice.get(`/v1/requirements/${id}/trace`, h).expect(200)).body.requirement,
  );
}
/** ADR-0111: replaces the requirement; the successor starts as a draft. */
async function replace(id: string, statement: string) {
  const cur = await current(id);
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
async function drop(id: string) {
  const cur = await current(id);
  await alice
    .post(
      `/v1/requirements/${id}/supersede`,
      { kind: 'drop', reason: 'No longer needed' },
      ifm(cur.version),
    )
    .expect(200);
}

async function draft(requirementIds: string[], tasks: unknown[]): Promise<Draft> {
  answer = JSON.stringify({ tasks });
  const r = await dave
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId: planner, requirementIds },
      h,
    )
    .expect(201);
  const id = PlanDraft.parse(r.body).id;
  const until = Date.now() + 30_000;
  for (;;) {
    const d = await getDraft(id);
    if (d.status !== 'generating' && d.status !== 'draft') return d;
    if (Date.now() > until) throw new Error(`plan ${id} never finished`);
    await new Promise((res) => setTimeout(res, 150));
  }
}
const remap = (
  who: ApiClient,
  d: { id: string },
  version: number,
  body: Record<string, unknown>,
  th = h,
) =>
  client(
    native.publicUrl,
    who === bob
      ? 'bob@beta.test'
      : who === dave
        ? 'dave@alpha.test'
        : who === alice
          ? 'alice@alpha.test'
          : 'carol@alpha.test',
  ).post(`/v1/plan-drafts/${d.id}/successor-remaps`, body, {
    ...th,
    'If-Match': `"${version}"`,
  });
const apply = (id: string, version: number) =>
  client(native.publicUrl, 'dave@alpha.test').post(
    `/v1/plan-drafts/${id}/apply`,
    {},
    { ...ifm(version), 'Idempotency-Key': randomUUID() },
  );
const links = async (draftId: string) =>
  (
    await db.su.query<{ key: string; req: string }>(
      `SELECT pt.key, r.key AS req FROM requirement_links l
         JOIN plan_draft_tasks pt ON pt.created_task_id = l.subject_id
         JOIN requirements r ON r.id = l.requirement_id
        WHERE pt.draft_id = $1 AND l.subject_type = 'task' ORDER BY pt.key, r.key`,
      [draftId],
    )
  ).rows.map((r) => `${r.key}→${r.req}`);
const created = async (draftId: string) =>
  Number(
    (
      await db.su.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM tasks WHERE source = 'plan_draft' AND source_ref = $1`,
        [draftId],
      )
    ).rows[0]!.n,
  );
const snapshot = async (draftId: string) =>
  (
    await db.su.query(
      `SELECT requirement_id, position, requirement_version, key, statement, created_at
         FROM plan_draft_requirements WHERE draft_id = $1 ORDER BY position`,
      [draftId],
    )
  ).rows;
const amendments = async (draftId: string) =>
  Number(
    (
      await db.su.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM plan_draft_requirement_amendments WHERE draft_id = $1`,
        [draftId],
      )
    ).rows[0]!.n,
  );
const mapping = (d: Draft) => Object.fromEntries(d.tasks.map((t) => [t.key, t.requirementIds]));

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
  tenant = await createTenant(alice, 'plan-successor-tenant');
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
  bobTenant = await createTenant(bob, 'plan-successor-other');
  const bh = { 'X-Tenant-Id': bobTenant };
  const bp = await seedPortfolio(bob, bobTenant);
  foreign = await agree(bob, bh, await requirement(bob, bh, bp.commerceProject, 'Not yours.'));
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('two tasks share a replaced requirement; only one moves to the agreed successor', () => {
  let d: Draft;
  let old: ReturnType<typeof Requirement.parse>;
  let keep: ReturnType<typeof Requirement.parse>;
  let next: ReturnType<typeof Requirement.parse>;
  let history: string;
  let before: unknown[];

  beforeAll(async () => {
    old = await agreed(p.commerceProject, 'Paginate the orders list by page number.');
    keep = await agreed(p.commerceProject, 'Orders list newest first.');
    // A task linked to the old requirement before it was replaced: its trace stays on it.
    history = (
      await alice
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Earlier pagination work' }, h)
        .expect(201)
    ).body.id as string;
    await alice
      .post(
        `/v1/requirements/${old.id}/links`,
        { subjectType: 'task', subjectId: history },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(201);
    d = await draft(
      [old.id, keep.id],
      [
        { key: 'page', title: 'Paginate the list', requirements: [old.key, keep.key] },
        { key: 'docs', title: 'Document paging', requirements: [old.key] },
        { key: 'misc', title: 'Unmapped work' },
      ],
    );
    expect(d.status).toBe('ready');
    before = await snapshot(d.id);
    next = await replace(old.id, 'Paginate the orders list with cursors.');
  });

  it('a draft successor cannot be used yet (409), and nothing is recorded', async () => {
    d = await getDraft(d.id);
    const r = d.requirements.find((x) => x.id === old.id)!;
    expect(r.currentStatus).toBe('superseded');
    expect(r.replacedBy).toEqual({
      id: next.id,
      key: next.key,
      status: 'draft',
      statement: 'Paginate the orders list with cursors.',
      version: next.version,
    });
    const refused = await remap(dave, d, d.version, {
      predecessorId: old.id,
      successorId: next.id,
      taskKeys: ['page'],
    }).expect(409);
    expect(refused.body.code).toBe('plan_requirement_unavailable');
    expect(refused.body.detail).toContain('is draft');
    expect(await amendments(d.id)).toBe(0);
    expect((await getDraft(d.id)).version).toBe(d.version);
    next = await agree(alice, h, next);
  });

  it('refuses the wrong role, another tenant, a stale or missing version and bad input', async () => {
    const body = { predecessorId: old.id, successorId: next.id, taskKeys: ['page'] };
    await remap(carol, d, d.version, body).expect(403);
    await remap(bob, d, d.version, body, { 'X-Tenant-Id': bobTenant }).expect(404);
    expect((await remap(dave, d, d.version - 1, body).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    await dave.post(`/v1/plan-drafts/${d.id}/successor-remaps`, body, h).expect(428);
    // Unknown task, a task that does not map to the predecessor, a predecessor not in the plan.
    await remap(dave, d, d.version, { ...body, taskKeys: ['nope'] }).expect(400);
    const notMapped = await remap(dave, d, d.version, { ...body, taskKeys: ['misc'] }).expect(400);
    expect(notMapped.body.detail).toContain('does not map to');
    await remap(dave, d, d.version, { ...body, predecessorId: next.id }).expect(400);
    await remap(dave, d, d.version, { ...body, taskKeys: [] }).expect(400);
    await remap(dave, d, d.version, { ...body, extra: true }).expect(400);
    // A requirement that is not the successor: another tenant's id and an unrelated agreed one
    // of this project read alike.
    const a = await remap(dave, d, d.version, { ...body, successorId: foreign.id }).expect(409);
    const b = await remap(dave, d, d.version, { ...body, successorId: keep.id }).expect(409);
    expect(a.body.code).toBe('plan_requirement_unavailable');
    expect(a.body.detail).toBe(b.body.detail);
    expect(await amendments(d.id)).toBe(0);
  });

  it('moves only the chosen task and records the decision; the snapshot is unchanged', async () => {
    const v = d.version;
    d = PlanDraft.parse(
      (
        await remap(dave, d, v, {
          predecessorId: old.id,
          successorId: next.id,
          taskKeys: ['page'],
        }).expect(200)
      ).body,
    );
    expect(d.version).toBe(v + 1);
    expect(mapping(d)).toEqual({ page: [next.id, keep.id], docs: [old.id], misc: [] });
    const daveId = (
      await db.su.query<{ created_by: string }>(
        `SELECT created_by FROM plan_drafts WHERE id = $1`,
        [d.id],
      )
    ).rows[0]!.created_by;
    expect(d.amendments).toEqual([
      expect.objectContaining({
        predecessorId: old.id,
        predecessorKey: old.key,
        successorId: next.id,
        successorKey: next.key,
        successorVersion: next.version,
        successorStatement: 'Paginate the orders list with cursors.',
        successorCurrentStatus: 'agreed',
        taskKeys: ['page'],
        draftVersion: v,
        createdBy: daveId,
      }),
    ]);
    // The planner's input stays as it was drafted.
    expect(await snapshot(d.id)).toEqual(before);
    expect(d.requirements.map((r) => r.id)).toEqual([old.id, keep.id]);
    const audit = await db.su.query(
      `SELECT event_metadata FROM audit_events WHERE action = 'plan_draft.requirement_remapped'
          AND resource_id = $1`,
      [d.id],
    );
    expect(audit.rows).toEqual([
      {
        event_metadata: expect.objectContaining({
          predecessorId: old.id,
          successorId: next.id,
          taskKeys: ['page'],
          fromVersion: v,
        }),
      },
    ]);
  });

  it('the editor may keep the successor on the moved task only', async () => {
    // "docs" was not moved: it cannot map to the successor through the editor.
    const refused = await client(native.publicUrl, 'dave@alpha.test')
      .patch(
        `/v1/plan-drafts/${d.id}`,
        { tasks: [{ key: 'docs', requirementIds: [next.id] }] },
        ifm(d.version),
      )
      .expect(400);
    expect(refused.body.code).toBe('validation_failed');
    await expect(
      db.su.query(
        `UPDATE plan_draft_tasks SET requirement_ids = ARRAY[$2::uuid] WHERE draft_id = $1 AND key = 'docs'`,
        [d.id, next.id],
      ),
    ).rejects.toThrow(/or a successor amended for it/);
    // "page" keeps it while its other fields are edited.
    d = PlanDraft.parse(
      (
        await client(native.publicUrl, 'dave@alpha.test')
          .patch(
            `/v1/plan-drafts/${d.id}`,
            { tasks: [{ key: 'page', title: 'Paginate with cursors', requirementIds: [next.id] }] },
            ifm(d.version),
          )
          .expect(200)
      ).body,
    );
    expect(mapping(d).page).toEqual([next.id]);
  });

  it('apply still refuses the task left on the predecessor; then applies and links the successor', async () => {
    const refused = await apply(d.id, d.version).expect(409);
    expect(refused.body.code).toBe('plan_requirement_unavailable');
    expect(refused.body.detail).toContain('Document paging');
    expect(await created(d.id)).toBe(0);
    expect(await links(d.id)).toEqual([]);
    d = PlanDraft.parse(
      (
        await client(native.publicUrl, 'dave@alpha.test')
          .patch(
            `/v1/plan-drafts/${d.id}`,
            { tasks: [{ key: 'docs', selected: false }] },
            ifm(d.version),
          )
          .expect(200)
      ).body,
    );
    await apply(d.id, d.version).expect(200);
    expect(await links(d.id)).toEqual([`page→${next.key}`]);
    expect(await created(d.id)).toBe(2);
    // History stays attached to the requirement it was recorded against.
    const hist = await db.su.query(
      `SELECT requirement_id FROM requirement_links WHERE subject_type = 'task' AND subject_id = $1`,
      [history],
    );
    expect(hist.rows).toEqual([{ requirement_id: old.id }]);
    const trace = (await alice.get(`/v1/requirements/${old.id}/trace`, h).expect(200)).body as {
      tasks: { id: string }[];
    };
    expect(trace.tasks.map((t) => t.id)).toEqual([history]);
    expect(await snapshot(d.id)).toEqual(before);
  });
});

describe('a successor that is not available', () => {
  it('a dropped requirement has no successor to use', async () => {
    const gone = await agreed(p.commerceProject, 'Export orders as CSV.');
    const other = await agreed(p.commerceProject, 'Show order totals.');
    const d = await draft(
      [gone.id, other.id],
      [{ key: 'csv', title: 'CSV', requirements: [gone.key] }],
    );
    await drop(gone.id);
    const fresh = await getDraft(d.id);
    expect(fresh.requirements.find((r) => r.id === gone.id)?.replacedBy).toBeNull();
    const r = await remap(dave, d, fresh.version, {
      predecessorId: gone.id,
      successorId: other.id,
      taskKeys: ['csv'],
    }).expect(409);
    expect(r.body.code).toBe('plan_requirement_unavailable');
    expect(await amendments(d.id)).toBe(0);
  });

  it('a same-key requirement of another project is not the successor', async () => {
    const prev = await agreed(p.commerceProject, 'Filter orders by status.');
    const d = await draft(
      [prev.id],
      [{ key: 'filter', title: 'Filter', requirements: [prev.key] }],
    );
    const succ = await agree(alice, h, await replace(prev.id, 'Filter orders by status and date.'));
    // An agreed analytics requirement with the very same key as the successor.
    let twin: ReturnType<typeof Requirement.parse> | null = null;
    for (let i = 0; i < 40 && !twin; i += 1) {
      const r = await requirement(alice, h, p.analyticsProject, `Analytics ${i}`);
      if (r.key === succ.key) twin = await agree(alice, h, r);
    }
    expect(twin?.key).toBe(succ.key);
    const fresh = await getDraft(d.id);
    const r = await remap(dave, d, fresh.version, {
      predecessorId: prev.id,
      successorId: twin!.id,
      taskKeys: ['filter'],
    }).expect(409);
    expect(r.body.code).toBe('plan_requirement_unavailable');
    expect(await amendments(d.id)).toBe(0);
    // The database refuses such a record too.
    await expect(
      db.su.query(
        `INSERT INTO plan_draft_requirement_amendments (tenant_id, company_id, draft_id, draft_version,
           predecessor_id, successor_id, successor_key, successor_version, successor_statement,
           task_keys, created_by)
         SELECT tenant_id, company_id, id, version, $2, $3, $4, $5, $6, ARRAY['filter'], created_by
           FROM plan_drafts WHERE id = $1`,
        [d.id, prev.id, twin!.id, twin!.key, twin!.version, twin!.statement],
      ),
    ).rejects.toThrow(/agreed successor of the predecessor/);
  });
});

describe('concurrency', () => {
  it('two editors at the same version: one remap wins, the other is told it is stale', async () => {
    const prev = await agreed(p.commerceProject, 'Sort orders by total.');
    const d = await draft(
      [prev.id],
      [
        { key: 'one', title: 'One', requirements: [prev.key] },
        { key: 'two', title: 'Two', requirements: [prev.key] },
      ],
    );
    const succ = await agree(alice, h, await replace(prev.id, 'Sort orders by total or date.'));
    const v = (await getDraft(d.id)).version;
    const rs = await Promise.all([
      remap(dave, d, v, { predecessorId: prev.id, successorId: succ.id, taskKeys: ['one'] }),
      remap(alice, d, v, { predecessorId: prev.id, successorId: succ.id, taskKeys: ['two'] }),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 412]);
    expect(await amendments(d.id)).toBe(1);
    const after = await getDraft(d.id);
    expect(after.version).toBe(v + 1);
    const moved = after.amendments[0]!.taskKeys[0]!;
    const stayed = moved === 'one' ? 'two' : 'one';
    expect(mapping(after)[moved]).toEqual([succ.id]);
    expect(mapping(after)[stayed]).toEqual([prev.id]);
  });

  it('a second supersession racing the apply: the refused apply creates no task and no link', async () => {
    const prev = await agreed(p.commerceProject, 'Show order status.');
    const d0 = await draft(
      [prev.id],
      [{ key: 'status', title: 'Status', requirements: [prev.key] }],
    );
    const succ = await agree(alice, h, await replace(prev.id, 'Show order status with history.'));
    const d = PlanDraft.parse(
      (
        await remap(dave, d0, (await getDraft(d0.id)).version, {
          predecessorId: prev.id,
          successorId: succ.id,
          taskKeys: ['status'],
        }).expect(200)
      ).body,
    );
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE requirements SET status = 'superseded' WHERE id = $1`, [succ.id]);
      const pending = apply(d.id, d.version).then((r) => r);
      await new Promise((res) => setTimeout(res, 500));
      const locked = await db.su.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(locked.rows[0]!.n).toBeGreaterThan(0);
      await c.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('plan_requirement_unavailable');
      expect(r.body.detail).toContain(succ.key);
    } finally {
      await c.end();
    }
    expect(await created(d.id)).toBe(0);
    expect(await links(d.id)).toEqual([]);
    const after = await getDraft(d.id);
    expect(after.status).toBe('ready');
    expect(after.amendments[0]?.successorCurrentStatus).toBe('superseded');
  });

  it('a supersession of the successor racing the remap is ordered with it', async () => {
    const prev = await agreed(p.commerceProject, 'Show order notes.');
    const d = await draft([prev.id], [{ key: 'notes', title: 'Notes', requirements: [prev.key] }]);
    const succ = await agree(alice, h, await replace(prev.id, 'Show order notes and authors.'));
    const v = (await getDraft(d.id)).version;
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE requirements SET status = 'superseded' WHERE id = $1`, [succ.id]);
      const pending = remap(dave, d, v, {
        predecessorId: prev.id,
        successorId: succ.id,
        taskKeys: ['notes'],
      }).then((r) => r);
      await new Promise((res) => setTimeout(res, 500));
      await c.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('plan_requirement_unavailable');
    } finally {
      await c.end();
    }
    expect(await amendments(d.id)).toBe(0);
    expect(mapping(await getDraft(d.id)).notes).toEqual([prev.id]);
  });
});
