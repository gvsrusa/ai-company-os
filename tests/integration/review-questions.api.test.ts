import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  MemberList,
  ReviewQuestion,
  ReviewQuestionList,
  Task,
  TaskDetail,
  WorkQueuePage,
  queueLinkPath,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0163: "Ask about this evidence" during task review. The named reviewer asks one teammate
 * about one cited record of the task; the teammate gets one My Work item and answers once; the
 * answer shows beside the evidence and conveys no authority; acceptance keeps the reviewer rule.
 * A question ends with its review (rework, acceptance) or when the review changes hands, never
 * revives in a later review, and stays in the task's history. Real PostgreSQL with RLS and
 * Keycloak tokens; only what an agent run produces (the task entering review, its evidence) is
 * arranged directly.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const nativeUsers = new Map<ApiClient, ApiClient>();
const nativeFor = (who: ApiClient) => nativeUsers.get(who)!;
let alice: ApiClient; // owner, creates the tasks
let carol: ApiClient; // admin, the named reviewer
let dave: ApiClient; // member, the teammate asked
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = async (id: string) => ({
  ...h,
  'If-Match': `"${TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body).task.version}"`,
});

async function inReview(title: string, reviewer = ids.carol) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, reviewerUserId: reviewer, acceptanceCriteria: ['Totals match'] },
          h,
        )
        .expect(201)
    ).body,
  );
  await intoReview(t.id);
  return t.id;
}
async function intoReview(taskId: string) {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id, created_at)
     VALUES ($1, $2, $3, 'running', 'in_review', 'agent', gen_random_uuid(), 'run completed unverified', gen_random_uuid(), clock_timestamp())`,
    [tenant, p.company, taskId],
  );
}
let n = 0;
async function evidence(taskId: string) {
  n += 1;
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
     VALUES ($1,$2,'task',$3,'ci_check','github','https://github.com/acme/insights/actions/runs/7',$4,'{"conclusion":"failure"}',$5) RETURNING id`,
    [
      tenant,
      p.company,
      taskId,
      `sha256:${createHash('sha256').update(String(n)).digest('hex')}`,
      ids.alice,
    ],
  );
  return r.rows[0]!.id;
}
/** ADR-0168: the ask form carries the review it was opened in (the task's current one here). */
const ask = (taskId: string, body: Record<string, unknown>, who = carol) => ({
  expect: async (status: number) => {
    const rt = await db.su.query<{ id: string | null }>(
      `SELECT task_review_transition(tenant_id, id) AS id FROM tasks WHERE id = $1`,
      [taskId],
    );
    return nativeFor(who)
      .post(
        `/v1/tasks/${taskId}/review-questions`,
        { reviewTransitionId: rt.rows[0]?.id ?? '00000000-0000-4000-8000-000000000000', ...body },
        h,
      )
      .expect(status);
  },
});
const list = async (taskId: string, who = carol) => {
  const path = `/v1/tasks/${taskId}/review-questions`;
  const [migrated, original] = await Promise.all(
    [nativeFor(who), who].map((c) => c.get(path, h).expect(200)),
  );
  expect(migrated.body).toEqual(original.body);
  expect(migrated.headers.etag).toBe(original.headers.etag);
  return ReviewQuestionList.parse(migrated.body);
};
const queue = async (who: ApiClient) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/work-queue?kind=review_question&limit=100`)
        .expect(200)
    ).body,
  ).items;
const answer = (id: string, text: string, who = dave) =>
  nativeFor(who).post(`/v1/review-questions/${id}/answer`, { answer: text }, h);
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )?.version;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  nativeUsers.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  carol = await api.as('carol@alpha.test');
  nativeUsers.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  dave = await api.as('dave@alpha.test');
  nativeUsers.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  bob = await api.as('bob@beta.test');
  nativeUsers.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'review-questions');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [k, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
    ['bob', bob],
  ] as const)
    ids[k] = (await c.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('a second opinion during review (ADR-0163)', () => {
  it('ask and answer while the task stays in review; the reviewer then accepts by the existing rule', async () => {
    const task = await inReview('Monthly totals');
    const ev = await evidence(task);
    expect((await list(task)).mayAsk).toBe(true);
    expect((await list(task, dave)).mayAsk).toBe(false);
    const q = ReviewQuestion.parse(
      (
        await ask(task, {
          assigneeUserId: ids.dave,
          evidenceId: ev,
          question: 'Is this failed check flaky, or a real regression?',
        }).expect(201)
      ).body,
    );
    expect(q).toMatchObject({
      status: 'open',
      reviewerUserId: ids.carol,
      assigneeUserId: ids.dave,
      cited: { type: 'evidence', id: ev, evidenceType: 'ci_check' },
      current: true,
    });
    // The same question again while open is refused; the text stays out of events and audit.
    await ask(task, { assigneeUserId: ids.dave, evidenceId: ev, question: 'Again?' }).expect(409);
    const leaked = await db.su.query(
      `SELECT 1 FROM outbox_events WHERE payload::text LIKE '%flaky%'
       UNION ALL SELECT 1 FROM audit_events WHERE event_metadata::text LIKE '%flaky%'`,
    );
    expect(leaked.rows).toEqual([]);

    // One My Work item for the teammate, opening the question on the task page.
    const items = await queue(dave);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'review_question',
      record: { type: 'review_question', id: q.id, title: 'Monthly totals' },
      actor: { type: 'you' },
      link: { resource: 'task', id: task, tab: null, anchor: 'review_question' },
    });
    expect(JSON.stringify(items)).not.toContain('flaky');
    expect(queueLinkPath(tenant, items[0]!.link, q.id)).toBe(
      `/t/${tenant}/task/${task}#review-question-${q.id}`,
    );
    expect(await queue(carol)).toEqual([]);
    expect(await queue(alice)).toEqual([]);
    expect((await expectQueueParity(api, db, tenant, native.publicUrl)).review_question).toBe(1);

    // Another user (even an owner) cannot answer; the teammate answers once.
    await answer(q.id, 'Mine now', alice).expect(403);
    const a = ReviewQuestion.parse(
      (await answer(q.id, 'Flaky: it passed on retry.').expect(200)).body,
    );
    expect(a).toMatchObject({ status: 'answered', answer: 'Flaky: it passed on retry.' });
    await answer(q.id, 'Second answer').expect(409);
    expect(await queue(dave)).toEqual([]);
    // Still in review; the answer is beside the evidence for the reviewer.
    expect(
      TaskDetail.parse((await alice.get(`/v1/tasks/${task}`, h).expect(200)).body).task.state,
    ).toBe('in_review');
    expect((await list(task)).items[0]).toMatchObject({
      id: q.id,
      status: 'answered',
      current: true,
    });
    // The answer grants no authority: the teammate still cannot accept; the reviewer does.
    await dave
      .post(
        `/v1/tasks/${task}/transitions`,
        { to: 'accepted', reason: 'ok', noEvidenceCited: true },
        await ifm(task),
      )
      .expect(403);
    await carol
      .post(
        `/v1/tasks/${task}/transitions`,
        { to: 'accepted', reason: 'Totals match', noEvidenceCited: true },
        await ifm(task),
      )
      .expect(200);
    // The exchange stays in the task's history.
    const after = await list(task, alice);
    expect(after.items).toHaveLength(1);
    expect(after.items[0]).toMatchObject({ status: 'answered', current: false });
  });

  it('rework ends an open question; a reopened review with the same reviewer does not revive it', async () => {
    const task = await inReview('Refund export');
    const ev = await evidence(task);
    const q = ReviewQuestion.parse(
      (
        await ask(task, {
          assigneeUserId: ids.dave,
          evidenceId: ev,
          question: 'Why did this fail?',
        }).expect(201)
      ).body,
    );
    await carol
      .post(
        `/v1/tasks/${task}/transitions`,
        { to: 'ready', reason: 'Fix the export' },
        await ifm(task),
      )
      .expect(200);
    await answer(q.id, 'Too late').expect(409);
    await intoReview(task);
    const l = await list(task);
    expect(l.items[0]).toMatchObject({
      id: q.id,
      status: 'ended',
      endReason: 'review_ended',
      current: false,
    });
    expect(await queue(dave)).toEqual([]);
    await answer(q.id, 'Still too late').expect(409);
    // The new review takes a new question.
    await ask(task, { assigneeUserId: ids.dave, evidenceId: ev, question: 'And now?' }).expect(201);
    expect(await queue(dave)).toHaveLength(1);
    await carol
      .post(`/v1/tasks/${task}/transitions`, { to: 'ready', reason: 'Again' }, await ifm(task))
      .expect(200);
  });

  it('an answer racing rework or reassignment: one outcome, never both', async () => {
    for (const end of ['rework', 'reassign'] as const) {
      const task = await inReview(`Race ${end}`);
      const ev = await evidence(task);
      const q = ReviewQuestion.parse(
        (
          await ask(task, { assigneeUserId: ids.dave, evidenceId: ev, question: 'Race?' }).expect(
            201,
          )
        ).body,
      );
      const headers = await ifm(task);
      const [ans, moved] = await Promise.all([
        answer(q.id, 'Racing answer'),
        end === 'rework'
          ? carol.post(`/v1/tasks/${task}/transitions`, { to: 'ready', reason: 'Back' }, headers)
          : carol.patch(`/v1/tasks/${task}`, { reviewerUserId: ids.alice }, headers),
      ]);
      expect(moved.status).toBe(200);
      const row = (
        await db.su.query<{ status: string; end_reason: string | null; answer: string | null }>(
          `SELECT status, end_reason, answer FROM task_review_questions WHERE id = $1`,
          [q.id],
        )
      ).rows[0];
      if (ans.status === 200)
        expect(row).toMatchObject({ status: 'answered', answer: 'Racing answer' });
      else {
        expect(ans.status).toBe(409);
        expect(row).toMatchObject({
          status: 'ended',
          end_reason: end === 'rework' ? 'review_ended' : 'reviewer_changed',
          answer: null,
        });
      }
    }
  });

  it('handing the review on ends its questions; the reviewer may withdraw one', async () => {
    const task = await inReview('Hand on');
    const ev = await evidence(task);
    const q = ReviewQuestion.parse(
      (await ask(task, { assigneeUserId: ids.dave, evidenceId: ev, question: 'Q1' }).expect(201))
        .body,
    );
    // Withdraw: only the reviewer.
    await nativeFor(dave).post(`/v1/review-questions/${q.id}/withdrawal`, {}, h).expect(403);
    const w = ReviewQuestion.parse(
      (await nativeFor(carol).post(`/v1/review-questions/${q.id}/withdrawal`, {}, h).expect(200))
        .body,
    );
    expect(w).toMatchObject({ status: 'withdrawn', endReason: 'withdrawn' });
    await answer(q.id, 'gone').expect(409);
    const q2 = ReviewQuestion.parse(
      (await ask(task, { assigneeUserId: ids.dave, evidenceId: ev, question: 'Q2' }).expect(201))
        .body,
    );
    await carol
      .patch(`/v1/tasks/${task}`, { reviewerUserId: ids.alice }, await ifm(task))
      .expect(200);
    expect((await list(task)).items.find((x) => x.id === q2.id)).toMatchObject({
      status: 'ended',
      endReason: 'reviewer_changed',
    });
    expect(await queue(dave)).toEqual([]);
    // The former reviewer can no longer ask.
    await ask(task, { assigneeUserId: ids.dave, evidenceId: ev, question: 'Q3' }).expect(403);
  });

  it('refuses a non-reviewer, an ineligible teammate, a suspended teammate, another task’s evidence and another tenant', async () => {
    const task = await inReview('Guarded');
    const other = await inReview('Other task');
    const ev = await evidence(task);
    const foreign = await evidence(other);
    const path = `/v1/tasks/${task}/review-questions`;
    const overlong = {
      reviewTransitionId: (await list(task)).reviewTransitionId,
      assigneeUserId: ids.dave,
      evidenceId: ev,
      question: '🔎'.repeat(2001),
    };
    const [nativeError, previousError] = await Promise.all(
      [nativeFor(carol), carol].map((c) => c.post(path, overlong, h).expect(400)),
    );
    expect(nativeError.body.errors).toEqual(previousError.body.errors);
    // Not the named reviewer.
    await ask(task, { assigneeUserId: ids.dave, evidenceId: ev, question: 'x' }, alice).expect(403);
    // Oneself, or someone not in the tenant.
    await ask(task, { assigneeUserId: ids.carol, evidenceId: ev, question: 'x' }).expect(409);
    await ask(task, { assigneeUserId: ids.bob, evidenceId: ev, question: 'x' }).expect(409);
    // Evidence of another task; and exactly one citation.
    await ask(task, { assigneeUserId: ids.dave, evidenceId: foreign, question: 'x' }).expect(404);
    await ask(task, { assigneeUserId: ids.dave, question: 'x' }).expect(400);
    await ask(task, { assigneeUserId: ids.dave, evidenceId: ev, runId: ev, question: 'x' }).expect(
      400,
    );
    // Another tenant sees nothing.
    await nativeFor(bob).get(`/v1/tasks/${task}/review-questions`, h).expect(404);
    const q = ReviewQuestion.parse(
      (
        await ask(task, {
          assigneeUserId: ids.dave,
          evidenceId: ev,
          question: 'Suspended?',
        }).expect(201)
      ).body,
    );
    await nativeFor(bob)
      .post(`/v1/review-questions/${q.id}/answer`, { answer: 'x' }, h)
      .expect(404);
    // A suspended teammate cannot answer, and cannot be asked.
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(ids.dave ?? '')}"` },
      )
      .expect(200);
    expect([403, 404]).toContain((await answer(q.id, 'Still here')).status);
    await ask(task, { assigneeUserId: ids.dave, evidenceId: ev, question: 'again' }).expect(409);
    // The runtime role, even as the reviewer, cannot end a question itself: only its review's end.
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
        [ids.carol, tenant],
      );
      await expect(
        c.query(`UPDATE task_review_questions SET status = 'ended' WHERE id = $1`, [q.id]),
      ).rejects.toThrow(/ends only with its review|permission denied|violates/);
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
    // The reviewer withdraws it while the teammate is unavailable.
    await nativeFor(carol).post(`/v1/review-questions/${q.id}/withdrawal`, {}, h).expect(200);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.dave ?? '')}"` },
      )
      .expect(200);
  });
});
