import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import pg from 'pg';
import type { Kysely } from 'kysely';
import { InvitationCreated, PushSubscription, PushSubscriptionList, Task } from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { runNativeJob, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import {
  browser,
  pushTestEnv,
  startPushReceiver,
  type PushReceiver,
} from '../support/push-receiver.js';

/**
 * ADR-0141 "My notification devices": a person lists, names and revokes any of their own push
 * subscriptions in a tenant (not only the current browser's), without endpoint URLs or keys in
 * the list. A revoked browser is never sent the next real work event, a revocation during a 429
 * backoff ends the retry, a slot at the 20-browser cap can be recovered, and an endpoint already
 * removed after a 410 answers 404. Another person or tenant can neither list, rename nor revoke.
 * Real PostgreSQL with RLS, Keycloak, the outbox relay and the push sender; the push service is a
 * scripted local HTTP server.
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
const sendPush = () => runNativeJob(db.runtimeUrl, 'send-push-deliveries', api.nativeEnv);
const digest = (e: string) => createHash('sha256').update(e, 'utf8').digest('base64url');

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
    await db.su.query<{ status: string; reason: string | null; attempts: number }>(
      `SELECT status, reason, attempts FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
const exists = async (sub: string) =>
  ((await db.su.query(`SELECT 1 FROM push_subscriptions WHERE id = $1`, [sub])).rowCount ?? 0) > 0;
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);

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
  tenant = await createTenant(alice, 'push-devices');
  bobTenant = await createTenant(bob, 'push-devices-bob');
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
});

describe('the device list', () => {
  it('names, dates and kinds each browser; no endpoint or keys; this browser by digest', async () => {
    const work = await subscribe('work', '  Work laptop  ');
    const legacy = await subscribe('legacy');
    const l = await list();
    expect(l.items.map((s) => [s.id, s.label])).toEqual([
      [work, 'Work laptop'],
      [legacy, null],
    ]);
    // The browser holding the endpoint recognizes its own row; nothing else identifies it.
    expect(l.items[0]!.endpointDigest).toBe(digest(`${push.base}/work`));
    expect(l.items[1]!.endpointDigest).toBe(digest(`${push.base}/legacy`));
    expect(l.items[0]!.kinds).toEqual(['task_review']);
    expect(Date.parse(l.items[0]!.createdAt)).toBeGreaterThan(Date.now() - 60_000);
    const raw = JSON.stringify((await dave.get('/v1/me/push-subscriptions', h).expect(200)).body);
    for (const secret of [push.base, 'push.example.test', dv.keys.p256dh, dv.keys.auth])
      expect(raw).not.toContain(secret);
    expect(raw).not.toContain('"endpoint"');
  });

  it('renames and clears a name; re-subscribing keeps it unless a new one is given', async () => {
    const id = await subscribe('rename');
    const r = await dave
      .patch(`/v1/me/push-subscriptions/${id}`, { label: ' Old phone ' }, h)
      .expect(200);
    expect(PushSubscription.parse(r.body)).toMatchObject({ id, label: 'Old phone' });
    // The same browser opting in again (its kinds) keeps the name.
    await db.su.query(`SET session_replication_role = replica`);
    await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
      id,
      'https://push.example.test/rename',
    ]);
    await db.su.query(`SET session_replication_role = DEFAULT`);
    const again = await dave
      .post(
        '/v1/me/push-subscriptions',
        {
          endpoint: 'https://push.example.test/rename',
          keys: dv.keys,
          kinds: ['task_review', 'approval'],
        },
        h,
      )
      .expect(200);
    expect(again.body).toMatchObject({ id, label: 'Old phone' });
    await dave.patch(`/v1/me/push-subscriptions/${id}`, { label: null }, h).expect(200);
    expect((await list()).items[0]!.label).toBeNull();
  });

  it('validates names: bounded, no control characters, strict', async () => {
    const id = await subscribe('validate');
    for (const bad of [
      { label: 'x'.repeat(61) },
      { label: '   ' },
      { label: 'line\nbreak' },
      { label: 'bell\u0007' },
      { label: 'ok', kinds: ['approval'] },
      {},
    ])
      expect(
        (await dave.patch(`/v1/me/push-subscriptions/${id}`, bad, h).expect(400)).body.code,
      ).toBe('validation_failed');
    await dave.patch(`/v1/me/push-subscriptions/not-a-uuid`, { label: 'x' }, h).expect(400);
    // Below the API, the column refuses the same.
    await expect(
      db.su.query(`UPDATE push_subscriptions SET label = $2 WHERE id = $1`, [id, ' padded']),
    ).rejects.toThrow(/push_subscriptions_label_check/);
  });
});

describe('revoking another of my browsers', () => {
  it('revoked from the second browser, the first gets nothing from the next work event', async () => {
    const first = await subscribe('first', 'Lost laptop');
    const second = await subscribe('second', 'New laptop');
    // From the new browser: the request names the lost one by id; nothing ties it to the caller's browser.
    await dave.delete(`/v1/me/push-subscriptions/${first}`, h).expect(204);
    expect((await list()).items.map((s) => s.id)).toEqual([second]);
    await reviewForDave('Ship the invoices');
    expect(await deliveries(first)).toEqual([]);
    expect(await deliveries(second)).toHaveLength(1);
    expect(await sendPush()).toMatchObject({ claimed: 1, sent: 1 });
    expect(hits('first')).toHaveLength(0);
    expect(hits('second')).toHaveLength(1);
  });

  it('revoked during a 429 backoff: the retry is gone, no second request', async () => {
    const sub = await subscribe('backoff');
    push.respond('backoff', { status: 429, headers: { 'retry-after': '1' } });
    await reviewForDave('Reconcile the ledger');
    expect(await sendPush()).toMatchObject({ claimed: 1, retried: 1 });
    expect(await deliveries(sub)).toMatchObject([{ status: 'pending', attempts: 1 }]);
    await dave.delete(`/v1/me/push-subscriptions/${sub}`, h).expect(204);
    // Due again now: nothing is left to claim.
    await db.su.query(`UPDATE push_deliveries SET not_before = now() - interval '1 second'`);
    expect(await deliveries(sub)).toEqual([]);
    expect(await sendPush()).toMatchObject({ claimed: 0, sent: 0 });
    expect(hits('backoff')).toHaveLength(1);
  });

  it('revoked while the sender re-checks eligibility: no request is made', async () => {
    const sub = await subscribe('race');
    await reviewForDave('Rotate the keys');
    // Block the real subscriber episode query after the delivery has been claimed.
    const blocker = new pg.Client({ connectionString: db.superUrl });
    await blocker.connect();
    let pending: ReturnType<typeof sendPush> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE task_transitions IN ACCESS EXCLUSIVE MODE');
      pending = sendPush();
      await expect
        .poll(
          async () =>
            (
              await db.su.query(
                "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE relation='task_transitions'::regclass AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND NOT granted) AS blocked",
              )
            ).rows[0].blocked,
          { timeout: 10_000 },
        )
        .toBe(true);
      await dave.delete(`/v1/me/push-subscriptions/${sub}`, h).expect(204);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
    const pass = await pending;
    expect(pass).toMatchObject({ claimed: 1, sent: 0, failed: 0 });
    expect(hits('race')).toHaveLength(0);
    expect(await exists(sub)).toBe(false);
  });

  it('recovers a slot at the 20-browser cap', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 19; i += 1) ids.push(await subscribe(`cap${i}`));
    const extra = {
      endpoint: 'https://push.example.test/cap-extra',
      keys: dv.keys,
      kinds: ['task_review'],
    };
    // The incumbent and Rust servers share the last slot in a rolling deployment.
    const previous = await api.as('dave@alpha.test');
    const race = await Promise.all(
      [dave, previous].map((c, i) =>
        c.post('/v1/me/push-subscriptions', { ...extra, endpoint: extra.endpoint + i }, h),
      ),
    );
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
    const full = await dave.post('/v1/me/push-subscriptions', extra, h).expect(409);
    expect(full.body).toMatchObject({ code: 'conflict' });
    expect(full.body.detail).toMatch(/My notification devices/);
    expect((await list()).items).toHaveLength(20);
    // The oldest, unnamed one is revoked from the list: the new browser fits.
    await dave.delete(`/v1/me/push-subscriptions/${ids[0]}`, h).expect(204);
    const r = await dave.post('/v1/me/push-subscriptions', extra, h).expect(201);
    const l = await list();
    expect(l.items).toHaveLength(20);
    expect(l.items.map((s) => s.id)).not.toContain(ids[0]);
    expect(l.items.map((s) => s.id)).toContain(r.body.id);
  });

  it('a browser already removed after a 410 answers 404 and stays gone', async () => {
    const sub = await subscribe('gone410', 'Old tablet');
    push.respond('gone410', { status: 410 });
    await reviewForDave('Archive the logs');
    expect(await sendPush()).toMatchObject({ claimed: 1, gone: 1 });
    expect(await exists(sub)).toBe(false);
    expect((await list()).items).toEqual([]);
    const r = await dave.delete(`/v1/me/push-subscriptions/${sub}`, h).expect(404);
    expect(r.body.code).toBe('not_found');
    await dave.patch(`/v1/me/push-subscriptions/${sub}`, { label: 'x' }, h).expect(404);
  });
});

describe('isolation', () => {
  it('another person in the tenant cannot list, rename or revoke it (404)', async () => {
    const sub = await subscribe('mine', 'Work laptop');
    expect((await list(alice)).items).toEqual([]);
    for (const r of [
      await alice.patch(`/v1/me/push-subscriptions/${sub}`, { label: 'Pwned' }, h).expect(404),
      await alice.delete(`/v1/me/push-subscriptions/${sub}`, h).expect(404),
    ])
      expect(r.body.code).toBe('not_found');
    expect((await list()).items).toMatchObject([{ id: sub, label: 'Work laptop' }]);
  });

  it('another tenant, or a non-member, cannot list, rename or revoke it (404)', async () => {
    const sub = await subscribe('tenant', 'Work laptop');
    // Bob is not a member of this tenant.
    await bob.get('/v1/me/push-subscriptions', h).expect(404);
    await bob.patch(`/v1/me/push-subscriptions/${sub}`, { label: 'x' }, h).expect(404);
    await bob.delete(`/v1/me/push-subscriptions/${sub}`, h).expect(404);
    // In his own tenant the id does not exist.
    const bh = { 'X-Tenant-Id': bobTenant };
    expect((await list(bob, bh)).items).toEqual([]);
    await bob.patch(`/v1/me/push-subscriptions/${sub}`, { label: 'x' }, bh).expect(404);
    await bob.delete(`/v1/me/push-subscriptions/${sub}`, bh).expect(404);
    // Dave, under a tenant he is not in, gets the same 404.
    await dave.get('/v1/me/push-subscriptions', bh).expect(404);
    await dave.patch(`/v1/me/push-subscriptions/${sub}`, { label: 'x' }, bh).expect(404);
    await dave.delete(`/v1/me/push-subscriptions/${sub}`, bh).expect(404);
    expect((await list()).items).toMatchObject([{ id: sub, label: 'Work laptop' }]);
  });

  it('a suspended member cannot rename or revoke their own (404)', async () => {
    const sub = await subscribe('suspended');
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [daveId, tenant],
    );
    try {
      await dave.patch(`/v1/me/push-subscriptions/${sub}`, { label: 'x' }, h).expect(404);
      await dave.delete(`/v1/me/push-subscriptions/${sub}`, h).expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [daveId, tenant],
      );
    }
    expect(await exists(sub)).toBe(true);
  });

  it('RLS below the API: another person’s context renames and deletes nothing', async () => {
    const sub = await subscribe('rls', 'Work laptop');
    const aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
        [aliceId, tenant],
      );
      expect(
        (await c.query(`UPDATE push_subscriptions SET label = 'Pwned' WHERE id = $1`, [sub]))
          .rowCount,
      ).toBe(0);
      expect((await c.query(`DELETE FROM push_subscriptions WHERE id = $1`, [sub])).rowCount).toBe(
        0,
      );
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
    expect((await list()).items).toMatchObject([{ id: sub, label: 'Work laptop' }]);
  });
});
