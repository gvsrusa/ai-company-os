import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  MemberList,
  ReviewAnswerRead,
  ReviewQuestion,
  ReviewQuestionList,
  Task,
  TaskDetail,
  WorkQueuePage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0172: review questions that need their reviewer, on the review's one My Work row.
 *
 * - "Answer ready": answered questions the named reviewer asked in the review the task is in now,
 *   until they mark each one seen (their own mark, keyed by the question). Reading My Work marks
 *   nothing. Ending the review, handing it off, suspending the reviewer or a later review leaves
 *   no obsolete answer on any row.
 * - "Needs another teammate" / "Ask someone else": an open question whose teammate can no longer
 *   answer is withdrawn and asked again of another teammate in one transaction; every refusal
 *   (including a duplicate successor) leaves the original open.
 *
 * Real PostgreSQL with RLS and Keycloak tokens; no push subscription exists (push disabled). Only
 * what an agent run produces (the task entering review, its evidence) is arranged directly.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const nativeUsers = new Map<ApiClient, ApiClient>();
const nativeFor = (who: ApiClient) => nativeUsers.get(who)!;
let alice: ApiClient; // owner, creates the tasks; the replacement teammate
let carol: ApiClient; // admin, the named reviewer
let dave: ApiClient; // member, the teammate asked first
let bob: ApiClient; // another tenant's member; later an auditor here
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const id = (k: string) => ids[k] ?? '';

const ifm = async (taskId: string) => ({
  ...h,
  'If-Match': `"${TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body).task.version}"`,
});
async function intoReview(taskId: string) {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id, created_at)
     VALUES ($1, $2, $3, 'running', 'in_review', 'agent', gen_random_uuid(), 'run completed unverified', gen_random_uuid(), clock_timestamp())`,
    [tenant, p.company, taskId],
  );
}
async function inReview(title: string) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, reviewerUserId: id('carol'), acceptanceCriteria: ['Totals match'] },
          h,
        )
        .expect(201)
    ).body,
  );
  await intoReview(t.id);
  return t.id;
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
      `sha256:${createHash('sha256').update(`follow-ups-${n}`).digest('hex')}`,
      id('alice'),
    ],
  );
  return r.rows[0]?.id ?? '';
}
const transition = async (taskId: string) =>
  (
    await db.su.query<{ id: string | null }>(
      `SELECT task_review_transition(tenant_id, id) AS id FROM tasks WHERE id = $1`,
      [taskId],
    )
  ).rows[0]?.id ?? '00000000-0000-4000-8000-000000000000';
async function ask(taskId: string, assignee: string, evidenceId: string, question: string) {
  return ReviewQuestion.parse(
    (
      await nativeFor(carol)
        .post(
          `/v1/tasks/${taskId}/review-questions`,
          {
            reviewTransitionId: await transition(taskId),
            assigneeUserId: assignee,
            evidenceId,
            question,
          },
          h,
        )
        .expect(201)
    ).body,
  );
}
const answer = (qid: string, text: string, who: ApiClient) =>
  nativeFor(who).post(`/v1/review-questions/${qid}/answer`, { answer: text }, h);
const seen = (qid: string, who = carol) =>
  nativeFor(who).post(`/v1/review-questions/${qid}/answer-seen`, {}, h);
const redirect = async (qid: string, taskId: string, to: string, who = carol, rt?: string) =>
  nativeFor(who).post(
    `/v1/review-questions/${qid}/redirection`,
    { reviewTransitionId: rt ?? (await transition(taskId)), assigneeUserId: to },
    h,
  );
const list = async (taskId: string, who = carol) => {
  const path = `/v1/tasks/${taskId}/review-questions`;
  const [migrated, original] = await Promise.all(
    [nativeFor(who), who].map((c) => c.get(path, h).expect(200)),
  );
  expect(migrated.body).toEqual(original.body);
  expect(migrated.headers.etag).toBe(original.headers.etag);
  return ReviewQuestionList.parse(migrated.body);
};
const queue = async (who: ApiClient, kind?: string) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/work-queue?limit=100${kind ? `&kind=${kind}` : ''}`)
        .expect(200)
    ).body,
  ).items;
const reviewRows = async (taskId: string, who = carol) =>
  (await queue(who)).filter((i) => i.record.id === taskId);
const row = async (qid: string) =>
  (
    await db.su.query<{
      status: string;
      end_reason: string | null;
      assignee_user_id: string;
      question: string;
      answer: string | null;
    }>(
      `SELECT status, end_reason, assignee_user_id, question, answer FROM task_review_questions WHERE id = $1`,
      [qid],
    )
  ).rows[0];
const successorsOf = async (qid: string) =>
  (
    await db.su.query<{ id: string }>(
      `SELECT id FROM task_review_questions WHERE replaces_question_id = $1`,
      [qid],
    )
  ).rows;
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )?.version;
const suspend = async (userId: string) =>
  alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/suspension`,
      { reason: 'Away' },
      { 'If-Match': `"${await memberVersion(userId)}"` },
    )
    .expect(200);
const reinstate = async (userId: string, role: 'admin' | 'member') =>
  alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/reinstatement`,
      { reason: 'Back on the team', ...(role === 'admin' ? { confirmRole: 'admin' } : {}) },
      { 'If-Match': `"${await memberVersion(userId)}"` },
    )
    .expect(200);
/** As the runtime role, as `userId`, inside a rolled-back transaction. */
async function asRuntime(userId: string, fn: (c: pg.Client) => Promise<void>) {
  const c = new pg.Client({ connectionString: db.runtimeUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
      [userId, tenant],
    );
    await fn(c);
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
}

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
  tenant = await createTenant(alice, 'review-follow-ups');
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

describe('Answer ready in My Work (ADR-0172)', () => {
  it('two answers: one review row with two links; marking one seen keeps the other; reading marks nothing', async () => {
    const task = await inReview('Quarterly totals');
    const ev1 = await evidence(task);
    const ev2 = await evidence(task);
    const q1 = await ask(task, id('dave'), ev1, 'Is the first failure flaky?');
    const q2 = await ask(task, id('alice'), ev2, 'Is the second failure real?');
    expect((await reviewRows(task)).map((i) => i.kind)).toEqual(['task_review']);
    expect((await reviewRows(task))[0]?.reviewQuestions).toBeUndefined();
    await answer(q1.id, 'Flaky: it passed on retry.', dave).expect(200);
    await answer(q2.id, 'Real: the totals are off by one.', alice).expect(200);

    for (let read = 0; read < 2; read += 1) {
      const rows = await reviewRows(task);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: 'task_review',
        record: { type: 'task', id: task },
        reviewQuestions: {
          answers: [
            { questionId: q1.id, assigneeUserId: id('dave'), cited: 'evidence' },
            { questionId: q2.id, assigneeUserId: id('alice'), cited: 'evidence' },
          ],
          needsAnotherTeammate: [],
        },
      });
      // The answer text stays on the task page.
      expect(JSON.stringify(rows)).not.toMatch(/Flaky|off by one/);
    }
    // The kind filter gives the same row; reading My Work recorded no mark.
    expect(
      (await queue(carol, 'task_review')).find((i) => i.record.id === task)?.reviewQuestions
        ?.answers,
    ).toHaveLength(2);
    expect((await db.su.query(`SELECT 1 FROM task_review_answer_reads`)).rows).toEqual([]);
    expect(
      (await expectQueueParity(api, db, tenant, native.publicUrl)).task_review,
    ).toBeGreaterThan(0);
    // Nobody else's row carries them.
    for (const who of [alice, dave])
      for (const i of await queue(who)) expect(i.reviewQuestions).toBeUndefined();

    // Only the reviewer who asked marks an answer seen; another tenant sees nothing.
    await seen(q1.id, dave).expect(403);
    await seen(q1.id, alice).expect(403);
    await seen(q1.id, bob).expect(404);
    await nativeFor(carol)
      .post(`/v1/review-questions/${q1.id}/answer-seen`, { extra: 1 }, h)
      .expect(400);

    // The same mark from two tabs: both succeed with the first time; one row.
    const [a, b] = await Promise.all([seen(q1.id), seen(q1.id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const ra = ReviewAnswerRead.parse(a.body);
    expect(ReviewAnswerRead.parse(b.body)).toEqual(ra);
    expect(ReviewAnswerRead.parse((await seen(q1.id).expect(200)).body)).toEqual(ra);
    expect(
      (await db.su.query(`SELECT 1 FROM task_review_answer_reads WHERE question_id = $1`, [q1.id]))
        .rows,
    ).toHaveLength(1);
    const after = await reviewRows(task);
    expect(after).toHaveLength(1);
    expect(after[0]?.reviewQuestions?.answers.map((x) => x.questionId)).toEqual([q2.id]);
    await expectQueueParity(api, db, tenant, native.publicUrl);

    // An open question has no answer to mark.
    const q3 = await ask(task, id('dave'), ev2, 'And this one?');
    await seen(q3.id).expect(409);
    // The runtime role cannot mark for someone else, mark an open question, or undo a mark.
    await asRuntime(id('dave'), async (c) => {
      await expect(
        c.query(
          `INSERT INTO task_review_answer_reads (tenant_id, company_id, task_id, question_id, user_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [tenant, p.company, task, q2.id, id('carol')],
        ),
      ).rejects.toThrow(/row-level security|violates/);
    });
    await asRuntime(id('carol'), async (c) => {
      await expect(
        c.query(
          `INSERT INTO task_review_answer_reads (tenant_id, company_id, task_id, question_id, user_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [tenant, p.company, task, q3.id, id('carol')],
        ),
      ).rejects.toThrow(/marks an answer seen/);
    });
    await asRuntime(id('carol'), async (c) => {
      await expect(
        c.query(`DELETE FROM task_review_answer_reads WHERE question_id = $1`, [q1.id]),
      ).rejects.toThrow(/permission denied|immutable/);
    });
    await nativeFor(carol).post(`/v1/review-questions/${q3.id}/withdrawal`, {}, h).expect(200);
    await carol
      .post(
        `/v1/tasks/${task}/transitions`,
        { to: 'accepted', reason: 'Totals match', noEvidenceCited: true },
        await ifm(task),
      )
      .expect(200);
  });

  it('ending the review, handing it off, suspending the reviewer or a later review leaves no obsolete answer', async () => {
    for (const change of ['accept', 'reassign', 'suspend', 'later_review'] as const) {
      const task = await inReview(`Obsolete ${change}`);
      const ev = await evidence(task);
      const q = await ask(task, id('dave'), ev, `Why ${change}?`);
      await answer(q.id, 'Because.', dave).expect(200);
      expect((await reviewRows(task))[0]?.reviewQuestions?.answers).toHaveLength(1);
      if (change === 'accept')
        await carol
          .post(
            `/v1/tasks/${task}/transitions`,
            { to: 'accepted', reason: 'ok', noEvidenceCited: true },
            await ifm(task),
          )
          .expect(200);
      if (change === 'reassign')
        await carol
          .patch(`/v1/tasks/${task}`, { reviewerUserId: id('alice') }, await ifm(task))
          .expect(200);
      if (change === 'later_review') {
        await carol
          .post(`/v1/tasks/${task}/transitions`, { to: 'ready', reason: 'Again' }, await ifm(task))
          .expect(200);
        await intoReview(task);
      }
      if (change === 'suspend') {
        await suspend(id('carol'));
        // The suspended reviewer reads no queue, and nothing can be marked.
        expect(
          (await carol.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue`)).status,
        ).toBeGreaterThan(399);
        expect((await seen(q.id)).status).toBeGreaterThan(399);
        // The owner's row for the same task carries none of the reviewer's answers.
        for (const i of await queue(alice)) expect(i.reviewQuestions).toBeUndefined();
        await expectQueueParity(api, db, tenant, native.publicUrl);
        await reinstate(id('carol'), 'admin');
        // Reinstated as the named reviewer of the same review: the unseen answer is current again.
        expect((await reviewRows(task))[0]?.reviewQuestions?.answers).toHaveLength(1);
        continue;
      }
      for (const who of [carol, alice])
        for (const i of await reviewRows(task, who)) expect(i.reviewQuestions).toBeUndefined();
      await seen(q.id).expect(409);
      await expectQueueParity(api, db, tenant, native.publicUrl);
      if (change === 'later_review')
        await carol
          .post(`/v1/tasks/${task}/transitions`, { to: 'ready', reason: 'Done' }, await ifm(task))
          .expect(200);
    }
  });
});

describe('Ask someone else (ADR-0172)', () => {
  it('a stranded question is flagged and asked again of a replacement; only they can answer; history stays', async () => {
    const task = await inReview('Stranded evidence');
    const ev = await evidence(task);
    const q = await ask(task, id('dave'), ev, 'Is this regression yours?');
    expect((await list(task)).items[0]).toMatchObject({ id: q.id, stranded: null });
    // Not stranded yet: nothing changes.
    expect((await redirect(q.id, task, id('alice'))).body.code).toBe(
      'review_question_not_stranded',
    );
    await suspend(id('dave'));
    expect((await list(task)).items[0]).toMatchObject({ id: q.id, stranded: 'suspended' });
    const rows = await reviewRows(task);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.reviewQuestions).toEqual({
      answers: [],
      needsAnotherTeammate: [{ questionId: q.id, assigneeUserId: id('dave'), reason: 'suspended' }],
    });
    await expectQueueParity(api, db, tenant, native.publicUrl);

    // Refusals, each leaving the original open with no successor.
    const refused: [() => Promise<{ status: number; body: { code?: string } }>, number, string?][] =
      [
        [() => redirect(q.id, task, id('carol')), 409, 'review_teammate_ineligible'],
        [() => redirect(q.id, task, id('dave')), 409, 'review_teammate_ineligible'],
        [() => redirect(q.id, task, id('bob')), 409, 'review_teammate_ineligible'],
        [
          () => redirect(q.id, task, id('alice'), carol, '00000000-0000-4000-8000-000000000000'),
          412,
          'review_changed',
        ],
        [() => redirect(q.id, task, id('carol'), alice), 403],
        [() => redirect(q.id, task, id('alice'), bob), 404],
      ];
    for (const [r, status, code] of refused) {
      const res = await r();
      expect(res.status).toBe(status);
      if (code) expect(res.body.code).toBe(code);
      expect(await row(q.id)).toMatchObject({ status: 'open', assignee_user_id: id('dave') });
      expect(await successorsOf(q.id)).toEqual([]);
    }
    // An auditor cannot be asked.
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
    );
    await bob.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
    expect((await redirect(q.id, task, id('bob'))).body.code).toBe('review_teammate_ineligible');
    expect((await redirect(q.id, task, id('alice'), bob)).status).toBe(403);
    // A duplicate successor (the replacement already has that question open) rolls back both.
    const dup = await ask(task, id('alice'), ev, 'Already asked of Alice');
    const d = await redirect(q.id, task, id('alice'));
    expect(d.status).toBe(409);
    expect(d.body.code).toBe('conflict');
    expect(await row(q.id)).toMatchObject({ status: 'open', assignee_user_id: id('dave') });
    expect(await successorsOf(q.id)).toEqual([]);
    await nativeFor(carol).post(`/v1/review-questions/${dup.id}/withdrawal`, {}, h).expect(200);

    // Asked of Alice: the original is withdrawn with its teammate and text; the successor links it.
    const s = ReviewQuestion.parse((await redirect(q.id, task, id('alice'))).body);
    expect(s).toMatchObject({
      status: 'open',
      assigneeUserId: id('alice'),
      reviewerUserId: id('carol'),
      question: 'Is this regression yours?',
      cited: { type: 'evidence', id: ev },
      replacesQuestionId: q.id,
      replacedByQuestionId: null,
      stranded: null,
      current: true,
    });
    expect(s.id).not.toBe(q.id);
    expect(await row(q.id)).toMatchObject({
      status: 'withdrawn',
      end_reason: 'withdrawn',
      assignee_user_id: id('dave'),
      question: 'Is this regression yours?',
    });
    const history = await list(task, alice);
    expect(history.items.find((x) => x.id === q.id)).toMatchObject({
      status: 'withdrawn',
      assigneeUserId: id('dave'),
      replacedByQuestionId: s.id,
      stranded: null,
    });
    // A fresh episode: the successor's own "asked" event; the text stays out of events and audit.
    expect(
      (
        await db.su.query(
          `SELECT 1 FROM outbox_events WHERE event_type = 'TaskReviewQuestionAsked' AND payload->>'id' = $1`,
          [s.id],
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await db.su.query(
          `SELECT 1 FROM outbox_events WHERE payload::text LIKE '%regression yours%'
           UNION ALL SELECT 1 FROM audit_events WHERE event_metadata::text LIKE '%regression yours%'`,
        )
      ).rows,
    ).toEqual([]);
    // The flag is gone; the replacement has the question in My Work.
    expect((await reviewRows(task))[0]?.reviewQuestions).toBeUndefined();
    expect((await queue(alice, 'review_question')).map((i) => i.record.id)).toEqual([s.id]);
    await expectQueueParity(api, db, tenant, native.publicUrl);
    // Once only.
    expect((await redirect(q.id, task, id('alice'))).body.code).toBe('review_question_closed');
    // Only the replacement answers; the original stays closed even after reinstatement.
    await reinstate(id('dave'), 'member');
    await answer(q.id, 'Mine after all', dave).expect(409);
    await answer(s.id, 'Not mine', dave).expect(403);
    await answer(s.id, 'Yes: the rounding change.', alice).expect(200);
    expect((await reviewRows(task))[0]?.reviewQuestions?.answers).toEqual([
      expect.objectContaining({ questionId: s.id, assigneeUserId: id('alice') }),
    ]);
    // The runtime role cannot forge a successor of a question withdrawn earlier.
    await asRuntime(id('carol'), async (c) => {
      await expect(
        c.query(
          `INSERT INTO task_review_questions (tenant_id, company_id, task_id, review_transition_id, reviewer_user_id, assignee_user_id, evidence_id, question, replaces_question_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            tenant,
            p.company,
            task,
            await transition(task),
            id('carol'),
            id('dave'),
            ev,
            'Already asked of Alice',
            dup.id,
          ],
        ),
      ).rejects.toThrow(/successor asks the same question/);
    });
    await carol
      .post(
        `/v1/tasks/${task}/transitions`,
        { to: 'accepted', reason: 'ok', noEvidenceCited: true },
        await ifm(task),
      )
      .expect(200);
  });

  it('a redirection racing an answer or the end of the review: one outcome, the original never lost', async () => {
    // Racing an answer by the teammate, reinstated in the meantime.
    {
      const task = await inReview('Race answer');
      const ev = await evidence(task);
      const q = await ask(task, id('dave'), ev, 'Race the answer?');
      await suspend(id('dave'));
      const [moved, ans] = await Promise.all([
        redirect(q.id, task, id('alice')),
        (async () => {
          await reinstate(id('dave'), 'member');
          return answer(q.id, 'Racing answer', dave);
        })(),
      ]);
      const r = await row(q.id);
      const succ = await successorsOf(q.id);
      if (moved.status === 201) {
        expect(ans.status).toBe(409);
        expect(r).toMatchObject({ status: 'withdrawn', assignee_user_id: id('dave') });
        expect(succ).toHaveLength(1);
      } else {
        expect(moved.status).toBe(409);
        expect(ans.status).toBe(200);
        expect(r).toMatchObject({ status: 'answered', answer: 'Racing answer' });
        expect(succ).toEqual([]);
      }
      await carol
        .post(`/v1/tasks/${task}/transitions`, { to: 'ready', reason: 'Back' }, await ifm(task))
        .expect(200);
    }
    // Racing the review's acceptance.
    for (let k = 0; k < 2; k += 1) {
      const task = await inReview(`Race accept ${k}`);
      const ev = await evidence(task);
      const q = await ask(task, id('dave'), ev, 'Race the acceptance?');
      await suspend(id('dave'));
      const headers = await ifm(task);
      const rt = await transition(task);
      const [moved, accepted] = await Promise.all([
        redirect(q.id, task, id('alice'), carol, rt),
        carol.post(
          `/v1/tasks/${task}/transitions`,
          { to: 'accepted', reason: 'ok', noEvidenceCited: true },
          headers,
        ),
      ]);
      expect(accepted.status).toBe(200);
      const open = await db.su.query(
        `SELECT 1 FROM task_review_questions WHERE task_id = $1 AND status = 'open'`,
        [task],
      );
      expect(open.rows).toEqual([]);
      if (moved.status === 201) {
        expect(await row(q.id)).toMatchObject({
          status: 'withdrawn',
          assignee_user_id: id('dave'),
        });
        const succ = await successorsOf(q.id);
        expect(succ).toHaveLength(1);
        expect(await row(succ[0]?.id ?? '')).toMatchObject({
          status: 'ended',
          end_reason: 'review_ended',
        });
      } else {
        expect([409, 412]).toContain(moved.status);
        expect(await row(q.id)).toMatchObject({ status: 'ended', end_reason: 'review_ended' });
        expect(await successorsOf(q.id)).toEqual([]);
      }
      await reinstate(id('dave'), 'member');
    }
  });
});
