import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  PlanDraftQueueDismissal,
  PlanReview,
  Project,
  PushPayload,
  PushSubscription,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0139: hand a ready plan to a teammate for review. The queue item and its push move to the
 * recipient; authorship and apply permission stay. Each handoff is an immutable, versioned
 * assignment; dismissals and push deliveries are bound to the assignment episode. Real Keycloak
 * users, PostgreSQL with RLS, Temporal and the planning worker (scripted model), the outbox
 * relay and the API's push sender against a local push-service stand-in.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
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
let slow = 0;
const model = new ScriptedModel(() => ({
  content: PLAN,
  promptTokens: 40,
  completionTokens: 60,
  delayMs: slow,
}));
const taskQueue = `test-plan-handoff-${randomUUID()}`;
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
const review = async (id: string, c: ApiClient = alice) =>
  PlanReview.parse(
    await compareApiRead(c.at(native.publicUrl), c, `/v1/plan-drafts/${id}/review`, h),
  );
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
  c
    .at(native.publicUrl)
    .post(`/v1/plan-drafts/${id}/review-handoffs`, { assigneeId, expectedRevision }, ifm(version));
const assignments = async (draftId: string) =>
  (
    await db.su.query<{
      revision: number;
      assignee_id: string;
      previous_assignee_id: string | null;
      assigned_by: string;
      draft_version: number;
    }>(
      `SELECT revision, assignee_id, previous_assignee_id, assigned_by, draft_version
         FROM plan_review_assignments WHERE draft_id = $1 ORDER BY revision`,
      [draftId],
    )
  ).rows;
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
async function suspend(userId: string) {
  const m = (await alice.get(`/v1/tenants/${tenant}/members/${userId}/suspension`).expect(200)).body
    .member as { version: number };
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/suspension`,
      { reason: 'Away this week' },
      { 'If-Match': `"${m.version}"` },
    )
    .expect(200);
}
async function reinstate(userId: string) {
  const v = (await alice.get(`/v1/tenants/${tenant}/members/${userId}/reinstatement`).expect(200))
    .body.member.version as number;
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/reinstatement`,
      // Restoring an admin's access is confirmed explicitly.
      { reason: 'Back', confirmRole: 'admin' },
      { 'If-Match': `"${v}"` },
    )
    .expect(200);
}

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
  tenant = await createTenant(alice, 'plan-handoff-tenant');
  bobTenant = await createTenant(bob, 'plan-handoff-other');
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
  await stopNative(native?.child);
  await worker?.stop();
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  push.server?.close();
});

describe('handing A’s plan to B while A remains active', () => {
  it('shows who it waits for before any handoff', async () => {
    ids.first = await delegate();
    const r = await review(ids.first, dave);
    expect(r).toMatchObject({
      routing: 'creator',
      revision: 0,
      recipient: { userId: ids.dave },
      assignment: null,
      fallback: null,
      mayHandOff: true,
    });
    expect(r.candidates.map((c) => c.userId).sort()).toEqual([ids.alice, ids.carol].sort());
    // Carol is not its recipient, but admins and owners may hand off any ready plan.
    expect((await review(ids.first, carol)).mayHandOff).toBe(true);
    expect(await holders(ids.first)).toEqual(['dave']);
  });

  it('refuses foreign and ineligible recipients, a wrong role, another tenant and stale reads', async () => {
    const d = await getDraft(ids.first!);
    const before = await db.su.query(`SELECT count(*)::int AS n FROM plan_review_assignments`);
    // Bob is not a member of this tenant.
    expect((await handOff(dave, ids.first!, d.version, ids.bob!, 0).expect(409)).body.code).toBe(
      'plan_reviewer_ineligible',
    );
    expect(
      (await handOff(dave, ids.first!, d.version, randomUUID(), 0).expect(409)).body.code,
    ).toBe('plan_reviewer_ineligible');
    // The person it already waits for.
    expect((await handOff(dave, ids.first!, d.version, ids.dave!, 0).expect(409)).body.code).toBe(
      'plan_reviewer_ineligible',
    );
    // Stale draft version, stale assignment revision, no If-Match, unknown fields.
    expect(
      (await handOff(dave, ids.first!, d.version - 1, ids.carol!, 0).expect(412)).body.code,
    ).toBe('precondition_failed');
    expect((await handOff(dave, ids.first!, d.version, ids.carol!, 3).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    await dave
      .post(
        `/v1/plan-drafts/${ids.first}/review-handoffs`,
        { assigneeId: ids.carol, expectedRevision: 0 },
        h,
      )
      .expect(428);
    await dave
      .post(
        `/v1/plan-drafts/${ids.first}/review-handoffs`,
        { assigneeId: ids.carol, expectedRevision: 0, creator: ids.carol },
        ifm(d.version),
      )
      .expect(400);
    // Another tenant cannot see the draft at all.
    await bob
      .post(
        `/v1/plan-drafts/${ids.first}/review-handoffs`,
        { assigneeId: ids.bob, expectedRevision: 0 },
        { 'X-Tenant-Id': bobTenant, 'If-Match': `"${d.version}"` },
      )
      .expect(404);
    await bob.get(`/v1/plan-drafts/${ids.first}/review`, { 'X-Tenant-Id': bobTenant }).expect(404);
    expect(
      (await db.su.query(`SELECT count(*)::int AS n FROM plan_review_assignments`)).rows,
    ).toEqual(before.rows);
  });

  it('moves the item to B only; A keeps authorship and may still apply', async () => {
    await drain();
    const run = (
      await db.su.query<{ planning_run_id: string }>(
        `SELECT planning_run_id FROM plan_drafts WHERE id = $1`,
        [ids.first],
      )
    ).rows[0]!.planning_run_id;
    // Dave's original push is still pending, mid-retry after a 429.
    await db.su.query(
      `UPDATE push_deliveries SET attempts = 1, reason = 'HTTP 429; retrying', response_status = 429,
              not_before = now() - interval '1 second'
        WHERE subscription_id = $1 AND record_id = $2`,
      [subs.dave, ids.first],
    );
    const d = await getDraft(ids.first!);
    const r = PlanReview.parse(
      (await handOff(dave, ids.first!, d.version, ids.carol!, 0).expect(200)).body,
    );
    expect(r).toMatchObject({
      routing: 'assignee',
      revision: 1,
      recipient: { userId: ids.carol },
      assignment: {
        revision: 1,
        draftVersion: d.version,
        assignee: { userId: ids.carol },
        previous: { userId: ids.dave },
        assignedBy: { userId: ids.dave },
      },
    });
    expect(await assignments(ids.first!)).toEqual([
      {
        revision: 1,
        assignee_id: ids.carol,
        previous_assignee_id: ids.dave,
        assigned_by: ids.dave,
        draft_version: d.version,
      },
    ]);
    // The draft itself is unchanged: same version, same author.
    const after = await getDraft(ids.first!);
    expect(after).toMatchObject({ version: d.version, createdBy: ids.dave, status: 'ready' });
    expect(await holders(ids.first!)).toEqual(['carol']);
    const item = await has(carol, ids.first!);
    expect(item).toMatchObject({ actor: { type: 'you' }, dismissVersion: d.version });
    expect(item!.detail).toContain('handed its review to you');
    // Dave is no longer the recipient: he may not hand it on again.
    expect((await handOff(dave, ids.first!, d.version, ids.alice!, 1).expect(403)).body.code).toBe(
      'forbidden',
    );
    // Push: one new delivery, for Carol only, in the handoff's episode.
    await drain();
    const ep = `plan:${ids.first}:${run}:review:`;
    expect((await deliveries(subs.carol!, ids.first!)).map((x) => x.episode)).toEqual([
      `plan:${ids.first}:${run}`,
      expect.stringMatching(new RegExp(`^${ep}[0-9a-f-]{36}$`)),
    ]);
    expect(await deliveries(subs.dave!, ids.first!)).toHaveLength(1);
    expect(await deliveries(subs.alice!, ids.first!)).toHaveLength(1);
    push.seen.length = 0;
    await sender().runOnce();
    // The retry for the former recipient is suppressed; the generation's push to Carol is stale.
    expect(await deliveries(subs.dave!, ids.first!)).toEqual([
      expect.objectContaining({ status: 'skipped' }),
    ]);
    expect((await deliveries(subs.carol!, ids.first!)).map((x) => [x.status, x.reason])).toEqual([
      ['skipped', 'its episode is no longer current'],
      ['sent', null],
    ]);
    expect(await deliveries(subs.alice!, ids.first!)).toEqual([
      expect.objectContaining({ status: 'skipped' }),
    ]);
    expect(received('carol', cb).map((m) => m.url)).toEqual([
      `/t/${tenant}/o/${objective.id}?draft=${ids.first}#plan-h`,
    ]);
    expect(received('dave', dv)).toEqual([]);
    expect(received('alice', al)).toEqual([]);
  });

  it('A → B → A: the handback is a new episode for A; B’s pending push is not sent', async () => {
    const d = await getDraft(ids.first!);
    const r = PlanReview.parse(
      (await handOff(carol, ids.first!, d.version, ids.dave!, 1).expect(200)).body,
    );
    expect(r).toMatchObject({ routing: 'assignee', revision: 2, recipient: { userId: ids.dave } });
    expect(await holders(ids.first!)).toEqual(['dave']);
    await drain();
    // A → B, then B → A again before any send: Carol's pending push of revision 3 must not
    // reach her, and Dave's of revision 2 is superseded by revision 4.
    const r3 = PlanReview.parse(
      (await handOff(dave, ids.first!, d.version, ids.carol!, 2).expect(200)).body,
    );
    expect(r3.revision).toBe(3);
    await drain();
    const back = PlanReview.parse(
      (await handOff(carol, ids.first!, d.version, ids.dave!, 3).expect(200)).body,
    );
    expect(back.revision).toBe(4);
    await drain();
    push.seen.length = 0;
    await sender().runOnce();
    const carolDs = await deliveries(subs.carol!, ids.first!);
    expect(carolDs.at(-1)).toMatchObject({ status: 'skipped' });
    const daveDs = await deliveries(subs.dave!, ids.first!);
    // Revision 2 is stale too: only the latest handoff (revision 4) is sent to Dave.
    expect(daveDs.map((x) => x.status)).toEqual(['skipped', 'skipped', 'sent']);
    expect(received('dave', dv)).toHaveLength(1);
    expect(received('carol', cb)).toEqual([]);
    expect((await assignments(ids.first!)).map((a) => a.assignee_id)).toEqual([
      ids.carol,
      ids.dave,
      ids.carol,
      ids.dave,
    ]);
  });

  it('two racing handoffs from one read: exactly one stands', async () => {
    const d = await getDraft(ids.first!);
    const [x, y] = await Promise.all([
      handOff(dave, ids.first!, d.version, ids.carol!, 4),
      handOff(alice, ids.first!, d.version, ids.carol!, 4),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 412]);
    expect(await assignments(ids.first!)).toHaveLength(5);
    expect(await holders(ids.first!)).toEqual(['carol']);
  });
});

describe('the assignee loses and regains eligibility', () => {
  it('B suspended: owners and admins get it; reinstated: B again', async () => {
    await suspend(ids.carol!);
    try {
      expect(await holders(ids.first!)).toEqual(['alice']);
      const item = await has(alice, ids.first!);
      expect(item!.detail).toContain('teammate it was handed to can no longer apply plans');
      const r = await review(ids.first!);
      expect(r).toMatchObject({
        routing: 'fallback',
        fallback: 'assignee_ineligible',
        recipient: null,
        mayHandOff: true,
      });
      // A suspended member can not be handed a plan.
      const d = await getDraft(ids.first!);
      expect(
        (await handOff(alice, ids.first!, d.version, ids.carol!, 5).expect(409)).body.code,
      ).toBe('plan_reviewer_ineligible');
    } finally {
      await reinstate(ids.carol!);
    }
    expect(await holders(ids.first!)).toEqual(['carol']);
  });

  it('an auditor is never a recipient', async () => {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
    );
    await bob.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
    const d = await getDraft(ids.first!);
    expect((await review(ids.first!, carol)).candidates.map((c) => c.userId)).not.toContain(
      ids.bob,
    );
    expect((await handOff(carol, ids.first!, d.version, ids.bob!, 5).expect(409)).body.code).toBe(
      'plan_reviewer_ineligible',
    );
    // An auditor cannot hand off either (task.write).
    await handOff(bob, ids.first!, d.version, ids.dave!, 5).expect(403);
  });
});

describe('dismissal per assignment episode', () => {
  it('a dismissal before reassignment never swallows the later handoff', async () => {
    const d = await getDraft(ids.first!);
    // Carol (revision 5) dismisses it for herself.
    const x = PlanDraftQueueDismissal.parse(
      (
        await carol
          .at(native.publicUrl)
          .post(`/v1/plan-drafts/${ids.first}/queue-dismissal`, {}, ifm(d.version))
          .expect(200)
      ).body,
    );
    expect(x).toMatchObject({ draftVersion: d.version, assignmentRevision: 5 });
    expect(await holders(ids.first!)).toEqual([]);
    // She can still hand it on (she is its recipient), then it comes back to her.
    await handOff(carol, ids.first!, d.version, ids.dave!, 5).expect(200);
    expect(await holders(ids.first!)).toEqual(['dave']);
    // Handed on again (7) before Dave dismissed what he saw (6): it is no longer his to dismiss.
    await handOff(alice, ids.first!, d.version, ids.carol!, 6).expect(200);
    const stale = await dave
      .at(native.publicUrl)
      .post(
        `/v1/plan-drafts/${ids.first}/queue-dismissal`,
        { assignmentRevision: 6 },
        ifm(d.version),
      )
      .expect(403); // no longer his item at all
    expect(stale.body.code).toBe('forbidden');
    expect(await holders(ids.first!)).toEqual(['carol']);
    // Carol's earlier dismissal (revision 5) does not hide revision 7.
    const item = await has(carol, ids.first!);
    expect(item).toBeDefined();
    // A dismissal naming an outdated revision is refused, and writes nothing.
    expect(
      (
        await carol
          .at(native.publicUrl)
          .post(
            `/v1/plan-drafts/${ids.first}/queue-dismissal`,
            { assignmentRevision: 5 },
            ifm(d.version),
          )
          .expect(412)
      ).body.code,
    ).toBe('precondition_failed');
    expect(await has(carol, ids.first!)).toBeDefined();
    await carol
      .at(native.publicUrl)
      .post(
        `/v1/plan-drafts/${ids.first}/queue-dismissal`,
        { assignmentRevision: 7 },
        ifm(d.version),
      )
      .expect(200);
    expect(await holders(ids.first!)).toEqual([]);
  });
});

describe('a handoff racing apply or cancel', () => {
  it('apply and handoff at once: the plan is applied once; a late handoff records nothing', async () => {
    const id = await delegate();
    const d = await getDraft(id);
    const [ap, ho] = await Promise.all([
      dave.post(`/v1/plan-drafts/${id}/apply`, {}, ifm(d.version)),
      handOff(dave, id, d.version, ids.carol!, 0),
    ]);
    expect(ap.status).toBe(200);
    expect([200, 409]).toContain(ho.status);
    expect((await getDraft(id)).status).toBe('applied');
    expect(await assignments(id)).toHaveLength(ho.status === 200 ? 1 : 0);
    // After apply nothing can be handed off and nothing waits.
    expect(
      (await handOff(dave, id, d.version, ids.alice!, ho.status === 200 ? 1 : 0).expect(409)).body
        .code,
    ).toBe('conflict');
    expect(await holders(id)).toEqual([]);
  });

  it('the assignee (not the creator) may apply: apply permission is unchanged', async () => {
    const id = await delegate();
    const d = await getDraft(id);
    await handOff(dave, id, d.version, ids.carol!, 0).expect(200);
    // The creator still may apply although it is no longer in his queue.
    await dave.post(`/v1/plan-drafts/${id}/apply`, {}, ifm(d.version)).expect(200);
    expect((await getDraft(id)).createdBy).toBe(ids.dave);
  });

  it('a generating plan cannot be handed off, while or after it is cancelled', async () => {
    slow = 4000;
    try {
      const r = await dave
        .post(
          `/v1/objectives/${objective.id}/plan-drafts`,
          { projectId: p.commerceProject, agentId: planner },
          h,
        )
        .expect(201);
      const g = PlanDraft.parse(r.body);
      const [c, ho] = await Promise.all([
        dave.post(`/v1/plan-drafts/${g.id}/cancel`, {}, ifm(g.version)),
        handOff(dave, g.id, g.version, ids.carol!, 0),
      ]);
      expect(c.status).toBe(200);
      expect(ho.status).toBe(409);
      expect(
        (await handOff(alice, g.id, (await getDraft(g.id)).version, ids.carol!, 0).expect(409)).body
          .code,
      ).toBe('conflict');
      expect(await assignments(g.id)).toEqual([]);
    } finally {
      slow = 0;
    }
  });
});

describe('the database refuses what the API would', () => {
  it('a handoff row out of revision order, at a stale version or for an ineligible member; rows are immutable', async () => {
    const id = await delegate();
    const d = await getDraft(id);
    const ins = (vals: unknown[]) =>
      db.su.query(
        `INSERT INTO plan_review_assignments (tenant_id, company_id, draft_id, draft_version, revision,
           assignee_id, previous_assignee_id, assigned_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        vals,
      );
    await expect(
      ins([tenant, p.company, id, d.version, 2, ids.carol, ids.dave, ids.dave]),
    ).rejects.toThrow(/next revision/);
    await expect(
      ins([tenant, p.company, id, d.version, 1, ids.bob, ids.dave, ids.dave]),
    ).rejects.toThrow(/active member who may apply plans/);
    await expect(
      ins([tenant, p.company, id, d.version + 1, 1, ids.carol, ids.dave, ids.dave]),
    ).rejects.toThrow(/current version/);
    await ins([tenant, p.company, id, d.version, 1, ids.carol, ids.dave, ids.dave]);
    await expect(
      db.su.query(`UPDATE plan_review_assignments SET assignee_id = $2 WHERE draft_id = $1`, [
        id,
        ids.alice,
      ]),
    ).rejects.toThrow();
  });
});

// ADR-0112: after every test, the push sender's record lookup agrees with the work queue.
const parity: Record<string, number> = {};
afterEach(async () => {
  for (const [k, n] of Object.entries(await expectQueueParity(api, db, tenant, native.publicUrl)))
    parity[k] = (parity[k] ?? 0) + n;
});
describe('the push record lookup (ADR-0112)', () => {
  it('agreed with the queue after every test, for plan_ready items', () => {
    expect(parity.plan_ready ?? 0).toBeGreaterThan(0);
  });
});
