import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, RequirementTrace, TaskDetail } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Workflow acceptance receipts through capability publication (ADR-0073, ADR-0080). The provider
 * team's owner publishes; the delivery accepts the provider task on their authority unless a
 * different reviewer is named or a design re-review is outstanding. Real PostgreSQL, Keycloak
 * and Temporal. Only the provider task reaching review (a run's job) is arranged directly.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let alice: ApiClient; // owner: the provider decider who publishes
let carol: ApiClient; // admin: named as a different reviewer
let dave: ApiClient; // member: the consumer team's requester
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
let n = 0;

/** A capability request in provider review whose provider task is in review. */
async function prepared() {
  n += 1;
  const consumer = (
    await dave
      .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: `Show refunds ${n}` }, h)
      .expect(201)
  ).body.id as string;
  let cr = (
    await dave
      .post(
        `/v1/companies/${p.company}/capability-requests`,
        {
          requesterProjectId: p.analyticsProject,
          consumerApplicationId: p.analyticsApp,
          providerApplicationId: p.commerceApp,
          title: `Refund totals ${n}`,
          requestedOutcome: 'Orders expose refunds.',
          acceptanceCriteria: ['Refunds are returned'],
          inspectedVersionIds: [p.ordersV1],
          gapEvidence: 'No refund data in 1.0.0.',
          targetEnvironment: 'staging',
          dataClassification: 'internal',
          blockedTaskIds: [consumer],
        },
        h,
      )
      .expect(201)
  ).body as { id: string; version: number; providerTaskId: string };
  for (const action of ['triage', 'accept', 'start', 'submit_review'])
    cr = (
      await alice
        .post(
          `/v1/capability-requests/${cr.id}/actions`,
          { action, reason: action },
          ifm(cr.version),
        )
        .expect(200)
    ).body;
  const task = cr.providerTaskId;
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [task, s]);
  return { cr, task };
}
const deliver = (cr: { id: string; version: number }, who = rustAlice) =>
  who.post(
    `/v1/capability-requests/${cr.id}/delivery`,
    { interfaceVersionId: p.ordersV1, providerEvidenceIds: [ids.evidence], reason: 'Published' },
    ifm(cr.version),
  );
const detail = async (id: string, who = alice) =>
  TaskDetail.parse((await who.get(`/v1/tasks/${id}`, h).expect(200)).body);
const receipts = async (taskId: string) =>
  (
    await db.su.query<Record<string, unknown>>(
      'SELECT * FROM task_acceptance_receipts WHERE task_id = $1',
      [taskId],
    )
  ).rows;
const edit = async (taskId: string, body: Record<string, unknown>) => {
  const d = await detail(taskId);
  return alice.patch(`/v1/tasks/${taskId}`, body, ifm(d.task.version));
};

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db, { taskQueue: `test-delivery-receipts-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'delivery-receipts');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'delivery-receipts-other') };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id;
  ids.evidence = (
    await db.su.query<{ id: string }>(`SELECT id FROM evidence_records WHERE subject_id = $1`, [
      p.ordersV1,
    ])
  ).rows[0]!.id;
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('capability publication writes one workflow receipt (ADR-0073, ADR-0080)', () => {
  it('an eligible provider task is accepted with a workflow receipt, the same in task detail and trace', async () => {
    const { cr, task } = await prepared();
    const before = await detail(task);
    await deliver(cr).expect(200);

    const d = await detail(task);
    expect(d.task.state).toBe('accepted');
    expect(d.acceptance).toMatchObject({
      kind: 'workflow',
      acceptedBy: ids.alice,
      reason: 'provider delivery verified and published',
      taskVersion: before.task.version,
      taskTitle: before.task.title,
      acceptanceCriteria: before.task.acceptanceCriteria,
      reviewBasis: null,
      reviewedRunId: null,
      evidenceBasis: 'not_stated',
      evidence: [],
      pullRequestSelection: 'not_stated',
      pullRequest: null,
    });
    expect(d.acceptance!.transitionId).toBe(
      d.transitions.findLast((x) => x.toState === 'accepted')!.id,
    );
    const rows = await receipts(task);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: 'capability_delivery',
      reviewer_id: ids.alice,
      review_basis: null,
      task_version: before.task.version,
    });

    const req = (
      await alice
        .post(`/v1/projects/${p.commerceProject}/requirements`, { statement: 'Refunds exposed' }, h)
        .expect(201)
    ).body.id as string;
    await alice
      .post(`/v1/requirements/${req}/links`, { subjectType: 'task', subjectId: task }, h)
      .expect(201);
    const tr = RequirementTrace.parse(
      (await dave.get(`/v1/requirements/${req}/trace`, h).expect(200)).body,
    );
    expect(tr.tasks.find((x) => x.id === task)!.acceptance).toEqual({
      kind: 'workflow',
      acceptedAt: d.acceptance!.acceptedAt,
      acceptedBy: ids.alice,
      taskVersion: before.task.version,
      evidenceBasis: 'not_stated',
      citedEvidenceIds: [],
      transitionId: d.acceptance!.transitionId,
      citation: 'workflow',
      citedEvidence: [],
      // ADR-0105: a workflow acceptance records no criterion assessment.
      criterionAssessments: null,
      criterionCoverage: { state: 'not_recorded', criteria: 0, supported: 0, unassessed: 0 },
      pullRequestNumber: null,
      pullRequestHeadSha: null,
      pullRequestSelection: 'not_stated',
    });
    expect(tr.acceptanceCitations).toMatchObject({ acceptedTasks: 1, acceptedByWorkflow: 1 });

    // Another tenant sees neither the task, its receipt nor the trace.
    await bob.get(`/v1/tasks/${task}`, bh).expect(404);
    await bob.get(`/v1/tasks/${task}`, h).expect(404);
    await bob.get(`/v1/requirements/${req}/trace`, bh).expect(404);
    // A retried publication is refused (the request moved on) and writes no second receipt.
    await deliver(cr).expect(412);
    const fresh = (await alice.get(`/v1/capability-requests/${cr.id}`, h).expect(200)).body;
    await deliver(fresh).expect(409);
    expect(await receipts(task)).toHaveLength(1);
  });

  it('a different named reviewer keeps the provider task in review: published, no receipt', async () => {
    const { cr, task } = await prepared();
    await edit(task, { reviewerUserId: ids.carol }).then((r) => expect(r.status).toBe(200));
    const res = await deliver(cr).expect(200);
    expect(res.body.state).toBe('published');
    const d = await detail(task);
    expect(d.task.state).toBe('in_review');
    expect(d.acceptance).toBeNull();
    expect(await receipts(task)).toEqual([]);
  });

  it('a criteria edit racing publication leaves a receipt of exactly the version it moved', async () => {
    const { cr, task } = await prepared();
    const v = (await detail(task)).task.version;
    const [pub, ed] = await Promise.all([
      deliver(cr).then((r) => r),
      alice
        .patch(`/v1/tasks/${task}`, { acceptanceCriteria: ['Refunds and fees returned'] }, ifm(v))
        .then((r) => r),
    ]);
    expect(pub.status).toBe(200);
    const d = await detail(task);
    expect(d.task.state).toBe('accepted');
    const rows = await receipts(task);
    expect(rows).toHaveLength(1);
    // The receipt names the version the acceptance moved, and the criteria of that version.
    expect(rows[0]!.task_version).toBe(d.task.version - 1);
    if (ed.status === 200) {
      expect(rows[0]!.acceptance_criteria).toEqual(['Refunds and fees returned']);
      expect(rows[0]!.task_version).toBe(v + 1);
    } else {
      // Publication won: the edit was made against a version that no longer exists.
      expect([409, 412]).toContain(ed.status);
      expect(rows[0]!.acceptance_criteria).toEqual(d.task.acceptanceCriteria);
      expect(rows[0]!.task_version).toBe(v);
    }
    expect(d.acceptance!.acceptanceCriteria).toEqual(rows[0]!.acceptance_criteria);
  });

  it('a reviewer reassignment racing publication either holds the task or loses, never both', async () => {
    for (let i = 0; i < 2; i += 1) {
      const { cr, task } = await prepared();
      const v = (await detail(task)).task.version;
      const [pub, ed] = await Promise.all([
        deliver(cr).then((r) => r),
        alice.patch(`/v1/tasks/${task}`, { reviewerUserId: ids.carol }, ifm(v)).then((r) => r),
      ]);
      expect(pub.status).toBe(200);
      const d = await detail(task);
      const rows = await receipts(task);
      if (ed.status === 200) {
        // The reassignment was seen by the reviewer check: carol accepts, not the delivery.
        expect(d.task.reviewerUserId).toBe(ids.carol);
        expect(d.task.state).toBe('in_review');
        expect(rows).toEqual([]);
      } else {
        expect([409, 412]).toContain(ed.status);
        expect(d.task.reviewerUserId).toBeNull();
        expect(d.task.state).toBe('accepted');
        expect(rows).toHaveLength(1);
        expect(rows[0]!.task_version).toBe(v);
      }
      // Retrying the publication never adds a receipt.
      const fresh = (await alice.get(`/v1/capability-requests/${cr.id}`, h).expect(200)).body;
      await deliver(fresh).expect(409);
      expect((await receipts(task)).length).toBeLessThanOrEqual(1);
      await bob.get(`/v1/tasks/${task}`, bh).expect(404);
    }
  });

  it('publication waits for an in-flight edit of the provider task and receipts the edited version', async () => {
    const { cr, task } = await prepared();
    const v = (await detail(task)).task.version;
    // Hold the provider task row as an in-flight edit would; publication must wait for it.
    await db.su.query('BEGIN');
    await db.su.query(
      `UPDATE tasks SET acceptance_criteria = '["Edited while publishing"]' WHERE id = $1`,
      [task],
    );
    const pending = deliver(cr).then((r) => r);
    await new Promise((r) => setTimeout(r, 300));
    await db.su.query('COMMIT');
    expect((await pending).status).toBe(200);
    const rows = await receipts(task);
    expect(rows).toHaveLength(1);
    // The receipt is of the edited version, the one the delivery moved.
    expect(rows[0]!.acceptance_criteria).toEqual(['Edited while publishing']);
    expect(rows[0]!.task_version).toBe(v + 1);
    expect((await detail(task)).task.version).toBe(v + 2);
  });
});
