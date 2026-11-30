import { startNative, stopNative } from '../support/native-api.js';
import { createECDH } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  WorkQueuePage,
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
 * ADR-0130: a provider question whose holder can no longer answer it (ADR-0125's one
 * responsibility check) is an owner's "Provider question needs reassignment" item, and an opt-in
 * generic push to owners under the `capability_question` kind, linking to the request's
 * provider-question panel. The episode is the question, its assignment and the loss of
 * eligibility, so a replay sends nothing new and a later, separate suspension alerts again. The
 * sender re-checks the owner's own item on every attempt: reinstatement, recovery, an answer or a
 * cancellation during a retry's backoff stops it. Recovering grants no authority to answer.
 * Real PostgreSQL with RLS, Keycloak, the outbox relay and the push sender; the push service is a
 * scripted local server.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner: the provider who asks
let bob: ApiClient; // a second owner of the same tenant (and owner of his own)
let dave: ApiClient; // member: the requester
let carol: ApiClient; // member: the teammate
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const browsers = { alice: browser(), bob: browser(), carol: browser(), dave: browser() };
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const SECRET = 'Secret detail: contract 4471 margin';
const KIND = 'capability_question_stranded';

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
const queueSvc = () => api.app.get(WorkQueueService);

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
const stranded = async (sub: string) =>
  (await rows(sub)).filter((r) => r.episode.startsWith('stranded:'));
const due = () =>
  db.su.query(
    `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE tenant_id = $1`,
    [tenant],
  );
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);

const queue = async (who: ApiClient, t = tenant) =>
  WorkQueuePage.parse(
    (await who.at(native.publicUrl).get(`/v1/tenants/${t}/work-queue?limit=100`).expect(200)).body,
  ).items;
const strandedFor = async (who: ApiClient, requestId: string) =>
  (await queue(who)).filter((i) => i.kind === KIND && i.record.id === requestId);
const get = async (id: string) =>
  CapabilityRequest.parse((await alice.get(`/v1/capability-requests/${id}`, h).expect(200)).body);
const act = (who: ApiClient, id: string, version: number, action: string, reason: string) =>
  who.post(`/v1/capability-requests/${id}/actions`, { action, reason }, ifm(version));
/** Records an assignment of the question; resolves to the HTTP response. */
async function assign(who: ApiClient, id: string, decisionId: string, to: string, v?: number) {
  const version = v ?? (await get(id)).version;
  const res = await who.post(
    `/v1/capability-requests/${id}/question/assignment`,
    { decisionId, assigneeId: to, reason: 'Covering while they are away' },
    ifm(version),
  );
  return res;
}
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
  await drain();
}
const openSuspension = async (userId: string) =>
  (
    await db.su.query<{ id: string }>(
      `SELECT s.id FROM membership_suspensions s WHERE s.tenant_id = $1 AND s.user_id = $2
         AND NOT EXISTS (SELECT 1 FROM membership_reinstatements r WHERE r.suspension_id = s.id)`,
      [tenant, userId],
    )
  ).rows[0]!.id;
const setRole = (userId: string, role: string) =>
  db.su.query(`UPDATE memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    userId,
    role,
  ]);
const replay = async (id: string, type = 'CapabilityRequestChanged', payload = '{}') => {
  await db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     VALUES ($1, $2, 'capability_request', $3, 1, $4::jsonb)`,
    [tenant, type, id, payload],
  );
  await drain();
};
const assignments = async (requestId: string) =>
  (
    await db.su.query<{ assignee_id: string; assigned_by: string; kind: string }>(
      `SELECT assignee_id, assigned_by, kind FROM capability_question_assignments WHERE request_id = $1 ORDER BY created_at, id`,
      [requestId],
    )
  ).rows;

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
  bob = await api.as('bob@beta.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'stranded-question');
  bobTenant = await createTenant(bob, 'stranded-other');
  for (const [who, r] of [
    [dave, 'member'],
    [carol, 'member'],
    [bob, 'admin'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: r }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  for (const [k, c] of Object.entries({ alice, bob, dave, carol }))
    ids[k] = (await c.get('/v1/me').expect(200)).body.id as string;
  // Bob is this tenant's second owner (owners are not invited as such).
  await setRole(ids.bob, 'owner');
  await drain();
}, 180_000);
afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  await push?.close();
});

let n = 0;
let subs: { alice: string; bob: string; carol: string; dave: string };
let names: { alice: string; bob: string; carol: string; dave: string };
beforeEach(async () => {
  await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
  n += 1;
  names = { alice: `a${n}`, bob: `b${n}`, carol: `c${n}`, dave: `d${n}` };
  subs = {
    alice: await subscribe(alice, browsers.alice, names.alice),
    bob: await subscribe(bob, browsers.bob, names.bob),
    carol: await subscribe(carol, browsers.carol, names.carol),
    dave: await subscribe(dave, browsers.dave, names.dave),
  };
  push.seen.length = 0;
});

// Each case's question is closed afterwards, so a later suspension strands only its own.
afterEach(async () => {
  const open = await db.su.query<{ id: string }>(
    `SELECT id FROM capability_requests WHERE tenant_id = $1 AND state = 'needs_clarification'`,
    [tenant],
  );
  for (const r of open.rows)
    await act(alice, r.id, (await get(r.id)).version, 'cancel', 'Test case done').expect(200);
  await drain();
});

describe('a stranded provider question is an owner’s item (ADR-0130)', () => {
  it('suspended requester: owners only, queue and lookup agree, one push per owner, a replay sends nothing, a later suspension alerts again', async () => {
    const id = await request('Stranded by suspension');
    const q = await ask(id);
    await sender().runOnce(); // the requester's own question alert
    expect(await strandedFor(alice, id)).toEqual([]);

    await suspension(ids.dave, true);
    try {
      const s1 = await openSuspension(ids.dave);
      const [item] = await strandedFor(alice, id);
      expect(item).toMatchObject({
        kind: KIND,
        record: { type: 'capability_request', id },
        actor: { type: 'role', role: 'owner' },
        link: { resource: 'capability_request', id, anchor: 'question' },
        question: {
          decisionId: q,
          text: SECRET,
          requestedBy: ids.dave,
          assignment: null,
          stranded: { holder: ids.dave, reason: 'suspended', suspensionId: s1 },
        },
      });
      expect(item!.detail).toMatch(/is suspended, so the request waits/);
      // Carol and Bob (an owner who made no provider decision) could receive it; Alice asked.
      expect(item!.question!.stranded!.eligibleRecipients).toBe(2);
      expect(queueLinkPath(tenant, item!.link, id)).toBe(`/t/${tenant}/cr/${id}#question-h`);
      expect(await strandedFor(bob, id)).toHaveLength(1);
      // An ordinary member, and an admin, are not given it; nor is anyone outside the tenant.
      expect(await strandedFor(carol, id)).toEqual([]);
      await setRole(ids.carol, 'admin');
      try {
        expect(await strandedFor(carol, id)).toEqual([]);
      } finally {
        await setRole(ids.carol, 'member');
      }
      expect((await queue(bob, bobTenant)).some((i) => i.record.id === id)).toBe(false);
      // The single-record lookup is the list's own answer, item for item.
      const one = await queueSvc().item({ tenantId: tenant, userId: ids.alice }, 'owner', KIND, id);
      expect(one).toEqual(item);
      expect(
        await queueSvc().item({ tenantId: tenant, userId: ids.carol }, 'member', KIND, id),
      ).toBeNull();
      // The kind filter returns the same item.
      const filtered = WorkQueuePage.parse(
        (
          await alice
            .at(native.publicUrl)
            .get(`/v1/tenants/${tenant}/work-queue?kind=${KIND}`)
            .expect(200)
        ).body,
      ).items.filter((i) => i.record.id === id);
      expect(filtered).toEqual([item]);

      const episode = `stranded:${q}:requester:${s1}`;
      expect(await stranded(subs.alice)).toEqual([
        { status: 'pending', reason: null, attempts: 0, episode },
      ]);
      expect(await stranded(subs.bob)).toEqual([
        { status: 'pending', reason: null, attempts: 0, episode },
      ]);
      expect(await stranded(subs.carol)).toEqual([]);
      expect(await stranded(subs.dave)).toEqual([]);
      expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 2 });
      const payload = PushPayload.parse(browsers.alice.decrypt(hits(names.alice)[0]!.body));
      expect(payload).toEqual({
        title: 'AI Company OS',
        body: 'A provider question needs an owner to reassign it in Acme.',
        url: `/t/${tenant}/cr/${id}#question-h`,
        tag: `${KIND}:${id}`,
      });
      expect(JSON.stringify(payload)).not.toMatch(/Secret|4471|margin|Stranded by/);

      // Replays of the request's change and of the suspension plan nothing new.
      await replay(id);
      await db.su.query(
        `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
         VALUES ($1, 'MemberSuspended', 'membership', $2, 1, $3::jsonb)`,
        [tenant, ids.dave, JSON.stringify({ id: ids.dave, suspensionId: s1 })],
      );
      await drain();
      expect(await stranded(subs.alice)).toHaveLength(1);
      expect(await sender().runOnce()).toMatchObject({ claimed: 0 });

      // Reinstated: the same holder can answer again, so the item is gone for every owner.
      await suspension(ids.dave, false);
      expect(await strandedFor(alice, id)).toEqual([]);
      expect(await strandedFor(bob, id)).toEqual([]);
      expect(
        await queueSvc().item({ tenantId: tenant, userId: ids.alice }, 'owner', KIND, id),
      ).toBeNull();

      // A later, separate suspension is a new episode and alerts again, once.
      await suspension(ids.dave, true);
      const s2 = await openSuspension(ids.dave);
      expect(s2).not.toBe(s1);
      expect((await stranded(subs.alice)).map((r) => r.episode)).toEqual([
        episode,
        `stranded:${q}:requester:${s2}`,
      ]);
      expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 2 });
      expect(hits(names.alice)).toHaveLength(2);
    } finally {
      await suspension(ids.dave, false);
    }
  });

  it('a delegate who loses answer permission: the owner sees who holds it and why; restoring the role clears it', async () => {
    const id = await request('Stranded by role');
    const q = await ask(id);
    const res = await assign(dave, id, q, ids.carol);
    expect(res.status).toBe(200);
    const a = CapabilityQuestion.parse(res.body).assignments.at(-1)!.id;
    await drain();
    await sender().runOnce(); // the delegate's own question alert
    expect(hits(names.carol)).toHaveLength(1);
    await setRole(ids.carol, 'auditor');
    try {
      const [item] = await strandedFor(alice, id);
      expect(item!.question).toMatchObject({
        assignment: { id: a, kind: 'handoff', from: ids.dave },
        stranded: {
          holder: ids.carol,
          reason: 'role_cannot_answer',
          suspensionId: null,
          since: null,
        },
      });
      expect(item!.detail).toMatch(/was handed the question, is in a role that cannot write/);
      // The demoted holder, the requester (a member) get no recovery item.
      expect(await strandedFor(carol, id)).toEqual([]);
      expect(await strandedFor(dave, id)).toEqual([]);
      // Nothing announced the role change; the next event about the request plans it, once.
      await replay(id);
      await replay(id);
      const episode = `stranded:${q}:${a}:role_cannot_answer`;
      expect(await stranded(subs.alice)).toEqual([
        { status: 'pending', reason: null, attempts: 0, episode },
      ]);
      expect(await stranded(subs.bob)).toHaveLength(1);
      expect(await stranded(subs.carol)).toEqual([]);
    } finally {
      await setRole(ids.carol, 'member');
    }
    expect(await strandedFor(alice, id)).toEqual([]);
    // The planned alert is not sent: the holder can answer again.
    expect(await sender().runOnce()).toMatchObject({ sent: 0 });
    expect(await stranded(subs.alice)).toMatchObject([
      { status: 'skipped', reason: 'not actionable by the subscriber', attempts: 0 },
    ]);
    expect(hits(names.alice)).toHaveLength(0);
  });

  it('a completed recovery keeps its new holder; reinstating the requester does not bring the item back', async () => {
    const id = await request('Recovered then reinstated');
    const q = await ask(id);
    await suspension(ids.dave, true);
    try {
      expect(await strandedFor(alice, id)).toHaveLength(1);
      expect((await assign(alice, id, q, ids.carol)).status).toBe(200);
      await drain();
      expect(await strandedFor(alice, id)).toEqual([]);
      expect(await strandedFor(bob, id)).toEqual([]);
      // Recovering granted Alice nothing: only Carol answers.
      await act(alice, id, (await get(id)).version, 'clarified', 'EUR').expect(403);
    } finally {
      await suspension(ids.dave, false);
    }
    expect(await strandedFor(alice, id)).toEqual([]);
    expect(
      CapabilityQuestion.parse(
        (await carol.get(`/v1/capability-requests/${id}/question`, h).expect(200)).body,
      ).assignee.userId,
    ).toBe(ids.carol);
    await act(carol, id, (await get(id)).version, 'clarified', 'EUR').expect(200);
  });

  it('with nobody eligible to receive it, the item says so', async () => {
    const id = await request('Nobody to receive');
    await ask(id);
    await suspension(ids.dave, true);
    await setRole(ids.carol, 'auditor');
    await setRole(ids.bob, 'auditor');
    try {
      const [item] = await strandedFor(alice, id);
      expect(item!.question!.stranded!.eligibleRecipients).toBe(0);
      expect(item!.detail).toMatch(/Nobody can receive it now: reinstate or invite a teammate/);
      const view = CapabilityQuestion.parse(
        (await alice.get(`/v1/capability-requests/${id}/question`, h).expect(200)).body,
      );
      expect(view.eligibleAssignees).toEqual([]);
    } finally {
      await setRole(ids.bob, 'owner');
      await setRole(ids.carol, 'member');
      await suspension(ids.dave, false);
    }
  });

  it('two owners racing to recover the same question: exactly one assignment', async () => {
    const id = await request('Raced recovery');
    const q = await ask(id);
    await suspension(ids.dave, true);
    try {
      const v = (await get(id)).version;
      const [ra, rb] = await Promise.all([
        assign(alice, id, q, ids.carol, v),
        assign(bob, id, q, ids.carol, v),
      ]);
      expect([ra.status, rb.status].sort()).toEqual([200, 412]);
      expect(await assignments(id)).toHaveLength(1);
      expect((await assignments(id))[0]).toMatchObject({
        assignee_id: ids.carol,
        kind: 'recovery',
      });
      expect(await strandedFor(alice, id)).toEqual([]);
    } finally {
      await suspension(ids.dave, false);
    }
  });
});

describe('during a retry’s backoff the owner gets zero further sends', () => {
  async function backedOff(title: string) {
    const id = await request(title);
    const q = await ask(id);
    await sender().runOnce(); // the requester's own alert
    await suspension(ids.dave, true);
    push.respond(names.alice, { status: 429 });
    push.respond(names.bob, { status: 503 });
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, retried: 2 });
    expect(hits(names.alice)).toHaveLength(1);
    expect(hits(names.bob)).toHaveLength(1);
    return { id, q };
  }
  async function noFurtherSends() {
    await due();
    await sender().runOnce();
    for (const sub of [subs.alice, subs.bob])
      expect(await stranded(sub)).toMatchObject([
        { status: 'skipped', reason: 'not actionable by the subscriber', attempts: 1 },
      ]);
    expect(hits(names.alice)).toHaveLength(1);
    expect(hits(names.bob)).toHaveLength(1);
  }

  it('reinstated', async () => {
    await backedOff('Reinstated during backoff');
    await suspension(ids.dave, false);
    await noFurtherSends();
  });

  it('recovered: the owners’ retries stop and the new holder’s own alert is sent', async () => {
    try {
      const { id, q } = await backedOff('Recovered during backoff');
      expect((await assign(bob, id, q, ids.carol)).status).toBe(200);
      await drain();
      await noFurtherSends();
      expect(await rows(subs.carol)).toMatchObject([{ status: 'sent' }]);
      expect(hits(names.carol)).toHaveLength(1);
    } finally {
      await suspension(ids.dave, false);
    }
  });

  it('answered by the new holder', async () => {
    try {
      const { id, q } = await backedOff('Answered during backoff');
      expect((await assign(alice, id, q, ids.carol)).status).toBe(200);
      await act(carol, id, (await get(id)).version, 'clarified', 'EUR').expect(200);
      await drain();
      await noFurtherSends();
    } finally {
      await suspension(ids.dave, false);
    }
  });

  it('cancelled', async () => {
    try {
      const { id } = await backedOff('Cancelled during backoff');
      await act(alice, id, (await get(id)).version, 'cancel', 'No longer needed').expect(200);
      await drain();
      await noFurtherSends();
    } finally {
      await suspension(ids.dave, false);
    }
  });
});
