import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import pg from 'pg';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  PUSH_DELIVERY_EXPLANATION,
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
 * ADR-0142: "My notification devices" explains the most recent recorded delivery per browser. A
 * real queue event goes through a 429 and a successful retry and the same delivery changes state;
 * a reassigned review is skipped because the work moved; a dropped connection is reported as
 * unconfirmed; a browser with no deliveries says so; a 410 removes the browser and its history.
 * Raw provider text, endpoints, keys and task text never appear. A teammate, a suspended member
 * and a caller in another tenant learn nothing. Real PostgreSQL with RLS, Keycloak, the outbox
 * relay and the push sender; the push service is a scripted local HTTP server.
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
const dv = browser();

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);

/** One of Dave's browsers, subscribed through the API, its endpoint pointed at the receiver. */
async function subscribe(name: string, label?: string | null) {
  const r = await dave
    .post(
      '/v1/me/push-subscriptions',
      {
        endpoint: `https://push.example.test/${name}`,
        keys: dv.keys,
        kinds: ['task_review'],
        ...(label !== undefined ? { label } : {}),
      },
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
const list = async (who: ApiClient = dave, headers = h) =>
  PushSubscriptionList.parse(
    (await who.get('/v1/me/push-subscriptions', headers).expect(200)).body,
  );
const deliveries = async (sub: string) =>
  (
    await db.su.query<{ id: string; status: string; reason: string | null; attempts: number }>(
      `SELECT id, status, reason, attempts FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);
/** The caller's device row for one subscription, with its explained last delivery. */
const device = async (sub: string, who: ApiClient = dave) =>
  (await list(who)).items.find((s) => s.id === sub);
const rawList = async () =>
  JSON.stringify((await dave.get('/v1/me/push-subscriptions', h).expect(200)).body);

/** A task in review with Dave named: the real work event that plans his review pushes. */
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
  tenant = await createTenant(alice, 'push-last-delivery');
  bobTenant = await createTenant(bob, 'push-last-delivery-bob');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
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
  vi.restoreAllMocks();
});

let aliceId: string;
beforeAll(async () => {
  aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
});

describe('the last notification per browser', () => {
  it('a browser with no deliveries says there is no recorded attempt', async () => {
    const sub = await subscribe('none', 'Quiet laptop');
    expect(await device(sub)).toMatchObject({ id: sub, lastDelivery: null });
  });

  it('a 429 then a successful retry: the same delivery goes retry scheduled → accepted', async () => {
    const sub = await subscribe('retry', 'Work laptop');
    push.respond('retry', { status: 429, headers: { 'retry-after': '120' } });
    const before = Date.now();
    await reviewForDave('Ship the invoices');
    // Planned, not yet attempted.
    expect((await device(sub))!.lastDelivery).toMatchObject({
      state: 'waiting',
      kind: 'task_review',
      attempts: 0,
      attemptedAt: null,
      nextRetryAt: null,
      httpStatus: null,
    });
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    const [row] = await deliveries(sub);
    const retrying = (await device(sub))!.lastDelivery!;
    expect(retrying).toMatchObject({
      state: 'retry_scheduled',
      explanation: PUSH_DELIVERY_EXPLANATION.retry_scheduled,
      attempts: 1,
      httpStatus: 429,
      finishedAt: null,
    });
    expect(Date.parse(retrying.attemptedAt!)).toBeGreaterThanOrEqual(before - 1000);
    // Retry-After: 120 s from the attempt.
    expect(Date.parse(retrying.nextRetryAt!) - Date.parse(retrying.attemptedAt!)).toBeGreaterThan(
      100_000,
    );
    // Due now: the same row is claimed again and accepted.
    await db.su.query(`UPDATE push_deliveries SET not_before = now() - interval '1 second'`);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    const done = (await device(sub))!.lastDelivery!;
    expect(done).toMatchObject({
      state: 'accepted',
      explanation: PUSH_DELIVERY_EXPLANATION.accepted,
      attempts: 2,
      httpStatus: 201,
      nextRetryAt: null,
    });
    expect(done.finishedAt).not.toBeNull();
    expect(Date.parse(done.attemptedAt!)).toBeGreaterThanOrEqual(Date.parse(retrying.attemptedAt!));
    expect(done.plannedAt).toBe(retrying.plannedAt);
    expect(await deliveries(sub)).toEqual([{ ...row, status: 'sent', reason: null, attempts: 2 }]);
    expect(hits('retry')).toHaveLength(2);
    // Raw provider text is never returned.
    const raw = await rawList();
    for (const secret of ['HTTP 429; retrying', push.base, dv.keys.p256dh, 'Ship the invoices'])
      expect(raw).not.toContain(secret);
  });

  it('a review reassigned before sending: skipped because the work moved, no request', async () => {
    const sub = await subscribe('moved');
    const task = await reviewForDave('Rotate the keys');
    // The review is handed to Alice before the sender runs (same tenant, same row change the
    // reassignment endpoint makes; the queue no longer shows it to Dave).
    await db.su.query(`UPDATE tasks SET reviewer_user_id = $2 WHERE id = $1`, [task, aliceId]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect(hits('moved')).toHaveLength(0);
    const d = (await device(sub))!.lastDelivery!;
    expect(d).toMatchObject({
      state: 'skipped_work_moved',
      explanation: PUSH_DELIVERY_EXPLANATION.skipped_work_moved,
      attempts: 0,
      attemptedAt: null,
      httpStatus: null,
    });
    expect(d.finishedAt).not.toBeNull();
    expect(await rawList()).not.toContain('not actionable');
  });

  it('a dropped connection: reported as not confirmed, without the network error', async () => {
    const sub = await subscribe('drop');
    push.respond('drop', 'drop');
    await reviewForDave('Archive the logs');
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, failed: 1 });
    expect(hits('drop')).toHaveLength(1);
    const d = (await device(sub))!.lastDelivery!;
    expect(d).toMatchObject({
      state: 'network_uncertain',
      explanation: PUSH_DELIVERY_EXPLANATION.network_uncertain,
      attempts: 1,
      httpStatus: null,
      nextRetryAt: null,
    });
    expect(d.attemptedAt).not.toBeNull();
    const [{ reason }] = (await deliveries(sub)) as [{ reason: string }];
    expect(reason.length).toBeGreaterThan(0);
    expect(await rawList()).not.toContain(reason);
  });

  it('the most recent of several deliveries is the one shown', async () => {
    const sub = await subscribe('latest');
    push.respond('latest', { status: 400 });
    await reviewForDave('First review');
    expect(await sender().runOnce()).toMatchObject({ failed: 1 });
    expect((await device(sub))!.lastDelivery).toMatchObject({
      state: 'rejected',
      httpStatus: 400,
    });
    await reviewForDave('Second review');
    expect(await sender().runOnce()).toMatchObject({ sent: 1 });
    expect((await device(sub))!.lastDelivery).toMatchObject({ state: 'accepted' });
    expect(await deliveries(sub)).toHaveLength(2);
  });

  it('a 410 removes the browser and its history (existing deletion semantics)', async () => {
    const keep = await subscribe('keep410');
    const sub = await subscribe('gone410');
    push.respond('gone410', { status: 410 });
    await reviewForDave('Close the quarter');
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, gone: 1, sent: 1 });
    expect(await deliveries(sub)).toEqual([]);
    const l = await list();
    expect(l.items.map((s) => s.id)).toEqual([keep]);
    expect(l.items[0]!.lastDelivery).toMatchObject({ state: 'accepted' });
  });

  it('revoking a browser takes its delivery history with it', async () => {
    const sub = await subscribe('revoked');
    await reviewForDave('Review the budget');
    await sender().runOnce();
    expect((await device(sub))!.lastDelivery).toMatchObject({ state: 'accepted' });
    await dave.delete(`/v1/me/push-subscriptions/${sub}`, h).expect(204);
    expect(await deliveries(sub)).toEqual([]);
    expect(await device(sub)).toBeUndefined();
  });
});

describe('isolation', () => {
  it('a teammate, another tenant and a suspended member learn nothing', async () => {
    const sub = await subscribe('private', 'Work laptop');
    await reviewForDave('Private review');
    await sender().runOnce();
    expect((await device(sub))!.lastDelivery).toMatchObject({ state: 'accepted' });
    // A teammate (an owner) in the same tenant: their own list only.
    const al = JSON.stringify((await alice.get('/v1/me/push-subscriptions', h).expect(200)).body);
    expect(al).not.toContain(sub);
    expect((await list(alice)).items).toEqual([]);
    // Another tenant's owner, with this tenant's header: not a member.
    const b = await bob.get('/v1/me/push-subscriptions', h).expect(404);
    expect(JSON.stringify(b.body)).not.toContain(sub);
    // Bob in his own tenant, and Dave under Bob's tenant: nothing.
    expect((await list(bob, { 'X-Tenant-Id': bobTenant })).items).toEqual([]);
    await dave.get('/v1/me/push-subscriptions', { 'X-Tenant-Id': bobTenant }).expect(404);
    // Dave suspended: not even his own devices or history.
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [daveId, tenant],
    );
    try {
      const s = await dave.get('/v1/me/push-subscriptions', h);
      expect(s.status).toBe(404);
      expect(JSON.stringify(s.body)).not.toContain(sub);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [daveId, tenant],
      );
    }
  });

  it('RLS below the API: a teammate’s or other tenant’s context reads no delivery', async () => {
    const sub = await subscribe('rls');
    await reviewForDave('RLS review');
    await sender().runOnce();
    expect(await deliveries(sub)).toHaveLength(1);
    const bobId = (await bob.get('/v1/me').expect(200)).body.id as string;
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      for (const [user, t] of [
        [aliceId, tenant],
        [bobId, bobTenant],
        [bobId, tenant],
      ] as const) {
        await c.query('BEGIN');
        await c.query(
          `SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
          [user, t],
        );
        expect(
          (await c.query(`SELECT 1 FROM push_deliveries WHERE subscription_id = $1`, [sub]))
            .rowCount,
        ).toBe(0);
        // Nor may anyone but the service principal record an attempt time.
        expect(
          (
            await c
              .query(
                `UPDATE push_deliveries SET last_attempt_at = now() WHERE subscription_id = $1`,
                [sub],
              )
              .catch(() => ({ rowCount: 0 }))
          ).rowCount,
        ).toBe(0);
        await c.query('ROLLBACK');
      }
      // Dave himself reads his own history, but cannot rewrite it.
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
        [daveId, tenant],
      );
      expect(
        (await c.query(`SELECT 1 FROM push_deliveries WHERE subscription_id = $1`, [sub])).rowCount,
      ).toBe(1);
      expect(
        (
          await c.query(
            `UPDATE push_deliveries SET last_attempt_at = now() WHERE subscription_id = $1`,
            [sub],
          )
        ).rowCount,
      ).toBe(0);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });
});
