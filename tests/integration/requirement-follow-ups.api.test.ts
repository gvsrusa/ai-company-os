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
  InvitationCreated,
  Requirement,
  RequirementCarryForward,
  RequirementSupersedeResult,
  RequirementTrace,
  Task,
  TaskDetail,
  TaskFollowUp,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0126: a task of a replaced requirement that already ran, is authorized to run, or was
 * accepted cannot be carried forward. On the agreed successor the founder creates a fresh
 * backlog task for it instead, from a title and criteria they confirmed. One version-checked,
 * idempotent transaction creates the task, links it to the successor and records which task it
 * follows; nothing the original task recorded (runs, evidence, acceptance) moves.
 * Real Keycloak users and PostgreSQL with RLS; the acceptance goes through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member: creates follow-ups
let carol: ApiClient; // auditor: reads only
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let aliceId: string;
let daveId: string;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const digest = (c: string) => `sha256:${c.repeat(64)}`;
type Req = ReturnType<typeof Requirement.parse>;

const requirement = async (statement: string, project = p.commerceProject) =>
  Requirement.parse(
    (await alice.post(`/v1/projects/${project}/requirements`, { statement }, h).expect(201)).body,
  );
const agree = async (r: { id: string; version: number }) =>
  Requirement.parse(
    (
      await alice
        .patch(`/v1/requirements/${r.id}`, { status: 'agreed' }, ifm(r.version))
        .expect(200)
    ).body,
  );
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
const newTask = async (title: string, project = p.commerceProject, extra = {}) =>
  Task.parse(
    (await alice.post(`/v1/projects/${project}/tasks`, { title, ...extra }, h).expect(201)).body,
  );
const link = (req: string, task: string) =>
  alice
    .post(`/v1/requirements/${req}/links`, { subjectType: 'task', subjectId: task }, h)
    .expect(201);
/** Sets a task's state directly (what only a run or the review flow produces). */
async function force(taskId: string, state: string) {
  await db.su.query(`SET session_replication_role = replica`);
  try {
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, state]);
  } finally {
    await db.su.query(`SET session_replication_role = DEFAULT`);
  }
}
/** A task accepted through the public API, with cited evidence and an assessed criterion. */
async function acceptedTask(title: string) {
  const t = await newTask(title, p.commerceProject, {
    description: 'Original description',
    acceptanceCriteria: ['Totals are shown'],
  });
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  await db.su.query(`UPDATE tasks SET state = 'running' WHERE id = $1`, [t.id]);
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  const version = TaskDetail.parse((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body).task
    .version;
  const ev = (
    await db.su.query<{ id: string }>(
      `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, content_sha256, summary, verifier_id)
       VALUES ($1,$2,'task',$3,'ci_check','github',$4,'{"conclusion":"success"}',$5) RETURNING id`,
      [tenant, p.company, t.id, digest('b'), aliceId],
    )
  ).rows[0]!.id;
  await dave
    .post(
      `/v1/tasks/${t.id}/transitions`,
      {
        to: 'accepted',
        reason: 'Looks right',
        evidenceIds: [ev],
        criterionAssessments: [
          {
            position: 0,
            criterion: 'Totals are shown',
            assessment: 'supported',
            evidenceIds: [ev],
          },
        ],
      },
      ifm(version),
    )
    .expect(200);
  return t.id;
}
const followUp = (
  id: string,
  version: number,
  body: Record<string, unknown>,
  opts: { as?: ApiClient; key?: string; th?: Record<string, string>; original?: boolean } = {},
) =>
  (opts.original ? (opts.as ?? dave) : (opts.as ?? dave).at(native.publicUrl)).post(
    `/v1/requirements/${id}/follow-ups`,
    body,
    {
      ...(opts.th ?? h),
      'If-Match': `"${version}"`,
      ...(opts.key ? { 'Idempotency-Key': opts.key } : {}),
    },
  );
const view = async (id: string, as: ApiClient = alice) =>
  RequirementCarryForward.parse(
    await compareApiRead(as.at(native.publicUrl), as, `/v1/requirements/${id}/carry-forward`, h),
  );
const linksOf = async (taskId: string) =>
  (
    await db.su.query<{ key: string }>(
      `SELECT r.key FROM requirement_links l JOIN requirements r ON r.id = l.requirement_id
        WHERE l.subject_type = 'task' AND l.subject_id = $1 ORDER BY r.seq`,
      [taskId],
    )
  ).rows.map((r) => r.key);
const taskCount = async () =>
  Number(
    (
      await db.su.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM tasks WHERE tenant_id = $1`,
        [tenant],
      )
    ).rows[0]!.n,
  );
const followUpRows = async (successor: string) =>
  (await db.su.query(`SELECT * FROM task_follow_ups WHERE requirement_id = $1`, [successor])).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue: `test-follow-ups-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'follow-ups');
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
  bobTenant = await createTenant(bob, 'follow-ups-other');
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('a follow-up task for work that can no longer be carried forward', () => {
  let old: Req;
  let next: Req;
  let accepted: string;
  let running: string;
  let fresh: string;
  let foreign: string;
  let unrelated: string;

  beforeAll(async () => {
    old = await agree(await requirement('Show order totals.'));
    accepted = await acceptedTask('Show totals');
    running = (await newTask('Totals export')).id;
    fresh = (await newTask('Totals tooltip')).id;
    foreign = (await newTask('Totals report', p.analyticsProject)).id;
    unrelated = (await newTask('Unrelated work')).id;
    for (const t of [accepted, running, fresh, foreign]) await link(old.id, t);
    await force(running, 'running');
    next = await replace(old.id, 'Show order totals with tax.');
  });

  it('a draft successor cannot take a follow-up yet', async () => {
    const r = await followUp(next.id, next.version, {
      predecessorTaskId: accepted,
      title: 'Show totals with tax',
    }).expect(409);
    expect(r.body.code).toBe('requirement_successor_unavailable');
    expect(r.body.detail).toContain('is draft');
    next = await agree(next);
    const v = await view(next.id);
    const c = v.candidates.find((x) => x.taskId === accepted)!;
    // What the form starts from: the original task and its receipt, for reference.
    expect(c).toMatchObject({
      eligibility: 'task_state',
      description: 'Original description',
      acceptanceCriteria: ['Totals are shown'],
      followUp: null,
    });
    expect(c.acceptance).toMatchObject({ kind: 'recorded', acceptedBy: daveId });
    expect(c.acceptance!.citedEvidenceIds).toHaveLength(1);
    expect(v.followUps).toEqual([]);
  });

  it('refuses the wrong role, another tenant, a stale or missing version and bad input', async () => {
    const before = await taskCount();
    const body = { predecessorTaskId: accepted, title: 'Show totals with tax' };
    await followUp(next.id, next.version, body, { as: carol }).expect(403);
    await followUp(next.id, next.version, body, {
      as: bob,
      th: { 'X-Tenant-Id': bobTenant },
    }).expect(404);
    expect((await followUp(next.id, next.version - 1, body).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    await dave.post(`/v1/requirements/${next.id}/follow-ups`, body, h).expect(428);
    await followUp(next.id, next.version, { ...body, title: '  ' }).expect(400);
    await followUp(next.id, next.version, { ...body, projectId: p.analyticsProject }).expect(400);
    await followUp(next.id, next.version, { ...body, predecessorTaskId: 'x' }).expect(400);
    await followUp(next.id, next.version, {
      ...body,
      acceptanceCriteria: Array.from({ length: 21 }, (_, i) => `c${i}`),
    }).expect(400);
    // An unknown id, a task never linked to the predecessor, an unstarted task (carry it
    // forward instead) and a task of another project are all refused.
    for (const [task, says] of [
      [randomUUID(), 'Not a task linked'],
      [unrelated, 'Not a task linked'],
      [fresh, 'carry it forward'],
      [foreign, 'another project'],
    ] as const) {
      const r = await followUp(next.id, next.version, { ...body, predecessorTaskId: task }).expect(
        409,
      );
      expect(r.body.code).toBe('follow_up_source_ineligible');
      expect(r.body.detail).toContain(says);
      expect(r.body.errors).toEqual([expect.objectContaining({ path: 'predecessorTaskId' })]);
    }
    expect(await taskCount()).toBe(before);
    expect(await followUpRows(next.id)).toEqual([]);
  });

  it('creates a fresh backlog task from what the founder confirmed; history stays with the original', async () => {
    const before = await taskCount();
    const key = randomUUID();
    const body = {
      predecessorTaskId: accepted,
      title: 'Show totals with tax',
      description: 'Edited for the new requirement',
      acceptanceCriteria: ['Totals include tax', 'Tax rate is shown'],
    };
    const res = await followUp(next.id, next.version, body, { key }).expect(201);
    const f = TaskFollowUp.parse(res.body);
    expect(f).toMatchObject({
      predecessorTaskId: accepted,
      requirementId: next.id,
      requirementVersion: next.version,
      predecessorRequirementId: old.id,
      taskTitle: 'Show totals with tax',
      createdBy: daveId,
    });
    const t = TaskDetail.parse((await alice.get(`/v1/tasks/${f.taskId}`, h).expect(200)).body).task;
    expect(t).toMatchObject({
      projectId: p.commerceProject,
      state: 'proposed',
      title: 'Show totals with tax',
      description: 'Edited for the new requirement',
      acceptanceCriteria: ['Totals include tax', 'Tax rate is shown'],
      repositoryId: null,
      reviewerUserId: null,
    });
    // Nothing that belongs to the original task was copied.
    const copied = await db.su.query<{ runs: number; intents: number; ev: number; rc: number }>(
      `SELECT (SELECT count(*)::int FROM agent_runs WHERE task_id = $1) AS runs,
              (SELECT count(*)::int FROM task_run_intents WHERE task_id = $1) AS intents,
              (SELECT count(*)::int FROM evidence_records WHERE subject_id = $1) AS ev,
              (SELECT count(*)::int FROM task_acceptance_receipts WHERE task_id = $1) AS rc`,
      [f.taskId],
    );
    expect(copied.rows[0]).toEqual({ runs: 0, intents: 0, ev: 0, rc: 0 });
    // One link each: the new task to the successor, the original stays with the predecessor.
    expect(await linksOf(f.taskId)).toEqual([next.key]);
    expect(await linksOf(accepted)).toEqual([old.key]);
    const succ = await traceOf(next.id);
    expect(succ.tasks.map((x) => x.id)).toEqual([f.taskId]);
    expect(succ.status).toBe('unverified');
    expect(succ.criterionCoverage.acceptances).toBe(0);
    expect(succ.criterionCoverage.criteriaSupported).toBe(0);
    expect(succ.acceptanceCitations.acceptedTasks).toBe(0);
    // The original keeps its acceptance on the predecessor's trace.
    const prev = await traceOf(old.id);
    expect(prev.tasks.find((x) => x.id === accepted)!.acceptance).not.toBeNull();
    expect(prev.criterionCoverage.acceptances).toBe(1);
    // The view shows the follow-up next to the task it follows.
    const v = await view(next.id, carol);
    expect(v.candidates.find((c) => c.taskId === accepted)!.followUp).toEqual({
      taskId: f.taskId,
      title: 'Show totals with tax',
    });
    expect(v.followUps).toEqual([f]);
    const audit = await db.su.query(
      `SELECT action, actor_id, event_metadata FROM audit_events
        WHERE action IN ('requirement.task_followed_up', 'task.created') AND
              (resource_id = $1 OR resource_id = $2) ORDER BY created_at, action`,
      [next.id, f.taskId],
    );
    expect(audit.rows).toEqual([
      expect.objectContaining({
        action: 'requirement.task_followed_up',
        actor_id: daveId,
        event_metadata: expect.objectContaining({
          predecessorTaskId: accepted,
          taskId: f.taskId,
          successorVersion: next.version,
        }),
      }),
      expect.objectContaining({ action: 'task.created', actor_id: daveId }),
    ]);
    // Replayed with its key: the same task; without it, refused. One task, one link.
    const replay = await followUp(next.id, next.version, body, { key, original: true }).expect(201);
    expect(replay.body).toEqual(res.body);
    const again = await followUp(next.id, next.version, body).expect(409);
    expect(again.body.code).toBe('follow_up_source_ineligible');
    expect(again.body.detail).toContain('already has a follow-up');
    expect(await taskCount()).toBe(before + 1);
    expect(await followUpRows(next.id)).toHaveLength(1);
    expect(await linksOf(f.taskId)).toEqual([next.key]);
    // The same key with another body is not a replay.
    await followUp(next.id, next.version, { ...body, title: 'Other' }, { key }).expect(422);
  });

  it('a running task can be followed up too; the record is immutable and the database refuses bad ones', async () => {
    const f = TaskFollowUp.parse(
      (
        await followUp(next.id, next.version, {
          predecessorTaskId: running,
          title: 'Export totals with tax',
        }).expect(201)
      ).body,
    );
    await expect(
      db.su.query(`UPDATE task_follow_ups SET created_by = $2 WHERE id = $1`, [f.id, aliceId]),
    ).rejects.toThrow();
    await expect(
      db.su.query(`DELETE FROM task_follow_ups WHERE id = $1`, [f.id]),
    ).rejects.toThrow();
    // A follow-up of an unstarted task, or one whose new task is not linked to the successor.
    const loose = await newTask('Loose');
    for (const [source, task] of [
      [fresh, loose.id],
      [unrelated, loose.id],
    ])
      await expect(
        db.su.query(
          `INSERT INTO task_follow_ups (tenant_id, company_id, project_id, task_id, predecessor_task_id,
             requirement_id, requirement_version, predecessor_requirement_id, created_by)
           SELECT r.tenant_id, r.company_id, r.project_id, $3, $4, r.id, r.version, r.replaces_id, $5
             FROM requirements r WHERE r.id = $1 AND r.replaces_id = $2`,
          [next.id, old.id, task, source, aliceId],
        ),
      ).rejects.toThrow(/cannot be carried forward/);
    await link(next.id, loose.id);
    await expect(
      db.su.query(
        `INSERT INTO task_follow_ups (tenant_id, company_id, project_id, task_id, predecessor_task_id,
           requirement_id, requirement_version, predecessor_requirement_id, created_by)
         SELECT r.tenant_id, r.company_id, r.project_id, $2, $3, r.id, r.version - 1, r.replaces_id, $4
           FROM requirements r WHERE r.id = $1`,
        [next.id, loose.id, accepted, aliceId],
      ),
    ).rejects.toThrow(/agreed successor/);
  });
});

describe('the successor must be the agreed, immediate successor', () => {
  it('a second supersession of the successor that commits first refuses the follow-up, all or nothing', async () => {
    const prev = await agree(await requirement('Show order notes.'));
    const t = (await newTask('Notes')).id;
    await link(prev.id, t);
    await force(t, 'accepted');
    const succ = await agree(await replace(prev.id, 'Show order notes and authors.'));
    const before = await taskCount();
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM requirements WHERE id = $1 FOR UPDATE`, [succ.id]);
      const pending = followUp(succ.id, succ.version, {
        predecessorTaskId: t,
        title: 'Notes with authors',
      }).then((r) => r);
      await new Promise((res) => setTimeout(res, 500));
      const waiting = await db.su.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(waiting.rows[0]!.n).toBeGreaterThan(0);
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
    expect(await taskCount()).toBe(before);
    expect(await followUpRows(succ.id)).toEqual([]);
    expect(await linksOf(t)).toEqual([prev.key]);
    const now = (await traceOf(succ.id)).requirement;
    const r = await followUp(succ.id, now.version, {
      predecessorTaskId: t,
      title: 'Notes with authors',
    }).expect(409);
    expect(r.body.code).toBe('requirement_successor_unavailable');
  });

  it('a dropped requirement and a requirement that replaces none take no follow-ups', async () => {
    const gone = await agree(await requirement('Export orders as CSV.'));
    const t = (await newTask('CSV')).id;
    await link(gone.id, t);
    await force(t, 'accepted');
    await alice
      .post(
        `/v1/requirements/${gone.id}/supersede`,
        { kind: 'drop', reason: 'No longer needed' },
        ifm((await traceOf(gone.id)).requirement.version),
      )
      .expect(200);
    const dropped = (await traceOf(gone.id)).requirement;
    const body = { predecessorTaskId: t, title: 'CSV again' };
    const r = await followUp(gone.id, dropped.version, body).expect(409);
    expect(r.body.code).toBe('requirement_successor_unavailable');
    const plain = await agree(await requirement('Show order totals by month.'));
    const r2 = await followUp(plain.id, plain.version, body).expect(409);
    expect(r2.body.code).toBe('requirement_successor_unavailable');
    expect((await view(plain.id)).followUps).toEqual([]);
    expect(await linksOf(t)).toEqual([gone.key]);
  });
});
