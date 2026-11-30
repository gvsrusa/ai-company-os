import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  PushDeliveryPage,
  PushPayload,
  PushSubscription,
  PushSubscriptionList,
  Task,
  WorkQueuePage,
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
  type Browser,
  type PushReceiver,
} from '../support/push-receiver.js';

/**
 * ADR-0193: "Pause until…" on one of a person's notification devices. One absolute end is
 * stored on the subscription; the sender re-reads it right before every network attempt (a
 * backoff retry included) and records a paused skip, which the device history tells apart from
 * a failed send. The work stays in My Work, the kinds stay as chosen, resuming (early, or the
 * end passing) alerts new episodes only, and a delivery already handed to the push service
 * keeps its outcome. Real PostgreSQL with RLS, Keycloak, the outbox relay and the push sender;
 * the push service is a scripted local server, and the in-review state is arranged directly.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let taskOwner: ApiClient;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner: creates tasks, hands reviews over
let carol: ApiClient; // admin: the first reviewer; another member of the tenant
let dave: ApiClient; // member: the incoming reviewer, with two devices
let bob: ApiClient; // owner of another tenant
let tenant: string;
let bobTenant: string;
let company: string;
let project: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const keys: Record<string, Browser> = {};
const HOUR = 3_600_000;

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

let n = 0;
/** One of Dave's browsers, at its own receiver path. */
async function device() {
  n += 1;
  const name = `d${n}`;
  keys[name] = browser();
  const r = await dave
    .post(
      '/v1/me/push-subscriptions',
      {
        endpoint: `https://push.example.test/${name}`,
        keys: keys[name].keys,
        kinds: ['task_review', 'failed_run'],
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
  return { name, id: sub.id };
}
const pause = (who: ApiClient, sub: string, until: Date | string, t = h) =>
  who.put(
    `/v1/me/push-subscriptions/${sub}/pause`,
    {
      until: typeof until === 'string' ? until : until.toISOString(),
    },
    t,
  );
const resume = (who: ApiClient, sub: string, t = h) =>
  who.delete(`/v1/me/push-subscriptions/${sub}/pause`).set(t);
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);
/** The review handoff deliveries of one device (Carol's own review entry is never Dave's). */
const deliveries = async (sub: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; attempts: number; episode: string }>(
      `SELECT status, reason, attempts, episode FROM push_deliveries
        WHERE subscription_id = $1 AND episode LIKE 'review_handoff:%'
        ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
const history = async (sub: string) =>
  PushDeliveryPage.parse(
    (await dave.get(`/v1/me/push-subscriptions/${sub}/deliveries`, h).expect(200)).body,
  ).items;
const devices = async () =>
  PushSubscriptionList.parse((await dave.get('/v1/me/push-subscriptions', h).expect(200)).body)
    .items;
const queue = async (who: ApiClient) =>
  WorkQueuePage.parse(
    (await who.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue?limit=100`).expect(200))
      .body,
  ).items;

const version = async (id: string) =>
  (await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [id])).rows[0]!
    .version;
/** A task in review with Carol as reviewer (what a finished run does), then handed to Dave. */
async function handoffToDave(title: string) {
  const id = Task.parse(
    (
      await taskOwner
        .post(`/v1/projects/${project}/tasks`, { title, reviewerUserId: ids.carol }, h)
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
  await settle(); // Carol's own review alert (she has no device here)
  await taskOwner
    .patch(
      `/v1/tasks/${id}`,
      { reviewerUserId: ids.dave },
      { ...h, 'If-Match': `"${await version(id)}"` },
    )
    .expect(200);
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
  carol = client(native.publicUrl, 'carol@alpha.test');
  dave = client(native.publicUrl, 'dave@alpha.test');
  bob = client(native.publicUrl, 'bob@beta.test');
  tenant = await createTenant(alice, 'push-pause');
  bobTenant = await createTenant(bob, 'push-pause-other');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id as string;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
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

describe('pausing one of two devices (ADR-0193)', () => {
  it('only the other device sends; the paused one records a paused skip; the work stays in My Work', async () => {
    const laptop = await device();
    const phone = await device();
    const until = new Date(Date.now() + 2 * HOUR);
    const paused = PushSubscription.parse((await pause(dave, laptop.id, until).expect(200)).body);
    expect(paused).toMatchObject({
      id: laptop.id,
      pausedUntil: until.toISOString(),
      kinds: ['task_review', 'failed_run'],
    });
    const taskId = await handoffToDave('Ship the invoices');
    expect(await sender().runOnce()).toMatchObject({ sent: 1, skipped: 1 });
    expect(hits(laptop.name)).toEqual([]);
    expect(hits(phone.name)).toHaveLength(1);
    expect(PushPayload.parse(keys[phone.name]!.decrypt(hits(phone.name)[0]!.body)).url).toBe(
      `/t/${tenant}/task/${taskId}`,
    );
    expect(await deliveries(laptop.id)).toMatchObject([
      { status: 'skipped', reason: 'device paused', attempts: 0 },
    ]);
    // Device history: a paused skip, not a failed send.
    const [skip] = await history(laptop.id);
    expect(skip).toMatchObject({ state: 'skipped_device_paused', attempts: 0, httpStatus: null });
    expect((await history(phone.id))[0]).toMatchObject({ state: 'accepted' });
    const list = await devices();
    expect(list.find((d) => d.id === laptop.id)).toMatchObject({
      pausedUntil: until.toISOString(),
      kinds: ['task_review', 'failed_run'],
      lastDelivery: { state: 'skipped_device_paused' },
    });
    expect(list.find((d) => d.id === phone.id)?.pausedUntil).toBeNull();
    // The review stays actionable in Dave's queue.
    expect((await queue(await api.as('dave@alpha.test'))).some((i) => i.record.id === taskId)).toBe(
      true,
    );
  });

  it('tells a paused skip from a refused send in the same handoff', async () => {
    const laptop = await device();
    const phone = await device();
    await pause(dave, laptop.id, new Date(Date.now() + HOUR)).expect(200);
    push.respond(phone.name, { status: 400 });
    await handoffToDave('Archive the logs');
    await sender().runOnce();
    expect((await history(laptop.id))[0]?.state).toBe('skipped_device_paused');
    expect((await history(phone.id))[0]).toMatchObject({ state: 'rejected', httpStatus: 400 });
  });

  it('a pause set during retry backoff skips the retry before any request', async () => {
    const laptop = await device();
    push.respond(laptop.name, { status: 429, headers: { 'retry-after': '60' } });
    await handoffToDave('Retry under pause');
    expect(await sender().runOnce()).toMatchObject({ retried: 1 });
    expect(hits(laptop.name)).toHaveLength(1);
    await pause(dave, laptop.id, new Date(Date.now() + HOUR)).expect(200);
    await db.su.query(
      `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE subscription_id = $1`,
      [laptop.id],
    );
    expect(await sender().runOnce()).toMatchObject({ skipped: 1 });
    expect(hits(laptop.name)).toHaveLength(1); // no second request
    expect(await deliveries(laptop.id)).toMatchObject([
      { status: 'skipped', reason: 'device paused', attempts: 1 },
    ]);
  });

  it('resuming early alerts new work only, with no burst of what the pause skipped', async () => {
    const laptop = await device();
    await pause(dave, laptop.id, new Date(Date.now() + HOUR)).expect(200);
    await handoffToDave('During the meeting');
    await sender().runOnce();
    const resumed = PushSubscription.parse((await resume(dave, laptop.id).expect(200)).body);
    expect(resumed).toMatchObject({ pausedUntil: null, kinds: ['task_review', 'failed_run'] });
    await settle();
    expect(hits(laptop.name)).toEqual([]); // the skipped alert is not resent
    await handoffToDave('After the meeting');
    await sender().runOnce();
    expect(hits(laptop.name)).toHaveLength(1);
    expect((await deliveries(laptop.id)).map((d) => d.status)).toEqual(['skipped', 'sent']);
  });

  it('a pause whose end has passed no longer holds anything back', async () => {
    const laptop = await device();
    await pause(dave, laptop.id, new Date(Date.now() + HOUR)).expect(200);
    // Time passes: the subscription is a day old and its pause ended a minute ago.
    await db.su.query(`SET session_replication_role = replica`);
    await db.su.query(
      `UPDATE push_subscriptions SET created_at = now() - interval '1 day',
              paused_until = now() - interval '1 minute' WHERE id = $1`,
      [laptop.id],
    );
    await db.su.query(`SET session_replication_role = DEFAULT`);
    await handoffToDave('After the pause ended');
    await sender().runOnce();
    expect(hits(laptop.name)).toHaveLength(1);
    expect((await devices())[0]).toMatchObject({
      pausedUntil: null, // an end that has passed is no pause
      lastDelivery: { state: 'accepted' },
    });
  });

  it('an alert already handed to the push service keeps its outcome when the device pauses', async () => {
    const laptop = await device();
    await handoffToDave('Sent before the pause');
    await sender().runOnce();
    expect(await deliveries(laptop.id)).toMatchObject([{ status: 'sent' }]);
    await pause(dave, laptop.id, new Date(Date.now() + HOUR)).expect(200);
    await settle();
    expect(await deliveries(laptop.id)).toMatchObject([{ status: 'sent' }]);
    expect(hits(laptop.name)).toHaveLength(1);
  });

  it('re-subscribing the same browser keeps its pause; moving the end replaces it', async () => {
    const b = browser();
    const body = (kinds: string[]) => ({
      endpoint: 'https://push.example.test/resubscribed',
      keys: b.keys,
      kinds,
    });
    const sub = PushSubscription.parse(
      (await dave.post('/v1/me/push-subscriptions', body(['task_review']), h).expect(201)).body,
    );
    await pause(dave, sub.id, new Date(Date.now() + HOUR)).expect(200);
    const later = new Date(Date.now() + 3 * HOUR);
    expect((await pause(dave, sub.id, later).expect(200)).body.pausedUntil).toBe(
      later.toISOString(),
    );
    // The browser re-subscribes (new kinds chosen in the opt-in): the pause stays.
    const again = PushSubscription.parse(
      (
        await dave
          .post('/v1/me/push-subscriptions', body(['task_review', 'failed_run']), h)
          .expect(200)
      ).body,
    );
    expect(again).toMatchObject({
      id: sub.id,
      pausedUntil: later.toISOString(),
      kinds: ['task_review', 'failed_run'],
    });
  });
});

describe('validation and isolation (negative)', () => {
  it('refuses an end in the past, too far ahead, or malformed', async () => {
    const laptop = await device();
    for (const until of [
      new Date(Date.now() - HOUR),
      new Date(Date.now() + 10_000),
      new Date(Date.now() + 31 * 24 * HOUR),
    ]) {
      const r = await pause(dave, laptop.id, until).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    await pause(dave, laptop.id, 'tomorrow').expect(400);
    await dave
      .put(
        `/v1/me/push-subscriptions/${laptop.id}/pause`,
        { until: new Date(Date.now() + HOUR).toISOString(), kinds: [] },
        h,
      )
      .expect(400);
    expect((await devices())[0]?.pausedUntil).toBeNull();
  });

  it('another member, another tenant and a stranger cannot pause or resume the device', async () => {
    const laptop = await device();
    const until = new Date(Date.now() + HOUR);
    for (const [who, t] of [
      [carol, h],
      [alice, h],
      [bob, { 'X-Tenant-Id': bobTenant }],
    ] as const) {
      const r = await pause(who, laptop.id, until, t).expect(404);
      expect(r.body.code).toBe('not_found');
      await resume(who, laptop.id, t).expect(404);
    }
    // Bob naming this tenant is not a member: refused before any lookup.
    await pause(bob, laptop.id, until).expect(404);
    expect((await devices())[0]?.pausedUntil).toBeNull();
    // Dave's own pause, then another member's resume attempt, leaves it paused.
    await pause(dave, laptop.id, until).expect(200);
    await resume(carol, laptop.id).expect(404);
    expect((await devices())[0]?.pausedUntil).toBe(until.toISOString());
  });
});
