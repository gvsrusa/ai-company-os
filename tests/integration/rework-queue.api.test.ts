import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AgentRun,
  InvitationCreated,
  MemberList,
  Task,
  TaskDetail,
  WorkQueuePage,
} from '@aicos/contracts';
import { WorkQueueService } from '../reference-api/src/operations/work-queue.service.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0112: requested rework in the work queue. A successful run sent back for changes (in
 * review → ready) waits, as `rework_requested`, for whoever should start its replacement run:
 * the reviewed run's initiator, else the task's creator, else owners and admins, while they
 * hold `run.start`. Real PostgreSQL with RLS, Keycloak tokens and Temporal; no worker listens on
 * the task queue, so a started run stays queued. A second API whose Temporal address answers
 * nothing makes a dispatch refusal. What only a run produces (it succeeding and its task
 * reaching review, evidence it records) is arranged directly; every decision under test goes
 * through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let apiDown: TestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let daveDown: ApiClient; // dave, through the API whose dispatch is refused
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let agent: Agent;
const ids: Record<string, string> = {};
const taskQueue = `test-rework-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

async function task(title: string, who = alice): Promise<Task> {
  return Task.parse(
    (
      await who
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: ['Done'] },
          h,
        )
        .expect(201)
    ).body,
  );
}
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
async function ready(id: string, who = alice) {
  const v = (await detail(id)).task.version;
  await who.post(`/v1/tasks/${id}/transitions`, { to: 'ready', reason: 'go' }, ifm(v)).expect(200);
}
const startRun = (taskId: string, who: ApiClient) =>
  who.post(
    `/v1/tasks/${taskId}/runs`,
    { agentId: agent.id },
    { ...h, 'Idempotency-Key': randomUUID() },
  );
/** What the worker records when a run finishes: the run succeeds and its task goes to review. */
async function finish(runId: string, taskId: string) {
  await db.su.query(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
    [runId],
  );
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [taskId]);
}
/** A task `creator` made, whose run `starter` started, now waiting for review. */
async function reviewed(title: string, creator: ApiClient, starter: ApiClient) {
  const t = await task(title, creator);
  await ready(t.id, creator);
  const run = AgentRun.parse((await startRun(t.id, starter).expect(202)).body);
  await finish(run.id, t.id);
  return { id: t.id, run: run.id };
}
async function rework(taskId: string, who: ApiClient, body: Record<string, unknown> = {}) {
  const v = (await detail(taskId)).task.version;
  await who
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'ready', reason: 'Totals are wrong for partial refunds', ...body },
      ifm(v),
    )
    .expect(200);
  return (await detail(taskId)).transitions.findLast((x) => x.fromState === 'in_review')!;
}
const queue = async (who: ApiClient, kind = 'rework_requested', t = tenant) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?kind=${kind}&limit=100`)
        .expect(200)
    ).body,
  ).items;
const reworkFor = async (who: ApiClient, taskId: string) =>
  (await queue(who)).find((i) => i.record.id === taskId);
/** Every item about the task in the person's whole queue, whatever its kind. */
const allFor = async (who: ApiClient, taskId: string) =>
  WorkQueuePage.parse(
    (await who.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue?limit=100`).expect(200))
      .body,
  ).items.filter((i) => i.record.id === taskId);

async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}
async function suspend(userId: string) {
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/suspension`,
      { reason: 'Away for a while' },
      { 'If-Match': `"${await memberVersion(userId)}"` },
    )
    .expect(200);
}
async function reinstate(userId: string) {
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/reinstatement`,
      { reason: 'Back on the team' },
      { 'If-Match': `"${await memberVersion(userId)}"` },
    )
    .expect(200);
}
async function evidence(subjectId: string) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, summary, verifier_id)
     VALUES ($1,$2,'run',$3,'ci_check','github','https://github.com/acme/insights/actions/runs/7','{"name":"unit"}',$4) RETURNING id`,
    [tenant, p.company, subjectId, ids.alice],
  );
  return r.rows[0]!.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, { taskQueue });
  apiDown = await startApi(db, { taskQueue, env: { TEMPORAL_ADDRESS: '127.0.0.1:9' } });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  daveDown = await apiDown.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'rework-tenant');
  bobTenant = await createTenant(bob, 'rework-other');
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
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  agent = Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'fixer',
            name: 'Fixer',
            roleTitle: 'Engineer',
            instructions: 'Fix it.',
            allowedTools: ['task_details'],
            modelRoute: 'ollama:qwen3:4b',
          },
          h,
        )
        .expect(201)
    ).body,
  );
}, 120_000);

afterAll(async () => {
  await apiDown?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('requested rework in the work queue (ADR-0112)', () => {
  it('two-person handoff: the reviewer sends it back, the run starter gets one item with the note, evidence and continuation', async () => {
    const r = await reviewed('Partial refunds', dave, dave);
    const ev = await evidence(r.run);
    const x = await rework(r.id, alice, { reviewedRunId: r.run, evidenceIds: [ev] });
    // ADR-0074 pin, arranged as the rework recorded it (the pull request row itself is the
    // engineering stand-in's; only the queue's reading of the pin is under test here).
    const prId = randomUUID();
    await db.su.query(`SET session_replication_role = replica`);
    await db.su.query(
      `INSERT INTO rework_continuations (tenant_id, company_id, task_id, transition_id, pull_request_id, repository_id, pr_number, head_sha, head_branch, base_branch, base_sha, created_by)
       VALUES ($1,$2,$3,$4,$5,gen_random_uuid(),17,'0123456789abcdef0123456789abcdef01234567','aicos/fix','main','fedcba9876543210fedcba9876543210fedcba98',$6)`,
      [tenant, p.company, r.id, x.id, prId, ids.alice],
    );
    await db.su.query(`SET session_replication_role = DEFAULT`);

    const item = await reworkFor(dave, r.id);
    expect(item).toMatchObject({
      kind: 'rework_requested',
      approvalKind: null,
      record: { type: 'task', id: r.id, title: 'Partial refunds' },
      actor: { type: 'you' },
      company: { id: p.company },
      project: { id: p.analyticsProject },
      runId: r.run,
      transitionId: x.id,
      waitingSince: x.createdAt,
      link: { resource: 'task', id: r.id, tab: null, anchor: 'rework' },
      rework: {
        reviewerUserId: ids.alice,
        note: 'Totals are wrong for partial refunds',
        reviewedRunId: r.run,
        agentId: agent.id,
        evidence: [{ id: ev, evidenceType: 'ci_check', origin: 'github' }],
        continueFrom: {
          pullRequestId: prId,
          number: 17,
          headSha: '0123456789abcdef0123456789abcdef01234567',
        },
        dispatchRefused: null,
      },
    });
    expect(item!.routedFrom).toBeUndefined();
    expect(item!.detail).toContain('sent the run you started back for changes');
    // The reviewer (an owner) is not asked to start it, nor is an auditor.
    expect(await reworkFor(alice, r.id)).toBeUndefined();
    expect(await reworkFor(carol, r.id)).toBeUndefined();
    // Unfiltered, the task is in dave's queue once.
    expect((await allFor(dave, r.id)).map((i) => i.kind)).toEqual(['rework_requested']);

    // Repeated reads answer the same and write nothing.
    const audits = async () =>
      Number(
        (await db.su.query(`SELECT count(*) FROM audit_events WHERE tenant_id = $1`, [tenant]))
          .rows[0].count,
      );
    const before = await audits();
    const again = [await reworkFor(dave, r.id), await reworkFor(dave, r.id)];
    expect(again).toEqual([item, item]);
    expect(await audits()).toBe(before);

    // The record lookup the push sender uses gives the same item (ADR-0112).
    const one = await api.app
      .get(WorkQueueService)
      .item({ tenantId: tenant, userId: ids.dave }, 'member', 'rework_requested', r.id);
    expect(one).toEqual(item);

    // Starting the replacement run answers it.
    const run = AgentRun.parse((await startRun(r.id, dave).expect(202)).body);
    expect(run.feedbackTransitionId).toBe(x.id);
    expect(await reworkFor(dave, r.id)).toBeUndefined();
  });

  it('an ordinary Ready task, and a rework whose run already started, are never rework', async () => {
    const t = await task('Plain ready');
    await ready(t.id);
    expect(await reworkFor(alice, t.id)).toBeUndefined();
    expect(await reworkFor(dave, t.id)).toBeUndefined();
    // A rework answered by its run, which failed and was retried: Ready again, not rework.
    const r = await reviewed('Answered rework', dave, dave);
    await rework(r.id, alice, { reviewedRunId: r.run });
    const next = AgentRun.parse((await startRun(r.id, dave).expect(202)).body);
    await db.su.query(
      `UPDATE agent_runs SET state = 'failed', outcome = 'failed', failure_reason = 'boom', ended_at = now() WHERE id = $1`,
      [next.id],
    );
    await db.su.query(`UPDATE tasks SET state = 'failed' WHERE id = $1`, [r.id]);
    await ready(r.id, dave);
    expect((await detail(r.id)).task.state).toBe('ready');
    expect(await reworkFor(dave, r.id)).toBeUndefined();
    expect(await reworkFor(alice, r.id)).toBeUndefined();
  });

  it('without a reviewed run it goes to the task creator', async () => {
    const r = await reviewed('No run named', dave, alice);
    const x = await rework(r.id, alice);
    expect(x.reviewedRunId).toBeNull();
    const item = await reworkFor(dave, r.id);
    expect(item).toMatchObject({
      actor: { type: 'you' },
      runId: null,
      transitionId: x.id,
      rework: { reviewedRunId: null, agentId: null, evidence: [], continueFrom: null },
    });
    expect(item!.detail).toContain('No reviewed run was named');
    // Alice started the run but no run was named: she is not asked.
    expect(await reworkFor(alice, r.id)).toBeUndefined();
  });

  it('a suspended initiator: to the creator, then to owners and admins, and back on reinstatement', async () => {
    // Alice created it; dave started the run and also reviewed it (alice may not review hers).
    const a = await reviewed('Suspended starter, creator steps in', alice, dave);
    await rework(a.id, dave, { reviewedRunId: a.run });
    // Dave created it and started it; alice reviewed it.
    const b = await reviewed('Suspended starter and creator', dave, dave);
    await rework(b.id, alice, { reviewedRunId: b.run });
    expect(await reworkFor(dave, a.id)).toMatchObject({ actor: { type: 'you' } });
    expect(await reworkFor(alice, a.id)).toBeUndefined();

    await suspend(ids.dave);
    try {
      const toCreator = await reworkFor(alice, a.id);
      expect(toCreator).toMatchObject({ actor: { type: 'you' } });
      expect(toCreator!.routedFrom).toBeUndefined();
      expect(toCreator!.detail).toContain(
        'The person who started the reviewed run is suspended, so it falls to you as the task',
      );
      const stranded = await reworkFor(alice, b.id);
      expect(stranded).toMatchObject({
        actor: { type: 'role', role: 'admin' },
        routedFrom: { userId: ids.dave, as: 'run_initiator', reason: 'suspended' },
      });
      expect(stranded!.detail).toContain('falls to admins and owners');
      // The auditor never gets it.
      expect(await reworkFor(carol, b.id)).toBeUndefined();
    } finally {
      await reinstate(ids.dave);
    }
    expect(await reworkFor(dave, a.id)).toMatchObject({ actor: { type: 'you' } });
    expect(await reworkFor(dave, b.id)).toMatchObject({ actor: { type: 'you' } });
    expect(await reworkFor(alice, a.id)).toBeUndefined();
    expect(await reworkFor(alice, b.id)).toBeUndefined();
  });

  it('an initiator demoted to a role that cannot start runs passes it on', async () => {
    const r = await reviewed('Demoted starter', alice, dave);
    await rework(r.id, dave, { reviewedRunId: r.run });
    await db.su.query(
      `UPDATE memberships SET role = 'auditor' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.dave],
    );
    try {
      expect(await reworkFor(dave, r.id)).toBeUndefined();
      const item = await reworkFor(alice, r.id);
      expect(item).toMatchObject({ actor: { type: 'you' } });
      expect(item!.detail).toContain('is in a role that cannot start runs');
    } finally {
      await db.su.query(
        `UPDATE memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, ids.dave],
      );
    }
  });

  it('two people racing to start: one run, no item left', async () => {
    const r = await reviewed('Race to start', alice, dave);
    const x = await rework(r.id, dave, { reviewedRunId: r.run });
    const [a, b] = await Promise.all([startRun(r.id, dave), startRun(r.id, alice)]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    const runs = await db.su.query(`SELECT id FROM agent_runs WHERE feedback_transition_id = $1`, [
      x.id,
    ]);
    expect(runs.rows).toHaveLength(1);
    expect(await reworkFor(dave, r.id)).toBeUndefined();
    expect(await reworkFor(alice, r.id)).toBeUndefined();
  });

  it('a dispatch refusal brings it back once, saying why; the next start answers it', async () => {
    const r = await reviewed('Dispatch refused', alice, dave);
    const x = await rework(r.id, dave, { reviewedRunId: r.run });
    await startRun(r.id, daveDown);
    const refused = await db.su.query<{ outcome: string }>(
      `SELECT outcome FROM agent_runs WHERE feedback_transition_id = $1`,
      [x.id],
    );
    expect(refused.rows).toEqual([{ outcome: 'dispatch_failed' }]);
    expect((await detail(r.id)).task.state).toBe('ready');
    // Exactly one actionable path, in one person's queue.
    const mine = await allFor(dave, r.id);
    expect(mine.map((i) => i.kind)).toEqual(['rework_requested']);
    expect(mine[0]!.transitionId).toBe(x.id);
    expect(mine[0]!.rework!.dispatchRefused).toBeTruthy();
    expect(mine[0]!.detail).toMatch(/^The replacement run did not start: /);
    expect(await allFor(alice, r.id)).toEqual([]);
    // The next start (dispatched) answers it.
    AgentRun.parse((await startRun(r.id, dave).expect(202)).body);
    expect(await allFor(dave, r.id)).toEqual([]);
  });

  it('an actionable failed handoff stands for it: no duplicate', async () => {
    const r = await reviewed('Handoff failed', alice, dave);
    await rework(r.id, dave, { reviewedRunId: r.run });
    expect(await reworkFor(dave, r.id)).toBeDefined();
    const v = (await detail(r.id)).task.version;
    await db.su.query(
      `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, state, created_by, failed_at, failure_code, failure_reason)
       VALUES ($1,$2,$3,$4,$5, now() + interval '1 day', 'failed', $6, now(), 'not_ready', 'The task was not ready.')`,
      [tenant, p.company, r.id, agent.id, v, ids.dave],
    );
    expect((await allFor(dave, r.id)).map((i) => i.kind)).toEqual(['failed_handoff']);
    expect(await reworkFor(dave, r.id)).toBeUndefined();
  });

  it('a newer rework replaces it; cancelling the task removes it', async () => {
    const r = await reviewed('Second round', alice, dave);
    const first = await rework(r.id, dave, { reviewedRunId: r.run });
    expect((await reworkFor(dave, r.id))!.transitionId).toBe(first.id);
    const second = AgentRun.parse((await startRun(r.id, dave).expect(202)).body);
    await finish(second.id, r.id);
    // In review again: a review item, not rework.
    expect((await allFor(dave, r.id)).map((i) => i.kind)).toEqual(['task_review']);
    const again = await rework(r.id, dave, {
      reviewedRunId: second.id,
      reason: 'Still off by one cent',
    });
    const items = (await allFor(dave, r.id)).filter((i) => i.kind === 'rework_requested');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      transitionId: again.id,
      runId: second.id,
      rework: { note: 'Still off by one cent' },
    });
    const v = (await detail(r.id)).task.version;
    await alice
      .post(`/v1/tasks/${r.id}/transitions`, { to: 'cancelled', reason: 'not needed' }, ifm(v))
      .expect(200);
    expect(await reworkFor(dave, r.id)).toBeUndefined();
  });

  it('another tenant: 404, and never in its own queue', async () => {
    const r = await reviewed('Isolated rework', alice, dave);
    await rework(r.id, dave, { reviewedRunId: r.run });
    expect(await reworkFor(dave, r.id)).toBeDefined();
    await bob
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/work-queue?kind=rework_requested`)
      .expect(404);
    expect(
      (await queue(bob, 'rework_requested', bobTenant)).some((i) => i.record.id === r.id),
    ).toBe(false);
    // The record lookup under the other tenant finds nothing either.
    const bobId = await me(bob);
    expect(
      await api.app
        .get(WorkQueueService)
        .item({ tenantId: bobTenant, userId: bobId }, 'owner', 'rework_requested', r.id),
    ).toBeNull();
  });
});
