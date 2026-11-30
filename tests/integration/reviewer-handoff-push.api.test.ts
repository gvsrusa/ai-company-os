import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  MemberList,
  PushDeliveryAction,
  PushPayload,
  PushSubscription,
  Task,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import {
  browser,
  startPushReceiver,
  type Browser,
  type PushReceiver,
} from '../support/push-receiver.js';

/**
 * ADR-0109: a reviewer change on a task already in review records `TaskReviewerChanged` in the
 * same transaction (only when the reviewer id changes), and the incoming reviewer gets one
 * ordinary review alert, re-checked at send time: the same review entry, still the reviewer
 * named at that assignment, an active member with the item in their queue, opted in. Replays,
 * title edits and saving the same reviewer again alert nobody; a further reassignment or a
 * decision before delivery skips the stale alert; other members and other tenants get nothing.
 * Real PostgreSQL with RLS, Keycloak, the outbox relay and the push sender; only the push
 * service is a local stand-in, and the in-review state (an agent run's) is arranged directly.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner: creates the tasks and reassigns reviews
let carol: ApiClient; // admin: reviewer A
let dave: ApiClient; // member: reviewer B
let bob: ApiClient; // member here: reviewer C; owner of his own tenant
let tenant: string;
let bobTenant: string;
let company: string;
let project: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const subs: Record<string, string> = {};
const keys: Record<string, Browser> = {
  alice: browser(),
  carol: browser(),
  dave: browser(),
  bob: browser(),
  bobOther: browser(),
};
const REVIEW = 'A task needs your review in Acme Robotics.';

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
async function settle() {
  await drain();
  await sender().runOnce();
}

async function subscribe(who: ApiClient, name: string, t: string = tenant) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      {
        endpoint: `https://push.example.test/${name}`,
        keys: keys[name]!.keys,
        kinds: ['task_review'],
      },
      { 'X-Tenant-Id': t },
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
/** Review handoff deliveries (ADR-0109) of a subscription for one task. */
const handoffs = async (sub: string, taskId: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; episode: string }>(
      `SELECT status, reason, episode FROM push_deliveries
        WHERE subscription_id = $1 AND record_id = $2 AND episode LIKE 'review_handoff:%'
        ORDER BY created_at, id`,
      [sub, taskId],
    )
  ).rows;
const allDeliveries = async (sub: string, taskId: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; episode: string }>(
      `SELECT status, reason, episode FROM push_deliveries
        WHERE subscription_id = $1 AND record_id = $2 ORDER BY created_at, id`,
      [sub, taskId],
    )
  ).rows;
/** What a browser received about one task. */
const about = (name: string, taskId: string) =>
  push.seen
    .filter((s) => s.path === `/${name}`)
    .map((s) => PushPayload.parse(keys[name]!.decrypt(s.body)))
    .filter((m) => m.tag === `task_review:${taskId}`);
const reviewerEvents = async (taskId: string) =>
  Number(
    (
      await db.su.query<{ n: string }>(
        `SELECT count(*) AS n FROM outbox_events WHERE event_type = 'TaskReviewerChanged' AND aggregate_id = $1`,
        [taskId],
      )
    ).rows[0]!.n,
  );
const taskRow = async (id: string) =>
  (
    await db.su.query<{
      version: number;
      reviewer_user_id: string | null;
      reviewer_assigned_version: number | null;
    }>(`SELECT version, reviewer_user_id, reviewer_assigned_version FROM tasks WHERE id = $1`, [id])
  ).rows[0]!;
const ifm = async (id: string) => ({ ...h, 'If-Match': `"${(await taskRow(id)).version}"` });

async function newTask(title: string, reviewerUserId?: string) {
  return Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${project}/tasks`,
          { title, ...(reviewerUserId ? { reviewerUserId } : {}) },
          h,
        )
        .expect(201)
    ).body,
  ).id;
}
/** What a finished agent run does: the task enters review and an event is written. */
async function intoReview(taskId: string) {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
     VALUES ($1, $2, $3, 'running', 'in_review', 'agent', gen_random_uuid(), 'run completed unverified', gen_random_uuid())`,
    [tenant, company, taskId],
  );
  await db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     VALUES ($1, 'TaskTransitioned', 'task', $2, 1, $3)`,
    [tenant, taskId, JSON.stringify({ taskId, to: 'in_review' })],
  );
}
async function inReview(title: string, reviewer?: string) {
  const id = await newTask(title, reviewer);
  await intoReview(id);
  await settle(); // the ordinary review push of the entry
  push.seen.length = 0;
  return id;
}
async function reassign(who: ApiClient, taskId: string, reviewerUserId: string, status = 200) {
  return who.patch(`/v1/tasks/${taskId}`, { reviewerUserId }, await ifm(taskId)).expect(status);
}

const member = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!;
async function suspend(userId: string) {
  const v = (await member(userId)).version;
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/suspension`,
      { reason: 'Away for a while' },
      { 'If-Match': `"${v}"` },
    )
    .expect(200);
}
async function reinstate(userId: string) {
  const m = await member(userId);
  const v = m.version;
  // Restoring an elevated role is confirmed explicitly (ADR-0101).
  const confirmRole = m.role === 'owner' || m.role === 'admin' ? { confirmRole: m.role } : {};
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/reinstatement`,
      { reason: 'Back on the team', ...confirmRole },
      { 'If-Match': `"${v}"` },
    )
    .expect(200);
}

beforeAll(async () => {
  push = await startPushReceiver();
  const { createECDH } = await import('node:crypto');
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
  tenant = await createTenant(alice, 'handoff-tenant');
  bobTenant = await createTenant(bob, 'handoff-other');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
    [bob, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [n, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
    ['bob', bob],
  ] as const)
    ids[n] = (await c.get('/v1/me').expect(200)).body.id as string;
  company = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme Robotics' })
      .expect(201)
  ).body.id;
  project = (
    await alice
      .post(`/v1/companies/${company}/projects`, { slug: 'core', name: 'Core' }, h)
      .expect(201)
  ).body.id;
  // Bob's own tenant has a company and a task in review, so a leak would have something to plan.
  await bob
    .post(`/v1/tenants/${bobTenant}/companies`, { slug: 'beta', name: 'Beta Works' })
    .expect(201);
  await drain();
  subs.alice = await subscribe(alice, 'alice');
  subs.carol = await subscribe(carol, 'carol');
  subs.dave = await subscribe(dave, 'dave');
  subs.bob = await subscribe(bob, 'bob');
  subs.bobOther = await subscribe(bob, 'bobOther', bobTenant);
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  await push?.close();
});
beforeEach(async () => {
  for (const n of ['carol', 'dave'])
    if ((await member(ids[n]!)).state === 'suspended') await reinstate(ids[n]!);
  await settle();
  push.seen.length = 0;
});

/** Nobody but `who` got a handoff row or alert for the task, in this tenant or the other. */
async function onlyFor(who: string, taskId: string) {
  for (const n of ['alice', 'carol', 'dave', 'bob', 'bobOther'].filter((x) => x !== who)) {
    expect(await handoffs(subs[n]!, taskId)).toEqual([]);
    expect(about(n, taskId)).toEqual([]);
  }
  expect(await allDeliveries(subs.bobOther!, taskId)).toEqual([]);
}

describe('reassigning an open review (A → B)', () => {
  it('alerts B once; a replay, a title edit and saving B again alert nobody', async () => {
    const id = await inReview('Ship the invoices', ids.carol);
    expect(await reviewerEvents(id)).toBe(0); // named at creation: no change event
    await reassign(alice, id, ids.dave!);
    expect(await reviewerEvents(id)).toBe(1);
    await settle();
    expect(await handoffs(subs.dave!, id)).toEqual([expect.objectContaining({ status: 'sent' })]);
    expect(about('dave', id)).toEqual([
      {
        title: 'AI Company OS',
        body: REVIEW,
        url: `/t/${tenant}/task/${id}`,
        tag: `task_review:${id}`,
      },
    ]);
    await onlyFor('dave', id);
    const assigned = (await taskRow(id)).reviewer_assigned_version;
    expect(assigned).toBe((await taskRow(id)).version);

    // A replayed event: the same episode, nothing new.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload
         FROM outbox_events WHERE event_type = 'TaskReviewerChanged' AND aggregate_id = $1`,
      [id],
    );
    // Only the title, then the same reviewer again: new versions, no reviewer change event.
    await alice
      .patch(`/v1/tasks/${id}`, { title: 'Ship the invoices v2' }, await ifm(id))
      .expect(200);
    await alice.patch(`/v1/tasks/${id}`, { reviewerUserId: ids.dave }, await ifm(id)).expect(200);
    expect(await reviewerEvents(id)).toBe(2); // the original and the replay
    expect((await taskRow(id)).reviewer_assigned_version).toBe(assigned);
    push.seen.length = 0;
    await settle();
    expect(await handoffs(subs.dave!, id)).toHaveLength(1);
    expect(about('dave', id)).toEqual([]);
    await onlyFor('dave', id);
  });

  it('records nothing for a refused change: wrong role, stale version, other tenant', async () => {
    const id = await inReview('Reconcile the ledger', ids.carol);
    // Bob is neither the reviewer nor an owner/admin.
    await bob.patch(`/v1/tasks/${id}`, { reviewerUserId: ids.dave }, await ifm(id)).expect(403);
    await alice
      .patch(
        `/v1/tasks/${id}`,
        { reviewerUserId: ids.dave },
        { ...h, 'If-Match': `"${(await taskRow(id)).version - 1}"` },
      )
      .expect(412);
    // From Bob's own tenant the task does not exist.
    await bob
      .patch(
        `/v1/tasks/${id}`,
        { reviewerUserId: ids.bob },
        { 'X-Tenant-Id': bobTenant, 'If-Match': `"${(await taskRow(id)).version}"` },
      )
      .expect(404);
    expect(await reviewerEvents(id)).toBe(0);
    expect((await taskRow(id)).reviewer_user_id).toBe(ids.carol);
    await settle();
    await onlyFor('nobody', id);
  });

  it('a reviewer named before the review began gets only the ordinary review alert', async () => {
    const id = await newTask('Rotate the keys');
    await reassign(alice, id, ids.dave!); // still proposed: the entry push will name Dave
    expect(await reviewerEvents(id)).toBe(1);
    await settle();
    expect(await handoffs(subs.dave!, id)).toEqual([]);
    await intoReview(id);
    await settle();
    expect(await allDeliveries(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'sent', episode: expect.stringMatching(/^task:/) }),
    ]);
    expect(about('dave', id)).toHaveLength(1);
    await onlyFor('dave', id);
  });

  it('naming someone already alerted for this review does not alert them again', async () => {
    const id = await newTask('Archive the logs'); // no reviewer: every eligible member is alerted
    await intoReview(id);
    await settle();
    expect(about('dave', id)).toHaveLength(1);
    push.seen.length = 0;
    await reassign(alice, id, ids.dave!);
    await settle();
    expect(await handoffs(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'already alerted for this review' }),
    ]);
    expect(about('dave', id)).toEqual([]);
  });
});

describe('the alert is skipped when it went stale before delivery', () => {
  it('B → C before delivery: B is skipped, C is alerted once', async () => {
    const id = await inReview('Tune the alerts', ids.carol);
    await reassign(alice, id, ids.dave!);
    await drain(); // B's alert is planned, not yet sent
    expect(await handoffs(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'pending' }),
    ]);
    await reassign(alice, id, ids.bob!);
    await settle();
    expect(await handoffs(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    expect(await handoffs(subs.bob!, id)).toEqual([expect.objectContaining({ status: 'sent' })]);
    expect(about('dave', id)).toEqual([]);
    expect(about('bob', id)).toHaveLength(1);
    // The other tenant's subscription of the same person heard nothing.
    expect(await allDeliveries(subs.bobOther!, id)).toEqual([]);
  });

  it('B → C → B before delivery: only the current assignment is sent', async () => {
    const id = await inReview('Split the billing service', ids.carol);
    await reassign(alice, id, ids.dave!);
    await drain();
    await reassign(alice, id, ids.bob!);
    await reassign(alice, id, ids.dave!);
    await settle();
    const rows = await handoffs(subs.dave!, id);
    expect(rows.map((r) => r.status).sort()).toEqual(['sent', 'skipped']);
    expect(rows.find((r) => r.status === 'skipped')?.reason).toBe(
      'its episode is no longer current',
    );
    expect(about('dave', id)).toHaveLength(1);
  });

  it('accepted before delivery: B is skipped', async () => {
    const id = await inReview('Clean the backlog', ids.carol);
    await reassign(alice, id, ids.dave!);
    await drain();
    await dave
      .post(
        `/v1/tasks/${id}/transitions`,
        { to: 'accepted', reason: 'meets the criteria' },
        await ifm(id),
      )
      .expect(200);
    await settle();
    expect(await handoffs(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    expect(about('dave', id)).toEqual([]);
  });

  it('B suspended before delivery: skipped as not an active member', async () => {
    const id = await inReview('Renew the certificates', ids.carol);
    await reassign(alice, id, ids.dave!);
    await drain();
    await suspend(ids.dave!);
    await settle();
    expect(await handoffs(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not an active member' }),
    ]);
    expect(about('dave', id)).toEqual([]);
  });

  it('the kind turned off before delivery: skipped', async () => {
    const id = await inReview('Retire the old API', ids.carol);
    await reassign(alice, id, ids.dave!);
    await drain();
    await db.su.query(`UPDATE push_subscriptions SET kinds = ARRAY['approval'] WHERE id = $1`, [
      subs.dave,
    ]);
    try {
      await settle();
      expect(await handoffs(subs.dave!, id)).toEqual([
        expect.objectContaining({ status: 'skipped', reason: 'kind turned off' }),
      ]);
    } finally {
      await db.su.query(
        `UPDATE push_subscriptions SET kinds = ARRAY['task_review'] WHERE id = $1`,
        [subs.dave],
      );
    }
  });
});

describe('reassignment away from a suspended reviewer', () => {
  it('the incoming reviewer is alerted once', async () => {
    const id = await inReview('Migrate the invoices', ids.carol);
    await suspend(ids.carol!);
    await settle();
    await reassign(alice, id, ids.dave!);
    await settle();
    expect(await handoffs(subs.dave!, id)).toEqual([expect.objectContaining({ status: 'sent' })]);
    expect(about('dave', id)).toHaveLength(1);
    await onlyFor('dave', id);
  });
});

/**
 * ADR-0156: an ordinary review alert names the transition that opened that review. After rework
 * the task enters review again under a new transition, even for the same reviewer: the earlier
 * alert has ended (it is not sent, a retry of it included, and "Open current action" says ended),
 * and only the current review's alert is sent. A title edit leaves the review and its alert
 * current; the recorded transport result of an ended delivery is kept.
 */
describe('a task that enters review again after rework', () => {
  /** Ordinary (`task:`) review deliveries of a subscription for one task, oldest first. */
  const reviews = async (sub: string, taskId: string) =>
    (
      await db.su.query<{
        id: string;
        status: string;
        reason: string | null;
        episode: string;
        attempts: number;
        response_status: number | null;
      }>(
        `SELECT id, status, reason, episode, attempts, response_status FROM push_deliveries
          WHERE subscription_id = $1 AND record_id = $2 AND episode LIKE 'task:%'
          ORDER BY created_at, id`,
        [sub, taskId],
      )
    ).rows;
  const action = (c: ApiClient, sub: string, delivery: string, t: string = tenant) =>
    c
      .at(native.publicUrl)
      .get(`/v1/me/push-subscriptions/${sub}/deliveries/${delivery}/action`, { 'X-Tenant-Id': t });
  const resolve = async (c: ApiClient, sub: string, delivery: string) =>
    PushDeliveryAction.parse(
      await compareApiRead(
        c.at(native.publicUrl),
        c,
        `/v1/me/push-subscriptions/${sub}/deliveries/${delivery}/action`,
        h,
      ),
    );
  const due = () =>
    db.su.query(
      `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE tenant_id = $1`,
      [tenant],
    );
  async function rework(who: ApiClient, taskId: string) {
    await who
      .post(
        `/v1/tasks/${taskId}/transitions`,
        { to: 'ready', reason: 'The totals are wrong for partial refunds' },
        await ifm(taskId),
      )
      .expect(200);
  }
  const reviewEpisode = async (taskId: string) =>
    `task:${taskId}:${
      (
        await db.su.query<{ id: string }>(
          `SELECT id FROM task_transitions WHERE task_id = $1 AND to_state = 'in_review'
            ORDER BY created_at DESC, id DESC LIMIT 1`,
          [taskId],
        )
      ).rows[0]!.id
    }`;

  it('review A → rework → review B, same reviewer: A ends, B is sent once and open', async () => {
    const id = await newTask('Refund the partial orders', ids.carol);
    await intoReview(id);
    await settle();
    const [a] = await reviews(subs.carol!, id);
    expect(a).toMatchObject({ status: 'sent', episode: await reviewEpisode(id) });
    expect(await resolve(carol, subs.carol!, a!.id)).toEqual({
      deliveryId: a!.id,
      kind: 'task_review',
      state: 'open',
      path: `/t/${tenant}/task/${id}`,
    });
    await rework(carol, id);
    await settle();
    expect(await resolve(carol, subs.carol!, a!.id)).toMatchObject({ state: 'ended', path: null });
    push.seen.length = 0;
    await intoReview(id);
    await settle();
    const rows = await reviews(subs.carol!, id);
    expect(rows).toHaveLength(2);
    const b = rows[1]!;
    expect(b).toMatchObject({ status: 'sent', episode: await reviewEpisode(id) });
    expect(b.episode).not.toBe(a!.episode);
    expect(about('carol', id)).toHaveLength(1);
    // A stays ended though the same person reviews the same task again; its sent result is kept.
    expect(await resolve(carol, subs.carol!, a!.id)).toMatchObject({ state: 'ended', path: null });
    expect((await reviews(subs.carol!, id))[0]).toMatchObject({ status: 'sent', reason: null });
    expect(await resolve(carol, subs.carol!, b.id)).toMatchObject({
      state: 'open',
      path: `/t/${tenant}/task/${id}`,
    });
    // Replaying the entry event plans nothing new and sends nothing.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       VALUES ($1, 'TaskTransitioned', 'task', $2, 1, $3)`,
      [tenant, id, JSON.stringify({ taskId: id, to: 'in_review' })],
    );
    push.seen.length = 0;
    await settle();
    expect(await reviews(subs.carol!, id)).toHaveLength(2);
    expect(about('carol', id)).toEqual([]);
  });

  it('a pending retry of review A sends nothing once review B began; B is sent once', async () => {
    const id = await newTask('Rebuild the search index', ids.carol);
    await intoReview(id);
    await drain();
    push.respond('carol', { status: 503 });
    await sender().runOnce();
    const [a] = await reviews(subs.carol!, id);
    expect(a).toMatchObject({ status: 'pending', attempts: 1, response_status: 503 });
    await rework(carol, id);
    await intoReview(id);
    await drain();
    await due();
    push.seen.length = 0;
    await sender().runOnce();
    const rows = await reviews(subs.carol!, id);
    expect(rows[0]).toMatchObject({
      id: a!.id,
      status: 'skipped',
      reason: 'its episode is no longer current',
      attempts: 1, // the earlier attempt still counts
    });
    expect(rows[1]).toMatchObject({ status: 'sent', episode: await reviewEpisode(id) });
    expect(about('carol', id)).toHaveLength(1);
    expect(await resolve(carol, subs.carol!, a!.id)).toMatchObject({ state: 'ended' });
    expect(await resolve(carol, subs.carol!, rows[1]!.id)).toMatchObject({ state: 'open' });
    // Nothing else to send: B is not sent twice.
    push.seen.length = 0;
    await due();
    await settle();
    expect(about('carol', id)).toEqual([]);
  });

  it('a title edit during the same review leaves the alert valid, a retry included', async () => {
    const id = await newTask('Prune the old branches', ids.carol);
    await intoReview(id);
    await drain();
    push.respond('carol', { status: 503 });
    await sender().runOnce();
    await alice
      .patch(`/v1/tasks/${id}`, { title: 'Prune the stale branches' }, await ifm(id))
      .expect(200);
    await due();
    push.seen.length = 0;
    await settle();
    const [a] = await reviews(subs.carol!, id);
    expect(a).toMatchObject({ status: 'sent', attempts: 2 });
    expect(about('carol', id)).toHaveLength(1);
    expect(await resolve(carol, subs.carol!, a!.id)).toMatchObject({ state: 'open' });
  });

  it('review B reassigned to someone else: B ends for the earlier reviewer, A stays ended', async () => {
    const id = await newTask('Rotate the signing keys', ids.carol);
    await intoReview(id);
    await settle();
    await rework(carol, id);
    await intoReview(id);
    await settle();
    const [a, b] = await reviews(subs.carol!, id);
    expect(b).toMatchObject({ status: 'sent' });
    await reassign(alice, id, ids.dave!);
    await settle();
    expect(await resolve(carol, subs.carol!, a!.id)).toMatchObject({ state: 'ended' });
    expect(await resolve(carol, subs.carol!, b!.id)).toMatchObject({ state: 'ended' });
    // Dave's handoff alert names review B and is the one open alert.
    const [handoff] = await handoffs(subs.dave!, id);
    expect(handoff).toMatchObject({ status: 'sent' });
  });

  it('the reviewer suspended: both alerts are ended; reinstated, only B is open again', async () => {
    const id = await newTask('Renew the domain', ids.carol);
    await intoReview(id);
    await settle();
    await rework(carol, id);
    await intoReview(id);
    await settle();
    const [a, b] = await reviews(subs.carol!, id);
    await suspend(ids.carol!);
    // Suspended, Carol cannot read the tenant at all; the sender's resolver (the same one the
    // endpoint uses) says neither alert stands for work she can do.
    const row = (x: { id: string; episode: string }) => ({
      id: x.id,
      subscription_id: subs.carol!,
      kind: 'task_review' as const,
      episode: x.episode,
      record_id: id,
      user_id: ids.carol!,
    });
    await action(carol, subs.carol!, b!.id).expect(404);
    expect(await sender().currentAction(tenant, row(a!))).toBeNull();
    expect(await sender().currentAction(tenant, row(b!))).toBeNull();
    await reinstate(ids.carol!);
    expect(await resolve(carol, subs.carol!, a!.id)).toMatchObject({ state: 'ended' });
    expect(await resolve(carol, subs.carol!, b!.id)).toMatchObject({ state: 'open' });
  });

  it('another member or another tenant cannot open the delivery (404)', async () => {
    const id = await newTask('Close the quarter', ids.carol);
    await intoReview(id);
    await settle();
    const [a] = await reviews(subs.carol!, id);
    await action(dave, subs.carol!, a!.id).expect(404);
    await action(alice, subs.carol!, a!.id).expect(404);
    await action(bob, subs.carol!, a!.id, bobTenant).expect(404);
    await action(carol, subs.carol!, a!.id, bobTenant).expect(404);
    expect(await resolve(carol, subs.carol!, a!.id)).toMatchObject({ state: 'open' });
  });
});
