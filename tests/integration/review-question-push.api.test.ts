import { createHash, createECDH, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  MemberList,
  PushDeliveryAction,
  PushPayload,
  PushSubscription,
  ReviewQuestion,
  ReviewQuestionList,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { browser, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';

/**
 * ADR-0168: review questions delivered to the right person and review. The ask form is bound to
 * the review it was rendered in: a form from an earlier review (even with the same reviewer) is
 * refused under the task lock before anything is recorded. "Question for you" (to the teammate
 * asked) and "Answer ready" (to the reviewer who asked) are opt-in pushes from the existing asked
 * and answered events, once per subscription, question and kind; recipient, review, reviewer,
 * question state and opt-in are rechecked at send, retry and click. The lock screen names the
 * company only; the click opens the exact question. Real PostgreSQL with RLS, Keycloak tokens,
 * the outbox relay and the sender; the push service is a scripted local server; only the task
 * entering review (what an agent run produces) and evidence are arranged directly.
 */
/** The value, or a test failure naming what was missing (no non-null assertions). */
function must<T>(v: T | null | undefined, what = 'value'): T {
  if (v === null || v === undefined) throw new Error(`missing ${what}`);
  return v;
}
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner, creates the tasks
let carol: ApiClient; // admin, the named reviewer
let dave: ApiClient; // member, the teammate asked
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const B = { d1: browser(), d2: browser(), c1: browser(), c2: browser(), a1: browser() };

const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body).task;
const ifm = async (id: string) => ({ ...h, 'If-Match': `"${(await detail(id)).version}"` });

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
async function inReview(title: string) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, reviewerUserId: ids.carol, acceptanceCriteria: ['Totals match'] },
          h,
        )
        .expect(201)
    ).body,
  );
  await intoReview(t.id);
  n += 1;
  const ev = await db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
     VALUES ($1,$2,'task',$3,'ci_check','github','https://github.com/acme/insights/actions/runs/7',$4,'{"conclusion":"failure"}',$5) RETURNING id`,
    [
      tenant,
      p.company,
      t.id,
      `sha256:${createHash('sha256').update(`push-${n}`).digest('hex')}`,
      ids.alice,
    ],
  );
  return { task: t.id, evidence: must(ev.rows[0]).id };
}
const list = async (taskId: string, who = carol) =>
  ReviewQuestionList.parse(
    (await who.get(`/v1/tasks/${taskId}/review-questions`, h).expect(200)).body,
  );
const ask = async (
  r: { task: string; evidence: string },
  text = 'Is this failed check flaky?',
  reviewTransitionId?: string,
) =>
  ReviewQuestion.parse(
    (
      await carol
        .post(
          `/v1/tasks/${r.task}/review-questions`,
          {
            reviewTransitionId: reviewTransitionId ?? (await list(r.task)).reviewTransitionId,
            assigneeUserId: ids.dave,
            evidenceId: r.evidence,
            question: text,
          },
          h,
        )
        .expect(201)
    ).body,
  );
const answer = async (id: string, text = 'Flaky: it passed on retry.') =>
  ReviewQuestion.parse(
    (await dave.post(`/v1/review-questions/${id}/answer`, { answer: text }, h).expect(200)).body,
  );
const accept = async (taskId: string) =>
  carol
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'Totals match', noEvidenceCited: true },
      await ifm(taskId),
    )
    .expect(200);
const reassign = async (taskId: string) =>
  carol.patch(`/v1/tasks/${taskId}`, { reviewerUserId: ids.alice }, await ifm(taskId)).expect(200);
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

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
let round = 0;
async function subscribe(
  who: ApiClient,
  b: ReturnType<typeof browser>,
  name: string,
  kinds: string[],
) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: b.keys, kinds },
      h,
    )
    .expect(201);
  const sub = PushSubscription.parse(r.body);
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    sub.id,
    `${push.base}/${name}`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  return sub.id;
}
const rows = async (sub: string) =>
  (
    await db.su.query<{
      id: string;
      kind: string;
      status: string;
      reason: string | null;
      episode: string;
      record_id: string;
      record_type: string;
    }>(
      `SELECT id, kind, status, reason, episode, record_id, record_type FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);
const action = async (who: ApiClient, sub: string, delivery: string) =>
  PushDeliveryAction.parse(
    await compareApiRead(
      who.at(native.publicUrl),
      who,
      `/v1/me/push-subscriptions/${sub}/deliveries/${delivery}/action`,
      h,
    ),
  );
/** Replays the stored event of `type` about question `id` `times` times. */
async function replay(type: string, id: string, times = 2) {
  for (let i = 0; i < times; i += 1)
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload FROM outbox_events
        WHERE tenant_id = $1 AND event_type = $2 AND payload->>'id' = $3 LIMIT 1`,
      [tenant, type, id],
    );
}
/** Makes every pending retry of `sub` due now. */
const due = (sub: string) =>
  db.su.query(
    `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE subscription_id = $1 AND status = 'pending'`,
    [sub],
  );
let subs: Record<'d1' | 'd2' | 'c1' | 'c2' | 'a1', { id: string; name: string }>;

beforeAll(async () => {
  push = await startPushReceiver();
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, {
    env: {
      VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
      VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
      VAPID_SUBJECT: 'mailto:ops@example.test',
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
    },
  });
  relayDb = createDb(db.runtimeUrl, { max: 2 });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'review-question-push');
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
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  await push?.close();
});

beforeEach(async () => {
  await drain();
  await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
  round += 1;
  const both = ['review_question', 'review_answer'];
  const mk = async (k: keyof typeof B, who: ApiClient) => {
    const name = `${k}-${round}`;
    return { id: await subscribe(who, B[k], name, both), name };
  };
  subs = {
    d1: await mk('d1', dave),
    d2: await mk('d2', dave),
    c1: await mk('c1', carol),
    c2: await mk('c2', carol),
    a1: await mk('a1', alice),
  };
  push.seen.length = 0;
});

describe('a form bound to the review it was opened in (ADR-0168)', () => {
  it('an old form submitted in a later review by the same reviewer records no question, event or delivery', async () => {
    const r = await inReview('Stale tab');
    const opened = (await list(r.task)).reviewTransitionId;
    expect(opened).not.toBeNull();
    // Through rework into a second review with the same reviewer.
    await carol
      .post(`/v1/tasks/${r.task}/transitions`, { to: 'ready', reason: 'Fix it' }, await ifm(r.task))
      .expect(200);
    // While out of review, the old form is refused too.
    const out = await carol
      .post(
        `/v1/tasks/${r.task}/review-questions`,
        {
          reviewTransitionId: opened,
          assigneeUserId: ids.dave,
          evidenceId: r.evidence,
          question: 'Old tab, out of review',
        },
        h,
      )
      .expect(412);
    expect(out.body.code).toBe('review_changed');
    await intoReview(r.task);
    const now = (await list(r.task)).reviewTransitionId;
    expect(now).not.toBeNull();
    expect(now).not.toBe(opened);
    expect((await detail(r.task)).reviewerUserId).toBe(ids.carol);
    const stale = await carol
      .post(
        `/v1/tasks/${r.task}/review-questions`,
        {
          reviewTransitionId: opened,
          assigneeUserId: ids.dave,
          evidenceId: r.evidence,
          question: 'Old tab, later review',
        },
        h,
      )
      .expect(412);
    expect(stale.body.code).toBe('review_changed');
    await drain();
    expect(
      (await db.su.query(`SELECT 1 FROM task_review_questions WHERE task_id = $1`, [r.task])).rows,
    ).toEqual([]);
    expect(
      (
        await db.su.query(
          `SELECT 1 FROM outbox_events WHERE aggregate_id = $1 AND event_type LIKE 'TaskReviewQuestion%'
           UNION ALL SELECT 1 FROM audit_events WHERE resource_id = $1 AND action LIKE 'task.review_question%'`,
          [r.task],
        )
      ).rows,
    ).toEqual([]);
    for (const s of Object.values(subs)) expect(await rows(s.id)).toEqual([]);
    // A made-up review id is refused the same way; the current one is accepted.
    await carol
      .post(
        `/v1/tasks/${r.task}/review-questions`,
        {
          reviewTransitionId: randomUUID(),
          assigneeUserId: ids.dave,
          evidenceId: r.evidence,
          question: 'Invented review',
        },
        h,
      )
      .expect(412);
    // Other tenant, wrong role (member is not the reviewer), missing binding.
    const body = {
      reviewTransitionId: now,
      assigneeUserId: ids.dave,
      evidenceId: r.evidence,
      question: 'x',
    };
    await bob.post(`/v1/tasks/${r.task}/review-questions`, body, h).expect(404);
    await dave
      .post(`/v1/tasks/${r.task}/review-questions`, { ...body, assigneeUserId: ids.alice }, h)
      .expect(403);
    await carol
      .post(
        `/v1/tasks/${r.task}/review-questions`,
        { assigneeUserId: ids.dave, evidenceId: r.evidence, question: 'x' },
        h,
      )
      .expect(400);
    const q = await ask(r, 'Current review', now ?? undefined);
    expect(q).toMatchObject({ reviewTransitionId: now, current: true });
    await accept(r.task);
  });
});

describe('Question for you and Answer ready (ADR-0168)', () => {
  it('one delivery per opted-in device and kind, replayed events plan nothing new, generic text opens the exact question', async () => {
    const r = await inReview('Monthly totals');
    const q = await ask(r, 'Is this failed check flaky, or a regression?');
    await drain();
    for (const s of [subs.d1, subs.d2])
      expect(await rows(s.id)).toMatchObject([
        {
          kind: 'review_question',
          status: 'pending',
          episode: `review_question:${q.id}`,
          record_type: 'review_question',
          record_id: q.id,
        },
      ]);
    // Nobody else is asked: not the reviewer, not the owner.
    for (const s of [subs.c1, subs.c2, subs.a1]) expect(await rows(s.id)).toEqual([]);
    await replay('TaskReviewQuestionAsked', q.id);
    await drain();
    for (const s of [subs.d1, subs.d2]) expect(await rows(s.id)).toHaveLength(1);
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 2 });
    const path = `/t/${tenant}/task/${r.task}#review-question-${q.id}`;
    const qp = PushPayload.parse(B.d1.decrypt(must(hits(subs.d1.name)[0]).body));
    expect(qp).toEqual({
      title: 'AI Company OS',
      body: 'A reviewer has a question for you about review evidence in Acme.',
      url: path,
      tag: `review_question:${q.id}`,
    });
    expect(JSON.stringify(qp)).not.toMatch(/flaky|regression|Monthly/);
    expect(hits(subs.d2.name)).toHaveLength(1);
    const [dq] = await rows(subs.d1.id);
    expect(await action(dave, subs.d1.id, must(dq).id)).toMatchObject({ state: 'open', path });

    // The answer: one "Answer ready" per reviewer device.
    await answer(q.id, 'Flaky: it passed on retry.');
    await replay('TaskReviewQuestionAnswered', q.id);
    await drain();
    for (const s of [subs.c1, subs.c2])
      expect(await rows(s.id)).toMatchObject([
        { kind: 'review_answer', status: 'pending', episode: `review_answer:${q.id}` },
      ]);
    for (const s of [subs.d1, subs.d2]) expect(await rows(s.id)).toHaveLength(1);
    expect(await rows(subs.a1.id)).toEqual([]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 2 });
    const ap = PushPayload.parse(B.c1.decrypt(must(hits(subs.c1.name)[0]).body));
    expect(ap).toEqual({
      title: 'AI Company OS',
      body: 'A teammate answered your review question in Acme.',
      url: path,
      tag: `review_answer:${q.id}`,
    });
    expect(JSON.stringify(ap)).not.toMatch(/Flaky|retry|Monthly/);
    const [ca] = await rows(subs.c1.id);
    expect(await action(carol, subs.c1.id, must(ca).id)).toMatchObject({ state: 'open', path });
    // Once answered the teammate's alert is over; once accepted the reviewer's is too.
    expect(await action(dave, subs.d1.id, must(dq).id)).toMatchObject({
      state: 'ended',
      path: null,
    });
    // Another tenant's user cannot read the delivery's action.
    await bob
      .at(native.publicUrl)
      .get(`/v1/me/push-subscriptions/${subs.c1.id}/deliveries/${must(ca).id}/action`, h)
      .expect(404);
    await accept(r.task);
    expect(await action(carol, subs.c1.id, must(ca).id)).toMatchObject({
      state: 'ended',
      path: null,
    });
  });

  it('withdrawn, reassigned, suspended or closed before the retry: the obsolete question alert is suppressed', async () => {
    for (const change of ['withdraw', 'reassign', 'suspend', 'close'] as const) {
      push.seen.length = 0;
      push.respond(subs.d1.name, { status: 503, headers: { 'retry-after': '1' } });
      const r = await inReview(`Question ${change}`);
      const q = await ask(r);
      await drain();
      await db.su.query(`DELETE FROM push_deliveries WHERE subscription_id = $1`, [subs.d2.id]);
      expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
      const [d] = await rows(subs.d1.id);
      expect(d).toMatchObject({ status: 'pending', episode: `review_question:${q.id}` });
      if (change === 'withdraw')
        await carol.post(`/v1/review-questions/${q.id}/withdrawal`, {}, h).expect(200);
      if (change === 'reassign') await reassign(r.task);
      if (change === 'suspend') await suspend(ids.dave ?? '');
      if (change === 'close') await accept(r.task);
      await due(subs.d1.id);
      await sender().runOnce();
      // Not sent again: skipped, or gone with a subscription the suspension removed.
      expect((await rows(subs.d1.id)).filter((x) => x.status !== 'skipped')).toEqual([]);
      expect(hits(subs.d1.name)).toHaveLength(1); // only the 503
      if (change === 'suspend') await reinstate(ids.dave ?? '', 'member');
      else expect(await action(dave, subs.d1.id, must(d).id)).toMatchObject({ state: 'ended' });
      if (change === 'reassign')
        await alice
          .post(
            `/v1/tasks/${r.task}/transitions`,
            { to: 'accepted', reason: 'done', noEvidenceCited: true },
            await ifm(r.task),
          )
          .expect(200);
      await db.su.query(`DELETE FROM push_deliveries WHERE tenant_id = $1`, [tenant]);
    }
  });

  it('reassigned, suspended or closed before the retry: the obsolete answer alert is suppressed', async () => {
    for (const change of ['reassign', 'suspend', 'close'] as const) {
      push.seen.length = 0;
      push.respond(subs.c1.name, { status: 503, headers: { 'retry-after': '1' } });
      const r = await inReview(`Answer ${change}`);
      const q = await ask(r);
      await answer(q.id);
      await drain();
      await db.su.query(
        `DELETE FROM push_deliveries WHERE tenant_id = $1 AND subscription_id <> $2`,
        [tenant, subs.c1.id],
      );
      expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
      const [d] = await rows(subs.c1.id);
      expect(d).toMatchObject({ status: 'pending', episode: `review_answer:${q.id}` });
      expect(await action(carol, subs.c1.id, must(d).id)).toMatchObject({ state: 'open' });
      if (change === 'reassign') await reassign(r.task);
      if (change === 'suspend') await suspend(ids.carol ?? '');
      if (change === 'close') await accept(r.task);
      await due(subs.c1.id);
      await sender().runOnce();
      expect((await rows(subs.c1.id)).filter((x) => x.status !== 'skipped')).toEqual([]);
      expect(hits(subs.c1.name)).toHaveLength(1); // only the 503
      if (change === 'suspend') await reinstate(ids.carol ?? '', 'admin');
      else expect(await action(carol, subs.c1.id, must(d).id)).toMatchObject({ state: 'ended' });
      if (change === 'reassign')
        await alice
          .post(
            `/v1/tasks/${r.task}/transitions`,
            { to: 'accepted', reason: 'done', noEvidenceCited: true },
            await ifm(r.task),
          )
          .expect(200);
      await db.su.query(`DELETE FROM push_deliveries WHERE tenant_id = $1`, [tenant]);
    }
  });

  it('the opt-in is rechecked at send: a browser that turned the kind off is not alerted', async () => {
    const r = await inReview('Opt out');
    const q = await ask(r);
    await drain();
    await db.su.query(
      `UPDATE push_subscriptions SET kinds = ARRAY['review_answer'] WHERE id = $1`,
      [subs.d1.id],
    );
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 1, skipped: 1 });
    expect((await rows(subs.d1.id))[0]).toMatchObject({
      status: 'skipped',
      reason: 'kind turned off',
      episode: `review_question:${q.id}`,
    });
    expect(hits(subs.d1.name)).toHaveLength(0);
    expect(hits(subs.d2.name)).toHaveLength(1);
    await accept(r.task);
  });
});
