import { createHash, createECDH } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  PushDeliveryAction,
  PushDeliveryPage,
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
 * ADR-0178: a pending or retried "Answer ready" push is not sent once the reviewer marked that
 * answer seen (from any device). The sender looks the mark up for the exact tenant, question and
 * reviewer right before the request; a delivery already handed to the push service keeps its
 * record; the alert's "Open current action" link (which only resolves) still opens the authorized
 * discussion; opening it marks nothing. Delivery history says "Already seen". Real PostgreSQL with
 * RLS, Keycloak tokens, the outbox relay and the sender; the push service is a local server.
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
      `sha256:${createHash('sha256').update(`seen-push-${n}`).digest('hex')}`,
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
  tenant = await createTenant(alice, 'review-answer-seen-push');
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

const seen = (qid: string, who = carol) =>
  who.post(`/v1/review-questions/${qid}/answer-seen`, {}, h).expect(200);
const history = async (sub: string, who = carol) =>
  PushDeliveryPage.parse(
    (await who.get(`/v1/me/push-subscriptions/${sub}/deliveries`, h).expect(200)).body,
  );
/** Only the reviewer's two devices keep deliveries (the teammate's question alerts are dropped). */
const keepReviewer = () =>
  db.su.query(
    `DELETE FROM push_deliveries WHERE tenant_id = $1 AND subscription_id NOT IN ($2, $3)`,
    [tenant, subs.c1.id, subs.c2.id],
  );

describe('Answer ready after Mark seen (ADR-0178)', () => {
  it('queued on two devices, marked seen, then the sender runs: no request; history says Already seen', async () => {
    const r = await inReview('Seen before send');
    const q = await ask(r, 'Is the check flaky?');
    await answer(q.id, 'Flaky.');
    await drain();
    await keepReviewer();
    for (const s of [subs.c1, subs.c2])
      expect(await rows(s.id)).toMatchObject([{ kind: 'review_answer', status: 'pending' }]);
    await seen(q.id);
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 0, skipped: 2 });
    expect(push.seen).toEqual([]);
    for (const s of [subs.c1, subs.c2]) {
      expect(await rows(s.id)).toMatchObject([{ status: 'skipped', reason: 'already seen' }]);
      expect((await history(s.id)).items[0]).toMatchObject({
        kind: 'review_answer',
        state: 'skipped_already_seen',
        attempts: 0,
      });
    }
    // The alert's link only resolves: it still opens the authorized discussion while the review
    // lasts, and opening it records no mark (there is one already) and changes no delivery.
    const [d] = await rows(subs.c1.id);
    expect(await action(carol, subs.c1.id, must(d).id)).toMatchObject({
      state: 'open',
      path: `/t/${tenant}/task/${r.task}#review-question-${q.id}`,
    });
    expect(await rows(subs.c1.id)).toMatchObject([{ status: 'skipped', reason: 'already seen' }]);
    // Another tenant's user cannot read it.
    await bob
      .at(native.publicUrl)
      .get(`/v1/me/push-subscriptions/${subs.c1.id}/deliveries/${must(d).id}/action`, h)
      .expect(404);
    await accept(r.task);
  });

  it('sent to one device first, then marked seen: only the pending delivery is skipped', async () => {
    const r = await inReview('One device first');
    const q = await ask(r);
    await answer(q.id);
    await drain();
    await keepReviewer();
    // Send only c1's delivery: hold c2's back for now.
    await db.su.query(
      `UPDATE push_deliveries SET not_before = now() + interval '1 hour' WHERE subscription_id = $1`,
      [subs.c2.id],
    );
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    expect(hits(subs.c1.name)).toHaveLength(1);
    await seen(q.id);
    await due(subs.c2.id);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1 });
    expect(hits(subs.c2.name)).toEqual([]);
    // The delivery handed to the push service keeps its record.
    expect(await rows(subs.c1.id)).toMatchObject([{ status: 'sent', reason: null }]);
    expect((await history(subs.c1.id)).items[0]).toMatchObject({ state: 'accepted' });
    expect(await rows(subs.c2.id)).toMatchObject([{ status: 'skipped', reason: 'already seen' }]);
    await accept(r.task);
  });

  it('a retry after a transient failure is skipped once marked seen; a second unseen answer still goes', async () => {
    const r = await inReview('Retry then seen');
    const q1 = await ask(r, 'First?');
    const ev2 = await db.su.query<{ id: string }>(
      `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
       VALUES ($1,$2,'task',$3,'ci_check','github','https://github.com/acme/insights/actions/runs/8',$4,'{"conclusion":"failure"}',$5) RETURNING id`,
      [
        tenant,
        p.company,
        r.task,
        `sha256:${createHash('sha256').update(`seen-second-${r.task}`).digest('hex')}`,
        ids.alice,
      ],
    );
    const q2 = await ask({ task: r.task, evidence: must(ev2.rows[0]).id }, 'Second?');
    await answer(q1.id, 'One.');
    await drain();
    await keepReviewer();
    await db.su.query(`DELETE FROM push_deliveries WHERE subscription_id = $1`, [subs.c2.id]);
    push.respond(subs.c1.name, { status: 503, headers: { 'retry-after': '1' } });
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    expect(await rows(subs.c1.id)).toMatchObject([{ status: 'pending', record_id: q1.id }]);
    await seen(q1.id);
    // The second answer arrives after the mark: its own delivery is unseen and is sent.
    await answer(q2.id, 'Two.');
    await drain();
    await keepReviewer();
    await db.su.query(`DELETE FROM push_deliveries WHERE subscription_id = $1`, [subs.c2.id]);
    await due(subs.c1.id);
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 1, skipped: 1 });
    const byQuestion = new Map((await rows(subs.c1.id)).map((x) => [x.record_id, x]));
    expect(byQuestion.get(q1.id)).toMatchObject({ status: 'skipped', reason: 'already seen' });
    expect(byQuestion.get(q2.id)).toMatchObject({ status: 'sent' });
    // Only the 503 for the first answer and the second answer's alert reached the service.
    expect(hits(subs.c1.name).map((x) => x.status)).toEqual([503, 201]);
    const sent = PushPayload.parse(B.c1.decrypt(must(hits(subs.c1.name)[1]).body));
    expect(sent.tag).toBe(`review_answer:${q2.id}`);
    await accept(r.task);
  });

  it('opening an alert without marking it seen: the other device is still alerted', async () => {
    const r = await inReview('Opened, not marked');
    const q = await ask(r);
    await answer(q.id);
    await drain();
    await keepReviewer();
    await db.su.query(
      `UPDATE push_deliveries SET not_before = now() + interval '1 hour' WHERE subscription_id = $1`,
      [subs.c2.id],
    );
    expect(await sender().runOnce()).toMatchObject({ sent: 1 });
    const [d] = await rows(subs.c1.id);
    // Opening the alert (its current action, then the task discussion) marks nothing.
    expect(await action(carol, subs.c1.id, must(d).id)).toMatchObject({ state: 'open' });
    expect(
      ReviewQuestionList.parse(
        (await carol.get(`/v1/tasks/${r.task}/review-questions`, h).expect(200)).body,
      ).items.map((x) => x.id),
    ).toContain(q.id);
    expect(
      (await db.su.query(`SELECT 1 FROM task_review_answer_reads WHERE question_id = $1`, [q.id]))
        .rows,
    ).toEqual([]);
    await due(subs.c2.id);
    expect(await sender().runOnce()).toMatchObject({ sent: 1 });
    expect(hits(subs.c2.name)).toHaveLength(1);
    await accept(r.task);
  });

  it('a mark committed while a send is in flight: one outcome, the record kept', async () => {
    for (let k = 0; k < 3; k += 1) {
      push.seen.length = 0;
      const r = await inReview(`In flight ${k}`);
      const q = await ask(r);
      await answer(q.id);
      await drain();
      await keepReviewer();
      await db.su.query(`DELETE FROM push_deliveries WHERE subscription_id = $1`, [subs.c2.id]);
      await Promise.all([sender().runOnce(), seen(q.id)]);
      const d = (await rows(subs.c1.id)).find((x) => x.record_id === q.id);
      if (hits(subs.c1.name).length === 1)
        expect(d).toMatchObject({ status: 'sent' }); // handed over before the mark: kept
      else expect(d).toMatchObject({ status: 'skipped', reason: 'already seen' });
      // Nothing is sent afterwards either way.
      await sender().runOnce();
      expect(hits(subs.c1.name).length).toBeLessThanOrEqual(1);
      await accept(r.task);
    }
  });
});
