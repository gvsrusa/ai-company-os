import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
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
 * ADR-0178: "Return to reviewer". The active teammate asked a review question returns it with a
 * short reason; it leaves their My Work, the reviewer's review row flags it, and the named
 * reviewer sends the same question and citation to someone else ("Ask someone else"), after which
 * only the replacement can answer. Only the current assignee returns an open question of the
 * review the task is in now, once; only the eligible named reviewer redirects it, once. The reason
 * stays in the task discussion: never in events, audit metadata or My Work. Real PostgreSQL with
 * RLS and Keycloak tokens; only what an agent run produces (review entry, evidence) is arranged.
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
      `sha256:${createHash('sha256').update(`returns-${n}`).digest('hex')}`,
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
  tenant = await createTenant(alice, 'review-question-returns');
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

const giveBack = async (qid: string, taskId: string, reason: string, who = dave, rt?: string) =>
  nativeFor(who).post(
    `/v1/review-questions/${qid}/return`,
    { reviewTransitionId: rt ?? (await transition(taskId)), reason },
    h,
  );
const ok = async (r: Promise<{ status: number; body: unknown }>) => {
  const res = await r;
  expect(res.status).toBe(200);
  return res;
};
const questionRows = async (who: ApiClient) =>
  (await queue(who, 'review_question')).map((i) => i.record.id);
const accept = async (taskId: string) =>
  carol
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'ok', noEvidenceCited: true },
      await ifm(taskId),
    )
    .expect(200);

describe('Return to reviewer (ADR-0178)', () => {
  it('an active teammate returns a question; the reviewer redirects it; only the replacement answers; the queue changes hands once', async () => {
    const task = await inReview('Wrong person');
    const ev = await evidence(task);
    const q = await ask(task, id('dave'), ev, 'Did the rounding change break this?');
    expect(await questionRows(dave)).toEqual([q.id]);
    // Not stranded, not returned: the reviewer cannot redirect it yet.
    expect((await redirect(q.id, task, id('alice'))).body.code).toBe(
      'review_question_not_stranded',
    );

    // Refusals before the return, each changing nothing.
    const refused: [() => Promise<{ status: number; body: { code?: string } }>, number, string?][] =
      [
        [() => giveBack(q.id, task, 'Not mine', alice), 403], // an observer (the owner)
        [() => giveBack(q.id, task, 'Not mine', carol), 403], // the reviewer
        [() => giveBack(q.id, task, 'Not mine', bob), 404], // another tenant
        [
          () => giveBack(q.id, task, 'Not mine', dave, '00000000-0000-4000-8000-000000000000'),
          412,
          'review_changed',
        ],
        [() => giveBack(q.id, task, '   '), 400],
        [() => giveBack(q.id, task, 'x'.repeat(501)), 400],
      ];
    for (const [r, status, code] of refused) {
      const res = await r();
      expect(res.status).toBe(status);
      if (code) expect(res.body.code).toBe(code);
      expect((await list(task)).items[0]?.returned).toBeNull();
    }
    await nativeFor(dave)
      .post(
        `/v1/review-questions/${q.id}/return`,
        { reviewTransitionId: await transition(task), reason: 'x', extra: 1 },
        h,
      )
      .expect(400);

    // Dave returns it.
    const ret = ReviewQuestion.parse(
      (await ok(giveBack(q.id, task, 'Alice owns the rounding code.'))).body,
    );
    expect(ret).toMatchObject({
      id: q.id,
      status: 'open',
      assigneeUserId: id('dave'),
      returned: { reason: 'Alice owns the rounding code.' },
      stranded: null,
    });
    // Once only; and it is no longer answered.
    expect((await giveBack(q.id, task, 'Again')).body.code).toBe('review_question_returned');
    const no = await answer(q.id, 'Actually yes', dave);
    expect(no.status).toBe(409);
    expect(no.body.code).toBe('review_question_returned');
    // The question left Dave's My Work; Carol's review row flags it, without the reason.
    expect(await questionRows(dave)).toEqual([]);
    const rows = await reviewRows(task);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.reviewQuestions).toEqual({
      answers: [],
      needsAnotherTeammate: [{ questionId: q.id, assigneeUserId: id('dave'), reason: 'returned' }],
    });
    expect(JSON.stringify(await queue(carol))).not.toMatch(/rounding code/);
    await expectQueueParity(api, db, tenant, native.publicUrl);
    // Every member sees the reason in the discussion (the authenticated task page).
    expect((await list(task, alice)).items[0]?.returned?.reason).toBe(
      'Alice owns the rounding code.',
    );
    // The reason stays out of events and audit metadata.
    expect(
      (
        await db.su.query(
          `SELECT 1 FROM outbox_events WHERE payload::text LIKE '%rounding code%'
           UNION ALL SELECT 1 FROM audit_events WHERE event_metadata::text LIKE '%rounding code%'`,
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await db.su.query(
          `SELECT 1 FROM audit_events WHERE action = 'task.review_question_returned' AND resource_id = $1`,
          [task],
        )
      ).rows,
    ).toHaveLength(1);

    // Redirection by the former assignee is refused; so is the same teammate again.
    expect((await redirect(q.id, task, id('alice'), dave)).status).toBe(403);
    expect((await redirect(q.id, task, id('dave'))).body.code).toBe('review_teammate_ineligible');
    // The reviewer sends the same question and citation to Alice.
    const s = ReviewQuestion.parse((await redirect(q.id, task, id('alice'))).body);
    expect(s).toMatchObject({
      assigneeUserId: id('alice'),
      question: 'Did the rounding change break this?',
      cited: { type: 'evidence', id: ev },
      replacesQuestionId: q.id,
      returned: null,
    });
    const history = await list(task);
    expect(history.items.find((x) => x.id === q.id)).toMatchObject({
      status: 'withdrawn',
      assigneeUserId: id('dave'),
      replacedByQuestionId: s.id,
      returned: { reason: 'Alice owns the rounding code.' },
    });
    // A second successor is refused.
    expect((await redirect(q.id, task, id('alice'))).body.code).toBe('review_question_closed');
    expect(await successorsOf(q.id)).toHaveLength(1);
    // The queue changed hands once: Alice has it, Dave and Carol's flag do not.
    expect(await questionRows(alice)).toEqual([s.id]);
    expect(await questionRows(dave)).toEqual([]);
    expect((await reviewRows(task))[0]?.reviewQuestions).toBeUndefined();
    await expectQueueParity(api, db, tenant, native.publicUrl);
    // Only the replacement answers.
    await answer(s.id, 'Not mine either', dave).expect(403);
    await answer(q.id, 'Mine', dave).expect(409);
    await answer(s.id, 'Yes: the rounding change.', alice).expect(200);
    await accept(task);
  });

  it('a stale review, a closed question and the runtime role are refused', async () => {
    const task = await inReview('Stale return');
    const ev = await evidence(task);
    const q = await ask(task, id('dave'), ev, 'Old review?');
    const old = await transition(task);
    // The runtime role cannot return someone else's question, or as the reviewer.
    await asRuntime(id('carol'), async (c) => {
      await expect(
        c.query(`UPDATE task_review_questions SET return_reason = 'Not me' WHERE id = $1`, [q.id]),
      ).rejects.toThrow(/returned by its teammate/);
    });
    // The question ends with its review; a later review does not revive it.
    await carol
      .post(`/v1/tasks/${task}/transitions`, { to: 'ready', reason: 'Again' }, await ifm(task))
      .expect(200);
    expect((await giveBack(q.id, task, 'Too late', dave, old)).body.code).toBe('review_changed');
    await intoReview(task);
    const stale = await giveBack(q.id, task, 'Old form', dave, old);
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe('review_changed');
    expect((await giveBack(q.id, task, 'Late')).body.code).toBe('review_question_closed');
    expect(await row(q.id)).toMatchObject({ status: 'ended' });
    // Returned, then the reviewer withdrew it: it stays returned and closed.
    const q2 = await ask(task, id('dave'), ev, 'Second review?');
    await ok(giveBack(q2.id, task, 'Ask Alice'));
    await asRuntime(id('dave'), async (c) => {
      await expect(
        c.query(`UPDATE task_review_questions SET return_reason = 'Changed' WHERE id = $1`, [
          q2.id,
        ]),
      ).rejects.toThrow(/returned once/);
    });
    await nativeFor(carol).post(`/v1/review-questions/${q2.id}/withdrawal`, {}, h).expect(200);
    expect((await giveBack(q2.id, task, 'Again')).body.code).toBe('review_question_closed');
    expect((await list(task)).items.find((x) => x.id === q2.id)).toMatchObject({
      status: 'withdrawn',
      returned: { reason: 'Ask Alice' },
    });
    await accept(task);
  });

  it('a return racing an answer, a withdrawal or the acceptance: one outcome', async () => {
    for (const other of ['answer', 'withdraw', 'accept'] as const)
      for (let k = 0; k < 2; k += 1) {
        const task = await inReview(`Race ${other} ${k}`);
        const ev = await evidence(task);
        const q = await ask(task, id('dave'), ev, `Race ${other}?`);
        const rt = await transition(task);
        const headers = await ifm(task);
        const [ret, res] = await Promise.all([
          giveBack(q.id, task, 'Wrong person', dave, rt),
          other === 'answer'
            ? answer(q.id, 'Racing answer', dave)
            : other === 'withdraw'
              ? nativeFor(carol).post(`/v1/review-questions/${q.id}/withdrawal`, {}, h)
              : carol.post(
                  `/v1/tasks/${task}/transitions`,
                  { to: 'accepted', reason: 'ok', noEvidenceCited: true },
                  headers,
                ),
        ]);
        const r = await db.su.query<{ status: string; return_reason: string | null }>(
          `SELECT status, return_reason FROM task_review_questions WHERE id = $1`,
          [q.id],
        );
        const now = r.rows[0];
        if (other === 'answer') {
          // Exactly one wins.
          expect([ret.status, res.status].sort()).toEqual([200, 409]);
          if (ret.status === 200)
            expect(now).toMatchObject({ status: 'open', return_reason: 'Wrong person' });
          else expect(now).toMatchObject({ status: 'answered', return_reason: null });
        } else if (other === 'withdraw') {
          expect(res.status).toBe(200);
          expect(now?.status).toBe('withdrawn');
          if (ret.status === 200) expect(now?.return_reason).toBe('Wrong person');
          else {
            expect(ret.status).toBe(409);
            expect(now?.return_reason).toBeNull();
          }
        } else {
          expect(res.status).toBe(200);
          expect(now?.status).toBe('ended');
          if (ret.status !== 200) expect([409, 412]).toContain(ret.status);
        }
        if (other !== 'accept') await accept(task);
      }
  });
});
