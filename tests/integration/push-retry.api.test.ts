import { createECDH } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  MemberList,
  PushPayload,
  PushSubscription,
  Task,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PUSH_MAX_ATTEMPTS, PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { browser, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';

/**
 * ADR-0109: a push service's explicit transient rejection (429, 503) reschedules the same
 * claimed delivery row (subscription, episode and created_at kept) with bounded backoff,
 * honoring Retry-After inside the freshness window, and every attempt re-checks the kind,
 * membership, queue eligibility and episode. 404/410 still remove the subscription; other
 * failures and a dropped connection stay terminal. Real PostgreSQL with RLS, Keycloak, the
 * outbox relay and the push sender; the push service is a scripted local HTTP server.
 */
let db: TestDatabase;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner: creates tasks
let dave: ApiClient; // member: the named reviewer, who is pushed
let tenant: string;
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

/** A fresh subscription of Dave's at its own receiver path. */
async function subscribe(name: string) {
  const r = await dave
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: dv.keys, kinds: ['task_review'] },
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
interface Row {
  id: string;
  subscription_id: string;
  episode: string;
  created_at: Date;
  status: string;
  reason: string | null;
  response_status: number | null;
  attempts: number;
  not_before: Date | null;
}
const rows = async (sub: string) =>
  (
    await db.su.query<Row>(
      `SELECT id, subscription_id, episode, created_at, status, reason, response_status, attempts, not_before
         FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
/** Time passes: the retry is due now. */
const due = (sub: string) =>
  db.su.query(
    `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE subscription_id = $1`,
    [sub],
  );
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);

/** A task in review with Dave named, its review push planned for every subscription. */
async function reviewForDave(title: string) {
  const id = Task.parse(
    (
      await alice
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
const version = async (id: string) =>
  (await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [id])).rows[0]!
    .version;
const member = async () =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === daveId,
  )!;

let n = 0;
/** One scenario: its own subscription (receiver path) and task. */
async function scenario(title: string) {
  n += 1;
  const name = `r${n}`;
  const sub = await subscribe(name);
  const task = await reviewForDave(title);
  return { name, sub, task };
}

beforeAll(async () => {
  push = await startPushReceiver();
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  db = await createTestDatabase();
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
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'push-retry');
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
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  await push?.close();
});
beforeEach(async () => {
  // Every earlier scenario's deliveries are finished; each test sees only its own.
  await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
  if ((await member()).state === 'suspended') {
    const v = (await member()).version;
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${daveId}/reinstatement`,
        { reason: 'Back on the team' },
        { 'If-Match': `"${v}"` },
      )
      .expect(200);
  }
  push.seen.length = 0;
});

describe('an explicit transient rejection', () => {
  it('429 then 201: the same row is retried after Retry-After and accepted once', async () => {
    const s = await scenario('Ship the invoices');
    push.respond(s.name, { status: 429, headers: { 'retry-after': '120' } }, { status: 201 });
    const before = Date.now();
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1, sent: 0 });
    const [first] = await rows(s.sub);
    expect(first).toMatchObject({
      status: 'pending',
      attempts: 1,
      response_status: 429,
      reason: 'HTTP 429; retrying',
    });
    // Retry-After 120 s was honored (not the 30 s backoff).
    expect(first!.not_before!.getTime()).toBeGreaterThanOrEqual(before + 119_000);
    // Not due yet: nobody claims it.
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
    expect(hits(s.name)).toHaveLength(1);

    await due(s.sub);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    const after = await rows(s.sub);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: first!.id,
      subscription_id: s.sub,
      episode: first!.episode,
      created_at: first!.created_at,
      status: 'sent',
      attempts: 2,
      response_status: 201,
      reason: null,
    });
    expect(hits(s.name).map((x) => x.status)).toEqual([429, 201]);
    // Both attempts carried the same, generic message.
    for (const x of hits(s.name))
      expect(PushPayload.parse(dv.decrypt(x.body))).toEqual({
        title: 'AI Company OS',
        body: 'A task needs your review in Acme Robotics.',
        url: `/t/${tenant}/task/${s.task}`,
        tag: `task_review:${s.task}`,
      });
  });

  it('two senders racing for the due retry make one HTTP request', async () => {
    const s = await scenario('Reconcile the ledger');
    push.respond(s.name, { status: 503 }, { status: 201 });
    await sender().runOnce();
    expect((await rows(s.sub))[0]).toMatchObject({ status: 'pending', attempts: 1 });
    await due(s.sub);
    const passes = await Promise.all([sender().runOnce(), sender().runOnce(), sender().runOnce()]);
    expect(passes.reduce((a, p) => a + p.claimed, 0)).toBe(1);
    expect(passes.reduce((a, p) => a + p.sent, 0)).toBe(1);
    expect(hits(s.name).map((x) => x.status)).toEqual([503, 201]);
    expect((await rows(s.sub))[0]).toMatchObject({ status: 'sent', attempts: 2 });
  });
});

describe('every retry re-checks before sending', () => {
  it('the kind turned off during backoff: skipped, no second request', async () => {
    const s = await scenario('Tune the alerts');
    push.respond(s.name, { status: 429 });
    await sender().runOnce();
    await db.su.query(`UPDATE push_subscriptions SET kinds = ARRAY['approval'] WHERE id = $1`, [
      s.sub,
    ]);
    await due(s.sub);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1 });
    expect((await rows(s.sub))[0]).toMatchObject({
      status: 'skipped',
      reason: 'kind turned off',
      attempts: 1,
    });
    expect(hits(s.name)).toHaveLength(1);
  });

  it('the review decided during backoff: skipped, no second request', async () => {
    const s = await scenario('Clean the backlog');
    push.respond(s.name, { status: 503, headers: { 'retry-after': '5' } });
    await sender().runOnce();
    await dave
      .post(
        `/v1/tasks/${s.task}/transitions`,
        { to: 'accepted', reason: 'meets the criteria' },
        { ...h, 'If-Match': `"${await version(s.task)}"` },
      )
      .expect(200);
    await due(s.sub);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1 });
    expect((await rows(s.sub))[0]).toMatchObject({
      status: 'skipped',
      reason: 'not actionable by the subscriber',
    });
    expect(hits(s.name)).toHaveLength(1);
  });

  it('the recipient suspended during backoff: skipped, no second request', async () => {
    const s = await scenario('Renew the certificates');
    push.respond(s.name, { status: 429 });
    await sender().runOnce();
    const v = (await member()).version;
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${daveId}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${v}"` },
      )
      .expect(200);
    await due(s.sub);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1 });
    expect((await rows(s.sub))[0]).toMatchObject({
      status: 'skipped',
      reason: 'not an active member',
    });
    expect(hits(s.name)).toHaveLength(1);
  });
});

describe('what stays terminal', () => {
  it('410 after a retry removes the subscription and its deliveries', async () => {
    const s = await scenario('Rotate the keys');
    push.respond(s.name, { status: 503 }, { status: 410 });
    await sender().runOnce();
    await due(s.sub);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, gone: 1 });
    expect(
      (await db.su.query(`SELECT id FROM push_subscriptions WHERE id = $1`, [s.sub])).rows,
    ).toEqual([]);
    expect(await rows(s.sub)).toEqual([]);
  });

  it('persistent 503s stop at the attempt cap', async () => {
    const s = await scenario('Archive the logs');
    push.respond(s.name, ...Array.from({ length: PUSH_MAX_ATTEMPTS + 2 }, () => ({ status: 503 })));
    for (let i = 1; i < PUSH_MAX_ATTEMPTS; i += 1) {
      expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
      expect((await rows(s.sub))[0]).toMatchObject({ status: 'pending', attempts: i });
      await due(s.sub);
    }
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, failed: 1 });
    expect((await rows(s.sub))[0]).toMatchObject({
      status: 'failed',
      attempts: PUSH_MAX_ATTEMPTS,
      reason: `HTTP 503 after ${PUSH_MAX_ATTEMPTS} attempts`,
      response_status: 503,
    });
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
    expect(hits(s.name)).toHaveLength(PUSH_MAX_ATTEMPTS);
  });

  it('a 503 whose retry would land after the freshness window stops there', async () => {
    const s = await scenario('Split the billing service');
    push.respond(s.name, { status: 503, headers: { 'retry-after': '600' } });
    // Planned 55 minutes ago: a retry in 10 minutes would be past the 60 minute window.
    await db.su.query(
      `UPDATE push_deliveries SET created_at = now() - interval '55 minutes' WHERE subscription_id = $1`,
      [s.sub],
    );
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, failed: 1 });
    expect((await rows(s.sub))[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      reason: 'HTTP 503; no retry before it expires',
    });
    expect(hits(s.name)).toHaveLength(1);
  });

  it('another failure status and a dropped connection are not retried', async () => {
    const a = await scenario('Retire the old API');
    push.respond(a.name, { status: 500 });
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, failed: 1 });
    expect((await rows(a.sub))[0]).toMatchObject({
      status: 'failed',
      reason: 'HTTP 500',
      attempts: 1,
    });

    await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
    const b = await scenario('Migrate the invoices');
    push.respond(b.name, 'drop');
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, failed: 1 });
    expect((await rows(b.sub))[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      response_status: null,
    });
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
    expect(hits(b.name)).toHaveLength(1);
  });
});
