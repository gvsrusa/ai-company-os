import { startNative, stopNative } from '../support/native-api.js';
import { createECDH, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  ApprovalList,
  InvitationCreated,
  ProjectDashboard,
  PushSubscription,
  Task,
  TaskDetail,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';

/**
 * One task-review eligibility rule (ADR-0061) across acceptance, rework, the work queue, browser
 * push, the approval center and the project dashboard. Real PostgreSQL, Keycloak tokens and the
 * outbox relay; only the push service is a local stand-in. The tenant starts as a one-person
 * organization (alice, the founder, plus an auditor who may not review) and gains a second
 * member who may review part-way through. A task entering review (what a finished agent run
 * does) is arranged directly, with the outbox event the run would write.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner, the founder
let carol: ApiClient; // auditor
let dave: ApiClient; // member, joins later
let bob: ApiClient; // owner of another tenant
let tenant: string;
let bobTenant: string;
let company: string;
let project: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const push = { server: null as Server | null, base: '', seen: [] as string[] };

const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);

async function subscribe(who: ApiClient, path: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const keys = {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${path}`, keys, kinds: ['task_review'] },
      h,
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
const delivery = async (subscriptionId: string, recordId: string) =>
  (
    await db.su.query<{ status: string; reason: string | null }>(
      `SELECT status, reason FROM push_deliveries WHERE subscription_id = $1 AND record_id = $2`,
      [subscriptionId, recordId],
    )
  ).rows;

async function newTask(title: string, by: ApiClient, reviewerUserId?: string) {
  return Task.parse(
    (
      await by
        .post(
          `/v1/projects/${project}/tasks`,
          { title, ...(reviewerUserId ? { reviewerUserId } : {}) },
          h,
        )
        .expect(201)
    ).body,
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
  await db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     VALUES ($1, 'TaskTransitioned', 'task', $2, 1, $3)`,
    [tenant, taskId, JSON.stringify({ taskId, to: 'in_review' })],
  );
}
/** A task in review, created by `by`. */
async function inReview(title: string, by: ApiClient, reviewerUserId?: string) {
  const t = await newTask(title, by, reviewerUserId);
  await intoReview(t.id);
  return t.id;
}
const version = async (taskId: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body).task.version;
const decide = async (who: ApiClient, taskId: string, to: 'accepted' | 'ready', status: number) =>
  who
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to, reason: to === 'accepted' ? 'meets the criteria' : 'totals are wrong' },
      { ...h, 'If-Match': `"${await version(taskId)}"` },
    )
    .expect(status);
const reviewsFor = async (who: ApiClient) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/work-queue?kind=task_review`)
        .expect(200)
    ).body,
  ).items;
const queued = async (who: ApiClient, taskId: string) =>
  (await reviewsFor(who)).find((i) => i.record.id === taskId);
const centerItem = async (who: ApiClient, taskId: string) =>
  ApprovalList.parse(
    (await who.get(`/v1/tenants/${tenant}/approvals`).expect(200)).body,
  ).items.find((a) => a.kind === 'task_review' && a.id === taskId);
const dashboardReview = async (who: ApiClient, taskId: string) =>
  ProjectDashboard.parse(
    (await who.get(`/v1/projects/${project}/dashboard`, h).expect(200)).body,
  ).pendingReviews.find((r) => r.id === taskId);
async function setMembership(user: string, state: 'active' | 'suspended') {
  await db.su.query(`UPDATE memberships SET state = $3 WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    user,
    state,
  ]);
}

beforeAll(async () => {
  push.server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      push.seen.push(req.url!);
      res.writeHead(201);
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
  tenant = await createTenant(alice, 'review-authority');
  bobTenant = await createTenant(bob, 'review-authority-other');
  h = { 'X-Tenant-Id': tenant };
  // An auditor may never review, so alice is still the only person who may.
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  company = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'solo', name: 'Solo Labs' })
      .expect(201)
  ).body.id;
  project = (
    await alice
      .post(`/v1/companies/${company}/projects`, { slug: 'core', name: 'Core' }, h)
      .expect(201)
  ).body.id;
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  ids.aliceSub = await subscribe(alice, 'alice');
  ids.carolSub = await subscribe(carol, 'carol');
  await drain(); // setup events plan nothing
}, 120_000);

afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  push.server?.close();
});

describe('a one-person organization (ADR-0061 sole reviewer)', () => {
  it('the founder sees their own task in review everywhere, is pushed it, and can accept it', async () => {
    // A founder who applied a plan created every task in it.
    const t = await inReview('Ship the pricing page', alice);
    const item = await queued(alice, t);
    expect(item).toMatchObject({ kind: 'task_review', actor: { type: 'you' } });
    expect(item!.detail).toMatch(/nobody else here can review it/);
    expect(await centerItem(alice, t)).toMatchObject({ canDecide: true });
    expect(await dashboardReview(alice, t)).toMatchObject({
      canReview: true,
      createdBy: ids.alice,
    });

    await drain();
    expect((await sender().runOnce()).sent).toBe(1);
    expect(push.seen.filter((p) => p.startsWith('/alice'))).toHaveLength(1);
    expect(await delivery(ids.aliceSub!, t)).toEqual([expect.objectContaining({ status: 'sent' })]);
    // The auditor is planned for and skipped: never a reviewer.
    expect(await delivery(ids.carolSub!, t)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    expect(await reviewsFor(carol)).toEqual([]);
    expect(await centerItem(carol, t)).toMatchObject({ canDecide: false });

    await decide(alice, t, 'accepted', 200);
    expect(await queued(alice, t)).toBeUndefined();
    const audit = await db.su.query<{ event_metadata: { reviewBasis?: string } }>(
      `SELECT event_metadata FROM audit_events WHERE resource_id = $1 AND action = 'task.accepted'`,
      [t],
    );
    expect(audit.rows[0]!.event_metadata.reviewBasis).toBe('sole_reviewer');
  });

  it('the founder can send their own work back', async () => {
    const t = await inReview('Fix the signup copy', alice);
    await decide(alice, t, 'ready', 200);
  });

  it('an auditor can never accept or send back', async () => {
    const t = await inReview('Audit trail export', alice);
    await decide(carol, t, 'accepted', 403);
    await decide(carol, t, 'ready', 403);
  });
});

describe('with a second member who may review', () => {
  beforeAll(async () => {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
    );
    await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
    ids.daveSub = await subscribe(dave, 'dave');
    // Send whatever the earlier tests left planned, so each test below counts only its own.
    await drain();
    await sender().runOnce();
    push.seen.length = 0;
  });

  it('the creator is excluded again: no queue item, no push, no accept or rework', async () => {
    const t = await inReview('Rotate API keys', alice);
    expect(await queued(alice, t)).toBeUndefined();
    expect(await centerItem(alice, t)).toMatchObject({ canDecide: false });
    expect(await dashboardReview(alice, t)).toMatchObject({ canReview: false });
    expect(await queued(dave, t)).toMatchObject({ actor: { type: 'role', role: 'member' } });
    expect(await dashboardReview(dave, t)).toMatchObject({ canReview: true });

    await drain();
    expect((await sender().runOnce()).sent).toBe(1);
    expect(await delivery(ids.aliceSub!, t)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    expect(await delivery(ids.daveSub!, t)).toEqual([expect.objectContaining({ status: 'sent' })]);

    const refused = await decide(alice, t, 'accepted', 403);
    expect(refused.body.code).toBe('forbidden');
    expect(refused.body.detail).toMatch(/You created this task/);
    await decide(alice, t, 'ready', 403);
    await decide(dave, t, 'accepted', 200);
  });

  it('a suspended member does not count, and a suspended subscriber gets no push', async () => {
    const t = await inReview('Renew certificates', alice);
    await drain();
    await setMembership(ids.dave!, 'suspended');
    try {
      // Nobody else may review now: the founder is the sole reviewer again.
      expect(await queued(alice, t)).toBeDefined();
      expect((await sender().runOnce()).sent).toBe(1);
      expect(await delivery(ids.daveSub!, t)).toEqual([
        expect.objectContaining({ status: 'skipped', reason: 'not an active member' }),
      ]);
      expect(await delivery(ids.aliceSub!, t)).toEqual([
        expect.objectContaining({ status: 'sent' }),
      ]);
    } finally {
      await setMembership(ids.dave!, 'active');
    }
    expect(await queued(alice, t)).toBeUndefined();
  });

  it('a named reviewer is the only one who may review', async () => {
    // Dave created it and named alice; alice created the other and named dave.
    const forAlice = await inReview('Migrate billing tables', dave, ids.alice);
    const forDave = await inReview('Tune the cache', alice, ids.dave);
    expect(await queued(alice, forAlice)).toMatchObject({ actor: { type: 'you' } });
    expect(await queued(dave, forAlice)).toBeUndefined();
    expect(await queued(dave, forDave)).toMatchObject({ actor: { type: 'you' } });
    expect(await queued(alice, forDave)).toBeUndefined();

    const r = await decide(alice, forDave, 'accepted', 403);
    expect(r.body.detail).toMatch(/Only the assigned reviewer can accept/);
    await decide(alice, forDave, 'ready', 403);
    await decide(dave, forAlice, 'accepted', 403);
    await decide(dave, forDave, 'accepted', 200);
    await decide(alice, forAlice, 'ready', 200);
  });

  it('an owner who names themselves reviewer of their own task may review it', async () => {
    const t = await inReview('Write the launch post', alice, ids.alice);
    expect(await queued(alice, t)).toMatchObject({ actor: { type: 'you' } });
    expect(await queued(dave, t)).toBeUndefined();
    await decide(alice, t, 'accepted', 200);
  });

  it('another tenant cannot see or decide the review (404)', async () => {
    const t = await inReview('Private roadmap', alice);
    const bh = { 'X-Tenant-Id': bobTenant };
    await bob.get(`/v1/tasks/${t}`, bh).expect(404);
    await bob
      .post(
        `/v1/tasks/${t}/transitions`,
        { to: 'accepted', reason: 'looks fine' },
        { ...bh, 'If-Match': `"${await version(t)}"` },
      )
      .expect(404);
    const theirs = WorkQueuePage.parse(
      (await bob.at(native.publicUrl).get(`/v1/tenants/${bobTenant}/work-queue`).expect(200)).body,
    );
    expect(theirs.items.find((i) => i.record.id === t)).toBeUndefined();
  });
});
