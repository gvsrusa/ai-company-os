import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChangeReviewResult,
  ChangesPage,
  InvitationCreated,
  ReviewQuestion,
  ReviewQuestionList,
  Task,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0188: company "Changes since" shows task review question handoffs, each from the question's
 * own record: asked, returned to the reviewer, asked of someone else instead (one entry for the
 * withdrawal and the successor committed together) and answered. Who handed the decision to
 * whom, in which review, with the exact question link; never the question, answer or return
 * reason. Window, cursor, project filter and per-reader marks are the feed's own. Real
 * PostgreSQL with RLS and Keycloak tokens; only what an agent run produces (the move into review,
 * evidence) is arranged.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner; the second teammate asked
let carol: ApiClient; // admin, the named reviewer
let dave: ApiClient; // member, the teammate asked first
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let start: string;
let task: string;
const ids: Record<string, string> = {};
const id = (k: string) => ids[k] ?? '';

const QUESTION = 'SECRET-TASK-QUESTION: did the rounding change break totals?';
const REASON = 'SECRET-RETURN-REASON: billing owns rounding, not me.';
const ANSWER = 'SECRET-TASK-ANSWER: no, totals are rounded after summing.';

type Item = ReturnType<typeof ChangesPage.parse>['items'][number];
const REVIEW_KINDS = [
  'task_review_asked',
  'task_review_redirected',
  'task_review_answered',
  'task_review_returned',
];

async function intoReview(taskId: string, states = ['ready', 'running', 'in_review']) {
  for (const s of states)
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id, created_at)
     VALUES ($1, $2, $3, 'running', 'in_review', 'agent', gen_random_uuid(), 'run completed unverified', gen_random_uuid(), clock_timestamp())`,
    [tenant, p.company, taskId],
  );
}
const transition = async (taskId: string) =>
  (
    await db.su.query<{ id: string | null }>(
      `SELECT task_review_transition(tenant_id, id) AS id FROM tasks WHERE id = $1`,
      [taskId],
    )
  ).rows[0]?.id ?? '00000000-0000-4000-8000-000000000000';

type Q = Record<string, string | string[]>;
const read = async (c: ApiClient, q: Q, headers = h) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) for (const x of [v].flat()) s.append(k, x);
  return c.at(native.publicUrl).get(`/v1/companies/${p.company}/changes?${s}`, headers);
};
/** Every entry of the window, page by page, and the raw bodies. */
async function feed(c: ApiClient, q: Q, limit = 100) {
  const all: Item[] = [];
  const pages: ReturnType<typeof ChangesPage.parse>[] = [];
  let raw = '';
  let cursor: string | null = null;
  do {
    const r = await read(c, { ...q, limit: String(limit), ...(cursor ? { cursor } : {}) });
    expect(r.status).toBe(200);
    raw += JSON.stringify(r.body);
    const page = ChangesPage.parse(r.body);
    pages.push(page);
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return { all, pages, raw, review: all.filter((i) => REVIEW_KINDS.includes(i.kind)) };
}
const handoffs = (items: Item[]) =>
  items.map((i) => {
    const d = i.detail as { kind: string; from: string; to: string; questionId: string };
    return [i.kind, i.actorId, d.from, d.to, d.questionId];
  });

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'task-review-changes');
  bobTenant = await createTenant(bob, 'task-review-changes-other');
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
  ] as const)
    ids[k] = (await c.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  start =
    (
      await db.su.query<{ t: string }>(
        `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t`,
      )
    ).rows[0]?.t ?? '';

  task = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title: 'Totals by region', reviewerUserId: id('carol'), acceptanceCriteria: ['Match'] },
          h,
        )
        .expect(201)
    ).body,
  ).id;
  await intoReview(task);
  const ev = await db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
     VALUES ($1,$2,'task',$3,'ci_check','github','https://github.com/acme/insights/actions/runs/9',$4,'{"conclusion":"failure"}',$5) RETURNING id`,
    [
      tenant,
      p.company,
      task,
      `sha256:${createHash('sha256').update('task-review-changes').digest('hex')}`,
      id('alice'),
    ],
  );
  ids.evidence = ev.rows[0]?.id ?? '';

  // Carol asks Dave; Dave returns it; Carol asks Alice instead; Alice answers.
  const q1 = ReviewQuestion.parse(
    (
      await carol
        .post(
          `/v1/tasks/${task}/review-questions`,
          {
            reviewTransitionId: await transition(task),
            assigneeUserId: id('dave'),
            evidenceId: id('evidence'),
            question: QUESTION,
          },
          h,
        )
        .expect(201)
    ).body,
  );
  ids.q1 = q1.id;
  await dave
    .post(
      `/v1/review-questions/${q1.id}/return`,
      { reviewTransitionId: await transition(task), reason: REASON },
      h,
    )
    .expect(200);
  const q2 = ReviewQuestion.parse(
    (
      await carol
        .post(
          `/v1/review-questions/${q1.id}/redirection`,
          { reviewTransitionId: await transition(task), assigneeUserId: id('alice') },
          h,
        )
        .expect(201)
    ).body,
  );
  ids.q2 = q2.id;
  await alice.post(`/v1/review-questions/${q2.id}/answer`, { answer: ANSWER }, h).expect(200);
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('Task review question handoffs in company Changes since (ADR-0188)', () => {
  it('lists asked, returned, redirected and answered in order, with actor, recipient and the exact question', async () => {
    const { review, raw } = await feed(carol, { since: start });
    expect(handoffs(review)).toEqual([
      ['task_review_asked', id('carol'), id('carol'), id('dave'), id('q1')],
      ['task_review_returned', id('dave'), id('dave'), id('carol'), id('q1')],
      ['task_review_redirected', id('carol'), id('carol'), id('alice'), id('q2')],
      ['task_review_answered', id('alice'), id('alice'), id('carol'), id('q2')],
    ]);
    expect(review.map((i) => i.source)).toEqual([
      { type: 'task_review_question', id: id('q1') },
      { type: 'task_review_return', id: id('q1') },
      { type: 'task_review_question', id: id('q2') },
      { type: 'task_review_answer', id: id('q2') },
    ]);
    const rt = await transition(task);
    for (const i of review) {
      expect(i.actorType).toBe('human');
      expect(i.task?.id).toBe(task);
      expect(i.subject).toEqual({ type: 'task', id: task, title: 'Totals by region' });
      expect(i.project.id).toBe(p.analyticsProject);
      expect(i.detail).toMatchObject({ reviewTransitionId: rt, current: true });
    }
    // The redirect is one handoff: the withdrawal of q1 is not an entry of its own.
    expect(review[2]?.detail).toMatchObject({
      replacesQuestionId: id('q1'),
      previousAssignee: id('dave'),
    });
    // Discussion text never reaches the feed.
    for (const secret of [QUESTION, REASON, ANSWER, 'SECRET']) expect(raw).not.toContain(secret);
  });

  it('a redirect at a page boundary is one entry, neither split nor repeated', async () => {
    const { all } = await feed(carol, { since: start });
    const at = all.findIndex((i) => i.kind === 'task_review_redirected');
    expect(at).toBeGreaterThanOrEqual(0);
    const first = ChangesPage.parse(
      (await read(carol, { since: start, limit: String(at + 1) })).body,
    );
    expect(first.items.at(-1)?.kind).toBe('task_review_redirected');
    expect(first.nextCursor).not.toBeNull();
    const second = ChangesPage.parse(
      (
        await read(carol, {
          since: start,
          limit: '100',
          cursor: first.nextCursor ?? '',
        })
      ).body,
    );
    expect(second.items[0]?.kind).toBe('task_review_answered');
    const keys = [...first.items, ...second.items].map((i) => `${i.source.type}:${i.source.id}`);
    expect(keys).toEqual(all.map((i) => `${i.source.type}:${i.source.id}`));
    expect(new Set(keys).size).toBe(keys.length);
    // Page by page in twos as well.
    const paged = await feed(carol, { since: start }, 2);
    expect(paged.all.map((i) => `${i.source.type}:${i.source.id}`)).toEqual(keys);
  });

  it('marking the page reviewed is per reader', async () => {
    const page = ChangesPage.parse((await read(alice, { since: start, limit: '100' })).body);
    const res = ChangeReviewResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(
            `/v1/companies/${p.company}/changes/reviews`,
            { token: page.reviewToken, since: start },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(res.marked).toBe(page.items.length);
    expect((await feed(alice, { since: start, view: 'unreviewed' })).review).toEqual([]);
    expect((await feed(alice, { since: start })).review.every((i) => i.reviewedAt !== null)).toBe(
      true,
    );
    const daveLeft = (await feed(dave, { since: start, view: 'unreviewed' })).review;
    expect(daveLeft).toHaveLength(4);
    expect(daveLeft.every((i) => i.reviewedAt === null)).toBe(true);
    // Dave's token cannot be replayed by Alice.
    const davePage = ChangesPage.parse((await read(dave, { since: start, limit: '100' })).body);
    const replay = await alice
      .at(native.publicUrl)
      .post(
        `/v1/companies/${p.company}/changes/reviews`,
        { token: davePage.reviewToken, since: start },
        h,
      );
    expect(replay.status).toBe(400);
  });

  it('a project filter keeps them to their project; another tenant reads nothing', async () => {
    expect((await feed(carol, { since: start, project: p.commerceProject })).review).toEqual([]);
    expect((await feed(carol, { since: start, project: p.analyticsProject })).review).toHaveLength(
      4,
    );
    const theirs = await read(bob, { since: start }, { 'X-Tenant-Id': bobTenant });
    expect(theirs.status).toBe(404);
    const raw = JSON.stringify(theirs.body);
    for (const x of [id('q1'), id('q2'), QUESTION, ANSWER, REASON]) expect(raw).not.toContain(x);
    const foreign = await read(bob, { since: start }, h);
    expect([403, 404]).toContain(foreign.status);
  });

  it('a new review leaves the old exchange intact and historical, linked to the task history', async () => {
    const before = (await feed(carol, { since: start })).review;
    const old = await transition(task);
    // The reviewer sends it back (the review ends) and a later run brings it back into review:
    // a new episode.
    await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [task]);
    await intoReview(task, ['running', 'in_review']);
    expect(await transition(task)).not.toBe(old);
    const after = (await feed(carol, { since: start })).review;
    expect(after.map((i) => [i.source, i.kind, i.actorId, i.at])).toEqual(
      before.map((i) => [i.source, i.kind, i.actorId, i.at]),
    );
    for (const i of after)
      expect(i.detail).toMatchObject({ reviewTransitionId: old, current: false });
    // The task keeps the exchange, now outside the current review.
    const list = ReviewQuestionList.parse(
      (await carol.get(`/v1/tasks/${task}/review-questions`, h).expect(200)).body,
    );
    const byId = new Map(list.items.map((q) => [q.id, q]));
    expect(byId.get(id('q1'))?.status).toBe('withdrawn');
    expect(byId.get(id('q2'))?.status).toBe('answered');
    expect(list.items.every((q) => !q.current)).toBe(true);
  });
});
