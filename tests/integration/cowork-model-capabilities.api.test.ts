import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  ExecutionPolicy,
  ModelCapabilityDeclaration,
  ModelCapabilityList,
  ModelEndpoint,
  ModelQualificationResult,
  WorkerPoolIssued,
  type ModelCapability,
} from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 08 — qualify model routes by named model and capability (ADR-0225). Real PostgreSQL
 * (RLS), real Keycloak tokens and a real vault keyring. The provider is a controlled local HTTP
 * responder standing in for an OpenAI-compatible server (two endpoint paths, several models behind
 * one URL) and for Ollama's chat API (OLLAMA_URL points at it). It answers exactly what each model
 * name is arranged to answer and records every request, so "sent nothing" and "no fallback" are
 * observable. These tests prove the qualification machinery; they qualify no named external model.
 *
 * Stand-in models: `good` answers text, or a call of the probe tool when tools are offered;
 * `missing` is not served (404); `silent` answers without usage; `big` reports usage beyond the
 * bound; `slow` answers like `good` after SLOW_MS, so two same-key requests overlap the send.
 * Ollama `qwen3:4b` answers; Ollama `broken` fails with 500.
 */
const K1 = randomBytes(32).toString('base64');
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let responder: Server;
let base: string;
let aliceId: string;
const hits: { path: string; body: Record<string, unknown>; auth?: string }[] = [];
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const PRICE = { prompt: 1000, completion: 2000 };
const SLOW_MS = 1500;
let accepted = `model-key-${randomBytes(8).toString('hex')}-one`;

const R = {
  good: 'openai-compatible:compat:good',
  missing: 'openai-compatible:compat:missing',
  paid: 'openai-compatible:paid:good',
  paidSilent: 'openai-compatible:paid:silent',
  paidBig: 'openai-compatible:paid:big',
  paidSlow: 'openai-compatible:paid:slow',
  keyed: 'openai-compatible:keyed:good',
  stored: 'openai-compatible:stored:good',
  local: 'ollama:qwen3:4b',
  broken: 'ollama:broken',
};
const cloudHits = () => hits.filter((x) => !x.path.startsWith('/api/')).length;
const endpoints: Record<string, ModelEndpoint> = {};

const list = async () =>
  ModelCapabilityList.parse(
    (await alice.get(`/v1/companies/${p.company}/model-capabilities`, h).expect(200)).body,
  );
const item = async (route: string): Promise<ModelCapability> =>
  (await list()).items.find((i) => i.route === route)!;
const opOf = (c: ModelCapability, op: string) => c.operations.find((o) => o.operation === op)!;
const policyVersion = async () =>
  ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  ).version;

/** The request the page sends: the revisions and maximum charge it showed. */
async function reviewed(route: string, operation: string, extra: Record<string, unknown> = {}) {
  const c = await item(route);
  return {
    route,
    operation,
    reasoning: null,
    location: { kind: 'platform' },
    declarationRevision: c.declaration?.revision ?? null,
    endpointVersion: c.endpoint?.version ?? null,
    policyVersion: c.policy.policyVersion,
    maxChargeMicros: opOf(c, operation).quote.maxChargeMicros ?? 0,
    ...extra,
  };
}
const qualify = (body: Record<string, unknown>, headers = h) =>
  alice.post(`/v1/companies/${p.company}/model-qualifications`, body, headers);
const qualified = async (body: Record<string, unknown>) =>
  ModelQualificationResult.parse((await qualify(body).expect(201)).body);
const declare = async (route: string, body: Record<string, unknown>) =>
  ModelCapabilityDeclaration.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/model-capabilities`,
          { route, expectedRevision: (await item(route))?.declaration?.revision ?? 0, ...body },
          h,
        )
        .expect(201)
    ).body,
  );
async function setPolicy(routes: string[]) {
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: routes,
        maxSteps: 5,
        maxToolCalls: 5,
        maxTotalTokens: 20_000,
        maxDurationSeconds: 120,
        maxCostMicros: 1_000_000,
        routing: 'ordered',
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
}
const addEndpoint = async (alias: string, extra: Record<string, unknown> = {}) =>
  (endpoints[alias] = ModelEndpoint.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/model-endpoints`,
          {
            alias,
            baseUrl: `${base}/${alias}/v1`,
            pricePer1kPromptMicros: 0,
            pricePer1kCompletionMicros: 0,
            ...extra,
          },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(201)
    ).body,
  ));

beforeAll(async () => {
  responder = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', async () => {
      const path = req.url ?? '';
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      hits.push({ path, body, auth: req.headers.authorization });
      const json = (code: number, b: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      const model = String(body.model ?? '');
      if (model === 'slow') await new Promise((r) => setTimeout(r, SLOW_MS));
      if (path === '/api/chat') {
        if (model === 'broken') return json(500, { error: 'model crashed' });
        return json(200, {
          model,
          message: { role: 'assistant', content: 'ready' },
          done_reason: 'stop',
          prompt_eval_count: 30,
          eval_count: 2,
          total_duration: 1_000_000,
        });
      }
      if (!path.endsWith('/chat/completions')) return json(404, { error: 'no such path' });
      if (path.startsWith('/keyed/') && req.headers.authorization !== `Bearer ${accepted}`)
        return json(401, { error: { message: 'invalid key' } });
      if (model === 'missing') return json(404, { error: { message: 'model not found' } });
      const tools = Array.isArray(body.tools) && body.tools.length > 0;
      const message = tools
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'record_answer', arguments: '{"answer":"ready"}' },
              },
            ],
          }
        : { role: 'assistant', content: 'ready' };
      const usage =
        model === 'silent'
          ? undefined
          : model === 'big'
            ? { prompt_tokens: 50_000, completion_tokens: 50_000 }
            : { prompt_tokens: 40, completion_tokens: 3 };
      return json(200, {
        id: `chatcmpl-${randomUUID()}`,
        choices: [{ message, finish_reason: tools ? 'tool_calls' : 'stop' }],
        ...(usage ? { usage } : {}),
      });
    });
  });
  await new Promise<void>((r) => responder.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(responder.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: `cowork-capabilities-${randomUUID()}`,
    env: {
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: K1,
      OLLAMA_URL: base,
      ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
    },
  });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'cowork-capabilities');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  aliceId = (await alice.get('/v1/me').expect(200)).body.id;
  await addEndpoint('compat');
  await addEndpoint('paid', {
    pricePer1kPromptMicros: PRICE.prompt,
    pricePer1kCompletionMicros: PRICE.completion,
  });
  await setPolicy([
    R.good,
    R.missing,
    R.paid,
    R.paidSilent,
    R.paidBig,
    R.paidSlow,
    R.local,
    R.broken,
  ]);
}, 120_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
  await new Promise((r) => responder?.close(r));
});

describe('Cowork 08: qualify model routes by named model and capability', () => {
  it('starts every route as not yet qualified, with separate facts and tracked families', async () => {
    const l = await list();
    expect(l.trackedFamilies.map((f) => f.family)).toEqual([
      'gateway',
      'otherPrivateLocal',
      'nativeCloud',
      'multimodal',
    ]);
    expect(l.trackedFamilies.every((f) => f.state === 'notYetQualified')).toBe(true);
    const good = l.items.find((i) => i.route === R.good)!;
    expect(good.family).toMatchObject({
      protocol: 'openai-chat-completions',
      adapterVersion: 'openai-compatible-chat@1',
    });
    expect(good.facts).toEqual({
      configured: { state: 'configured', reason: null },
      reachable: { state: 'unknown', checkedAt: null },
      qualified: { operations: [] },
      eligible: { operations: [] },
    });
    expect(good.operations.every((o) => o.latest === null && !o.qualified)).toBe(true);
    expect(good.endpoint).toMatchObject({ retention: 'off', destination: base });
    // The quote is shown before any call: the destination and the maximum charge.
    const paid = l.items.find((i) => i.route === R.paid)!;
    expect(paid.price).toMatchObject({
      kind: 'configured',
      unit: 'microdollarsPer1kTokens',
      promptPer1kMicros: PRICE.prompt,
    });
    const quote = opOf(paid, 'chat').quote;
    expect(quote.maxChargeMicros).toBeGreaterThan(0);
    expect(quote.maxChargeMicros).toBeLessThanOrEqual(1_000_000);
    expect(opOf(paid, 'imageInput').quote.maxChargeMicros).toBeNull();
    expect(opOf(good, 'chat').quote.maxChargeMicros).toBe(0);
    expect(hits).toHaveLength(0);
  });

  it('two models behind one URL: each qualifies only what it proves', async () => {
    hits.length = 0;
    const g = await qualified(await reviewed(R.good, 'toolCall'));
    expect(g).toMatchObject({
      outcome: { status: 'qualified', code: null },
      requestsSent: 1,
      toolCallObserved: true,
      destination: base,
      location: { kind: 'platform' },
      storeRequested: false,
      cost: { reservedMaxMicros: 0, settlement: 'free', settledMicros: 0 },
      usage: { promptTokens: 40, completionTokens: 3 },
      checked: { endpointId: endpoints.compat!.id, endpointVersion: 1 },
      observedBy: aliceId,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.path).toBe('/compat/v1/chat/completions');
    expect(hits[0]!.body).toMatchObject({ model: 'good', max_tokens: 64 });
    const m = await qualified(await reviewed(R.missing, 'toolCall'));
    expect(m.outcome).toMatchObject({ status: 'unsupported', code: 'model_not_found' });
    expect(m.httpStatus).toBe(404);
    expect(hits).toHaveLength(2);

    const good = await item(R.good);
    expect(good.facts.qualified.operations).toEqual(['toolCall']);
    expect(good.facts.eligible.operations).toEqual(['toolCall']);
    expect(good.facts.reachable.state).toBe('reachable');
    // A tool call does not qualify plain chat: that operation is still not yet qualified.
    expect(opOf(good, 'chat')).toMatchObject({ qualified: false, latest: null });
    const missing = await item(R.missing);
    expect(missing.facts.qualified.operations).toEqual([]);
    expect(missing.history.map((x) => x.id)).toEqual([m.id]);
  });

  it('a failing private route never falls back to a cloud route', async () => {
    const before = cloudHits();
    const ok = await qualified(await reviewed(R.local, 'chat'));
    expect(ok).toMatchObject({
      outcome: { status: 'qualified' },
      checked: { adapterVersion: 'ollama-chat@1', endpointId: null },
      cost: { settlement: 'free', settledMicros: 0 },
    });
    const broken = await qualified(await reviewed(R.broken, 'chat'));
    expect(broken.outcome).toMatchObject({ status: 'failed', code: 'http_status' });
    expect(broken.requestsSent).toBe(1);
    expect(hits.at(-1)!.path).toBe('/api/chat');
    expect(cloudHits()).toBe(before);
    expect((await item(R.local)).family).toMatchObject({ location: 'privateLocal' });
  });

  it('a private worker pool cannot be qualified from here; a paid call there is denied', async () => {
    const pool = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Private' }, h)
          .expect(201)
      ).body,
    );
    const n = hits.length;
    const free = await qualified(
      await reviewed(R.local, 'chat', { location: { kind: 'workerPool', workerPoolId: pool.id } }),
    );
    expect(free.outcome).toMatchObject({ status: 'unavailable', code: 'pool_no_qualification' });
    const paid = await qualified(
      await reviewed(R.paid, 'chat', { location: { kind: 'workerPool', workerPoolId: pool.id } }),
    );
    expect(paid.outcome).toMatchObject({ status: 'policyDenied', code: 'pool_paid_route' });
    expect([free.requestsSent, paid.requestsSent]).toEqual([0, 0]);
    expect(paid.cost).toMatchObject({ reservedMaxMicros: 0, settlement: 'none' });
    expect(hits).toHaveLength(n);
    // A pool observation never qualifies the platform route.
    expect(opOf(await item(R.local), 'chat').latest!.location.kind).toBe('platform');
  });

  it('a paid call: confirmed maximum, one reservation and one settlement; a retry resends nothing', async () => {
    const body = await reviewed(R.paid, 'chat');
    const max = body.maxChargeMicros;
    const n = hits.length;
    await qualify({ ...body, maxChargeMicros: max - 1 }).expect(412);
    expect(hits).toHaveLength(n);
    const key = { ...h, 'Idempotency-Key': `qual-${randomUUID()}` };
    const first = ModelQualificationResult.parse((await qualify(body, key).expect(201)).body);
    const settled = Math.ceil((40 * PRICE.prompt + 3 * PRICE.completion) / 1000);
    expect(first.cost).toEqual({
      unit: 'microdollars',
      configuredPer1k: { promptMicros: PRICE.prompt, completionMicros: PRICE.completion },
      reservedMaxMicros: max,
      settlement: 'settled',
      settledMicros: settled,
    });
    expect(hits).toHaveLength(n + 1);
    const replay = ModelQualificationResult.parse((await qualify(body, key).expect(201)).body);
    expect(replay.id).toBe(first.id);
    expect(hits).toHaveLength(n + 1);
    const rows = await db.su.query(
      `SELECT count(*)::int AS n FROM model_qualification_observations WHERE route = $1 AND location = 'platform'`,
      [R.paid],
    );
    expect(rows.rows[0]!.n).toBe(1);
  });

  it('two concurrent requests with one Idempotency-Key send one paid request; the second replays it', async () => {
    const body = await reviewed(R.paidSlow, 'chat');
    expect(body.maxChargeMicros).toBeGreaterThan(0);
    const key = { ...h, 'Idempotency-Key': `qual-${randomUUID()}` };
    const sent = () => hits.filter((x) => x.body.model === 'slow').length;
    const before = sent();
    // Both are in flight together: the second arrives while the first is waiting on the provider.
    const [a, b] = await Promise.all([qualify(body, key), qualify(body, key)]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(sent()).toBe(before + 1);
    const ra = ModelQualificationResult.parse(a.body);
    const rb = ModelQualificationResult.parse(b.body);
    expect(rb).toEqual(ra);
    expect(ra).toMatchObject({ requestsSent: 1, cost: { settlement: 'settled' } });
    const rows = await db.su.query(
      `SELECT count(*)::int AS n FROM model_qualification_observations WHERE route = $1`,
      [R.paidSlow],
    );
    expect(rows.rows[0]!.n).toBe(1);
  });

  it('a concurrent different request with the same Idempotency-Key sends nothing and is refused', async () => {
    const chat = await reviewed(R.paidSlow, 'chat');
    const tool = await reviewed(R.paidSlow, 'toolCall');
    const key = { ...h, 'Idempotency-Key': `qual-${randomUUID()}` };
    const sent = () => hits.filter((x) => x.body.model === 'slow').length;
    const before = sent();
    const [a, b] = await Promise.all([qualify(chat, key), qualify(tool, key)]);
    expect([a.status, b.status].sort()).toEqual([201, 422]);
    const refused = a.status === 422 ? a : b;
    expect(refused.body.code).toBe('idempotency_key_reuse');
    expect(sent()).toBe(before + 1);
    const rows = await db.su.query(
      `SELECT count(*)::int AS n FROM model_qualification_observations WHERE route = $1`,
      [R.paidSlow],
    );
    expect(rows.rows[0]!.n).toBe(2);
  });

  it('unreported usage and usage beyond the bound stay ambiguous, never settled at a guess', async () => {
    const silent = await qualified(await reviewed(R.paidSilent, 'chat'));
    expect(silent.outcome).toMatchObject({ status: 'failed', code: 'usage_unreported' });
    expect(silent.cost).toMatchObject({ settlement: 'ambiguous', settledMicros: null });
    expect(silent.cost.reservedMaxMicros).toBeGreaterThan(0);
    const big = await qualified(await reviewed(R.paidBig, 'chat'));
    expect(big.outcome).toMatchObject({ status: 'failed', code: 'usage_exceeds_bound' });
    expect(big.cost).toMatchObject({ settlement: 'ambiguous', settledMicros: null });
    expect((await item(R.paidBig)).facts.qualified.operations).toEqual([]);
  });

  it('unsupported reasoning and an unpriced modality send nothing', async () => {
    const before = await item(R.good);
    expect(opOf(before, 'toolCall').current).toBe(true);
    const d = await declare(R.good, {
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low'],
      contextLimitTokens: 32_768,
    });
    expect(d).toMatchObject({
      revision: 1,
      reasoningLevels: ['low'],
      contextLimit: { state: 'declared', tokens: 32_768 },
    });
    // A new declaration revision: the earlier observation is kept but no longer qualifies.
    const after = await item(R.good);
    expect(opOf(after, 'toolCall')).toMatchObject({
      current: false,
      qualified: false,
      staleReason: 'The capability declaration changed after this check.',
    });
    expect(after.history.length).toBeGreaterThan(0);
    const n = hits.length;
    const high = await qualified(await reviewed(R.good, 'chat', { reasoning: 'high' }));
    expect(high.outcome).toMatchObject({ status: 'unsupported', code: 'reasoning_not_declared' });
    const low = await qualified(await reviewed(R.good, 'chat', { reasoning: 'low' }));
    expect(low.outcome).toMatchObject({ status: 'unsupported', code: 'reasoning_not_sent' });
    const image = await qualified(await reviewed(R.good, 'imageInput'));
    expect(image.outcome).toMatchObject({ status: 'unsupported', code: 'modality_not_sent' });
    await declare(R.paid, { inputModalities: ['text', 'image'] });
    const paidImage = await qualified(await reviewed(R.paid, 'imageInput'));
    expect(paidImage.outcome).toMatchObject({ status: 'policyDenied', code: 'unpriced_modality' });
    const undeclared = await qualified(await reviewed(R.paidSilent, 'imageInput'));
    expect(undeclared.outcome).toMatchObject({ code: 'modality_not_declared' });
    expect([high, low, image, paidImage, undeclared].every((x) => x.requestsSent === 0)).toBe(true);
    expect(hits).toHaveLength(n);
  });

  it('endpoint drift, credential rotation and a policy change each change what counts', async () => {
    await alice
      .put(`/v1/companies/${p.company}/secrets/MODEL_KEY`, { value: accepted }, h)
      .expect(201);
    await addEndpoint('keyed', { credentialRef: 'vault:MODEL_KEY' });
    await setPolicy([R.good, R.paid, R.local, R.keyed]);
    const first = await qualified(await reviewed(R.keyed, 'chat'));
    expect(first.outcome.status).toBe('qualified');
    expect(first.checked).toMatchObject({
      credentialRef: 'vault:MODEL_KEY',
      credentialRevision: 1,
    });
    expect(hits.at(-1)!.auth).toBe(`Bearer ${accepted}`);

    // Rotation: same reference, new revision.
    accepted = `model-key-${randomBytes(8).toString('hex')}-two`;
    await alice
      .put(`/v1/companies/${p.company}/secrets/MODEL_KEY`, { value: accepted }, ifm(1))
      .expect(200);
    let k = await item(R.keyed);
    expect(opOf(k, 'chat')).toMatchObject({
      current: false,
      staleReason: 'The credential changed after this check.',
    });
    const second = await qualified(await reviewed(R.keyed, 'chat'));
    expect(second.checked.credentialRevision).toBe(2);
    expect(opOf(await item(R.keyed), 'chat').eligible).toBe(true);

    // Endpoint drift: any edit is a new endpoint version.
    const e = endpoints.keyed!;
    const stale = await reviewed(R.keyed, 'chat');
    await alice
      .patch(`/v1/model-endpoints/${e.id}`, { pricePer1kPromptMicros: 0 }, ifm(e.version))
      .expect(200);
    k = await item(R.keyed);
    expect(opOf(k, 'chat').staleReason).toBe('The model endpoint changed after this check.');
    const n = hits.length;
    await qualify(stale).expect(412);
    expect(hits).toHaveLength(n);
    await qualified(await reviewed(R.keyed, 'chat'));

    // Policy: no longer allowed. The evidence stays current; the route is not eligible.
    const stalePolicy = await reviewed(R.keyed, 'chat');
    await setPolicy([R.good, R.local]);
    k = await item(R.keyed);
    expect(opOf(k, 'chat')).toMatchObject({
      current: true,
      qualified: true,
      eligible: false,
      eligibilityReason: 'Qualified, but the execution policy does not allow this route.',
    });
    await qualify(stalePolicy).expect(412);
    const denied = await qualified(await reviewed(R.keyed, 'chat'));
    expect(denied.outcome).toMatchObject({ status: 'policyDenied', code: 'route_not_allowed' });
    expect(denied.requestsSent).toBe(0);
    expect(hits).toHaveLength(n + 1);
    expect(await policyVersion()).toBe(denied.checked.policyVersion);
  });

  it('retention: store is sent only for an acknowledged destination; the database refuses the rest', async () => {
    const e = await addEndpoint('stored', {
      storeCompletions: true,
      retentionAcknowledgement: {
        acknowledged: true,
        companyId: p.company,
        baseUrl: `${base}/stored/v1`,
        reviewedVersion: null,
      },
    });
    await setPolicy([R.good, R.local, R.stored]);
    const s = await qualified(await reviewed(R.stored, 'chat'));
    expect(s).toMatchObject({ outcome: { status: 'qualified' }, storeRequested: true });
    expect(hits.at(-1)!.body.store).toBe(true);
    expect((await item(R.stored)).endpoint!.retention).toBe('acknowledged');
    const g = await qualified(await reviewed(R.good, 'chat'));
    expect(g.storeRequested).toBe(false);
    expect('store' in hits.at(-1)!.body).toBe(false);
    // Missing consent: storage on without the marker for this destination is refused.
    await expect(
      asRuntime(db.runtimeUrl, { userId: aliceId, tenantId: tenant }, (c) =>
        c.query(`UPDATE model_endpoints SET store_completions = true WHERE id = $1`, [
          endpoints.compat!.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      asRuntime(db.runtimeUrl, { userId: aliceId, tenantId: tenant }, (c) =>
        c.query(`UPDATE model_endpoints SET base_url = $2 WHERE id = $1`, [
          e.id,
          `${base}/elsewhere/v1`,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('observations and declarations are immutable evidence', async () => {
    for (const sql of [
      `UPDATE model_qualification_observations SET reason = 'edited'`,
      `DELETE FROM model_qualification_observations`,
      `UPDATE model_capability_declarations SET context_limit_tokens = 1`,
    ])
      await expect(
        asRuntime(db.runtimeUrl, { userId: aliceId, tenantId: tenant }, (c) => c.query(sql)),
      ).rejects.toMatchObject({ code: '42501' });
  });

  it('publishes reasoning values to the picker resolver (05b) only when they can be sent', async () => {
    const agent = Agent.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/agents`,
            {
              slug: 'rea',
              name: 'Rea',
              roleTitle: 'Analyst',
              instructions: 'Answer.',
              allowedTools: ['task_details'],
              modelRoutes: [R.local],
            },
            h,
          )
          .expect(201)
      ).body,
    );
    const read = async () =>
      (
        await alice
          .get(`/v1/companies/${p.company}/assistant-defaults?agentId=${agent.id}`, h)
          .expect(200)
      ).body.resolved.reasoning;
    expect((await read()).detail).toMatch(/declares no reasoning control yet/);
    await declare(R.local, { inputModalities: ['text'], reasoningLevels: ['low', 'high'] });
    // Declared, but no adapter sends a reasoning control: nothing is offered.
    expect(await read()).toMatchObject({ state: 'unavailable', reason: 'capabilityUnknown' });
    expect((await read()).detail).toMatch(/offers no reasoning choice/);
  });
});
