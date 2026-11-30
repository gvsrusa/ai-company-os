import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  ExecutionPolicy,
  InvitationCreated,
  isSafeAppPath,
  Objective,
  PlanDraft,
  PlanDraftList,
  Project,
  PushPayload,
  PushSubscription,
  PushSubscriptionList,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * Browser push for a ready plan (ADR-0101). The planning worker announces the draft becoming
 * ready in the generation transaction (`PlanDraftReady`); the relay plans one delivery per
 * opted-in subscription for that generation; the sender re-checks at send time that the draft is
 * still ready from that generation and in the subscriber's own queue (creator, else owners and
 * admins; not dismissed at the current version) and opens the exact draft. Real Keycloak users,
 * PostgreSQL with RLS, Temporal and the planning worker (scripted model), the outbox relay and
 * the API's push sender; the push service is a local stand-in that decrypts with the browser's
 * keys.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let worker: TestWorker;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner: the fallback when the creator cannot apply
let carol: ApiClient; // admin who only opted in to release pushes
let dave: ApiClient; // member: delegates plans and walks away
let p: Portfolio;
let tenant: string;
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
/** Milliseconds the next model answer takes (to cancel a generation in flight). */
let slow = 0;
const model = new ScriptedModel(() => ({
  content: PLAN,
  promptTokens: 40,
  completionTokens: 60,
  delayMs: slow,
}));
const taskQueue = `test-plan-push-${randomUUID()}`;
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
const queue = async (c: ApiClient) =>
  WorkQueuePage.parse(
    (
      await c
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/work-queue?kind=plan_ready&limit=100`)
        .expect(200)
    ).body,
  ).items;
const readyEvents = async (draftId: string) =>
  (
    await db.su.query<{ id: string; payload: { id: string; planningRunId: string } }>(
      `SELECT id, payload FROM outbox_events WHERE event_type = 'PlanDraftReady' AND aggregate_id = $1`,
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

/** Dave asks for a plan and closes the browser: nothing reads the draft until it is ready. */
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
  tenant = await createTenant(alice, 'plan-push-tenant');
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
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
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
  await drain(); // the setup's events
  subs.dave = await subscribe(dave, dv, 'dave', ['plan_ready', 'task_review']);
  subs.alice = await subscribe(alice, al, 'alice', ['plan_ready']);
  // Carol only asked for release pushes (ADR-0072, ADR-0096).
  subs.carol = await subscribe(carol, cb, 'carol', ['verification_due', 'staging_invalidated']);
}, 120_000);

afterAll(async () => {
  await worker?.stop();
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  push.server?.close();
});

describe('the opt-in', () => {
  it('is its own kind: subscriptions keep exactly what they asked for, up to all eight', async () => {
    const own = PushSubscriptionList.parse(
      (await carol.get('/v1/me/push-subscriptions', h).expect(200)).body,
    ).items;
    expect(own.map((x) => x.kinds)).toEqual([['verification_due', 'staging_invalidated']]);
    const all = [
      'approval',
      'task_review',
      'failed_run',
      'blocked_task',
      'verification_due',
      'staging_invalidated',
      'migration_ready',
      'plan_ready',
    ];
    const b = browser();
    const r = await alice
      .post(
        '/v1/me/push-subscriptions',
        { endpoint: 'https://push.example.test/all', keys: b.keys, kinds: all },
        h,
      )
      .expect(201);
    expect(PushSubscription.parse(r.body).kinds).toEqual(all);
    await alice.delete(`/v1/me/push-subscriptions/${r.body.id as string}`, h).expect(204);
    await alice
      .post(
        '/v1/me/push-subscriptions',
        { endpoint: 'https://push.example.test/x', keys: b.keys, kinds: ['plan_drafts'] },
        h,
      )
      .expect(400);
  });
});

describe('a plan generated while the browser is closed', () => {
  it('is announced in the generation transaction, once', async () => {
    ids.first = await delegate();
    const ev = await readyEvents(ids.first);
    expect(ev).toHaveLength(1);
    const d = await db.su.query<{ planning_run_id: string; xmin: string }>(
      `SELECT planning_run_id, xmin::text FROM plan_drafts WHERE id = $1`,
      [ids.first],
    );
    expect(ev[0]!.payload).toEqual({ id: ids.first, planningRunId: d.rows[0]!.planning_run_id });
    // The event row and the draft's change to ready were written by one transaction.
    const x = await db.su.query<{ xmin: string }>(
      `SELECT xmin::text FROM outbox_events WHERE id = $1`,
      [ev[0]!.id],
    );
    expect(x.rows[0]!.xmin).toBe(d.rows[0]!.xmin);
    const tasks = await db.su.query<{ xmin: string }>(
      `SELECT DISTINCT xmin::text FROM plan_draft_tasks WHERE draft_id = $1`,
      [ids.first],
    );
    expect(tasks.rows).toEqual([{ xmin: d.rows[0]!.xmin }]);
  });

  it('notifies the creator and opens that exact draft at its review controls', async () => {
    await drain();
    const planned = await deliveries(subs.dave!, ids.first!);
    const run = (await readyEvents(ids.first!))[0]!.payload.planningRunId;
    expect(planned).toEqual([
      { status: 'pending', reason: null, episode: `plan:${ids.first}:${run}` },
    ]);
    // Planned for every opted-in subscription; nobody is judged at planning time.
    expect(await deliveries(subs.alice!, ids.first!)).toHaveLength(1);
    expect(await deliveries(subs.carol!, ids.first!)).toEqual([]);
    push.seen.length = 0;
    await sender().runOnce();
    expect(await deliveries(subs.dave!, ids.first!)).toEqual([
      expect.objectContaining({ status: 'sent' }),
    ]);
    // The owner is not a recipient while the creator can apply it.
    expect(await deliveries(subs.alice!, ids.first!)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    const [msg, ...rest] = received('dave', dv);
    expect(rest).toEqual([]);
    expect(msg).toEqual({
      title: 'AI Company OS',
      body: 'A task plan is ready for your decision in Acme.',
      url: `/t/${tenant}/o/${objective.id}?draft=${ids.first}#plan-h`,
      tag: `plan_ready:${ids.first}`,
    });
    expect(isSafeAppPath(msg!.url)).toBe(true);
    // Lock-screen text stays generic: no objective title, planner or task names.
    expect(JSON.stringify(msg)).not.toMatch(/order|Planner|schema/i);
    expect(received('alice', al)).toEqual([]);
    expect(received('carol', cb)).toEqual([]);
    // The link opens the draft with its review controls' data.
    const d = await getDraft(ids.first!, dave);
    expect(d).toMatchObject({ id: ids.first, objectiveId: objective.id, status: 'ready' });
    expect(d.tasks.map((t) => t.key)).toEqual(['schema', 'api']);
  });

  it('a replayed event and routine edits never alert again', async () => {
    const ev = (await readyEvents(ids.first!))[0]!;
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload
         FROM outbox_events WHERE id = $1`,
      [ev.id],
    );
    const d = await getDraft(ids.first!, dave);
    await dave
      .patch(
        `/v1/plan-drafts/${ids.first}`,
        { tasks: [{ key: 'api', selected: false }] },
        ifm(d.version),
      )
      .expect(200);
    await drain();
    push.seen.length = 0;
    await sender().runOnce();
    expect(await deliveries(subs.dave!, ids.first!)).toHaveLength(1);
    expect(await deliveries(subs.alice!, ids.first!)).toHaveLength(1);
    expect(push.seen).toEqual([]);
  });

  it('opens a draft older than the newest 50 of its objective', async () => {
    ids.old = await delegate();
    await db.su.query(
      `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, status, failure_reason, planning_run_id,
         created_by, updated_by, created_at)
       SELECT tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, 'failed', 'filler', gen_random_uuid(),
         created_by, updated_by, now() + make_interval(secs => n)
         FROM plan_drafts, generate_series(1, 51) n WHERE id = $1`,
      [ids.old],
    );
    await drain();
    push.seen.length = 0;
    await sender().runOnce();
    const [msg] = received('dave', dv);
    expect(msg?.url).toBe(`/t/${tenant}/o/${objective.id}?draft=${ids.old}#plan-h`);
    const list = PlanDraftList.parse(
      (await dave.get(`/v1/objectives/${objective.id}/plan-drafts`, h).expect(200)).body,
    );
    expect(list.items).toHaveLength(50);
    expect(list.items.map((x) => x.id)).not.toContain(ids.old);
    expect(await getDraft(ids.old!, dave)).toMatchObject({ id: ids.old, status: 'ready' });
  });
});

describe('checked again at send time', () => {
  it('applied before sending: nobody is notified', async () => {
    const id = await delegate();
    await drain();
    const d = await getDraft(id, dave);
    await dave
      .post(
        `/v1/plan-drafts/${id}/apply`,
        {},
        { ...ifm(d.version), 'Idempotency-Key': randomUUID() },
      )
      .expect(200);
    push.seen.length = 0;
    await sender().runOnce();
    expect(await deliveries(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    expect(await deliveries(subs.alice!, id)).toEqual([
      expect.objectContaining({ status: 'skipped' }),
    ]);
    expect(push.seen).toEqual([]);
  });

  it('dismissed at its current version before sending: suppressed, and an edit does not re-alert', async () => {
    const id = await delegate();
    await drain();
    const d = await getDraft(id, dave);
    await dave.post(`/v1/plan-drafts/${id}/queue-dismissal`, {}, ifm(d.version)).expect(200);
    push.seen.length = 0;
    await sender().runOnce();
    expect(await deliveries(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    // Editing makes a new version, which the queue offers again; no second notification.
    await dave
      .patch(`/v1/plan-drafts/${id}`, { tasks: [{ key: 'api', selected: false }] }, ifm(d.version))
      .expect(200);
    expect((await queue(dave)).map((i) => i.record.id)).toContain(id);
    await drain();
    await sender().runOnce();
    expect(await deliveries(subs.dave!, id)).toHaveLength(1);
    expect(push.seen).toEqual([]);
  });

  it('cancelled while generating: never announced, never planned', async () => {
    slow = 3_000;
    const calls = model.calls;
    try {
      const r = await dave
        .post(
          `/v1/objectives/${objective.id}/plan-drafts`,
          { projectId: p.commerceProject, agentId: planner },
          h,
        )
        .expect(201);
      const id = PlanDraft.parse(r.body).id;
      await until('the planning call', async () => model.calls > calls);
      const g = await getDraft(id, dave);
      expect(g.status).toBe('generating');
      await dave.post(`/v1/plan-drafts/${id}/cancel`, {}, ifm(g.version)).expect(200);
      await until(
        'the cancelled call to finish',
        async () =>
          (
            await db.su.query(
              `SELECT 1 FROM plan_drafts WHERE id = $1 AND generated_at IS NOT NULL`,
              [id],
            )
          ).rowCount === 1,
      );
      expect((await getDraft(id, dave)).status).toBe('cancelled');
      expect(await readyEvents(id)).toEqual([]);
      await drain();
      expect(await deliveries(subs.dave!, id)).toEqual([]);
      expect(await deliveries(subs.alice!, id)).toEqual([]);
    } finally {
      slow = 0;
    }
  });

  it('the creator suspended before sending: their push is skipped, the owner’s fallback is sent', async () => {
    const id = await delegate();
    await drain();
    const member = (
      await alice.get(`/v1/tenants/${tenant}/members/${ids.dave}/suspension`).expect(200)
    ).body.member as { version: number };
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away for a quarter' },
        { 'If-Match': `"${member.version}"` },
      )
      .expect(200);
    try {
      push.seen.length = 0;
      await sender().runOnce();
      expect(await deliveries(subs.dave!, id)).toEqual([
        expect.objectContaining({ status: 'skipped', reason: 'not an active member' }),
      ]);
      expect(await deliveries(subs.alice!, id)).toEqual([
        expect.objectContaining({ status: 'sent' }),
      ]);
      expect(received('alice', al).map((m) => m.url)).toEqual([
        `/t/${tenant}/o/${objective.id}?draft=${id}#plan-h`,
      ]);
      expect(received('dave', dv)).toEqual([]);
      expect(received('carol', cb)).toEqual([]);
    } finally {
      const v = (
        await alice.get(`/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`).expect(200)
      ).body.member.version as number;
      await alice
        .post(
          `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
          { reason: 'Back from leave' },
          { 'If-Match': `"${v}"` },
        )
        .expect(200);
    }
  });

  it('a subscriber who only enabled release pushes received nothing at all', async () => {
    const r = await db.su.query(
      `SELECT count(*)::int AS n FROM push_deliveries WHERE subscription_id = $1`,
      [subs.carol],
    );
    expect(r.rows).toEqual([{ n: 0 }]);
    expect(received('carol', cb)).toEqual([]);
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
