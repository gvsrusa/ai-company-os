import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pino, type Logger } from 'pino';
import type { Kysely } from 'kysely';
import { ServiceError, type Client } from '@temporalio/client';
import {
  ExecutionPolicy,
  InvitationCreated,
  isSafeAppPath,
  Objective,
  PlanDraft,
  Project,
  PushPayload,
  PushSubscription,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, withTenantTx, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { PlanningService } from '../../apps/api/src/planning/planning.service.js';
import { PlanDraftReconciler } from '../../apps/api/src/planning/plan-draft.reconciler.js';
import { ENV, LOGGER } from '../../apps/api/src/tokens.js';
import type { Env } from '../../apps/api/src/config/env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0103: a plan whose generation failed waits in its creator's work queue (owners' and admins'
 * once the creator can no longer plan) with the recorded reason, and can be generated again.
 * Worker, dispatch and reconciliation failures all announce `PlanDraftFailed`; the relay plans
 * one `plan_failed` delivery per opted-in subscription per failed generation; the sender
 * re-checks it at send time. "Generate again" creates exactly one replacement. Real Keycloak
 * users, PostgreSQL with RLS, Temporal, the planning worker (scripted model), the outbox relay
 * and the API's push sender; the push service is a local stand-in that decrypts.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let worker: TestWorker;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner, opted in to ready plans only
let carol: ApiClient; // member who did not draft the plans
let dave: ApiClient; // member: delegates plans, opted in to failed plans
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
let lockedPlanner: string;
const ids: Record<string, string> = {};
const subs: Record<string, string> = {};

const SCRIPTED = 'test:scripted';
const MISSING = 'openai-compatible:locked:m';
const GOOD = JSON.stringify({ tasks: [{ key: 'schema', title: 'Design the order schema' }] });
let answer = 'Sure! Here is a plan: first the schema, then the API.';
let slow = 0;
const model = new ScriptedModel(() => ({
  content: answer,
  promptTokens: 40,
  completionTokens: 60,
  delayMs: slow,
}));
const taskQueue = `test-plan-failed-${randomUUID()}`;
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
const [dv, al] = [browser(), browser()];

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
    await db.su.query<{ kind: string; status: string; reason: string | null; episode: string }>(
      `SELECT kind, status, reason, episode FROM push_deliveries
        WHERE subscription_id = $1 AND record_id = $2 ORDER BY created_at, id`,
      [sub, draftId],
    )
  ).rows;
const received = (name: string, b: Browser) =>
  push.seen.filter((s) => s.path === `/${name}`).map((s) => PushPayload.parse(b.decrypt(s.body)));
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const getDraft = async (id: string, c: ApiClient = dave) =>
  PlanDraft.parse((await c.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
const failedItems = async (c: ApiClient) =>
  WorkQueuePage.parse(
    (
      await c
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/work-queue?kind=plan_failed&limit=100`)
        .expect(200)
    ).body,
  ).items;
const failedEvents = async (draftId: string) =>
  (
    await db.su.query<{ id: string; xmin: string }>(
      `SELECT id, xmin::text FROM outbox_events
        WHERE event_type = 'PlanDraftFailed' AND aggregate_id = $1`,
      [draftId],
    )
  ).rows;
const replay = (eventId: string) =>
  db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload
       FROM outbox_events WHERE id = $1`,
    [eventId],
  );
const retry = (c: ApiClient, id: string, version: number, extra: Record<string, string> = h) =>
  c
    .at(native.publicUrl)
    .post(
      `/v1/plan-drafts/${id}/retry`,
      {},
      { ...extra, 'If-Match': `"${version}"`, 'Idempotency-Key': randomUUID() },
    );
async function until(what: string, check: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
const finished = (id: string) =>
  until(
    `plan ${id}`,
    async () =>
      (
        await db.su.query(
          `SELECT 1 FROM plan_drafts WHERE id = $1 AND status NOT IN ('draft','generating')`,
          [id],
        )
      ).rowCount === 1,
  );

/** Dave asks for a plan and closes the browser. */
async function delegate(agentId = planner): Promise<string> {
  const r = await dave
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId },
      h,
    )
    .expect(201);
  const id = PlanDraft.parse(r.body).id;
  await finished(id);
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
  native = await startNative(db.runtimeUrl, {
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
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
  tenant = await createTenant(alice, 'plan-failed-tenant');
  h = { 'X-Tenant-Id': tenant };
  for (const c of [carol, dave]) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
    );
    await c.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  // An endpoint whose credential the platform worker cannot resolve (no secret store on this worker).
  await alice
    .post(
      `/v1/companies/${p.company}/model-endpoints`,
      {
        alias: 'locked',
        baseUrl: 'http://127.0.0.1:9/v1',
        credentialRef: null,
        pricePer1kPromptMicros: 0,
        pricePer1kCompletionMicros: 0,
      },
      h,
    )
    .expect(201);
  // A reference the API accepts only once its secret exists; set here to one that cannot resolve.
  await db.su.query(
    `UPDATE model_endpoints SET credential_ref = 'vault:LOCKED_KEY' WHERE alias = 'locked'`,
  );
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [SCRIPTED, MISSING],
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
  const agent = async (slug: string, route: string) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: 'Planner',
            roleTitle: 'Engineer',
            instructions: 'Plan carefully.',
            allowedTools: ['task_details'],
            modelRoutes: [route],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  planner = await agent('planner', SCRIPTED);
  lockedPlanner = await agent('locked-planner', MISSING);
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
  bobTenant = await createTenant(bob, 'plan-failed-other');
  await drain(); // the setup's events
  subs.dave = await subscribe(dave, dv, 'dave', ['plan_failed', 'plan_ready']);
  // Alice opted in to ready plans only: she never hears about a failure.
  subs.alice = await subscribe(alice, al, 'alice', ['plan_ready']);
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  push.server?.close();
});

describe('a failure reported by the planning worker', () => {
  it('malformed output: announced once, in the failure transaction', async () => {
    ids.malformed = await delegate();
    const d = await getDraft(ids.malformed);
    expect(d.status).toBe('failed');
    expect(d.failureReason).toBe('The planner did not answer with a JSON object.');
    const ev = await failedEvents(ids.malformed);
    expect(ev).toHaveLength(1);
    const row = await db.su.query<{ xmin: string }>(
      `SELECT xmin::text FROM plan_drafts WHERE id = $1`,
      [ids.malformed],
    );
    expect(ev[0]!.xmin).toBe(row.rows[0]!.xmin);
  });

  it('waits in the creator’s queue with the reason and links to the exact draft; owners do not get it', async () => {
    const [item, ...rest] = (await failedItems(dave)).filter((i) => i.record.id === ids.malformed);
    expect(rest).toEqual([]);
    const d = await getDraft(ids.malformed!);
    expect(item).toMatchObject({
      kind: 'plan_failed',
      record: { type: 'plan_draft', id: ids.malformed, title: 'Task plan for Ship order history' },
      actor: { type: 'you' },
      link: { resource: 'objective', id: objective.id, anchor: 'plan', draftId: ids.malformed },
      dismissVersion: d.version,
    });
    expect(item!.detail).toContain('The planner did not answer with a JSON object.');
    expect((await failedItems(alice)).map((i) => i.record.id)).not.toContain(ids.malformed);
    expect((await failedItems(carol)).map((i) => i.record.id)).not.toContain(ids.malformed);
  });

  it('pushes one generic alert to the opted-in creator; nothing to an opted-out owner', async () => {
    await drain();
    const run = (await getDraft(ids.malformed!)).planningRunId;
    expect(await deliveries(subs.dave!, ids.malformed!)).toEqual([
      {
        kind: 'plan_failed',
        status: 'pending',
        reason: null,
        episode: `plan_failed:${ids.malformed}:${run}`,
      },
    ]);
    expect(await deliveries(subs.alice!, ids.malformed!)).toEqual([]);
    push.seen.length = 0;
    await sender().runOnce();
    const [msg, ...more] = received('dave', dv);
    expect(more).toEqual([]);
    expect(msg).toEqual({
      title: 'AI Company OS',
      body: 'A task plan could not be generated in Acme.',
      url: `/t/${tenant}/o/${objective.id}?draft=${ids.malformed}#plan-h`,
      tag: `plan_failed:${ids.malformed}`,
    });
    expect(isSafeAppPath(msg!.url)).toBe(true);
    // Diagnostic details stay on the authenticated page.
    expect(JSON.stringify(msg)).not.toMatch(/JSON|planner|order/i);
    expect(received('alice', al)).toEqual([]);
    // A replayed event plans nothing new and sends nothing.
    await replay((await failedEvents(ids.malformed!))[0]!.id);
    await drain();
    push.seen.length = 0;
    await sender().runOnce();
    expect(await deliveries(subs.dave!, ids.malformed!)).toHaveLength(1);
    expect(push.seen).toEqual([]);
  });

  it('an unavailable credential: the same identity, one item and one delivery', async () => {
    const id = await delegate(lockedPlanner);
    const d = await getDraft(id);
    expect(d.status).toBe('failed');
    expect(d.failureReason).toContain('vault:LOCKED_KEY');
    expect(await failedEvents(id)).toHaveLength(1);
    expect((await failedItems(dave)).filter((i) => i.record.id === id)).toHaveLength(1);
    await drain();
    expect(await deliveries(subs.dave!, id)).toEqual([
      expect.objectContaining({
        kind: 'plan_failed',
        episode: `plan_failed:${id}:${d.planningRunId}`,
      }),
    ]);
    await sender().runOnce();
    expect(await deliveries(subs.dave!, id)).toEqual([expect.objectContaining({ status: 'sent' })]);
    ids.locked = id;
  });
});

describe('failures recorded by the API', () => {
  /** A copy of `like` still generating past its deadline, with a workflow that never existed. */
  async function stranded(like: string) {
    const r = await db.su.query<{ id: string }>(
      `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, status, planning_run_id, created_by, updated_by,
         dispatch_deadline, created_at)
       SELECT tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, 'generating', gen_random_uuid(), created_by,
         updated_by, now() - interval '1 minute', now()
         FROM plan_drafts WHERE id = $1 RETURNING id`,
      [like],
    );
    return r.rows[0]!.id;
  }

  it('an inconclusive workflow check fails nothing and announces nothing', async () => {
    const id = await stranded(ids.malformed!);
    const down = new PlanDraftReconciler(
      api.deps.db,
      {
        workflow: {
          getHandle: () => ({
            describe: async () => {
              throw new Error('14 UNAVAILABLE: Connection dropped');
            },
          }),
        },
      } as never,
      pino({ level: 'silent' }),
    );
    expect(await down.runOnce()).toMatchObject({ claimed: 1, inconclusive: 1, failed: 0 });
    expect((await getDraft(id)).status).toBe('generating');
    expect(await failedEvents(id)).toEqual([]);
    await drain();
    expect(await deliveries(subs.dave!, id)).toEqual([]);
    ids.stranded = id;
  });

  it('a confirmed lost workflow: failed by the reconciler, one item and one delivery', async () => {
    // The lease of the inconclusive pass lapses first.
    await db.su.query(
      `UPDATE plan_drafts SET reconcile_claimed_until = now() - interval '1 second' WHERE id = $1`,
      [ids.stranded],
    );
    expect(await api.app.get(PlanDraftReconciler).runOnce()).toMatchObject({ failed: 1 });
    const d = await getDraft(ids.stranded!);
    expect(d.status).toBe('failed');
    expect(await failedEvents(ids.stranded!)).toHaveLength(1);
    // The newer stranded copy supersedes the older failures of the same objective and project.
    const items = (await failedItems(dave)).map((i) => i.record.id);
    expect(items).toContain(ids.stranded);
    expect(items).not.toContain(ids.malformed);
    await drain();
    expect(await deliveries(subs.dave!, ids.stranded!)).toEqual([
      expect.objectContaining({
        kind: 'plan_failed',
        episode: `plan_failed:${d.id}:${d.planningRunId}`,
      }),
    ]);
    await sender().runOnce();
    expect(await deliveries(subs.dave!, ids.stranded!)).toEqual([
      expect.objectContaining({ status: 'sent' }),
    ]);
  });

  it('a refused dispatch: failed at hand-off, announced the same way', async () => {
    const svc = new PlanningService(
      api.deps.db,
      api.app.get<Env>(ENV),
      api.app.get<Logger>(LOGGER),
      {
        workflow: {
          getHandle: (id: string) => api.deps.temporal.workflow.getHandle(id),
          start: async () => {
            throw new ServiceError('invalid argument', {
              cause: Object.assign(new Error('bad request'), { code: 3 }),
            });
          },
        },
      } as unknown as Client,
    );
    const ctx = { scope: { tenantId: tenant, userId: ids.dave! }, correlationId: randomUUID() };
    const d = await withTenantTx(api.deps.db, ctx.scope, (trx) =>
      svc.createDraft(trx, ctx, objective.id, { projectId: p.commerceProject, agentId: planner }),
    );
    expect(await svc.dispatch({ ...ctx, actorType: 'human' }, d.id, 'now')).toEqual({
      state: 'refused',
    });
    expect((await getDraft(d.id)).status).toBe('failed');
    expect(await failedEvents(d.id)).toHaveLength(1);
    await drain();
    expect(await deliveries(subs.dave!, d.id)).toHaveLength(1);
    ids.refused = d.id;
  });
});

describe('generate again (negative cases first)', () => {
  it('refuses another member, a stale version, a draft that did not fail, another tenant and a missing If-Match', async () => {
    const d = await getDraft(ids.refused!);
    expect((await retry(carol, d.id, d.version).expect(403)).body.code).toBe('forbidden');
    expect((await retry(dave, d.id, d.version - 1).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    await retry(bob, d.id, d.version, { 'X-Tenant-Id': bobTenant }).expect(404);
    await dave
      .post(`/v1/plan-drafts/${d.id}/retry`, {}, { ...h, 'Idempotency-Key': randomUUID() })
      .expect(428);
    await dave
      .at(native.publicUrl)
      .post(`/v1/plan-drafts/${d.id}/retry`, { extra: 1 }, ifm(d.version))
      .expect(400);
    const n = await db.su.query(`SELECT count(*)::int AS n FROM plan_drafts WHERE retry_of = $1`, [
      d.id,
    ]);
    expect(n.rows).toEqual([{ n: 0 }]);
  });

  it('a double click creates exactly one replacement and a fresh planning run, linked to its predecessor', async () => {
    answer = GOOD;
    const d = await getDraft(ids.refused!);
    const [a, b] = await Promise.all([retry(dave, d.id, d.version), retry(dave, d.id, d.version)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    const next = PlanDraft.parse(a.body);
    expect(next).toMatchObject({
      retryOf: d.id,
      objectiveId: objective.id,
      projectId: p.commerceProject,
    });
    expect(next.planningRunId).not.toBe(d.planningRunId);
    const rows = await db.su.query(`SELECT id FROM plan_drafts WHERE retry_of = $1`, [d.id]);
    expect(rows.rows).toEqual([{ id: next.id }]);
    await finished(next.id);
    expect((await getDraft(next.id)).status).toBe('ready');
    expect((await getDraft(d.id)).replacedBy).toBe(next.id);
    // Asking again, even with the old version, answers with the same replacement.
    const again = await retry(dave, d.id, d.version).expect(200);
    expect(again.body.id).toBe(next.id);
    ids.replacement = next.id;
  });

  it('the replaced draft leaves the queue, and its replayed failure alerts nobody', async () => {
    expect((await failedItems(dave)).map((i) => i.record.id)).not.toContain(ids.refused);
    const before = (await deliveries(subs.dave!, ids.refused!)).length;
    await replay((await failedEvents(ids.refused!))[0]!.id);
    await drain();
    push.seen.length = 0;
    await sender().runOnce();
    const rows = await deliveries(subs.dave!, ids.refused!);
    expect(rows).toHaveLength(before);
    // The delivery planned before the replacement is suppressed at send time.
    expect(rows.every((r) => r.status === 'skipped')).toBe(true);
    expect(received('dave', dv).filter((m) => m.tag === `plan_failed:${ids.refused}`)).toEqual([]);
  });

  it('the owner may generate a failed plan again too', async () => {
    const d = await getDraft(ids.locked!);
    // Already superseded in the queue by newer plans; still a failed draft the owner may retry.
    const r = await retry(alice, d.id, d.version).expect(201);
    expect(PlanDraft.parse(r.body).retryOf).toBe(d.id);
    await finished(r.body.id as string);
  });
});

describe('no failure alert', () => {
  it('for a cancelled generation', async () => {
    slow = 3_000;
    answer = GOOD;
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
      const g = await getDraft(id);
      await dave
        .at(native.publicUrl)
        .post(`/v1/plan-drafts/${id}/cancel`, {}, ifm(g.version))
        .expect(200);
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
      expect((await getDraft(id)).status).toBe('cancelled');
      expect(await failedEvents(id)).toEqual([]);
      await drain();
      expect(await deliveries(subs.dave!, id)).toEqual([]);
      expect((await failedItems(dave)).map((i) => i.record.id)).not.toContain(id);
    } finally {
      slow = 0;
    }
  });

  it('after a dismissal before sending; the dismissal is the caller’s own', async () => {
    answer = 'not a plan';
    const id = await delegate();
    await drain();
    const d = await getDraft(id);
    await carol.post(`/v1/plan-drafts/${id}/queue-dismissal`, {}, ifm(d.version)).expect(403);
    await dave
      .at(native.publicUrl)
      .post(`/v1/plan-drafts/${id}/queue-dismissal`, {}, ifm(d.version))
      .expect(200);
    expect((await failedItems(dave)).map((i) => i.record.id)).not.toContain(id);
    push.seen.length = 0;
    await sender().runOnce();
    expect(await deliveries(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    expect(push.seen).toEqual([]);
    ids.dismissed = id;
  });
});

describe('routing', () => {
  it('falls to owners and admins once the creator is suspended, and back after reinstatement', async () => {
    answer = 'still not a plan';
    const id = await delegate();
    expect((await failedItems(alice)).map((i) => i.record.id)).not.toContain(id);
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
      const item = (await failedItems(alice)).find((i) => i.record.id === id);
      expect(item).toMatchObject({ actor: { type: 'role', role: 'admin' } });
      expect(item!.detail).toContain('falls to admins and owners');
      expect((await failedItems(carol)).map((i) => i.record.id)).not.toContain(id);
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
    expect((await failedItems(dave)).map((i) => i.record.id)).toContain(id);
    expect((await failedItems(alice)).map((i) => i.record.id)).not.toContain(id);
  });

  it('the opted-out owner received nothing at all', async () => {
    const r = await db.su.query(
      `SELECT count(*)::int AS n FROM push_deliveries WHERE subscription_id = $1 AND kind = 'plan_failed'`,
      [subs.alice],
    );
    expect(r.rows).toEqual([{ n: 0 }]);
    expect(received('alice', al).filter((m) => m.tag.startsWith('plan_failed'))).toEqual([]);
  });
});

// ADR-0112: after every test, the push sender's record lookup agrees with the work queue.
const parity: Record<string, number> = {};
afterEach(async () => {
  for (const [k, n] of Object.entries(await expectQueueParity(api, db, tenant, native.publicUrl)))
    parity[k] = (parity[k] ?? 0) + n;
});
describe('the push record lookup (ADR-0112)', () => {
  it('agreed with the queue after every test, for plan_failed items', () => {
    expect(parity.plan_failed ?? 0).toBeGreaterThan(0);
  });
});
