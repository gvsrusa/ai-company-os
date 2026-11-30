import { startNative, stopNative } from '../support/native-api.js';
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
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { WorkQueueService } from '../../apps/api/src/operations/work-queue.service.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { browser, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';

/**
 * ADR-0112: the push sender checks one record directly (WorkQueueService.item), with the work
 * queue's own predicates, instead of walking up to 20 pages of the subscriber's queue. A review
 * past position 2,000 of Dave's queue is still sent, once; during a retry's backoff, reassigning
 * the review, suspending Dave, turning the kind off or deciding the review stops it with no
 * further HTTP attempt; a delivery in another tenant naming this tenant's task never sends. Real
 * PostgreSQL with RLS, Keycloak, the outbox relay and the push sender; the push service is a
 * scripted local HTTP server. The backlog rows are arranged directly (one statement), as review
 * work assigned to Dave long ago.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner: creates tasks
let carol: ApiClient; // member: another reviewer
let dave: ApiClient; // member: the named reviewer, who is pushed
let tenant: string;
let other: string; // a second tenant Dave belongs to
let company: string;
let otherCompany: string;
let project: string;
let h: Record<string, string>;
let daveId: string;
let carolId: string;
let aliceId: string;
const dv = browser();
const BACKLOG = 2050;

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);

async function subscribe(name: string, headers = h) {
  const r = await dave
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
const rows = async (sub: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; attempts: number }>(
      `SELECT status, reason, attempts FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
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
async function scenario(title: string) {
  n += 1;
  const name = `l${n}`;
  const sub = await subscribe(name);
  const task = await reviewForDave(title);
  return { name, sub, task };
}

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
  tenant = await createTenant(alice, 'push-lookup');
  other = await createTenant(alice, 'push-lookup-other');
  h = { 'X-Tenant-Id': tenant };
  for (const [t, who] of [
    [tenant, dave],
    [tenant, carol],
    [other, dave],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${t}/invitations`, { role: 'member' }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
  carolId = (await carol.get('/v1/me').expect(200)).body.id as string;
  aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
  company = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme Robotics' })
      .expect(201)
  ).body.id;
  otherCompany = (
    await alice
      .post(`/v1/tenants/${other}/companies`, { slug: 'other', name: 'Other Co' })
      .expect(201)
  ).body.id;
  project = (
    await alice
      .post(`/v1/companies/${company}/projects`, { slug: 'core', name: 'Core' }, h)
      .expect(201)
  ).body.id;
  // Dave's review backlog: older than anything below, so every later review sorts after it.
  await db.su.query(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, state, created_by, reviewer_user_id, created_at, updated_at)
     SELECT $1, $2, $3, 'Backlog review ' || g, 'in_review', $4, $5,
            now() - interval '2 days' + g * interval '1 second', now() - interval '2 days' + g * interval '1 second'
       FROM generate_series(1, $6::int) g`,
    [tenant, company, project, aliceId, daveId, BACKLOG],
  );
  await drain();
}, 180_000);
afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  await push?.close();
});
beforeEach(async () => {
  await db.su.query(`DELETE FROM push_subscriptions WHERE user_id = $1`, [daveId]);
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

describe('an eligible record past position 2,000', () => {
  it('is in Dave’s queue after the backlog, found directly and sent once', async () => {
    const s = await scenario('Ship the invoices');
    // Its position in Dave's own review queue, read the way the web reads it.
    let position = -1;
    let seen = 0;
    let cursor: string | null = null;
    do {
      const page = WorkQueuePage.parse(
        (
          await dave
            .at(native.publicUrl)
            .get(
              `/v1/tenants/${tenant}/work-queue?kind=task_review&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
            )
            .expect(200)
        ).body,
      );
      const at = page.items.findIndex((i) => i.record.id === s.task);
      if (at >= 0) position = seen + at + 1;
      seen += page.items.length;
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toBe(BACKLOG + 1);
    expect(position).toBe(BACKLOG + 1);
    expect(position).toBeGreaterThan(2000);

    const direct = await api.app
      .get(WorkQueueService)
      .item({ tenantId: tenant, userId: daveId }, 'member', 'task_review', s.task);
    expect(direct).toMatchObject({
      kind: 'task_review',
      record: { id: s.task },
      actor: { type: 'you' },
      link: { resource: 'task', id: s.task, tab: null, anchor: null },
    });

    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    expect(await rows(s.sub)).toEqual([{ status: 'sent', reason: null, attempts: 1 }]);
    expect(hits(s.name)).toHaveLength(1);
    expect(PushPayload.parse(dv.decrypt(hits(s.name)[0]!.body))).toEqual({
      title: 'AI Company OS',
      body: 'A task needs your review in Acme Robotics.',
      url: `/t/${tenant}/task/${s.task}`,
      tag: `task_review:${s.task}`,
    });
    // Nothing more goes out for it.
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
    expect(hits(s.name)).toHaveLength(1);
  });
});

describe('during a retry’s backoff, the record check stops it (zero further attempts)', () => {
  async function backedOff(title: string) {
    const s = await scenario(title);
    push.respond(s.name, { status: 429 });
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    expect(hits(s.name)).toHaveLength(1);
    return s;
  }
  async function stopped(s: { name: string; sub: string }, reason: string) {
    await due(s.sub);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect(await rows(s.sub)).toEqual([{ status: 'skipped', reason, attempts: 1 }]);
    expect(hits(s.name)).toHaveLength(1);
  }

  it('the review reassigned to someone else', async () => {
    const s = await backedOff('Tune the alerts');
    await alice
      .patch(
        `/v1/tasks/${s.task}`,
        { reviewerUserId: carolId },
        { ...h, 'If-Match': `"${await version(s.task)}"` },
      )
      .expect(200);
    await stopped(s, 'not actionable by the subscriber');
  });

  it('the recipient suspended', async () => {
    const s = await backedOff('Renew the certificates');
    const v = (await member()).version;
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${daveId}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${v}"` },
      )
      .expect(200);
    await stopped(s, 'not an active member');
  });

  it('the kind turned off', async () => {
    const s = await backedOff('Rotate the keys');
    await db.su.query(`UPDATE push_subscriptions SET kinds = ARRAY['approval'] WHERE id = $1`, [
      s.sub,
    ]);
    await stopped(s, 'kind turned off');
  });

  it('the review decided', async () => {
    const s = await backedOff('Clean the backlog');
    await dave
      .post(
        `/v1/tasks/${s.task}/transitions`,
        { to: 'accepted', reason: 'meets the criteria' },
        { ...h, 'If-Match': `"${await version(s.task)}"` },
      )
      .expect(200);
    await stopped(s, 'not actionable by the subscriber');
  });
});

describe('tenant isolation', () => {
  it('a delivery in another tenant naming this tenant’s task, with the same episode, never sends', async () => {
    const s = await scenario('Archive the logs');
    const episode = (
      await db.su.query<{ episode: string }>(
        `SELECT episode FROM push_deliveries WHERE subscription_id = $1`,
        [s.sub],
      )
    ).rows[0]!.episode;
    // The genuine delivery in its own tenant is not under test here.
    await db.su.query(`DELETE FROM push_deliveries WHERE subscription_id = $1`, [s.sub]);
    const name = 'elsewhere';
    const sub = await subscribe(name, { 'X-Tenant-Id': other });
    const event = (
      await db.su.query<{ id: string }>(
        `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload, published_at)
         VALUES ($1, 'TaskTransitioned', 'task', $2, 1, '{}', now()) RETURNING id`,
        [other, s.task],
      )
    ).rows[0]!.id;
    await db.su.query(
      `INSERT INTO push_deliveries (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id)
       VALUES ($1, $2, $3, 'task_review', 'task', $4, $5, $6)`,
      [other, sub, otherCompany, s.task, episode, event],
    );
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect(await rows(sub)).toEqual([
      { status: 'skipped', reason: 'not actionable by the subscriber', attempts: 0 },
    ]);
    expect(hits(name)).toHaveLength(0);
    // The record lookup under the other tenant does not see the task at all.
    expect(
      await api.app
        .get(WorkQueueService)
        .item({ tenantId: other, userId: daveId }, 'member', 'task_review', s.task),
    ).toBeNull();
  });
});
