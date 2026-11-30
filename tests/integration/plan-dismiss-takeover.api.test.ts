import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  ExecutionPolicy,
  InvitationCreated,
  MemberReinstatementImpact,
  MemberSuspensionImpact,
  Objective,
  PlanDraft,
  PlanDraftQueueDismissal,
  Project,
  PushPayload,
  PushSubscription,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, withServiceTx, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { planPush } from '../../apps/worker/src/push-plan.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0145. (1) Home's Dismiss binds to the plan handoff its reader saw: the queue row carries the
 * assignment revision with the draft version, and the form sends both, so a form rendered before
 * the plan changed hands dismisses nothing. (2) A suspension shows, and announces to opted-in
 * owners and admins, the ready plans it hands to them. Real Keycloak users, PostgreSQL with RLS,
 * Temporal and the planning worker (scripted model), the outbox relay and the API's push sender
 * against a local push-service stand-in.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let worker: TestWorker;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner
let carol: ApiClient; // admin: B, the teammate covering the project
let dave: ApiClient; // member: A, drafts the plans
let bob: ApiClient; // owner of another tenant; later an auditor here
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
const ids: Record<string, string> = {};
const subs: Record<string, string> = {};

const SCRIPTED = 'test:scripted';
const PLAN = JSON.stringify({
  tasks: [
    { key: 'schema', title: 'Design the order schema' },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
  ],
});
const slow = 0;
const model = new ScriptedModel(() => ({
  content: PLAN,
  promptTokens: 40,
  completionTokens: 60,
  delayMs: slow,
}));
const taskQueue = `test-plan-takeover-${randomUUID()}`;
const push = {
  server: null as Server | null,
  base: '',
  seen: [] as { path: string; body: Buffer }[],
};

function browser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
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
      return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
    },
  };
}
type Browser = ReturnType<typeof browser>;
const [dv, al, cb] = [browser(), browser(), browser()];

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
async function subscribe(who: ApiClient, b: Browser, name: string, kinds: string[]) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: b.keys, kinds },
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
const deliveries = async (sub: string, draftId: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; episode: string }>(
      `SELECT status, reason, episode FROM push_deliveries
        WHERE subscription_id = $1 AND record_id = $2 ORDER BY created_at, id`,
      [sub, draftId],
    )
  ).rows;
const received = (name: string, b: Browser) =>
  push.seen.filter((s) => s.path === `/${name}`).map((s) => PushPayload.parse(b.decrypt(s.body)));
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const getDraft = async (id: string, c: ApiClient = alice) =>
  PlanDraft.parse((await c.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
const queue = async (c: ApiClient) => {
  const r = await c
    .at(native.publicUrl)
    .get(`/v1/tenants/${tenant}/work-queue?kind=plan_ready&limit=100`);
  // A suspended member is refused the tenant entirely: they have no queue.
  if (r.status === 403 || r.status === 404) return [];
  expect(r.status).toBe(200);
  return WorkQueuePage.parse(r.body).items;
};
const has = async (c: ApiClient, draftId: string) =>
  (await queue(c)).find((i) => i.record.id === draftId);
/** Who has the draft's queue item now, by name. */
const holders = async (draftId: string) => {
  const out: string[] = [];
  for (const [n, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
  ] as const)
    if (await has(c, draftId)) out.push(n);
  return out;
};
const handOff = (
  c: ApiClient,
  id: string,
  version: number,
  assigneeId: string,
  expectedRevision: number,
) =>
  c.post(`/v1/plan-drafts/${id}/review-handoffs`, { assigneeId, expectedRevision }, ifm(version));
async function until(what: string, check: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
async function delegate(): Promise<string> {
  const r = await dave
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId: planner },
      h,
    )
    .expect(201);
  const id = PlanDraft.parse(r.body).id;
  await until(
    `plan ${id}`,
    async () =>
      (await db.su.query(`SELECT 1 FROM plan_drafts WHERE id = $1 AND status = 'ready'`, [id]))
        .rowCount === 1,
  );
  return id;
}
async function suspend(userId: string): Promise<string> {
  const m = (await alice.get(`/v1/tenants/${tenant}/members/${userId}/suspension`).expect(200)).body
    .member as { version: number };
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/suspension`,
      { reason: 'Away this week' },
      { 'If-Match': `"${m.version}"` },
    )
    .expect(200);
  return (
    await db.su.query<{ id: string }>(
      `SELECT id FROM membership_suspensions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId],
    )
  ).rows[0]!.id;
}
async function reinstate(userId: string) {
  const b = (await alice.get(`/v1/tenants/${tenant}/members/${userId}/reinstatement`).expect(200))
    .body.member as { version: number; role: string };
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/reinstatement`,
      // Restoring an admin's access is confirmed explicitly.
      { reason: 'Back', ...(b.role === 'admin' ? { confirmRole: 'admin' } : {}) },
      { 'If-Match': `"${b.version}"` },
    )
    .expect(200);
}
const suspensionImpact = async (userId: string) =>
  MemberSuspensionImpact.parse(
    (await alice.get(`/v1/tenants/${tenant}/members/${userId}/suspension`).expect(200)).body,
  );
const reinstatementImpact = async (userId: string) =>
  MemberReinstatementImpact.parse(
    (await alice.get(`/v1/tenants/${tenant}/members/${userId}/reinstatement`).expect(200)).body,
  );
/** The Home form's own submission: the version and revision its queue row was rendered with. */
const submitRendered = (
  c: ApiClient,
  item: { record: { id: string }; dismissVersion?: number; dismissRevision?: number },
) =>
  c.post(
    `/v1/plan-drafts/${item.record.id}/queue-dismissal`,
    { assignmentRevision: item.dismissRevision },
    ifm(item.dismissVersion!),
  );
const dismissals = async (draftId: string) =>
  (
    await db.su.query<{ user_id: string; draft_version: number; assignment_revision: number }>(
      `SELECT user_id, draft_version, assignment_revision FROM plan_draft_queue_dismissals
        WHERE draft_id = $1 ORDER BY dismissed_at, user_id`,
      [draftId],
    )
  ).rows;
const takeoverEp = async (suspensionId: string, draftId: string) => {
  const r = (
    await db.su.query<{ planning_run_id: string; a: string | null }>(
      `SELECT d.planning_run_id,
              (SELECT a.id FROM plan_review_assignments a WHERE a.draft_id = d.id
                ORDER BY a.revision DESC LIMIT 1) AS a
         FROM plan_drafts d WHERE d.id = $1`,
      [draftId],
    )
  ).rows[0]!;
  return `takeover:${suspensionId}:plan:${draftId}:${r.planning_run_id}${r.a ? `:review:${r.a}` : ''}`;
};
/** Replays the suspension's outbox event through the push planner, as a relay retry would. */
async function replaySuspension(suspensionId: string) {
  const ev = (
    await db.su.query<{
      id: string;
      event_type: string;
      aggregate_type: string;
      aggregate_id: string;
      company_id: string | null;
      created_at: Date;
      payload: unknown;
    }>(
      `SELECT id, event_type, aggregate_type, aggregate_id, company_id, created_at, payload
         FROM outbox_events WHERE event_type = 'MemberSuspended'
          AND payload->>'suspensionId' = $1`,
      [suspensionId],
    )
  ).rows[0]!;
  return withServiceTx(relayDb, tenant, (trx) => planPush(trx, tenant, ev));
}
/** Puts the suspension's takeover deliveries mid-backoff after a 429, due again at `due`. */
const backoff = (episodes: string[], due: 'now' | 'later') =>
  db.su.query(
    `UPDATE push_deliveries SET attempts = 1, reason = 'HTTP 429; retrying', response_status = 429,
            not_before = now() + ($2 || ' seconds')::interval
      WHERE episode = ANY($1::text[]) AND status = 'pending'`,
    [episodes, due === 'now' ? '-1' : '3600'],
  );

beforeAll(async () => {
  push.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      push.seen.push({ path: req.url!, body: Buffer.concat(chunks) });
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
    taskQueue,
    env: {
      VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
      VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
      VAPID_SUBJECT: 'mailto:ops@example.test',
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
    },
  });
  worker = await startTestWorker(db, taskQueue, (route) => {
    if (route !== SCRIPTED) throw new Error(`no model for ${route}`);
    return model;
  });
  relayDb = createDb(db.runtimeUrl, { max: 2 });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-takeover-tenant');
  bobTenant = await createTenant(bob, 'plan-takeover-other');
  h = { 'X-Tenant-Id': tenant };
  for (const [c, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await c.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [n, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
    ['bob', bob],
  ] as const)
    ids[n] = (await c.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [SCRIPTED],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 60,
        maxCostMicros: Math.max(cur.maxCostMicros, 10_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  planner = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'planner',
          name: 'Planner',
          roleTitle: 'Engineer',
          instructions: 'Plan carefully.',
          allowedTools: ['task_details'],
          modelRoutes: [SCRIPTED],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order history' }, h)
        .expect(201)
    ).body,
  );
  const commerce = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(
      `/v1/projects/${p.commerceProject}`,
      { objectiveId: objective.id },
      ifm(commerce.version),
    )
    .expect(200);
  await drain();
  subs.dave = await subscribe(dave, dv, 'dave', ['plan_ready']);
  subs.carol = await subscribe(carol, cb, 'carol', ['plan_ready']);
  subs.alice = await subscribe(alice, al, 'alice', ['plan_ready']);
}, 120_000);

afterAll(async () => {
  await worker?.stop();
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  push.server?.close();
});

describe('Home Dismiss binds to the handoff its reader saw', () => {
  it('revision zero: a never-handed-off plan dismisses once, for its reader only', async () => {
    ids.zero = await delegate();
    const item = await has(dave, ids.zero);
    expect(item).toMatchObject({ dismissRevision: 0, dismissVersion: expect.any(Number) });
    const x = PlanDraftQueueDismissal.parse((await submitRendered(dave, item!).expect(200)).body);
    expect(x).toMatchObject({ draftVersion: item!.dismissVersion, assignmentRevision: 0 });
    // Submitted again (a double click, a resend): the same dismissal, nothing new written.
    expect((await submitRendered(dave, item!).expect(200)).body).toEqual(x);
    expect(await dismissals(ids.zero)).toEqual([
      { user_id: ids.dave, draft_version: item!.dismissVersion, assignment_revision: 0 },
    ]);
    expect(await has(dave, ids.zero)).toBeUndefined();
    expect((await getDraft(ids.zero)).status).toBe('ready');
    // Personal: it never was Carol's or Alice's item, and their dismissal is refused.
    await submitRendered(carol, item!).expect(403);
    expect(await dismissals(ids.zero)).toHaveLength(1);
  });

  it('Alice → Bob → Alice: the original form is refused (412) and the item stays; a refreshed one dismisses once', async () => {
    ids.back = await delegate();
    // Dave's Home as he first loaded it.
    const original = (await has(dave, ids.back))!;
    expect(original.dismissRevision).toBe(0);
    const d = await getDraft(ids.back);
    await handOff(dave, ids.back, d.version, ids.carol!, 0).expect(200);
    await handOff(carol, ids.back, d.version, ids.dave!, 1).expect(200);
    // Same draft version throughout: only the revision tells the episodes apart.
    expect((await getDraft(ids.back)).version).toBe(d.version);
    const stale = await submitRendered(dave, original).expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    expect(await dismissals(ids.back)).toEqual([]);
    const refreshed = (await has(dave, ids.back))!;
    expect(refreshed).toMatchObject({ dismissVersion: d.version, dismissRevision: 2 });
    expect(refreshed.detail).toContain('handed its review to you');
    await submitRendered(dave, refreshed).expect(200);
    await submitRendered(dave, refreshed).expect(200);
    expect(await dismissals(ids.back)).toEqual([
      { user_id: ids.dave, draft_version: d.version, assignment_revision: 2 },
    ]);
    expect(await has(dave, ids.back)).toBeUndefined();
    // The original form still dismisses nothing.
    await submitRendered(dave, original).expect(412);
    expect(await dismissals(ids.back)).toHaveLength(1);
  });

  it('a former recipient’s form is refused and writes nothing', async () => {
    ids.former = await delegate();
    const original = (await has(dave, ids.former))!;
    const d = await getDraft(ids.former);
    await handOff(dave, ids.former, d.version, ids.carol!, 0).expect(200);
    expect((await submitRendered(dave, original).expect(403)).body.code).toBe('forbidden');
    // Even naming the current revision: it is no longer his item.
    await submitRendered(dave, { ...original, dismissRevision: 1 }).expect(403);
    expect(await dismissals(ids.former)).toEqual([]);
    expect(await holders(ids.former)).toEqual(['carol']);
  });

  it('a dismissal racing a handoff: never hides the new assignment', async () => {
    // Carol holds `former` at revision 1; Alice hands it back to Dave while Carol dismisses.
    const item = (await has(carol, ids.former!))!;
    expect(item.dismissRevision).toBe(1);
    const d = await getDraft(ids.former!);
    const [x, y] = await Promise.all([
      submitRendered(carol, item),
      handOff(alice, ids.former!, d.version, ids.dave!, 1),
    ]);
    expect(y.status).toBe(200);
    // Locked on the draft: the dismissal is made in revision 1, or refused as no longer hers.
    expect([200, 403]).toContain(x.status);
    const rows = await dismissals(ids.former!);
    expect(rows).toEqual(
      x.status === 200
        ? [{ user_id: ids.carol, draft_version: d.version, assignment_revision: 1 }]
        : [],
    );
    expect(await holders(ids.former!)).toEqual(['dave']);
    expect((await has(dave, ids.former!))!.dismissRevision).toBe(2);
    // Two racing submissions of one rendered form: one dismissal.
    const now = (await has(dave, ids.former!))!;
    const both = await Promise.all([submitRendered(dave, now), submitRendered(dave, now)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await dismissals(ids.former!)).filter((r) => r.user_id === ids.dave)).toHaveLength(1);
  });

  it('another tenant’s draft is not found, whatever the form says', async () => {
    const item = { record: { id: ids.back! }, dismissVersion: 1, dismissRevision: 2 };
    await bob
      .post(
        `/v1/plan-drafts/${ids.back}/queue-dismissal`,
        { assignmentRevision: 2 },
        { 'X-Tenant-Id': bobTenant, 'If-Match': `"${item.dismissVersion}"` },
      )
      .expect(404);
    // Unknown fields and a negative revision are refused before anything is read.
    await dave
      .post(
        `/v1/plan-drafts/${ids.back}/queue-dismissal`,
        { assignmentRevision: 2, userId: ids.carol },
        ifm(1),
      )
      .expect(400);
    await dave
      .post(`/v1/plan-drafts/${ids.back}/queue-dismissal`, { assignmentRevision: -1 }, ifm(1))
      .expect(400);
    expect(await dismissals(ids.back!)).toHaveLength(1);
  });
});

describe('ready plans a suspension hands to owners and admins', () => {
  it('the previews list the plans a person holds, and write nothing', async () => {
    // P1: Dave's, never handed off. P2: Dave's, handed to Carol.
    ids.p1 = await delegate();
    ids.p2 = await delegate();
    const v2 = (await getDraft(ids.p2)).version;
    await handOff(dave, ids.p2, v2, ids.carol!, 0).expect(200);
    await drain();
    const before = await db.su.query(
      `SELECT (SELECT count(*) FROM push_deliveries) AS p, (SELECT count(*) FROM outbox_events) AS o,
              (SELECT count(*) FROM audit_events) AS a`,
    );
    const dv1 = await suspensionImpact(ids.dave!);
    const held = dv1.readyPlans.map((x) => x.draftId);
    expect(held).toContain(ids.p1);
    // A creator who handed the plan away does not hold it.
    expect(held).not.toContain(ids.p2);
    expect(dv1.readyPlans.find((x) => x.draftId === ids.p1)).toMatchObject({
      heldAs: 'creator',
      objectiveId: objective.id,
      title: 'Task plan for Ship order history',
      companyId: p.company,
    });
    expect(dv1.readyPlansTruncated).toBe(false);
    const cv = await suspensionImpact(ids.carol!);
    expect(cv.readyPlans.map((x) => x.draftId)).toContain(ids.p2);
    expect(cv.readyPlans.find((x) => x.draftId === ids.p2)!.heldAs).toBe('assignee');
    expect(cv.readyPlans.map((x) => x.draftId)).not.toContain(ids.p1);
    // Owners only (member.suspend): an admin and a member are refused; another tenant is 404.
    await carol.get(`/v1/tenants/${tenant}/members/${ids.dave}/suspension`).expect(403);
    await dave.get(`/v1/tenants/${tenant}/members/${ids.carol}/suspension`).expect(403);
    await bob
      .get(`/v1/tenants/${bobTenant}/members/${ids.dave}/suspension`)
      .expect((r) => expect([403, 404]).toContain(r.status));
    expect(
      (
        await db.su.query(
          `SELECT (SELECT count(*) FROM push_deliveries) AS p, (SELECT count(*) FROM outbox_events) AS o,
                  (SELECT count(*) FROM audit_events) AS a`,
        )
      ).rows,
    ).toEqual(before.rows);
  });

  it('a suspended creator: one alert per opted-in owner and admin, replay included', async () => {
    const s = await suspend(ids.dave!);
    await drain();
    const ep = await takeoverEp(s, ids.p1!);
    // Planned for Alice (owner) and Carol (admin); never for the suspended person.
    const takeovers = async (sub: string, id: string) =>
      (await deliveries(sub, id)).map((x) => x.episode).filter((e) => e.startsWith('takeover:'));
    expect(await takeovers(subs.alice!, ids.p1!)).toEqual([ep]);
    expect(await takeovers(subs.carol!, ids.p1!)).toEqual([ep]);
    expect((await deliveries(subs.dave!, ids.p1!)).map((x) => x.episode)).not.toContain(ep);
    // P2 is Carol's (handed to her): Dave's suspension hands nothing over for it.
    for (const sub of [subs.alice!, subs.carol!, subs.dave!])
      expect((await deliveries(sub, ids.p2!)).map((x) => x.episode)).not.toContain(
        await takeoverEp(s, ids.p2!),
      );
    // A replayed suspension event plans nothing new.
    expect(await replaySuspension(s)).toBe(0);
    push.seen.length = 0;
    await sender().runOnce();
    const sentTo = async (sub: string) =>
      (await deliveries(sub, ids.p1!)).filter((x) => x.episode === ep).map((x) => x.status);
    expect(await sentTo(subs.alice!)).toEqual(['sent']);
    expect(await sentTo(subs.carol!)).toEqual(['sent']);
    // The generation's own alert, still pending for them, is superseded: one alert each.
    for (const sub of [subs.alice!, subs.carol!])
      expect(
        (await deliveries(sub, ids.p1!)).filter((x) => !x.episode.startsWith('takeover:')),
      ).toEqual([expect.objectContaining({ status: 'skipped' })]);
    expect(received('alice', al).filter((m) => m.url.includes(ids.p1!))).toHaveLength(1);
    const msg = received('alice', al).find((m) => m.url.includes(ids.p1!));
    expect(msg).toMatchObject({
      body: expect.stringContaining('Open work from a suspended teammate is now yours in'),
      url: `/t/${tenant}/o/${objective.id}?draft=${ids.p1}#plan-h`,
    });
    expect(received('carol', cb).filter((m) => m.url.includes(ids.p1!))).toHaveLength(1);
    expect(received('dave', dv)).toEqual([]);
    // In their queues, as fallback recipients.
    expect((await has(alice, ids.p1!))!.detail).toContain('can no longer apply plans here');
    // Replayed after sending: still one delivery each.
    expect(await replaySuspension(s)).toBe(0);
    expect(await sentTo(subs.alice!)).toEqual(['sent']);
  });

  it('the reinstatement preview lists what they still hold; reinstated, it is theirs again', async () => {
    const r = await reinstatementImpact(ids.dave!);
    expect(r.roleCanApplyPlans).toBe(true);
    expect(r.readyPlans.map((x) => x.draftId)).toContain(ids.p1);
    expect(r.readyPlans.map((x) => x.draftId)).not.toContain(ids.p2);
    await reinstate(ids.dave!);
    expect(await holders(ids.p1!)).toEqual(['dave']);
    expect(await holders(ids.p2!)).toEqual(['carol']);
  });

  it('a suspended assignee: the plan handed to her falls to the owner, who is alerted', async () => {
    const s = await suspend(ids.carol!);
    try {
      await drain();
      const ep = await takeoverEp(s, ids.p2!);
      expect(ep).toMatch(/:review:[0-9a-f-]{36}$/);
      expect((await deliveries(subs.alice!, ids.p2!)).map((x) => x.episode)).toContain(ep);
      // Dave is a member, not a fallback recipient; Carol is the suspended holder.
      expect((await deliveries(subs.dave!, ids.p2!)).map((x) => x.episode)).not.toContain(ep);
      expect((await deliveries(subs.carol!, ids.p2!)).map((x) => x.episode)).not.toContain(ep);
      push.seen.length = 0;
      await sender().runOnce();
      expect(
        (await deliveries(subs.alice!, ids.p2!)).filter((x) => x.episode === ep)[0]!.status,
      ).toBe('sent');
      expect(await holders(ids.p2!)).toEqual(['alice']);
    } finally {
      await reinstate(ids.carol!);
    }
    expect(await holders(ids.p2!)).toEqual(['carol']);
  });

  it('obsolete alerts during backoff are skipped: reassigned, applied, device revoked, reinstated', async () => {
    ids.p3 = await delegate(); // reassigned during backoff
    ids.p4 = await delegate(); // applied during backoff
    ids.p5 = await delegate(); // pending when Dave is reinstated
    await drain();
    await sender().runOnce();
    const s = await suspend(ids.dave!);
    await drain();
    const [e3, e4, e5] = [
      await takeoverEp(s, ids.p3),
      await takeoverEp(s, ids.p4),
      await takeoverEp(s, ids.p5),
    ];
    await backoff([e3, e4], 'now');
    await backoff([e5], 'later');
    // Alice hands P3 to Carol; Carol applies P4.
    await handOff(alice, ids.p3, (await getDraft(ids.p3)).version, ids.carol!, 0).expect(200);
    await carol
      .post(`/v1/plan-drafts/${ids.p4}/apply`, {}, ifm((await getDraft(ids.p4, carol)).version))
      .expect(200);
    push.seen.length = 0;
    await sender().runOnce();
    const at = async (sub: string, id: string, ep: string) =>
      (await deliveries(sub, id)).find((x) => x.episode === ep);
    expect(await at(subs.alice!, ids.p3, e3)).toMatchObject({ status: 'skipped' });
    expect(await at(subs.carol!, ids.p3, e3)).toMatchObject({ status: 'skipped' });
    expect(await at(subs.alice!, ids.p4, e4)).toMatchObject({ status: 'skipped' });
    expect(await at(subs.carol!, ids.p4, e4)).toMatchObject({ status: 'skipped' });
    for (const m of [...received('alice', al), ...received('carol', cb)]) {
      expect(m.url).not.toContain(ids.p4);
      if (m.url.includes(ids.p3)) expect(m.body).not.toContain('suspended teammate');
    }
    // Carol revokes her browser while P5's alert waits: it goes with the subscription.
    await carol.delete(`/v1/me/push-subscriptions/${subs.carol}`, h).expect(204);
    expect(await at(subs.carol!, ids.p5, e5)).toBeUndefined();
    // Dave is reinstated before Alice's P5 alert is due again: it is obsolete.
    await reinstate(ids.dave!);
    await backoff([e5], 'now');
    push.seen.length = 0;
    await sender().runOnce();
    expect(await at(subs.alice!, ids.p5, e5)).toMatchObject({ status: 'skipped' });
    expect(received('alice', al).filter((m) => m.url.includes(ids.p5!))).toEqual([]);
    expect(received('carol', cb)).toEqual([]);
    expect(await holders(ids.p5)).toEqual(['dave']);
  });
});
