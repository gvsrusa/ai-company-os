import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  MemberList,
  ReviewQuestion,
  ReviewQuestionList,
  ReviewQuestionSearchPage,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0178: the Review questions and answers finder. Stored question and answer text, matched
 * literally, under the task discussion's own read; project and status filters before ordering and
 * the keyset; one result per question; newest first, then id; the cursor bound to reader, text and
 * filters. Results distinguish review episodes and redirected questions, and agree with direct
 * access to the same discussion. Real PostgreSQL with RLS and Keycloak tokens; only what an agent
 * run produces (review entry, evidence) and tied timestamps are arranged directly.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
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
async function inReview(title: string, project?: string) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${project ?? p.analyticsProject}/tasks`,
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
      `sha256:${createHash('sha256').update(`search-${n}`).digest('hex')}`,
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
      await carol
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
  who.post(`/v1/review-questions/${qid}/answer`, { answer: text }, h);
const redirect = async (qid: string, taskId: string, to: string, who = carol, rt?: string) =>
  who.post(
    `/v1/review-questions/${qid}/redirection`,
    { reviewTransitionId: rt ?? (await transition(taskId)), assigneeUserId: to },
    h,
  );
beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'review-question-search');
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

const search = async (q: string, extra: Record<string, string> = {}, who: ApiClient = alice) => {
  const path = `/v1/tenants/${tenant}/review-question-search?${new URLSearchParams({ q, ...extra })}`;
  const [result, original] = await Promise.all([migrated.get(who)!, who].map((c) => c.get(path)));
  expect(result.status).toBe(original.status);
  if (result.status === 200) {
    expect(result.body).toEqual(original.body);
    expect(result.headers.etag).toBe(original.headers.etag);
  } else {
    expect(result.body.code).toBe(original.body.code);
    expect(result.body.errors).toEqual(original.body.errors);
  }
  return result;
};
const found = async (q: string, extra: Record<string, string> = {}, who: ApiClient = alice) => {
  const r = await search(q, extra, who);
  expect(r.status).toBe(200);
  return ReviewQuestionSearchPage.parse(r.body);
};
const accept = async (taskId: string) =>
  carol
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'ok', noEvidenceCited: true },
      await ifm(taskId),
    )
    .expect(200);
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )?.version;
/** Every result is visible exactly as the direct discussion read shows it to the same person. */
async function expectSameAsDiscussion(page: ReviewQuestionSearchPage, who: ApiClient) {
  for (const r of page.items) {
    const d = await who.get(`/v1/tasks/${r.taskId}/review-questions`, h);
    expect(d.status).toBe(200);
    const q = ReviewQuestionList.parse(d.body).items.find((x) => x.id === r.questionId);
    expect(q).toMatchObject({
      status: r.status,
      reviewTransitionId: r.reviewTransitionId,
      current: r.current,
      replacesQuestionId: r.replacesQuestionId,
      replacedByQuestionId: r.replacedByQuestionId,
    });
  }
}

describe('Review questions and answers search (ADR-0178)', () => {
  it('finds a closed review by an answer-only phrase; one result when both sides match', async () => {
    const task = await inReview('Monthly warehouse totals');
    const ev = await evidence(task);
    const q = await ask(task, id('dave'), ev, 'Is the totals check flaky?');
    await answer(q.id, 'No: the nightly ledger sync lagged by an hour.', dave).expect(200);
    const both = await ask(task, id('alice'), ev, 'Is there rounding drift in totals?');
    await answer(both.id, 'Yes, rounding drift in two rows.', alice).expect(200);
    await accept(task);

    const a = await found('ledger sync');
    expect(a.items).toHaveLength(1);
    expect(a.items[0]).toMatchObject({
      questionId: q.id,
      taskId: task,
      taskTitle: 'Monthly warehouse totals',
      projectId: p.analyticsProject,
      matched: 'answer',
      status: 'answered',
      current: false,
      returned: false,
    });
    expect(a.items[0]?.excerpt).toMatch(/nightly ledger sync lagged/);
    const b = await found('ROUNDING DRIFT');
    expect(b.items.map((x) => [x.questionId, x.matched])).toEqual([[both.id, 'both']]);
    await expectSameAsDiscussion(a, dave);
    await expectSameAsDiscussion(b, carol);
  });

  it('distinguishes two review episodes, and an original question from its redirected successor', async () => {
    const task = await inReview('Episodes task');
    const ev = await evidence(task);
    const first = await ask(task, id('dave'), ev, 'Episode phrase: why does the export time out?');
    const firstReview = await transition(task);
    await answer(first.id, 'Large batch.', dave).expect(200);
    await carol
      .post(`/v1/tasks/${task}/transitions`, { to: 'ready', reason: 'Rework' }, await ifm(task))
      .expect(200);
    await intoReview(task);
    const second = await ask(task, id('dave'), ev, 'Episode phrase: still timing out?');
    // Dave leaves; Carol asks Alice instead.
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${id('dave')}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(id('dave'))}"` },
      )
      .expect(200);
    const succ = ReviewQuestion.parse((await redirect(second.id, task, id('alice'))).body);
    const r = await found('episode phrase');
    expect(r.items.map((x) => x.questionId)).toEqual([succ.id, second.id, first.id]);
    const [s, o, f] = r.items;
    expect(f).toMatchObject({
      reviewTransitionId: firstReview,
      current: false,
      status: 'answered',
    });
    expect(o).toMatchObject({
      current: true,
      status: 'withdrawn',
      replacedByQuestionId: succ.id,
      replacesQuestionId: null,
    });
    expect(s).toMatchObject({ current: true, status: 'open', replacesQuestionId: second.id });
    expect(o?.reviewTransitionId).not.toBe(firstReview);
    expect(o?.reviewTransitionId).toBe(s?.reviewTransitionId);
    expect(o?.reviewStartedAt).not.toBe(f?.reviewStartedAt);
    await expectSameAsDiscussion(r, alice);
    // The status filter applies before paging.
    expect(
      (await found('episode phrase', { status: 'open' })).items.map((x) => x.questionId),
    ).toEqual([succ.id]);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${id('dave')}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(id('dave'))}"` },
      )
      .expect(200);
    await accept(task);
  });

  it('matches LIKE wildcards literally and keeps to a visible project', async () => {
    const t1 = await inReview('Wildcards');
    const ev = await evidence(t1);
    const lit = await ask(t1, id('dave'), ev, 'Is coverage at 100%_done yet?');
    await ask(t1, id('alice'), ev, 'Is coverage at 100xxdone yet?');
    const t2 = await inReview('Other project', p.commerceProject);
    const ev2 = await evidence(t2);
    const other = await ask(t2, id('dave'), ev2, 'Is coverage at 100%_done in commerce?');
    expect((await found('100%_done')).items.map((x) => x.questionId)).toEqual([other.id, lit.id]);
    expect((await found('%%')).items).toEqual([]);
    expect((await found('__')).items).toEqual([]);
    expect(
      (await found('100%_done', { projectId: p.analyticsProject })).items.map((x) => x.questionId),
    ).toEqual([lit.id]);
    expect(
      (await found('100%_done', { projectId: p.commerceProject })).items.map((x) => x.questionId),
    ).toEqual([other.id]);
    // Another tenant's project is not found; another tenant's user sees nothing here.
    const bobTenant = await createTenant(bob, 'review-question-search-bob');
    const bp = await seedPortfolio(bob, bobTenant, 'beta');
    const cross = await search('100%_done', { projectId: bp.analyticsProject });
    expect(cross.status).toBe(404);
    expect((await search('100%_done', {}, bob)).status).toBeGreaterThanOrEqual(403);
    // Validation.
    expect((await search('x')).status).toBe(400);
    expect((await search('coverage', { status: 'pending' })).status).toBe(400);
    expect((await search('coverage', { extra: '1' })).status).toBe(400);
    await accept(t1);
    await accept(t2);
  });

  it('pages tied timestamps without loss or repeats; a cursor never continues another search', async () => {
    const task = await inReview('Tied');
    const made: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const ev = await evidence(task);
      made.push((await ask(task, id('dave'), ev, `Tied phrase number ${i}`)).id);
    }
    await db.su.query(`SET session_replication_role = replica`);
    await db.su.query(
      `UPDATE task_review_questions SET created_at = '2026-11-20T10:00:00.123456Z' WHERE id = ANY($1::uuid[])`,
      [made],
    );
    await db.su.query(`SET session_replication_role = DEFAULT`);
    const seenIds: string[] = [];
    let cursor: string | null = null;
    let first: string | null = null;
    do {
      const pg2: ReviewQuestionSearchPage = await found('tied phrase', {
        limit: '2',
        ...(cursor ? { cursor } : {}),
      });
      seenIds.push(...pg2.items.map((x) => x.questionId));
      cursor = pg2.nextCursor;
      first ??= cursor;
    } while (cursor);
    expect(seenIds).toEqual([...made].sort().reverse());
    // Bound to the text, filters and reader.
    const c = first ?? '';
    for (const [q, extra, who] of [
      ['other phrase', {}, alice],
      ['tied phrase', { status: 'open' }, alice],
      ['tied phrase', { projectId: p.analyticsProject }, alice],
      ['tied phrase', {}, carol],
    ] as const) {
      const r = await search(q, { limit: '2', cursor: c, ...extra }, who);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
    expect((await search('tied phrase', { limit: '2', cursor: 'garbage' })).status).toBe(400);
    await expectSameAsDiscussion(await found('tied phrase'), carol);
    await accept(task);
  });

  it('agrees with direct access: an auditor reads both; a suspended member reads neither', async () => {
    const task = await inReview('Visibility');
    const ev = await evidence(task);
    const q = await ask(task, id('dave'), ev, 'Visibility phrase here?');
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
    );
    await bob.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
    const audit = await found('visibility phrase', {}, bob);
    expect(audit.items.map((x) => x.questionId)).toEqual([q.id]);
    await expectSameAsDiscussion(audit, bob);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${id('dave')}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(id('dave'))}"` },
      )
      .expect(200);
    const direct = await dave.get(`/v1/tasks/${task}/review-questions`, h);
    const viaSearch = await search('visibility phrase', {}, dave);
    expect(direct.status).toBeGreaterThanOrEqual(403);
    expect(viaSearch.status).toBe(direct.status);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${id('dave')}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(id('dave'))}"` },
      )
      .expect(200);
    await accept(task);
  });
});
