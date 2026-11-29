import { createECDH } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  CapabilityQuestion,
  CapabilityRequest,
  InvitationCreated,
  MemberList,
  PushPayload,
  PushSubscription,
  queueLinkPath,
  Task,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { WorkQueueService } from '../../apps/api/src/operations/work-queue.service.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { browser, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';

/**
 * ADR-0125: a provider question as an opt-in browser push to the one person who must answer it:
 * the requester, or the teammate it was handed to. Asking plans a delivery for the requester's
 * subscriptions only; a handoff plans one for the new holder only (a new episode). The sender
 * re-checks the subscriber's own queue item for that question and assignment on every attempt,
 * so a question handed on or answered during a retry's backoff is not sent again to the old
 * holder. The notification names the company only, never the question. Real PostgreSQL with RLS,
 * Keycloak, the outbox relay and the push sender; the push service is a scripted local server.
 */
let db: TestDatabase;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner: the provider who asks
let dave: ApiClient; // member: the requester
let carol: ApiClient; // member: the teammate
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const browsers = { dave: browser(), carol: browser(), alice: browser() };
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const SECRET = 'Secret detail: contract 4471 margin';

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);

async function subscribe(who: ApiClient, b: ReturnType<typeof browser>, name: string) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      {
        endpoint: `https://push.example.test/${name}`,
        keys: b.keys,
        kinds: ['capability_question'],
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
const rows = async (sub: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; attempts: number; episode: string }>(
      `SELECT status, reason, attempts, episode FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
const due = () =>
  db.su.query(
    `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE tenant_id = $1`,
    [tenant],
  );
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);

const get = async (id: string) =>
  CapabilityRequest.parse((await alice.get(`/v1/capability-requests/${id}`, h).expect(200)).body);
const act = (who: ApiClient, id: string, version: number, action: string, reason: string) =>
  who.post(`/v1/capability-requests/${id}/actions`, { action, reason }, ifm(version));
async function request(title: string) {
  const blocked = Task.parse(
    (
      await dave
        .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: `Integrate ${title}` }, h)
        .expect(201)
    ).body,
  );
  const cr = CapabilityRequest.parse(
    (
      await dave
        .post(
          `/v1/companies/${p.company}/capability-requests`,
          {
            requesterProjectId: p.analyticsProject,
            consumerApplicationId: p.analyticsApp,
            providerApplicationId: p.commerceApp,
            title,
            requestedOutcome: 'Net revenue per order.',
            acceptanceCriteria: ['refundedCents present'],
            inspectedVersionIds: [p.ordersV1],
            gapEvidence: 'No refunds in 1.0.0.',
            targetEnvironment: 'staging',
            dataClassification: 'internal',
            blockedTaskIds: [blocked.id],
          },
          h,
        )
        .expect(201)
    ).body,
  );
  await act(alice, cr.id, cr.version, 'triage', 'looking').expect(200);
  await drain();
  return cr.id;
}
async function ask(id: string, text = SECRET) {
  await act(alice, id, (await get(id)).version, 'clarify', text).expect(200);
  await drain();
  return CapabilityQuestion.parse(
    (await alice.get(`/v1/capability-requests/${id}/question`, h).expect(200)).body,
  ).decisionId;
}
async function handOff(who: ApiClient, id: string, decisionId: string, to: string) {
  const q = CapabilityQuestion.parse(
    (
      await who
        .post(
          `/v1/capability-requests/${id}/question/assignment`,
          { decisionId, assigneeId: to, reason: 'Away this week' },
          ifm((await get(id)).version),
        )
        .expect(200)
    ).body,
  );
  await drain();
  return q.assignments.at(-1)!.id;
}
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!.version;
async function suspension(userId: string, on: boolean) {
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/${on ? 'suspension' : 'reinstatement'}`,
      { reason: on ? 'Away' : 'Back' },
      { 'If-Match': `"${await memberVersion(userId)}"` },
    )
    .expect(200);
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
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'question-push');
  for (const who of [dave, carol]) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  for (const [k, c] of Object.entries({ alice, dave, carol }))
    ids[k] = (await c.get('/v1/me').expect(200)).body.id as string;
  await drain();
}, 180_000);
afterAll(async () => {
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  await push?.close();
});

let n = 0;
let subs: { dave: string; carol: string; alice: string };
let names: { dave: string; carol: string; alice: string };
beforeEach(async () => {
  await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
  n += 1;
  names = { dave: `d${n}`, carol: `c${n}`, alice: `a${n}` };
  subs = {
    dave: await subscribe(dave, browsers.dave, names.dave),
    carol: await subscribe(carol, browsers.carol, names.carol),
    alice: await subscribe(alice, browsers.alice, names.alice),
  };
  push.seen.length = 0;
});

describe('a provider question reaches the one person who answers it (ADR-0125)', () => {
  it('asked: one generic notification to the requester; handed off: one to the new holder only', async () => {
    const id = await request('Pushed question');
    const q = await ask(id);
    expect(await rows(subs.dave)).toEqual([
      { status: 'pending', reason: null, attempts: 0, episode: `question:${q}:requester` },
    ]);
    expect(await rows(subs.carol)).toEqual([]);
    // The provider who asked gets no question push (an approval push is another opt-in).
    expect(await rows(subs.alice)).toEqual([]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    const payload = PushPayload.parse(browsers.dave.decrypt(hits(names.dave)[0]!.body));
    expect(payload).toEqual({
      title: 'AI Company OS',
      body: 'A provider question is waiting for your answer in Acme.',
      url: `/t/${tenant}/cr/${id}#step-h`,
      tag: `capability_question:${id}`,
    });
    // The question never reaches a lock screen.
    expect(JSON.stringify(payload)).not.toMatch(/Secret|4471|margin|Pushed question/);
    const item = await api.app
      .get(WorkQueueService)
      .item({ tenantId: tenant, userId: ids.dave }, 'member', 'capability_question', id);
    expect(payload.url).toBe(queueLinkPath(tenant, item!.link, id));

    // A replayed event plans nothing new.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       VALUES ($1, 'CapabilityRequestChanged', 'capability_request', $2, 1, '{}')`,
      [tenant, id],
    );
    await drain();
    expect(await rows(subs.dave)).toHaveLength(1);

    const a = await handOff(dave, id, q, ids.carol);
    expect(await rows(subs.carol)).toEqual([
      { status: 'pending', reason: null, attempts: 0, episode: `question:${q}:${a}` },
    ]);
    expect(await rows(subs.dave)).toHaveLength(1);
    expect(await rows(subs.alice)).toEqual([]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    const second = PushPayload.parse(browsers.carol.decrypt(hits(names.carol)[0]!.body));
    expect(second.body).toBe('A provider question is waiting for your answer in Acme.');
    expect(second.url).toBe(`/t/${tenant}/cr/${id}#step-h`);
    expect(hits(names.dave)).toHaveLength(1);
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
  });

  it('a suspended requester is planned nothing; the owner’s recovery plans for the new holder', async () => {
    const id = await request('Stranded push');
    await suspension(ids.dave, true);
    try {
      const q = await ask(id);
      expect(await rows(subs.dave)).toEqual([]);
      expect(await rows(subs.carol)).toEqual([]);
      // ADR-0130: the owner is told it needs reassignment (no question push of their own).
      const s = await db.su.query<{ id: string }>(
        `SELECT id FROM membership_suspensions WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [tenant, ids.dave],
      );
      expect(await rows(subs.alice)).toEqual([
        {
          status: 'pending',
          reason: null,
          attempts: 0,
          episode: `stranded:${q}:requester:${s.rows[0]!.id}`,
        },
      ]);
      const a = await handOff(alice, id, q, ids.carol);
      expect(await rows(subs.carol)).toEqual([
        { status: 'pending', reason: null, attempts: 0, episode: `question:${q}:${a}` },
      ]);
      // The recovery came first, so the owner's stranded alert is no longer sent.
      expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 1, skipped: 1 });
    } finally {
      await suspension(ids.dave, false);
    }
    expect(hits(names.dave)).toHaveLength(0);
  });
});

describe('during a retry’s backoff the old holder gets zero further sends', () => {
  async function backedOff(title: string) {
    const id = await request(title);
    const q = await ask(id);
    push.respond(names.dave, { status: 429 });
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    expect(hits(names.dave)).toHaveLength(1);
    return { id, q };
  }

  it('handed to a teammate: the requester’s retry stops, the teammate’s own delivery is sent', async () => {
    const { id, q } = await backedOff('Handed during backoff');
    const a = await handOff(dave, id, q, ids.carol);
    await due();
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 1, skipped: 1 });
    expect((await rows(subs.dave))[0]).toMatchObject({
      status: 'skipped',
      reason: 'not actionable by the subscriber',
      attempts: 1,
    });
    expect(hits(names.dave)).toHaveLength(1);
    expect(await rows(subs.carol)).toMatchObject([
      { status: 'sent', episode: `question:${q}:${a}` },
    ]);
    expect(hits(names.carol)).toHaveLength(1);
  });

  it('answered: the retry stops', async () => {
    const { id } = await backedOff('Answered during backoff');
    await act(dave, id, (await get(id)).version, 'clarified', 'EUR').expect(200);
    await drain();
    await due();
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect((await rows(subs.dave))[0]).toMatchObject({ status: 'skipped', attempts: 1 });
    expect(hits(names.dave)).toHaveLength(1);
  });

  it('reassigned from the delegate back to the requester: the delegate’s retry stops', async () => {
    const id = await request('Reassigned during backoff');
    const q = await ask(id);
    await sender().runOnce(); // the requester's own alert
    const a1 = await handOff(dave, id, q, ids.carol);
    push.respond(names.carol, { status: 503 });
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    const a2 = await handOff(carol, id, q, ids.dave);
    await due();
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 1, skipped: 1 });
    expect(await rows(subs.carol)).toMatchObject([
      {
        status: 'skipped',
        reason: 'not actionable by the subscriber',
        attempts: 1,
        episode: `question:${q}:${a1}`,
      },
    ]);
    expect(hits(names.carol)).toHaveLength(1);
    expect((await rows(subs.dave)).map((r) => [r.episode, r.status])).toEqual([
      [`question:${q}:requester`, 'sent'],
      [`question:${q}:${a2}`, 'sent'],
    ]);
  });

  it('a stale delivery of the same holder for an earlier assignment is not sent', async () => {
    const id = await request('Earlier assignment');
    const q = await ask(id);
    await sender().runOnce();
    const a1 = await handOff(dave, id, q, ids.carol);
    push.respond(names.carol, { status: 429 });
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    // Carol hands it to dave and dave hands it straight back: carol holds it again, in a new
    // assignment with its own delivery; the backed-off one names the earlier assignment.
    await handOff(carol, id, q, ids.dave);
    const a3 = await handOff(dave, id, q, ids.carol);
    await due();
    await sender().runOnce();
    expect((await rows(subs.carol)).map((r) => [r.episode, r.status, r.reason])).toEqual([
      [`question:${q}:${a1}`, 'skipped', 'its episode is no longer current'],
      [`question:${q}:${a3}`, 'sent', null],
    ]);
    expect(hits(names.carol)).toHaveLength(2);
  });
});
