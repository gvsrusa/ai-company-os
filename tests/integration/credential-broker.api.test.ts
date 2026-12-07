import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signEnvelope, type ChatMessage, type ToolCall } from '@aicos/agent-runtime';
import {
  AgentRun,
  AgentServiceOwner,
  BrokerReceiptList,
  Connection,
  ConnectionDelegation,
  ConnectionDelegationList,
  ConnectionDelegationPolicy,
  CredentialCoverage,
  InvitationCreated,
  MemberList,
  RunMandate,
} from '@aicos/contracts';
import { tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { TEST_ENVELOPE_KEY } from '../support/env.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  events,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * ADR-0207 (tasks 2b, R8, 4a): scoped REST reads of hosted runs go through the API's credential
 * broker. The worker sends its signed run envelope; the broker passes the run's effect fence,
 * re-checks the employee, its accountable owner, the sponsor, the integration grant and the
 * destination, injects the credential and records a receipt. The worker never holds the
 * credential: the secrets below exist only in the API process's environment.
 *
 * Real everything: PostgreSQL with RLS, Keycloak tokens, Temporal, the Rust API and the Rust
 * workflow worker, and a local HTTP stand-in for the downstream service that answers by token.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const queue = `broker-${randomUUID()}`;
const ifm = (v: number | string, headers = h) => ({ ...headers, 'If-Match': `"${v}"` });
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query(text, values)).rows as T[];

const TOKENS: Record<string, string> = {
  'Bearer shared-orders-token-01': 'service-account',
  'Bearer alice-orders-token-01': 'alice',
  'Bearer dave-orders-token-01': 'dave',
};
/** The downstream service: answers by token; dave may not read order 42. */
const rest = {
  server: undefined as Server | undefined,
  url: '',
  seen: [] as { method: string; url: string; auth?: string }[],
};

/** The scripted model: the first turn asks for `calls`; before the second, `hook` runs. */
let calls: ToolCall[] = [];
let hook: (() => Promise<void>) | undefined;
let toolText = '';
class Model extends ScriptedModel {
  constructor() {
    super((_step, messages) => {
      const turn = (messages as ChatMessage[]).filter((m) => m.role === 'assistant').length;
      if (turn === 0) return { toolCalls: calls };
      toolText = (messages as ChatMessage[])
        .filter((m) => m.role === 'tool')
        .map((m) => m.content)
        .join('\n');
      return { content: 'Done.' };
    });
  }
  override async chat(req: Parameters<ScriptedModel['chat']>[0]) {
    const turn = req.messages.filter((m) => m.role === 'assistant').length;
    if (turn === 1 && hook) await hook();
    return super.chat(req);
  }
}
const model = new Model();

async function task(title: string) {
  const t = (await alice.post(`/v1/projects/${p.commerceProject}/tasks`, { title }, h).expect(201))
    .body;
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  return t.id as string;
}

/** Starts a run as `who`, lets the model ask for `asked`, runs `during` before its second turn. */
async function run(
  who: ApiClient,
  agentId: string,
  asked: ToolCall[],
  during?: (runId: string) => Promise<void>,
  extra: Record<string, unknown> = {},
  taskId?: string,
) {
  const started = Promise.withResolvers<string>();
  calls = asked;
  toolText = '';
  hook = during ? async () => during(await started.promise) : undefined;
  const t = taskId ?? (await task(`Read orders ${randomUUID().slice(0, 6)}`));
  const r = AgentRun.parse(
    (
      await who
        .post(
          `/v1/tasks/${t}/runs`,
          { agentId, ...extra },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  );
  started.resolve(r.id);
  const done = await waitForRun(
    alice,
    tenant,
    r.id,
    (x) => x.state !== 'queued' && x.state !== 'running',
    100_000,
  );
  hook = undefined;
  return { run: r, done, tools: toolText };
}

/** What a disconnected or compromised worker could send: a valid envelope, no worker checks. */
const envelopeFor = (runId: string) =>
  signEnvelope(
    { runId, tenantId: tenant, exp: Math.floor(Date.now() / 1000) + 600 },
    TEST_ENVELOPE_KEY,
  );
async function direct(runId: string, body: Record<string, unknown>, token?: string) {
  const envelope = token ?? envelopeFor(runId);
  return api.anon
    .post(`/v1/agent-runs/${runId}/brokered-calls`, body)
    .set('Authorization', `Bearer ${envelope}`);
}
const toolSeq = async (runId: string) =>
  (
    await q<{ seq: number }>(
      `SELECT seq FROM run_effect_authorizations WHERE run_id = $1 AND kind = 'tool' ORDER BY seq LIMIT 1`,
      [runId],
    )
  )[0]!.seq;
const receipts = async (runId?: string, as = alice) =>
  BrokerReceiptList.parse(
    (
      await as
        .get(`/v1/companies/${p.company}/brokered-calls${runId ? `?runId=${runId}` : ''}`, h)
        .expect(200)
    ).body,
  ).items;
const read = (path: string, query?: Record<string, string>) =>
  call('http__orders', { method: 'GET', path, ...(query ? { query } : {}) });
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!.version;
const agentVersion = async (agentId: string) =>
  (await alice.get(`/v1/agents/${agentId}`, h).expect(200)).body.version as number;

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  rest.server = createServer((req, res) => {
    const auth = req.headers.authorization;
    rest.seen.push({ method: req.method!, url: req.url!, ...(auth ? { auth } : {}) });
    const who = auth ? TOKENS[auth] : undefined;
    res.setHeader('content-type', 'application/json');
    if (!who) return void res.writeHead(401).end(JSON.stringify({ error: 'unauthenticated' }));
    if (who === 'dave' && req.url?.includes('/orders/42'))
      return void res.writeHead(403).end(JSON.stringify({ error: 'forbidden', as: who }));
    res.writeHead(200).end(JSON.stringify({ order: req.url, as: who }));
  });
  rest.url = await new Promise<string>((r) =>
    rest.server!.listen(0, '127.0.0.1', () =>
      r(`http://127.0.0.1:${(rest.server!.address() as AddressInfo).port}`),
    ),
  );

  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: queue,
    env: { ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true' },
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'broker');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'broker-other') };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [name, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
    ['bob', bob],
  ] as const)
    ids[name] = (await c.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);

  // The secrets exist only in the API's environment: set, reload the API, then remove them from
  // this process before the worker starts, so the worker process never has them.
  const prefix = tenantSecretPrefix(tenant);
  const secrets = {
    [`${prefix}ORDERS_SHARED`]: 'shared-orders-token-01',
    [`${prefix}ALICE_ORDERS`]: 'alice-orders-token-01',
    [`${prefix}DAVE_ORDERS`]: 'dave-orders-token-01',
  };
  Object.assign(process.env, secrets);
  await api.restart();
  for (const k of Object.keys(secrets)) Reflect.deleteProperty(process.env, k);
  ids.sharedRef = `env:${prefix}ORDERS_SHARED`;
  ids.aliceRef = `env:${prefix}ALICE_ORDERS`;
  ids.daveRef = `env:${prefix}DAVE_ORDERS`;
  worker = await startTestWorker(db, queue, () => model, {
    workerEnv: { CREDENTIAL_BROKER_URL: api.server },
  });

  const c = Connection.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/connections`,
          {
            provider: 'http',
            alias: 'orders',
            displayName: 'Orders',
            config: { baseUrl: `${rest.url}/api`, allowedPaths: ['/v1/orders/*'] },
            credentialRef: ids.sharedRef,
            allowPrivateNetwork: true,
          },
          h,
        )
        .expect(201)
    ).body,
  );
  ids.connection = c.id;
  const verified = Connection.parse(
    (await alice.post(`/v1/connections/${c.id}/verify`, {}, h).expect(200)).body,
  );
  expect(verified.status).toBe('active');
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'http:orders'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 10,
        maxTotalTokens: 100_000,
        maxDurationSeconds: 300,
      },
      ifm(0),
    )
    .expect(200);
  const agent = async (slug: string) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Integrator',
            instructions: 'Read the orders.',
            allowedTools: ['task_details', 'http:orders'],
            modelRoute: 'test:scripted',
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  ids.agent = await agent('integrator');
  ids.reviewer = await agent('reviewer');
  ids.service = await agent('orders-bot');
}, 240_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
  await new Promise((r) => rest.server?.close(r));
});

describe('credential broker for scoped REST reads (ADR-0207, 2b)', () => {
  it(
    'performs a hosted read with a credential the worker never holds, and records the receipt',
    { timeout: 120_000 },
    async () => {
      const before = rest.seen.length;
      const {
        run: r,
        done,
        tools,
      } = await run(alice, ids.agent!, [read('/v1/orders/7', { full: 'yes' }), read('/admin')]);
      expect(done.state).toBe('succeeded');
      ids.firstRun = r.id;
      // The stand-in saw exactly one request, with the shared token the broker injected.
      expect(rest.seen.slice(before)).toEqual([
        { method: 'GET', url: '/api/v1/orders/7?full=yes', auth: 'Bearer shared-orders-token-01' },
      ]);
      expect(tools).toContain('\\"as\\":\\"service-account\\"');
      const ev = await events(alice, tenant, r.id);
      const ok = ev.find((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'http:orders');
      expect(ok?.payload).toMatchObject({
        credentialPath: 'broker',
        credentialSource: 'shared',
        sponsorId: ids.alice,
        status: 200,
      });
      // The worker refuses an out-of-scope path before asking the broker.
      expect(ev.filter((e) => e.type === 'TOOL_FAILED').map((e) => e.payload.error)).toEqual([
        'path /admin is not allowed on this connection',
      ]);
      // No secret anywhere in what the run recorded or showed the model.
      const everything = JSON.stringify(ev) + tools;
      for (const secret of ['shared-orders-token-01', 'alice-orders-token-01'])
        expect(everything).not.toContain(secret);
      const [receipt, ...rest2] = await receipts(r.id);
      expect(rest2).toEqual([]);
      expect(receipt).toMatchObject({
        id: ok!.payload.brokerReceiptId,
        operation: 'http.read',
        method: 'GET',
        destinationHost: new URL(rest.url).host,
        path: '/v1/orders/7',
        outcome: 'performed',
        statusCode: 200,
        credentialPath: 'broker',
        credentialSource: 'shared',
        sponsorId: ids.alice,
        sponsorKind: 'run_initiator',
        downstreamIdentity: `connection ${new URL(rest.url).host}`,
      });
      const audit = await q<{ actor_type: string; action: string }>(
        `SELECT actor_type, action FROM audit_events WHERE resource_id = $1`,
        [receipt!.id],
      );
      expect(audit).toEqual([
        { actor_type: 'service', action: 'credential_broker.call_performed' },
      ]);
      // A trusted span on the run's trace, without the path or host (ADR-0209).
      const spans = await q<{
        name: string;
        observer: string;
        attributes: Record<string, unknown>;
      }>(`SELECT name, observer, attributes FROM trace_spans WHERE effect_id = $1`, [
        `broker:${receipt!.id}`,
      ]);
      expect(spans).toEqual([
        {
          name: 'broker.performed',
          observer: 'api',
          attributes: expect.objectContaining({
            'aicos.broker.method': 'GET',
            'aicos.broker.status_code': 200,
            'aicos.broker.credential_source': 'shared',
          }),
        },
      ]);
      expect(JSON.stringify(spans)).not.toContain('/v1/orders');
    },
  );

  it(
    'denies at the broker what a worker skipping its own checks asks for: envelope, destination, method, paused company, revoked grant',
    { timeout: 120_000 },
    async () => {
      const outcomes: [string, number, string | undefined][] = [];
      const before = rest.seen.length;
      const { done } = await run(alice, ids.agent!, [read('/v1/orders/8')], async (runId) => {
        const seq = await toolSeq(runId);
        const ask = (over: Record<string, unknown> = {}) => ({
          connectionId: ids.connection,
          method: 'GET',
          path: '/v1/orders/9',
          toolSeq: seq,
          ...over,
        });
        const note = async (
          label: string,
          r: Promise<{ status: number; body: { code?: string } }>,
        ) => {
          const x = await r;
          outcomes.push([label, x.status, x.body.code]);
        };
        await note('no envelope', api.anon.post(`/v1/agent-runs/${runId}/brokered-calls`, ask()));
        await note(
          'wrong key',
          direct(
            runId,
            ask(),
            signEnvelope(
              { runId, tenantId: tenant, exp: Math.floor(Date.now() / 1000) + 600 },
              'not-the-envelope-key-0123456789abcdef',
            ),
          ),
        );
        await note('another run', direct(ids.firstRun!, ask(), envelopeFor(runId)));
        await note('unknown tool call', direct(runId, ask({ toolSeq: seq + 1000 })));
        await note('extra key', direct(runId, { ...ask(), credential: 'x' }));
        await note('write method', direct(runId, ask({ method: 'POST' })));
        await note('outside scope', direct(runId, ask({ path: '/admin' })));
        await note('allowed', direct(runId, ask()));
        // The company is paused: the broker's fence refuses, and the receipt says so.
        await alice
          .put(`/v1/companies/${p.company}/admission`, { paused: true, reason: 'Drill' }, ifm(0))
          .expect(200);
        await note('paused', direct(runId, ask()));
        await alice
          .put(`/v1/companies/${p.company}/admission`, { paused: false, reason: 'Done' }, ifm(1))
          .expect(200);
        // The grant is withdrawn from the employee: the worker's snapshot still lists it.
        const v = await agentVersion(ids.agent!);
        await alice
          .patch(`/v1/agents/${ids.agent}`, { allowedTools: ['task_details'] }, ifm(v))
          .expect(200);
        await note('grant revoked', direct(runId, ask()));
        await alice
          .patch(
            `/v1/agents/${ids.agent}`,
            { allowedTools: ['task_details', 'http:orders'] },
            ifm(v + 1),
          )
          .expect(200);
        await note('grant restored', direct(runId, ask()));
      });
      expect(done.state).toBe('succeeded');
      expect(outcomes).toEqual([
        ['no envelope', 401, 'unauthenticated'],
        ['wrong key', 401, 'unauthenticated'],
        ['another run', 401, 'unauthenticated'],
        ['unknown tool call', 403, 'broker_call_unauthorized'],
        ['extra key', 400, 'validation_failed'],
        ['write method', 403, 'broker_destination_denied'],
        ['outside scope', 403, 'broker_destination_denied'],
        ['allowed', 200, undefined],
        ['paused', 409, 'company_paused'],
        ['grant revoked', 409, 'integration_grant_inactive'],
        ['grant restored', 200, undefined],
      ]);
      // Only the allowed calls (the worker's own and two direct ones) reached the service.
      expect(rest.seen.slice(before).map((s) => s.url)).toEqual([
        '/api/v1/orders/8',
        '/api/v1/orders/9',
        '/api/v1/orders/9',
      ]);
      const denied = (await receipts()).filter((x) => x.outcome === 'denied');
      expect(denied.map((x) => [x.denialCode, x.method, x.path]).reverse()).toEqual([
        ['broker_destination_denied', 'POST', '/v1/orders/9'],
        ['broker_destination_denied', 'GET', '/admin'],
        ['company_paused', 'GET', '/v1/orders/9'],
        ['integration_grant_inactive', 'GET', '/v1/orders/9'],
      ]);
    },
  );
});

describe('individually delegated connector credentials (ADR-0207, R8)', () => {
  it('requires delegation per connection; owners/admins only, with If-Match', async () => {
    const path = `/v1/connections/${ids.connection}/delegation-policy`;
    const current = Connection.parse(
      (await alice.get(`/v1/companies/${p.company}/connections`, h).expect(200)).body.items[0],
    );
    await alice.put(path, { delegationRequired: true }, h).expect(428);
    await alice.put(path, { delegationRequired: true }, ifm(current.version + 5)).expect(412);
    await dave.put(path, { delegationRequired: true }, ifm(current.version)).expect(403);
    await carol.put(path, { delegationRequired: true }, ifm(current.version)).expect(403);
    await alice.put(path, { delegationRequired: 'yes' }, ifm(current.version)).expect(400);
    await bob.put(path, { delegationRequired: true }, ifm(current.version, bh)).expect(404);
    const set = ConnectionDelegationPolicy.parse(
      (await alice.put(path, { delegationRequired: true }, ifm(current.version)).expect(200)).body,
    );
    expect(set).toMatchObject({ delegationRequired: true, version: current.version + 1 });
  });

  it('lets each member attach only their own credential reference', async () => {
    const path = `/v1/connections/${ids.connection}/delegations`;
    await carol.post(path, { credentialRef: ids.aliceRef }, h).expect(403); // auditor
    await dave.post(path, { credentialRef: ids.sharedRef }, h).expect(409);
    await dave.post(path, { credentialRef: 'plain-token' }, h).expect(400);
    await dave.post(path, { credentialRef: ids.daveRef, extra: 1 }, h).expect(400);
    await bob.post(path, { credentialRef: ids.daveRef }, bh).expect(404);
    const mine = ConnectionDelegation.parse(
      (
        await alice
          .post(path, { credentialRef: ids.aliceRef, accountLabel: 'alice@orders.example' }, h)
          .expect(201)
      ).body,
    );
    expect(mine).toMatchObject({ userId: ids.alice, status: 'active', version: 1 });
    const conflict = await dave.post(path, { credentialRef: ids.aliceRef }, h).expect(409);
    expect(conflict.body.code).toBe('delegation_credential_conflict');
    const daves = ConnectionDelegation.parse(
      (
        await dave
          .post(path, { credentialRef: ids.daveRef, accountLabel: 'dave@orders.example' }, h)
          .expect(201)
      ).body,
    );
    ids.daveDelegation = daves.id;
    expect((await dave.post(path, { credentialRef: ids.daveRef }, h).expect(409)).body.code).toBe(
      'delegation_exists',
    );
    // A member lists only their own; owners and auditors see every delegation.
    const own = ConnectionDelegationList.parse((await dave.get(path, h).expect(200)).body);
    expect(own.items.map((d) => d.userId)).toEqual([ids.dave]);
    expect(own.delegationRequired).toBe(true);
    const all = ConnectionDelegationList.parse((await carol.get(path, h).expect(200)).body);
    expect(all.items.map((d) => d.userId)).toEqual([ids.alice, ids.dave]);
    await bob.get(path, bh).expect(404);
  });

  it(
    'gives two sponsors their own rights on one resource, attributed on every receipt; revoking a delegation denies the next call',
    { timeout: 180_000 },
    async () => {
      const before = rest.seen.length;
      const a = await run(alice, ids.agent!, [read('/v1/orders/42')]);
      const d = await run(dave, ids.agent!, [read('/v1/orders/42')]);
      expect([a.done.state, d.done.state]).toEqual(['succeeded', 'succeeded']);
      expect(rest.seen.slice(before)).toEqual([
        { method: 'GET', url: '/api/v1/orders/42', auth: 'Bearer alice-orders-token-01' },
        { method: 'GET', url: '/api/v1/orders/42', auth: 'Bearer dave-orders-token-01' },
      ]);
      expect(a.tools).toContain('\\"as\\":\\"alice\\"');
      expect(d.tools).toContain('"status":403');
      const [ra] = await receipts(a.run.id);
      const [rd] = await receipts(d.run.id);
      expect(ra).toMatchObject({
        outcome: 'performed',
        statusCode: 200,
        credentialSource: 'delegated',
        sponsorId: ids.alice,
        sponsorKind: 'run_initiator',
        downstreamIdentity: 'alice@orders.example',
      });
      expect(rd).toMatchObject({
        outcome: 'performed',
        statusCode: 403,
        credentialSource: 'delegated',
        delegationId: ids.daveDelegation,
        sponsorId: ids.dave,
        downstreamIdentity: 'dave@orders.example',
      });

      // Revocation: stale If-Match, another member, then dave himself.
      const revoke = `/v1/connection-delegations/${ids.daveDelegation}/revoke`;
      await dave.post(revoke, {}, h).expect(428);
      await dave.post(revoke, {}, ifm(7)).expect(412);
      await bob.post(revoke, {}, ifm(1, bh)).expect(404);
      await carol.post(revoke, {}, ifm(1)).expect(403);
      const gone = ConnectionDelegation.parse(
        (await dave.post(revoke, {}, ifm(1)).expect(200)).body,
      );
      expect(gone).toMatchObject({ status: 'revoked', revokedBy: ids.dave, version: 2 });
      expect((await dave.post(revoke, {}, ifm(2)).expect(409)).body.code).toBe(
        'delegation_unavailable',
      );

      const mark = rest.seen.length;
      const after = await run(dave, ids.agent!, [read('/v1/orders/42')]);
      expect(after.done.state).toBe('succeeded');
      expect(rest.seen.length).toBe(mark); // no fallback to the shared credential
      expect(after.tools).toContain('delegation_required');
      const [denied] = await receipts(after.run.id);
      expect(denied).toMatchObject({
        outcome: 'denied',
        denialCode: 'delegation_required',
        credentialSource: 'none',
        sponsorId: ids.dave,
      });
    },
  );

  it(
    "uses a mandate sponsor's delegation and denies at the broker once the mandate is revoked",
    { timeout: 120_000 },
    async () => {
      const t = await task('Mandated order read');
      const m = RunMandate.parse(
        (
          await alice
            .post(
              `/v1/tasks/${t}/mandates`,
              {
                agentId: ids.agent,
                reviewerAgentId: ids.reviewer,
                permittedOperations: ['implement'],
                budgetMicros: 900_000,
                reviewShareMicros: 0,
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              },
              { ...h, 'Idempotency-Key': randomUUID() },
            )
            .expect(201)
        ).body,
      );
      let refusal: { status: number; code?: string } | undefined;
      const { run: r } = await run(
        alice,
        ids.agent!,
        [read('/v1/orders/5')],
        async (runId) => {
          const seq = await toolSeq(runId);
          await alice
            .post(`/v1/mandates/${m.id}/revoke`, { reason: 'Stop now' }, ifm(m.version))
            .expect(200);
          const x = await direct(runId, {
            connectionId: ids.connection,
            method: 'GET',
            path: '/v1/orders/5',
            toolSeq: seq,
          });
          refusal = { status: x.status, code: x.body.code };
        },
        { mandateId: m.id },
        t,
      );
      expect(refusal).toEqual({ status: 409, code: 'mandate_inactive' });
      const list = (await receipts(r.id)).reverse();
      expect(list.map((x) => [x.outcome, x.denialCode, x.sponsorKind, x.sponsorId])).toEqual([
        ['performed', null, 'mandate_sponsor', ids.alice],
        ['denied', 'mandate_inactive', 'mandate_sponsor', ids.alice],
      ]);
    },
  );
});

describe('service-owned AI employee (ADR-0207, 4a)', () => {
  it('owners/admins name an accountable owner with If-Match', async () => {
    const path = `/v1/agents/${ids.service}/service-owner`;
    const cur = AgentServiceOwner.parse((await dave.get(path, h).expect(200)).body);
    expect(cur).toMatchObject({ serviceOwned: false, serviceOwnerId: null });
    await alice.put(path, { serviceOwnerId: ids.dave }, h).expect(428);
    await alice.put(path, { serviceOwnerId: ids.dave }, ifm(cur.version + 3)).expect(412);
    await dave.put(path, { serviceOwnerId: ids.dave }, ifm(cur.version)).expect(403);
    await carol.put(path, { serviceOwnerId: ids.dave }, ifm(cur.version)).expect(403);
    await alice.put(path, { serviceOwnerId: ids.bob }, ifm(cur.version)).expect(400);
    await bob.get(path, bh).expect(404);
    const set = AgentServiceOwner.parse(
      (await alice.put(path, { serviceOwnerId: ids.dave }, ifm(cur.version)).expect(200)).body,
    );
    expect(set).toMatchObject({ serviceOwned: true, serviceOwnerId: ids.dave });
  });

  it(
    "records the accountable owner as initiator and sponsor; the owner's suspension blocks brokered calls and new runs",
    { timeout: 180_000 },
    async () => {
      await dave
        .post(
          `/v1/connections/${ids.connection}/delegations`,
          { credentialRef: ids.daveRef, accountLabel: 'dave@orders.example' },
          h,
        )
        .expect(201);
      const before = rest.seen.length;
      const s = await run(alice, ids.service!, [read('/v1/orders/11')]);
      expect(s.done.state).toBe('succeeded');
      expect(s.run.initiatedBy).toBe(ids.dave);
      expect(rest.seen.slice(before).map((x) => x.auth)).toEqual(['Bearer dave-orders-token-01']);
      const [receipt] = await receipts(s.run.id);
      expect(receipt).toMatchObject({
        sponsorId: ids.dave,
        sponsorKind: 'service_owner',
        credentialSource: 'delegated',
        downstreamIdentity: 'dave@orders.example',
      });
      const queued = (await events(alice, tenant, s.run.id)).find((e) => e.type === 'RUN_QUEUED');
      expect(queued?.payload).toMatchObject({ serviceOwnerId: ids.dave, startedBy: ids.alice });

      let refusal: { status: number; code?: string } | undefined;
      await run(alice, ids.service!, [read('/v1/orders/12')], async (runId) => {
        const seq = await toolSeq(runId);
        await alice
          .post(
            `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
            { reason: 'Left the team' },
            { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
          )
          .expect(200);
        const x = await direct(runId, {
          connectionId: ids.connection,
          method: 'GET',
          path: '/v1/orders/12',
          toolSeq: seq,
        });
        refusal = { status: x.status, code: x.body.code };
      });
      expect(refusal).toEqual({ status: 409, code: 'service_owner_inactive' });
      const t = await task('After suspension');
      const blocked = await alice
        .post(`/v1/tasks/${t}/runs`, { agentId: ids.service }, h)
        .expect(409);
      expect(blocked.body.code).toBe('service_owner_inactive');
    },
  );
});

describe('receipts and coverage visibility', () => {
  it('owners and auditors read receipts and coverage; members cannot; other tenants see nothing', async () => {
    await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Customer pool' }, h);
    const cov = CredentialCoverage.parse(
      (await carol.get(`/v1/companies/${p.company}/credential-coverage`, h).expect(200)).body,
    );
    expect(cov.operations.find((o) => o.operation === 'http.read')).toMatchObject({
      credentialPath: 'broker',
      cutOffByPlatform: true,
    });
    expect(cov.operations.find((o) => o.operation === 'private_pool')).toMatchObject({
      credentialPath: 'private_host',
      cutOffByPlatform: false,
    });
    expect(cov.connections).toEqual([
      expect.objectContaining({
        connectionId: ids.connection,
        brokered: true,
        delegationRequired: true,
        activeDelegations: 2,
      }),
    ]);
    for (const pool of cov.privatePools)
      expect(pool).toMatchObject({ credentials: 'customer_managed', cutOffByPlatform: false });
    expect((await receipts(undefined, carol)).length).toBeGreaterThan(5);
    await alice.get(`/v1/companies/${p.company}/brokered-calls?runId=nope`, h).expect(400);
    await bob.get(`/v1/companies/${p.company}/brokered-calls`, bh).expect(404);
    await bob.get(`/v1/companies/${p.company}/credential-coverage`, bh).expect(404);
    // A suspended member reads nothing; receipts are immutable.
    await dave.get(`/v1/companies/${p.company}/brokered-calls`, h).expect(404);
    const [any] = await q<{ id: string }>('SELECT id FROM credential_broker_receipts LIMIT 1');
    await expect(
      db.su.query(`UPDATE credential_broker_receipts SET detail = 'x' WHERE id = $1`, [any!.id]),
    ).rejects.toThrow();
  });

  it('a member cannot read receipts', async () => {
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(`/v1/companies/${p.company}/brokered-calls`, h).expect(403);
    await dave.get(`/v1/companies/${p.company}/credential-coverage`, h).expect(403);
  });
});
