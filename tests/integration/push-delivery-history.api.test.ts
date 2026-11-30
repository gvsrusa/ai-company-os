import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  PUSH_DELIVERY_EXPLANATION,
  PushDeliveryPage,
  PushSubscription,
  PushSubscriptionList,
  Task,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import {
  browser,
  pushTestEnv,
  startPushReceiver,
  type PushReceiver,
} from '../support/push-receiver.js';

/**
 * ADR-0150 "Recent deliveries": one browser's deliveries, newest planned first, each one row with
 * its latest known outcome. A 429 then acceptance stays one row with two attempts; a skipped
 * review followed by an unrelated success keeps both explanations; paging by the immutable
 * (created_at, id) survives tied timestamps and a retry updating a row mid-paging; legacy rows
 * keep an unknown attempt time; revocation and a 410 take the history with the browser; a
 * teammate, another tenant and a suspended member get 404. Real PostgreSQL with RLS, Keycloak,
 * the outbox relay and the push sender; the push service is a scripted local HTTP server.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let taskOwner: ApiClient;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner: creates tasks
let dave: ApiClient; // member: the named reviewer, whose browsers are pushed
let bob: ApiClient; // owner of another tenant
let tenant: string;
let bobTenant: string;
let company: string;
let project: string;
let h: Record<string, string>;
let daveId: string;
let aliceId: string;
const dv = browser();

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);

async function subscribe(name: string, who: ApiClient = dave, headers = h) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: dv.keys, kinds: ['task_review'] },
      headers,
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
const history = async (sub: string, q = '', who: ApiClient = dave, headers = h) =>
  PushDeliveryPage.parse(
    (await who.get(`/v1/me/push-subscriptions/${sub}/deliveries${q}`, headers).expect(200)).body,
  );
const rows = async (sub: string) =>
  (
    await db.su.query<{ id: string; status: string; attempts: number }>(
      `SELECT id, status, attempts FROM push_deliveries WHERE subscription_id = $1`,
      [sub],
    )
  ).rows;

async function reviewForDave(title: string) {
  const id = Task.parse(
    (
      await taskOwner
        .post(`/v1/projects/${project}/tasks`, { title, reviewerUserId: daveId }, h)
        .expect(201)
    ).body,
  ).id;
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [id, s]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
     VALUES ($1, $2, $3, 'running', 'in_review', 'agent', gen_random_uuid(), 'run completed unverified', gen_random_uuid())`,
    [tenant, company, id],
  );
  await db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     VALUES ($1, 'TaskTransitioned', 'task', $2, 1, $3)`,
    [tenant, id, JSON.stringify({ taskId: id, to: 'in_review' })],
  );
  await drain();
  return id;
}

beforeAll(async () => {
  push = await startPushReceiver();
  const env = pushTestEnv();
  db = await createTestDatabase();
  api = await startApi(db, { env });
  native = await startNative(db.runtimeUrl, env);
  taskOwner = await api.as('alice@alpha.test');
  relayDb = createDb(db.runtimeUrl, { max: 2 });
  alice = client(native.publicUrl, 'alice@alpha.test');
  dave = client(native.publicUrl, 'dave@alpha.test');
  bob = client(native.publicUrl, 'bob@beta.test');
  tenant = await createTenant(alice, 'push-delivery-history');
  bobTenant = await createTenant(bob, 'push-delivery-history-bob');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
  aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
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
  await drain();
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  await push?.close();
});
beforeEach(async () => {
  await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
  push.seen.length = 0;
});

describe('recent deliveries of one browser (ADR-0150)', () => {
  it('a browser with no deliveries has an empty history', async () => {
    const sub = await subscribe('empty');
    expect(await history(sub)).toEqual({ items: [], nextCursor: null });
  });

  it('a 429 then acceptance is one delivery row with two attempts', async () => {
    const sub = await subscribe('retry');
    push.respond('retry', { status: 429, headers: { 'retry-after': '120' } });
    await reviewForDave('Ship the invoices');
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    const mid = await history(sub);
    expect(mid.items).toHaveLength(1);
    expect(mid.items[0]).toMatchObject({
      state: 'retry_scheduled',
      attempts: 1,
      httpStatus: 429,
      finishedAt: null,
    });
    expect(mid.items[0]!.nextRetryAt).not.toBeNull();
    await db.su.query(`UPDATE push_deliveries SET not_before = now() - interval '1 second'`);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    const done = await history(sub);
    expect(done.items).toHaveLength(1);
    expect(done.items[0]).toMatchObject({
      state: 'accepted',
      explanation: PUSH_DELIVERY_EXPLANATION.accepted,
      kind: 'task_review',
      attempts: 2,
      httpStatus: 201,
      nextRetryAt: null,
      plannedAt: mid.items[0]!.plannedAt,
    });
    expect(await rows(sub)).toHaveLength(1);
    // Raw provider text, endpoint, keys and the task title never appear.
    const raw = JSON.stringify(
      (await dave.get(`/v1/me/push-subscriptions/${sub}/deliveries`, h).expect(200)).body,
    );
    for (const secret of ['HTTP 429; retrying', push.base, dv.keys.p256dh, 'Ship the invoices'])
      expect(raw).not.toContain(secret);
  });

  it('a skipped review followed by an unrelated success: both explanations stay', async () => {
    const sub = await subscribe('moved');
    const task = await reviewForDave('Rotate the keys');
    await db.su.query(`UPDATE tasks SET reviewer_user_id = $2 WHERE id = $1`, [task, aliceId]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1 });
    await reviewForDave('Unrelated review');
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    const list = PushSubscriptionList.parse(
      (await dave.get('/v1/me/push-subscriptions', h).expect(200)).body,
    );
    // The device list shows only the latest; the history keeps the skipped one too.
    expect(list.items.find((s) => s.id === sub)!.lastDelivery).toMatchObject({
      state: 'accepted',
    });
    const page = await history(sub);
    expect(page.items.map((d) => d.state)).toEqual(['accepted', 'skipped_work_moved']);
    expect(page.items[1]).toMatchObject({
      explanation: PUSH_DELIVERY_EXPLANATION.skipped_work_moved,
      attempts: 0,
      attemptedAt: null,
      httpStatus: null,
    });
    expect(JSON.stringify(page)).not.toContain('not actionable');
  });

  it('pages by immutable (created_at, id): ties, a retry mid-paging, legacy attempt times', async () => {
    const sub = await subscribe('paging');
    // Seven deliveries planned at one instant; attempts tells them apart. Legacy rows (before
    // ADR-0142) have attempts but no recorded attempt time.
    await db.su.query(
      `INSERT INTO push_deliveries (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id,
                                    status, reason, attempts, created_at, finished_at)
       SELECT $1, $2, $3, 'task_review', 'task', gen_random_uuid(), 'ep-' || g, gen_random_uuid(),
              'failed', 'provider said no', g, '2026-03-01T10:00:00Z', '2026-03-01T10:00:05Z'
         FROM generate_series(1, 7) g`,
      [tenant, sub, company],
    );
    const expected = (
      await db.su.query<{ id: string; attempts: number }>(
        `SELECT id, attempts FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at DESC, id DESC`,
        [sub],
      )
    ).rows;
    const first = await history(sub, '?limit=3');
    expect(first.items.map((d) => d.attempts)).toEqual(expected.slice(0, 3).map((r) => r.attempts));
    expect(first.items[0]).toMatchObject({ state: 'network_uncertain', attemptedAt: null });
    // A retry updates a row on a later page in place (its outcome changes, not its position).
    const later = expected[4]!;
    await db.su.query(
      `UPDATE push_deliveries SET status = 'pending', finished_at = NULL, not_before = now() + interval '5 minutes',
              response_status = 429, last_attempt_at = now() WHERE id = $1`,
      [later.id],
    );
    const seen = [...first.items];
    let cursor = first.nextCursor;
    let pages = 1;
    while (cursor && pages < 10) {
      const p = await history(sub, `?limit=3&cursor=${encodeURIComponent(cursor)}`);
      seen.push(...p.items);
      cursor = p.nextCursor;
      pages += 1;
    }
    expect(pages).toBe(3);
    expect(seen.map((d) => d.attempts)).toEqual(expected.map((r) => r.attempts));
    expect(seen[4]).toMatchObject({ state: 'retry_scheduled', httpStatus: 429 });
    expect(seen[4]!.attemptedAt).not.toBeNull();
    expect(seen.filter((d, i) => i !== 4).every((d) => d.attemptedAt === null)).toBe(true);
    expect(JSON.stringify(seen)).not.toContain('provider said no');
    // Cursors are bound to this browser: another one's, or a tampered one, is refused.
    const other = await subscribe('paging-other');
    await dave
      .get(
        `/v1/me/push-subscriptions/${other}/deliveries?cursor=${encodeURIComponent(first.nextCursor!)}`,
        h,
      )
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('invalid_cursor'));
    await dave
      .get(`/v1/me/push-subscriptions/${sub}/deliveries?cursor=${first.nextCursor!}x`, h)
      .expect(400);
    await dave.get(`/v1/me/push-subscriptions/${sub}/deliveries?limit=0`, h).expect(400);
  });

  it('revoking the browser or a 410 takes its history with it', async () => {
    const revoked = await subscribe('revoked');
    const gone = await subscribe('gone');
    push.respond('gone', { status: 410 });
    await reviewForDave('Close the quarter');
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, gone: 1, sent: 1 });
    await dave.get(`/v1/me/push-subscriptions/${gone}/deliveries`, h).expect(404);
    expect((await history(revoked)).items).toHaveLength(1);
    await dave.delete(`/v1/me/push-subscriptions/${revoked}`, h).expect(204);
    await dave.get(`/v1/me/push-subscriptions/${revoked}/deliveries`, h).expect(404);
    expect(await rows(revoked)).toEqual([]);
  });
});

describe('isolation', () => {
  it('a teammate, another tenant and a suspended member get 404', async () => {
    const sub = await subscribe('private');
    await reviewForDave('Private review');
    await sender().runOnce();
    expect((await history(sub)).items).toHaveLength(1);
    // A teammate (the owner) in the same tenant asking for Dave's device id.
    await alice.get(`/v1/me/push-subscriptions/${sub}/deliveries`, h).expect(404);
    // Another tenant's owner with this tenant's header; Dave under Bob's tenant.
    await bob.get(`/v1/me/push-subscriptions/${sub}/deliveries`, h).expect(404);
    await dave
      .get(`/v1/me/push-subscriptions/${sub}/deliveries`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
    // Bob's own device id asked by Dave here.
    const bobSub = await subscribe('bob', bob, { 'X-Tenant-Id': bobTenant });
    await dave.get(`/v1/me/push-subscriptions/${bobSub}/deliveries`, h).expect(404);
    await dave.get(`/v1/me/push-subscriptions/not-a-uuid/deliveries`, h).expect(400);
    // Suspended: not even his own history.
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [daveId, tenant],
    );
    try {
      const r = await dave.get(`/v1/me/push-subscriptions/${sub}/deliveries`, h);
      expect(r.status).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain('accepted');
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [daveId, tenant],
      );
    }
  });
});
