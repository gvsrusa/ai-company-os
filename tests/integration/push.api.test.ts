import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  PushPayload,
  PushSubscription,
  PushSubscriptionList,
  Task,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * Browser push for actionable work (ADR-0058). Subscriptions go through the public API with real
 * Keycloak tokens; the outbox relay plans deliveries and the API's push sender re-checks
 * eligibility and sends them. Only the push service is a stand-in: a local HTTP server that
 * decrypts what it receives with the browser's keys. States only an agent run reaches (in review)
 * are arranged directly, with the outbox event the run would write.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let tenant: string;
let bobTenant: string;
let company: string;
let project: string;
const ids: Record<string, string> = {};
let h: Record<string, string>;

// ---------------------------------------------------------------- the push service stand-in
interface Received {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
const push = { server: null as Server | null, base: '', seen: [] as Received[] };

/** A browser: its own P-256 key pair and auth secret, as PushManager would create. */
function browser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    /** RFC 8291 decryption, as the browser does it. */
    decrypt(body: Buffer): unknown {
      const salt = body.subarray(0, 16);
      const idlen = body[20]!;
      const asPublic = body.subarray(21, 21 + idlen);
      const ct = body.subarray(21 + idlen);
      const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
      const expand = (prk: Buffer, info: string | Buffer, n: number) =>
        hmac(prk, Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(0, n);
      const ikm = expand(
        hmac(auth, ecdh.computeSecret(asPublic)),
        Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]),
        32,
      );
      const prk = hmac(salt, ikm);
      const d = createDecipheriv(
        'aes-128-gcm',
        expand(prk, 'Content-Encoding: aes128gcm\0', 16),
        expand(prk, 'Content-Encoding: nonce\0', 12),
      );
      d.setAuthTag(ct.subarray(ct.length - 16));
      const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
      expect(plain.at(-1)).toBe(2);
      return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
    },
  };
}
type Browser = ReturnType<typeof browser>;

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);

/** Subscribes through the API, then points the stored endpoint at the local stand-in. */
async function subscribe(who: ApiClient, b: Browser, path: string, kinds: string[], headers = h) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${path}`, keys: b.keys, kinds },
      headers,
    )
    .expect(201);
  const sub = PushSubscription.parse(r.body);
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    sub.id,
    `${push.base}/${path}`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  return sub.id;
}

async function newTask(title: string, by: ApiClient) {
  return Task.parse(
    (await by.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body,
  );
}
/** What a finished agent run does: the task enters review and an event is written. */
async function intoReview(taskId: string) {
  await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1 AND state = 'proposed'`, [
    taskId,
  ]);
  await db.su.query(`UPDATE tasks SET state = 'running' WHERE id = $1`, [taskId]);
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [taskId]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
     VALUES ($1, $2, $3, 'running', 'in_review', 'agent', gen_random_uuid(), 'run completed unverified', gen_random_uuid())`,
    [tenant, company, taskId],
  );
  await taskEvent(taskId, 'in_review');
}
async function taskEvent(taskId: string, to: string) {
  await db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     VALUES ($1, 'TaskTransitioned', 'task', $2, 1, $3)`,
    [tenant, taskId, JSON.stringify({ taskId, to })],
  );
}
const deliveries = async (subscriptionId: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; kind: string; record_id: string }>(
      `SELECT status, reason, kind, record_id FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at`,
      [subscriptionId],
    )
  ).rows;
const seenAt = (path: string) => push.seen.filter((s) => s.path.startsWith(`/${path}`));

beforeAll(async () => {
  push.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      push.seen.push({ path: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(req.url!.startsWith('/gone') ? 410 : 201);
      res.end();
    });
  });
  await new Promise<void>((r) => push.server!.listen(0, '127.0.0.1', r));
  push.base = `http://127.0.0.1:${(push.server.address() as AddressInfo).port}`;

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
  tenant = await createTenant(alice, 'push-tenant');
  bobTenant = await createTenant(bob, 'push-bob');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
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
  for (const [n, c] of [
    ['alice', alice],
    ['dave', dave],
  ] as const)
    ids[n] = (await c.get('/v1/me').expect(200)).body.id;
  await drain(); // setup events plan nothing
});

afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  push.server?.close();
});

beforeEach(() => {
  push.seen.length = 0;
});

describe('push subscriptions (CRUD and isolation)', () => {
  const b = browser();
  let id: string;

  it('reports availability and the VAPID key, then lists only the caller’s own', async () => {
    const empty = PushSubscriptionList.parse(
      (await alice.get('/v1/me/push-subscriptions', h).expect(200)).body,
    );
    expect(empty).toMatchObject({ available: true, items: [] });
    expect(empty.publicKey).toMatch(/^B[A-Za-z0-9_-]{86}$/);

    const r = await alice
      .post(
        '/v1/me/push-subscriptions',
        { endpoint: 'https://push.example.test/crud', keys: b.keys, kinds: ['task_review'] },
        h,
      )
      .expect(201);
    id = PushSubscription.parse(r.body).id;
    expect(r.body).not.toHaveProperty('keys');
    // The same browser again: its kinds are updated in place.
    const again = await alice
      .post(
        '/v1/me/push-subscriptions',
        {
          endpoint: 'https://push.example.test/crud',
          keys: b.keys,
          kinds: ['task_review', 'approval'],
        },
        h,
      )
      .expect(200);
    expect(again.body).toMatchObject({ id, kinds: ['task_review', 'approval'] });
    const list = PushSubscriptionList.parse(
      (await alice.get('/v1/me/push-subscriptions', h).expect(200)).body,
    );
    expect(list.items.map((s) => s.id)).toEqual([id]);
    // Another person in the same tenant neither sees nor removes it.
    expect(
      PushSubscriptionList.parse((await dave.get('/v1/me/push-subscriptions', h).expect(200)).body)
        .items,
    ).toEqual([]);
    expect((await dave.delete(`/v1/me/push-subscriptions/${id}`, h).expect(404)).body.code).toBe(
      'not_found',
    );
  });

  it('is invisible from another tenant and to non-members (uniform 404)', async () => {
    // Bob is not a member of alice's tenant.
    await bob.get('/v1/me/push-subscriptions', h).expect(404);
    await bob.delete(`/v1/me/push-subscriptions/${id}`, h).expect(404);
    // In his own tenant, alice's subscription id does not exist.
    await bob.delete(`/v1/me/push-subscriptions/${id}`, { 'X-Tenant-Id': bobTenant }).expect(404);
    // Alice, in another tenant she is not in, gets the same 404.
    await alice.get('/v1/me/push-subscriptions', { 'X-Tenant-Id': bobTenant }).expect(404);
  });

  it('enforces RLS below the API: a person’s context sees only their own rows', async () => {
    const pg = (await import('pg')).default;
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
        [ids.dave, tenant],
      );
      expect((await c.query(`SELECT id FROM push_subscriptions`)).rows).toEqual([]);
      expect((await c.query(`DELETE FROM push_subscriptions WHERE id = $1`, [id])).rowCount).toBe(
        0,
      );
      // Nobody but the service principal plans deliveries.
      await expect(
        c.query(
          `INSERT INTO push_deliveries (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id)
           VALUES ($1, $2, $3, 'task_review', 'task', gen_random_uuid(), 'x', gen_random_uuid())`,
          [tenant, id, company],
        ),
      ).rejects.toThrow(/row-level security/);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });

  it('validates input: https only, bounded, strict, tenant from the header only', async () => {
    const body = { endpoint: 'https://push.example.test/v', keys: b.keys, kinds: ['approval'] };
    for (const bad of [
      { ...body, endpoint: 'http://push.example.test/v' },
      { ...body, endpoint: `https://push.example.test/${'x'.repeat(1100)}` },
      { ...body, kinds: [] },
      { ...body, kinds: ['everything'] },
      { ...body, keys: { ...b.keys, auth: 'x' } },
      { ...body, tenantId: bobTenant },
    ])
      expect((await alice.post('/v1/me/push-subscriptions', bad, h).expect(400)).body.code).toBe(
        'validation_failed',
      );
    expect((await alice.post('/v1/me/push-subscriptions', body).expect(400)).body.code).toBe(
      'tenant_context_required',
    );
  });

  it('removes the caller’s own subscription once', async () => {
    await alice.delete(`/v1/me/push-subscriptions/${id}`, h).expect(204);
    await alice.delete(`/v1/me/push-subscriptions/${id}`, h).expect(404);
  });

  it('refuses a suspended member like a non-member', async () => {
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, tenant],
    );
    try {
      await dave
        .post(
          '/v1/me/push-subscriptions',
          { endpoint: 'https://push.example.test/s', keys: b.keys, kinds: ['approval'] },
          h,
        )
        .expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, tenant],
      );
    }
  });
});

describe('push delivery', () => {
  const aliceB = browser();
  const aliceGone = browser();
  const daveB = browser();
  const carolB = browser();
  const bobB = browser();
  const subs: Record<string, string> = {};

  beforeAll(async () => {
    subs.alice = await subscribe(alice, aliceB, 'alice', ['task_review', 'blocked_task']);
    subs.aliceGone = await subscribe(alice, aliceGone, 'gone-alice', ['blocked_task']);
    subs.dave = await subscribe(dave, daveB, 'dave', ['task_review', 'failed_run']);
    subs.carol = await subscribe(carol, carolB, 'carol', ['task_review']);
    subs.bob = await subscribe(bob, bobB, 'bob', ['task_review'], { 'X-Tenant-Id': bobTenant });
  });

  it('sends a review once to whoever may review it, never to its creator (while others may) or an auditor', async () => {
    const t = await newTask('Rotate the payroll signing keys', dave);
    await intoReview(t.id);
    await drain();
    expect(await sender().runOnce()).toMatchObject({ sent: 1, failed: 0 });

    const got = seenAt('alice');
    expect(got).toHaveLength(1);
    expect(got[0]!.headers['content-encoding']).toBe('aes128gcm');
    expect(String(got[0]!.headers.authorization)).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=B/);
    const payload = PushPayload.parse(aliceB.decrypt(got[0]!.body));
    expect(payload).toEqual({
      title: 'AI Company OS',
      body: 'A task needs your review in Acme Robotics.',
      url: `/t/${tenant}/task/${t.id}`,
      tag: `task_review:${t.id}`,
    });
    // Generic text: the task title never leaves the platform.
    expect(JSON.stringify(payload)).not.toContain('payroll');

    // Dave created the work (WORK-002) and carol is an auditor: planned, re-checked, skipped.
    expect(await deliveries(subs.dave!)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    expect(await deliveries(subs.carol!)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    expect(seenAt('dave')).toHaveLength(0);
    expect(seenAt('carol')).toHaveLength(0);
    // Another tenant's subscription is never even planned.
    expect(await deliveries(subs.bob!)).toEqual([]);
    ids.review = t.id;
  });

  it('deduplicates per episode, and a new episode is pushed again', async () => {
    await taskEvent(ids.review!, 'in_review'); // the same episode, e.g. a re-delivered event
    await drain();
    expect((await sender().runOnce()).sent).toBe(0);
    expect(seenAt('alice')).toHaveLength(0);
    expect((await deliveries(subs.alice!)).filter((d) => d.record_id === ids.review)).toHaveLength(
      1,
    );

    // Alice sends it back for rework; the next run puts it in review again: a new episode.
    const cur = Task.parse((await alice.get(`/v1/tasks/${ids.review}`, h).expect(200)).body.task);
    await alice
      .post(
        `/v1/tasks/${ids.review}/transitions`,
        { to: 'ready', reason: 'needs rework' },
        { ...h, 'If-Match': `"${cur.version}"` },
      )
      .expect(200);
    await intoReview(ids.review!);
    await drain();
    expect((await sender().runOnce()).sent).toBe(1);
    expect(seenAt('alice')).toHaveLength(1);
  });

  it('does not send when the item is no longer actionable at send time', async () => {
    const t = await newTask('Archive old builds', dave);
    await intoReview(t.id);
    await drain();
    // Accepted before the sender ran: nothing is waiting any more.
    await db.su.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [t.id]);
    expect(await sender().runOnce()).toMatchObject({ sent: 0 });
    expect(seenAt('alice')).toHaveLength(0);
    expect((await deliveries(subs.alice!)).find((d) => d.record_id === t.id)).toMatchObject({
      status: 'skipped',
      reason: 'not actionable by the subscriber',
    });
  });

  it('does not send to a member whose membership was revoked after planning', async () => {
    // Alice's review would be pushed to her; suspend her between planning and sending.
    const t = await newTask('Renew certificates', dave);
    await intoReview(t.id);
    await drain();
    // Alice is the only owner, which the database otherwise keeps active (ADR-0096,
    // memberships_last_owner): arranged out of band with triggers off for this one update.
    await db.su.query(`SET session_replication_role = replica`);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.alice, tenant],
    );
    await db.su.query(`SET session_replication_role = DEFAULT`);
    try {
      // With alice suspended, dave is the only person left who may review, so his own task is
      // his to review (ADR-0061 sole reviewer) and is pushed to him instead.
      expect((await sender().runOnce()).sent).toBe(1);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.alice, tenant],
      );
    }
    expect(seenAt('alice')).toHaveLength(0);
    expect(seenAt('dave')).toHaveLength(1);
    expect((await deliveries(subs.alice!)).find((d) => d.record_id === t.id)).toMatchObject({
      status: 'skipped',
      reason: 'not an active member',
    });
  });

  it('pushes a blocked task to the person who blocked it, and forgets a gone browser (410)', async () => {
    const t = await newTask('Wait for the vendor', alice);
    const ready = await alice
      .post(
        `/v1/tasks/${t.id}/transitions`,
        { to: 'ready', reason: 'go' },
        { ...h, 'If-Match': `"${t.version}"` },
      )
      .expect(200);
    await alice
      .post(
        `/v1/tasks/${t.id}/transitions`,
        { to: 'blocked', reason: 'vendor contract pending' },
        { ...h, 'If-Match': `"${ready.body.version}"` },
      )
      .expect(200);
    await drain();
    expect(await sender().runOnce()).toMatchObject({ sent: 1, gone: 1 });
    const [msg] = seenAt('alice');
    expect(PushPayload.parse(aliceB.decrypt(msg!.body))).toMatchObject({
      body: 'A blocked task is waiting for you in Acme Robotics.',
      url: `/t/${tenant}/task/${t.id}`,
    });
    expect(seenAt('gone-alice')).toHaveLength(1);
    // The push service said the browser is gone: the subscription and its deliveries are removed.
    expect(
      (await db.su.query(`SELECT 1 FROM push_subscriptions WHERE id = $1`, [subs.aliceGone]))
        .rowCount,
    ).toBe(0);
    expect(await deliveries(subs.aliceGone!)).toEqual([]);
    // Dave did not block it and did not ask for blocked tasks.
    expect(seenAt('dave')).toHaveLength(0);
  });

  it('stops pushing a kind once the subscriber turns it off', async () => {
    // As a POST with the new kinds would (the stored endpoint points at the stand-in).
    await db.su.query(`UPDATE push_subscriptions SET kinds = '{blocked_task}' WHERE id = $1`, [
      subs.alice,
    ]);
    const t = await newTask('Tidy the backlog', dave);
    await intoReview(t.id);
    await drain();
    await sender().runOnce();
    expect(seenAt('alice')).toHaveLength(0);
    expect((await deliveries(subs.alice!)).find((d) => d.record_id === t.id)).toBeUndefined();
  });
});

describe('push delivery for approvals', () => {
  const aliceB = browser();
  const daveB = browser();
  const subs: Record<string, string> = {};
  let p: Portfolio;

  beforeAll(async () => {
    p = await seedPortfolio(alice, tenant, 'shop');
    await drain();
    subs.alice = await subscribe(alice, aliceB, 'approvals-alice', ['approval']);
    subs.dave = await subscribe(dave, daveB, 'approvals-dave', ['approval']);
  });

  it('pushes an access request to a person who may decide it, not to its requester', async () => {
    const grant = (
      await dave
        .post(
          '/v1/access-grants',
          {
            consumerApplicationId: p.analyticsApp,
            interfaceId: p.ordersInterface,
            environment: 'staging',
            operations: ['GET /orders/{orderId}'],
            justification: 'Order lookups for insights',
          },
          h,
        )
        .expect(201)
    ).body as { id: string };
    await drain();
    expect(await sender().runOnce()).toMatchObject({ sent: 1 });
    const [msg] = seenAt('approvals-alice');
    expect(PushPayload.parse(aliceB.decrypt(msg!.body))).toEqual({
      title: 'AI Company OS',
      body: 'A decision is waiting for you in Acme.',
      url: `/t/${tenant}/a/${p.analyticsApp}?tab=access`,
      tag: `approval:${grant.id}`,
    });
    // Separation of duties: the requester cannot decide, so is not prompted.
    expect(seenAt('approvals-dave')).toHaveLength(0);
    expect(await deliveries(subs.dave!)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
  });
});

describe('push off (no VAPID keys)', () => {
  let off: TestApi;
  beforeAll(async () => {
    off = await startApi(db);
  });
  afterAll(async () => {
    await off.close();
  });
  it('says so and refuses to subscribe with push_not_configured', async () => {
    const a = await off.as('alice@alpha.test');
    expect((await a.get('/v1/me/push-subscriptions', h).expect(200)).body).toMatchObject({
      available: false,
      publicKey: null,
    });
    const r = await a
      .post(
        '/v1/me/push-subscriptions',
        {
          endpoint: 'https://push.example.test/off',
          keys: browser().keys,
          kinds: ['approval'],
        },
        h,
      )
      .expect(503);
    expect(r.body.code).toBe('push_not_configured');
  });
});

// ADR-0112: after every test, the push sender's record lookup agrees with the work queue.
const parity: Record<string, number> = {};
afterEach(async () => {
  for (const [k, n] of Object.entries(await expectQueueParity(api, db, tenant, native.publicUrl)))
    parity[k] = (parity[k] ?? 0) + n;
});
describe('the push record lookup (ADR-0112)', () => {
  it('agreed with the queue after every test, for approval, task_review, blocked_task items', () => {
    expect(parity.approval ?? 0).toBeGreaterThan(0);
    expect(parity.task_review ?? 0).toBeGreaterThan(0);
    expect(parity.blocked_task ?? 0).toBeGreaterThan(0);
  });
});
