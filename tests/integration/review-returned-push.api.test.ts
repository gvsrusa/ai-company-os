import { createHash, createECDH } from 'node:crypto';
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
 * ADR-0183: "Question returned": an opt-in push to the reviewer who asked, once the teammate
 * asked returns the question (ADR-0178), planned from the existing return event once per
 * subscription and return. Before every send and retry the sender rechecks, as the subscriber,
 * the same review, the current named reviewer, the still-unresolved return, membership and the
 * live opt-in. The lock screen names the company only; the click opens the exact question and its
 * "Ask someone else" control; the teammate's reason stays in the authenticated discussion. Real
 * PostgreSQL with RLS, Keycloak tokens, the outbox relay and the sender; the push service is a
 * scripted local server; only the task entering review and evidence are arranged directly.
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
      `sha256:${createHash('sha256').update(`returned-push-${n}`).digest('hex')}`,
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
  tenant = await createTenant(alice, 'review-returned-push');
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
  const both = ['review_question', 'review_answer', 'review_returned'];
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

const giveBack = async (qid: string, taskId: string, reason = REASON) =>
  dave
    .post(
      `/v1/review-questions/${qid}/return`,
      { reviewTransitionId: (await list(taskId)).reviewTransitionId, reason },
      h,
    )
    .expect(200);
const redirect = async (qid: string, taskId: string) =>
  ReviewQuestion.parse(
    (
      await carol
        .post(
          `/v1/review-questions/${qid}/redirection`,
          {
            reviewTransitionId: (await list(taskId)).reviewTransitionId,
            assigneeUserId: ids.alice,
          },
          h,
        )
        .expect(201)
    ).body,
  );
const REASON = 'Ask Priya on billing; I never touched the export job.';
/** Keeps only the reviewer's deliveries (drops the teammate's earlier question alerts). */
const keepReviewer = () =>
  db.su.query(
    `DELETE FROM push_deliveries WHERE tenant_id = $1 AND subscription_id NOT IN ($2, $3)`,
    [tenant, subs.c1.id, subs.c2.id],
  );

describe('Question returned (ADR-0183)', () => {
  it('one delivery per reviewer device; replayed return events plan nothing new; generic text opens the exact question', async () => {
    const r = await inReview('Monthly totals');
    const q = await ask(r, 'Is this failed check flaky, or a regression?');
    await drain();
    await db.su.query(`DELETE FROM push_deliveries WHERE tenant_id = $1`, [tenant]);
    await giveBack(q.id, r.task);
    await replay('TaskReviewQuestionReturned', q.id);
    await drain();
    for (const s of [subs.c1, subs.c2])
      expect(await rows(s.id)).toMatchObject([
        {
          kind: 'review_returned',
          status: 'pending',
          episode: `review_returned:${q.id}`,
          record_type: 'review_question',
          record_id: q.id,
        },
      ]);
    // Only the reviewer who asked: not the teammate who returned it, not the owner.
    for (const s of [subs.d1, subs.d2, subs.a1]) expect(await rows(s.id)).toEqual([]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 2 });
    const path = `/t/${tenant}/task/${r.task}#review-question-${q.id}`;
    for (const k of ['c1', 'c2'] as const) {
      expect(hits(subs[k].name)).toHaveLength(1);
      const payload = PushPayload.parse(B[k].decrypt(must(hits(subs[k].name)[0]).body));
      expect(payload).toEqual({
        title: 'AI Company OS',
        body: 'A teammate returned your review question to you in Acme.',
        url: path,
        tag: `review_returned:${q.id}`,
      });
      // The reason (and the question) stay in the authenticated discussion.
      expect(JSON.stringify(payload)).not.toMatch(/Priya|billing|export|flaky|Monthly/);
    }
    // Nor do the stored event or the delivery rows carry the reason.
    const stored = await db.su.query<{ payload: unknown }>(
      `SELECT payload FROM outbox_events WHERE tenant_id = $1 AND event_type = 'TaskReviewQuestionReturned'`,
      [tenant],
    );
    expect(JSON.stringify(stored.rows)).not.toMatch(/Priya|billing/);
    const [d] = await rows(subs.c1.id);
    expect(await action(carol, subs.c1.id, must(d).id)).toMatchObject({ state: 'open', path });
    // The authenticated discussion has the reason and offers "Ask someone else" (returned).
    const listed = (await list(r.task)).items.find((x) => x.id === q.id);
    expect(listed?.returned?.reason).toBe(REASON);
    // Another tenant's user cannot read the delivery's action or the discussion.
    await bob
      .at(native.publicUrl)
      .get(`/v1/me/push-subscriptions/${subs.c1.id}/deliveries/${must(d).id}/action`, h)
      .expect(404);
    expect([403, 404]).toContain((await bob.get(`/v1/tasks/${r.task}/review-questions`, h)).status);
    // Once asked again of someone else, the return is resolved: the alert's action ends.
    await redirect(q.id, r.task);
    expect(await action(carol, subs.c1.id, must(d).id)).toMatchObject({
      state: 'ended',
      path: null,
    });
    await accept(r.task);
  });

  it('redirected, accepted, withdrawn, reassigned or suspended right after the return: nothing is planned', async () => {
    for (const change of ['redirect', 'accept', 'withdraw', 'reassign', 'suspend'] as const) {
      const r = await inReview(`Immediate ${change}`);
      const q = await ask(r);
      await drain();
      await db.su.query(`DELETE FROM push_deliveries WHERE tenant_id = $1`, [tenant]);
      await giveBack(q.id, r.task);
      if (change === 'redirect') await redirect(q.id, r.task);
      if (change === 'accept') await accept(r.task);
      if (change === 'withdraw')
        await carol.post(`/v1/review-questions/${q.id}/withdrawal`, {}, h).expect(200);
      if (change === 'reassign') await reassign(r.task);
      if (change === 'suspend') await suspend(ids.carol ?? '');
      await drain();
      const planned = async () =>
        (
          await db.su.query<{ status: string; reason: string | null }>(
            `SELECT status, reason FROM push_deliveries WHERE tenant_id = $1 AND kind = 'review_returned'`,
            [tenant],
          )
        ).rows;
      if (change !== 'suspend') expect(await planned()).toEqual([]);
      else {
        // Membership is the sender's call: planned for both devices, neither is alerted.
        expect(await planned()).toHaveLength(2);
        push.seen.length = 0;
        await sender().runOnce();
        expect(await planned()).toEqual([
          { status: 'skipped', reason: 'not an active member' },
          { status: 'skipped', reason: 'not an active member' },
        ]);
        expect(
          push.seen.filter((x) => x.path === `/${subs.c1.name}` || x.path === `/${subs.c2.name}`),
        ).toEqual([]);
      }
      if (change === 'suspend') await reinstate(ids.carol ?? '', 'admin');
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

  it('redirected, accepted, reassigned or suspended before the retry: the obsolete alert is suppressed', async () => {
    for (const change of ['redirect', 'accept', 'reassign', 'suspend'] as const) {
      push.seen.length = 0;
      push.respond(subs.c1.name, { status: 503, headers: { 'retry-after': '1' } });
      const r = await inReview(`Retry ${change}`);
      const q = await ask(r);
      await drain();
      await db.su.query(`DELETE FROM push_deliveries WHERE tenant_id = $1`, [tenant]);
      await giveBack(q.id, r.task);
      await drain();
      await db.su.query(
        `DELETE FROM push_deliveries WHERE tenant_id = $1 AND subscription_id <> $2`,
        [tenant, subs.c1.id],
      );
      expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
      const [d] = await rows(subs.c1.id);
      expect(d).toMatchObject({ status: 'pending', episode: `review_returned:${q.id}` });
      expect(await action(carol, subs.c1.id, must(d).id)).toMatchObject({ state: 'open' });
      if (change === 'redirect') await redirect(q.id, r.task);
      if (change === 'accept') await accept(r.task);
      if (change === 'reassign') await reassign(r.task);
      if (change === 'suspend') await suspend(ids.carol ?? '');
      await drain();
      await keepReviewer();
      await due(subs.c1.id);
      await sender().runOnce();
      // Not sent again: skipped, or gone with a subscription the suspension removed.
      expect(
        (await rows(subs.c1.id)).filter(
          (x) => x.kind === 'review_returned' && x.status !== 'skipped',
        ),
      ).toEqual([]);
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

  it('the opt-in is planned and rechecked live: a device without the kind, and one that turned it off before the retry, are not alerted', async () => {
    const r = await inReview('Opt out');
    const q = await ask(r);
    await drain();
    await db.su.query(`DELETE FROM push_deliveries WHERE tenant_id = $1`, [tenant]);
    // c2 never asked for returned questions: nothing is planned for it.
    await db.su.query(
      `UPDATE push_subscriptions SET kinds = ARRAY['review_answer'] WHERE id = $1`,
      [subs.c2.id],
    );
    push.respond(subs.c1.name, { status: 503, headers: { 'retry-after': '1' } });
    await giveBack(q.id, r.task);
    await drain();
    expect(await rows(subs.c2.id)).toEqual([]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    // c1 turns the kind off before the retry.
    await db.su.query(
      `UPDATE push_subscriptions SET kinds = ARRAY['review_question','review_answer'] WHERE id = $1`,
      [subs.c1.id],
    );
    await due(subs.c1.id);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1 });
    expect((await rows(subs.c1.id))[0]).toMatchObject({
      status: 'skipped',
      reason: 'kind turned off',
      episode: `review_returned:${q.id}`,
    });
    expect(hits(subs.c1.name)).toHaveLength(1); // only the 503
    await accept(r.task);
  });

  it('a delivery for a question that was never returned, or of another episode, is never sent', async () => {
    const r = await inReview('Not returned');
    const q = await ask(r);
    await drain();
    await db.su.query(`DELETE FROM push_deliveries WHERE tenant_id = $1`, [tenant]);
    const ev = await db.su.query<{ id: string }>(
      `SELECT id FROM outbox_events WHERE tenant_id = $1 AND event_type = 'TaskReviewQuestionAsked' AND payload->>'id' = $2`,
      [tenant, q.id],
    );
    // Arranged rows (as if planned in error): the sender's live check refuses both.
    await db.su.query(
      `INSERT INTO push_deliveries (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id)
       VALUES ($1, $2, $3, 'review_returned', 'review_question', $4, $5, $6)`,
      [tenant, subs.c1.id, p.company, q.id, `review_returned:${q.id}`, must(ev.rows[0]).id],
    );
    // The database refuses an episode that does not name the kind and question.
    await expect(
      db.su.query(
        `INSERT INTO push_deliveries (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id)
         VALUES ($1, $2, $3, 'review_returned', 'review_question', $4, $5, $6)`,
        [tenant, subs.c2.id, p.company, q.id, `review_answer:${q.id}`, must(ev.rows[0]).id],
      ),
    ).rejects.toThrow(/push_deliveries_record_kind_check/);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1 });
    expect((await rows(subs.c1.id))[0]).toMatchObject({
      status: 'skipped',
      reason: 'not actionable by the subscriber',
    });
    expect(push.seen).toEqual([]);
    // The teammate's own device never gets the reviewer's kind even when it asked for it.
    await giveBack(q.id, r.task);
    await drain();
    for (const s of [subs.d1, subs.d2, subs.a1])
      expect((await rows(s.id)).filter((x) => x.kind === 'review_returned')).toEqual([]);
    await accept(r.task);
  });
});
