import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  ModelEndpoint,
  ModelKeyAttempt,
  ModelKeyBatch,
  ModelKeyGroup,
  ModelKeyGroupList,
  ModelQualificationResult,
  batchMaxMicros,
  type ModelKeyGroupItem,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, startRustApi, stopNative, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 08b — discover named models and rotate a bounded provider key group (ADR-0225 addendum).
 * Real PostgreSQL (RLS), real Keycloak tokens and a real vault keyring. The provider is a
 * controlled local responder standing in for an OpenAI-compatible server. Each key value is
 * arranged to be entitled to some models, refused, rate-limited or slow; it records every request
 * (path, model, key) so "sent nothing", "advanced" and "no second billable call" are observable.
 * Nothing here qualifies a named external model.
 *
 * Models: `good` answers; `other` answers only for key B; `flaky` fails with 503 (may have been
 * processed); `hang` never answers (sender killed mid-call).
 */
const K1 = randomBytes(32).toString('base64');
const ENV = {
  SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
  TEST_VAULT_K1: K1,
  ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
};
const KEY = {
  A: `ka-${randomBytes(12).toString('hex')}`,
  B: `kb-${randomBytes(12).toString('hex')}`,
  BAD: `kx-${randomBytes(12).toString('hex')}`,
  RL: `kr-${randomBytes(12).toString('hex')}`,
  SLOW1: `ks1-${randomBytes(12).toString('hex')}`,
  SLOW2: `ks2-${randomBytes(12).toString('hex')}`,
  LEGACY: `kl-${randomBytes(12).toString('hex')}`,
};
const ENTITLED: Record<string, string[]> = {
  [KEY.A]: ['good', 'flaky', 'hang'],
  [KEY.B]: ['good', 'other', 'flaky', 'hang'],
  [KEY.SLOW1]: ['good'],
  [KEY.SLOW2]: ['good'],
  [KEY.LEGACY]: ['good'],
};
const SLOW_MS = 1500;
const PRICE = { prompt: 1000, completion: 2000 };

let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let responder: Server;
let base: string;
let inflight = 0;
let peak = 0;
const hung: ServerResponse[] = [];
const output: string[] = [];
const hits: { path: string; method: string; model: string; key: string }[] = [];
const endpoints: Record<string, ModelEndpoint> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const idem = () => ({ ...h, 'Idempotency-Key': `keys-${randomUUID()}` });
const keyOf = (auth?: string) => (auth ?? '').replace(/^Bearer /, '');
const chats = (model?: string) =>
  hits.filter((x) => x.method === 'POST' && (model === undefined || x.model === model));

const list = async () =>
  ModelKeyGroupList.parse(
    (await alice.get(`/v1/companies/${p.company}/model-key-groups`, h).expect(200)).body,
  );
const itemOf = async (alias: string): Promise<ModelKeyGroupItem> =>
  (await list()).items.find((i) => i.endpoint.alias === alias)!;
const putGroup = (alias: string, expectedRevision: number, members: [string, boolean][]) =>
  alice.put(
    `/v1/companies/${p.company}/model-key-groups/${endpoints[alias]!.id}`,
    { expectedRevision, members: members.map(([r, enabled]) => ({ credentialRef: r, enabled })) },
    h,
  );
const batchPath = (alias: string) =>
  `/v1/companies/${p.company}/model-key-groups/${endpoints[alias]!.id}/batches`;

/** The request the page sends: the revisions and the total maximum it showed. */
async function reviewed(
  alias: string,
  kind: 'discover' | 'testOne' | 'testAll' | 'rotate',
  model: string | null,
  position: number | null = null,
) {
  const it = await itemOf(alias);
  const perProbe = model ? (it.models.find((m) => m.model === model)?.chatProbeMaxMicros ?? 0) : 0;
  return {
    kind,
    groupRevision: it.group!.revision,
    endpointVersion: it.endpoint.version,
    policyVersion: (await list()).policyVersion,
    model,
    position,
    maxTotalChargeMicros: batchMaxMicros(kind, it.members, perProbe),
  };
}
const send = async (alias: string, body: Record<string, unknown>, headers = idem()) =>
  ModelKeyBatch.parse((await alice.post(batchPath(alias), body, headers).expect(201)).body);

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
      const key = keyOf(req.headers.authorization);
      const model = String(body.model ?? '');
      hits.push({ path, method: req.method ?? '', model, key });
      const json = (code: number, b: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(code, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(b));
      };
      if (key === KEY.BAD) return json(401, { error: { message: 'invalid key' } });
      if (key === KEY.RL)
        return json(429, { error: { message: 'slow down' } }, { 'retry-after': '30' });
      if (req.method === 'GET' && path.endsWith('/models')) {
        if (path.startsWith('/nolist/')) return json(404, { error: 'no listing' });
        return json(200, {
          object: 'list',
          data: (ENTITLED[key] ?? []).map((id) => ({ id, object: 'model' })),
        });
      }
      if (!path.endsWith('/chat/completions')) return json(404, { error: 'no such path' });
      if (!(ENTITLED[key] ?? []).includes(model))
        return json(404, { error: { message: 'model not found' } });
      if (model === 'hang') {
        hung.push(res);
        return;
      }
      inflight += 1;
      peak = Math.max(peak, inflight);
      if (key === KEY.SLOW1 || key === KEY.SLOW2) await new Promise((r) => setTimeout(r, SLOW_MS));
      inflight -= 1;
      if (model === 'flaky') return json(503, { error: { message: 'overloaded' } });
      return json(200, {
        id: `chatcmpl-${randomUUID()}`,
        choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 3 },
      });
    });
  });
  await new Promise<void>((r) => responder.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(responder.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: `cowork-key-groups-${randomUUID()}`,
    env: ENV,
    onOutput: (line) => output.push(line),
  });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'cowork-key-groups');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  for (const [name, value] of Object.entries(KEY))
    await alice.put(`/v1/companies/${p.company}/secrets/KEY_${name}`, { value }, h).expect(201);
  await addEndpoint('acme');
  await addEndpoint('paid', {
    pricePer1kPromptMicros: PRICE.prompt,
    pricePer1kCompletionMicros: PRICE.completion,
  });
  await addEndpoint('nolist');
  await addEndpoint('legacy', { credentialRef: 'vault:KEY_LEGACY' });
  await setPolicy([
    'openai-compatible:acme:good',
    'openai-compatible:acme:other',
    'openai-compatible:acme:flaky',
    'openai-compatible:acme:hang',
    'openai-compatible:paid:good',
    'openai-compatible:paid:flaky',
    'openai-compatible:legacy:good',
  ]);
}, 180_000);
afterAll(async () => {
  for (const r of hung) r.destroy();
  await api?.close();
  await db?.drop();
  await new Promise((r) => responder?.close(r));
});

describe('Cowork 08b: provider key groups', () => {
  it('an endpoint without a group keeps its single-key path; no batch runs on it', async () => {
    const legacy = await itemOf('legacy');
    expect(legacy).toMatchObject({
      group: null,
      members: [],
      endpoint: { legacyCredentialRef: 'vault:KEY_LEGACY', storage: 'off', destination: base },
      quote: { maxConcurrency: 2, location: { kind: 'platform' } },
    });
    const n = hits.length;
    const r = await alice
      .post(
        batchPath('legacy'),
        {
          kind: 'discover',
          groupRevision: 1,
          endpointVersion: 1,
          policyVersion: 0,
          model: null,
          position: null,
          maxTotalChargeMicros: 0,
        },
        idem(),
      )
      .expect(409);
    expect(r.body.code).toBe('conflict');
    expect(hits).toHaveLength(n);
    // Cowork 08 qualification still uses the endpoint's single reference.
    const route = 'openai-compatible:legacy:good';
    const caps = (await alice.get(`/v1/companies/${p.company}/model-capabilities`, h).expect(200))
      .body as { items: { route: string; policy: { policyVersion: number } }[] };
    const q = ModelQualificationResult.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/model-qualifications`,
            {
              route,
              operation: 'chat',
              reasoning: null,
              location: { kind: 'platform' },
              declarationRevision: null,
              endpointVersion: 1,
              policyVersion: caps.items.find((i) => i.route === route)!.policy.policyVersion,
              maxChargeMicros: 0,
            },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(q.outcome.status).toBe('qualified');
    expect(hits.at(-1)!.key).toBe(KEY.LEGACY);
  });

  it('accepts only existing company vault references, versioned and ordered', async () => {
    await putGroup('acme', 0, [['env:KEY_A', true]]).expect(400);
    const missing = await putGroup('acme', 0, [['vault:NOT_STORED', true]]).expect(400);
    expect(missing.body.errors[0].path).toBe('members.0.credentialRef');
    const g = ModelKeyGroup.parse(
      (
        await putGroup('acme', 0, [
          ['vault:KEY_A', true],
          ['vault:KEY_B', true],
        ]).expect(200)
      ).body,
    );
    expect(g).toMatchObject({
      revision: 1,
      members: [
        { position: 1, credentialRef: 'vault:KEY_A', enabled: true },
        { position: 2, credentialRef: 'vault:KEY_B', enabled: true },
      ],
    });
    await putGroup('acme', 0, [['vault:KEY_A', true]]).expect(412);
    const it = await itemOf('acme');
    expect(it.members.map((m) => [m.credentialRef, m.reference.state, m.health.latest])).toEqual([
      ['vault:KEY_A', 'active', null],
      ['vault:KEY_B', 'active', null],
    ]);
  });

  it('discovers actual model IDs per key; discovered, declared, qualified and eligible stay apart', async () => {
    const a = await send('acme', await reviewed('acme', 'discover', null, 1));
    expect(a.attempts).toHaveLength(1);
    expect(a.attempts[0]).toMatchObject({
      disposition: 'ok',
      credentialRef: 'vault:KEY_A',
      requestsSent: 1,
      observedModels: ['flaky', 'good', 'hang'],
      cost: { reservedMaxMicros: 0, settlement: 'free', settledMicros: 0 },
    });
    expect(hits.at(-1)).toMatchObject({ method: 'GET', path: '/acme/v1/models', key: KEY.A });
    const b = await send('acme', await reviewed('acme', 'discover', null, 2));
    expect(b.attempts[0]!.observedModels).toEqual(['flaky', 'good', 'hang', 'other']);
    // An override declaration is declared only: it qualifies nothing.
    await alice
      .post(
        `/v1/companies/${p.company}/model-capabilities`,
        { route: 'openai-compatible:acme:other', expectedRevision: 0, inputModalities: ['text'] },
        h,
      )
      .expect(201);
    const other = (await itemOf('acme')).models.find((m) => m.model === 'other')!;
    expect(other).toMatchObject({
      discovered: true,
      declared: true,
      allowed: true,
      qualifiedOperations: [],
      eligibleOperations: [],
    });
    // A destination without a listing is "unsupported", not an empty list.
    await putGroup('nolist', 0, [['vault:KEY_A', true]]).expect(200);
    const n = await send('nolist', await reviewed('nolist', 'discover', null));
    expect(n.attempts[0]).toMatchObject({
      disposition: 'unsupported',
      code: 'discovery_unsupported',
      observedModels: null,
    });
  });

  it('test all: per-key health, at most two in flight, invalid and rate-limited distinguished', async () => {
    await putGroup('acme', 1, [
      ['vault:KEY_A', true],
      ['vault:KEY_BAD', true],
      ['vault:KEY_RL', true],
      ['vault:KEY_B', true],
      ['vault:KEY_SLOW1', false],
    ]).expect(200);
    peak = 0;
    const before = chats('good').length;
    const r = await send('acme', await reviewed('acme', 'testAll', 'good'));
    expect(r).toMatchObject({
      kind: 'testAll',
      maxConcurrency: 2,
      result: 'completed',
      approvedTotalMicros: 0,
    });
    expect(r.attempts.map((a) => [a.credentialRef, a.disposition, a.requestsSent])).toEqual([
      ['vault:KEY_A', 'ok', 1],
      ['vault:KEY_BAD', 'invalidCredential', 1],
      ['vault:KEY_RL', 'rateLimited', 1],
      ['vault:KEY_B', 'ok', 1],
      ['vault:KEY_SLOW1', 'skipped', 0],
    ]);
    expect(chats('good').length - before).toBe(4);
    expect(peak).toBeLessThanOrEqual(2);
    expect(r.attempts[2]!.retryAfterUntil).not.toBeNull();
    expect(r.attempts[0]!.latencyMs).not.toBeNull();
    const it = await itemOf('acme');
    const rl = it.members.find((m) => m.credentialRef === 'vault:KEY_RL')!;
    expect(rl.selection).toEqual({ eligible: false, excludedBy: 'rate_limit_backoff' });
    expect(it.members.find((m) => m.credentialRef === 'vault:KEY_BAD')!.health.latest!.code).toBe(
      'credential_refused',
    );
  });

  it('rotation advances only past definitive pre-billing rejections and respects backoff', async () => {
    // Order: RL (in backoff: not tried), A (not entitled to `other`), BAD (refused), B answers.
    await putGroup('acme', 2, [
      ['vault:KEY_RL', true],
      ['vault:KEY_A', true],
      ['vault:KEY_BAD', true],
      ['vault:KEY_B', true],
    ]).expect(200);
    const n = hits.length;
    const r = await send('acme', await reviewed('acme', 'rotate', 'other'));
    expect(r.result).toBe('completed');
    expect(r.attempts.map((a) => [a.credentialRef, a.disposition])).toEqual([
      ['vault:KEY_A', 'notEntitled'],
      ['vault:KEY_BAD', 'invalidCredential'],
      ['vault:KEY_B', 'ok'],
    ]);
    expect(r.selected).toMatchObject({ position: 4, credentialRef: 'vault:KEY_B' });
    expect(r).toMatchObject({ route: 'openai-compatible:acme:other', destination: base });
    expect(hits.slice(n).map((x) => x.key)).toEqual([KEY.A, KEY.BAD, KEY.B]);
    expect(hits.slice(n).every((x) => x.path === '/acme/v1/chat/completions')).toBe(true);
  });

  it('an ambiguous outcome stops the rotation and keeps the paid reservation; no second call', async () => {
    await putGroup('paid', 0, [
      ['vault:KEY_A', true],
      ['vault:KEY_B', true],
    ]).expect(200);
    const n = chats('flaky').length;
    const body = await reviewed('paid', 'rotate', 'flaky');
    expect(body.maxTotalChargeMicros).toBeGreaterThan(0);
    const r = await send('paid', body);
    expect(r.result).toBe('stopped');
    expect(r.attempts).toHaveLength(1);
    expect(r.attempts[0]).toMatchObject({
      disposition: 'ambiguous',
      httpStatus: 503,
      requestsSent: 1,
      cost: {
        reservedMaxMicros: body.maxTotalChargeMicros,
        settlement: 'ambiguous',
        settledMicros: null,
      },
    });
    expect(chats('flaky').length - n).toBe(1);
  });

  it('a paid test: approved total enforced, settled once; replay and key reuse send nothing', async () => {
    const body = await reviewed('paid', 'testOne', 'good', 2);
    const n = hits.length;
    await alice
      .post(
        batchPath('paid'),
        { ...body, maxTotalChargeMicros: body.maxTotalChargeMicros - 1 },
        idem(),
      )
      .expect(412);
    await alice.post(batchPath('paid'), body, h).expect(400); // no Idempotency-Key
    expect(hits).toHaveLength(n);
    const key = idem();
    const first = await send('paid', body, key);
    const settled = Math.ceil((40 * PRICE.prompt + 3 * PRICE.completion) / 1000);
    expect(first.attempts[0]).toMatchObject({
      credentialRef: 'vault:KEY_B',
      disposition: 'ok',
      cost: {
        reservedMaxMicros: body.maxTotalChargeMicros,
        settlement: 'settled',
        settledMicros: settled,
      },
      usage: { promptTokens: 40, completionTokens: 3 },
    });
    expect(hits).toHaveLength(n + 1);
    expect(await send('paid', body, key)).toEqual(first);
    const reuse = await alice.post(batchPath('paid'), { ...body, position: 1 }, key).expect(422);
    expect(reuse.body.code).toBe('idempotency_key_reuse');
    expect(hits).toHaveLength(n + 1);
    const one = ModelKeyAttempt.parse(
      (
        await alice
          .get(`/v1/companies/${p.company}/model-key-attempts/${first.attempts[0]!.id}`, h)
          .expect(200)
      ).body,
    );
    expect(one).toEqual(first.attempts[0]);
  });

  it('concurrent requests with one key make one call', async () => {
    await putGroup('acme', 3, [['vault:KEY_SLOW1', true]]).expect(200);
    const body = await reviewed('acme', 'rotate', 'good');
    const key = idem();
    const n = chats('good').length;
    const [a, b] = await Promise.all([
      alice.post(batchPath('acme'), body, key),
      alice.post(batchPath('acme'), body, key),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body).toEqual(a.body);
    expect(chats('good').length - n).toBe(1);
  });

  it('removing a reference during test-all sends nothing with it', async () => {
    await putGroup('acme', 4, [
      ['vault:KEY_SLOW1', true],
      ['vault:KEY_SLOW2', true],
      ['vault:KEY_A', true],
    ]).expect(200);
    const body = await reviewed('acme', 'testAll', 'good');
    const n = hits.length;
    const pending = alice.post(batchPath('acme'), body, idem()).then((res) => res); // dispatch now
    await new Promise((r) => setTimeout(r, 400));
    await putGroup('acme', 5, [
      ['vault:KEY_SLOW1', true],
      ['vault:KEY_SLOW2', true],
    ]).expect(200);
    const res = await pending;
    expect(res.status).toBe(201);
    const r = ModelKeyBatch.parse(res.body);
    expect(r.attempts.map((a) => [a.credentialRef, a.disposition, a.code])).toEqual([
      ['vault:KEY_SLOW1', 'ok', null],
      ['vault:KEY_SLOW2', 'ok', null],
      ['vault:KEY_A', 'skipped', 'group_changed'],
    ]);
    expect(hits.slice(n).map((x) => x.key)).toEqual([KEY.SLOW1, KEY.SLOW2]);
  });

  it('stale endpoint, a revoked key and a model the policy does not allow send nothing', async () => {
    const body = await reviewed('acme', 'testAll', 'good');
    const e = endpoints.acme!;
    const n = hits.length;
    await alice
      .patch(
        `/v1/model-endpoints/${e.id}`,
        { pricePer1kPromptMicros: 0, pricePer1kCompletionMicros: 0, baseUrl: `${base}/acme/v1/` },
        ifm(e.version),
      )
      .expect(200);
    await alice.post(batchPath('acme'), body, idem()).expect(412);
    const fresh = await reviewed('acme', 'rotate', 'secret-model');
    const denied = await alice.post(batchPath('acme'), fresh, idem()).expect(409);
    expect(denied.body.detail).toMatch(/does not allow/);
    expect(hits).toHaveLength(n);
    // Revoke SLOW2: the attempt is refused with zero requests; the list shows the reference revoked.
    const sec = await alice.get(`/v1/companies/${p.company}/secrets`, h).expect(200);
    const v = (sec.body.items as { name: string; version: number }[]).find(
      (s) => s.name === 'KEY_SLOW2',
    )!.version;
    await alice.delete(`/v1/companies/${p.company}/secrets/KEY_SLOW2`, ifm(v)).expect(200);
    const r = await send('acme', await reviewed('acme', 'testOne', 'good', 2));
    expect(r.attempts[0]).toMatchObject({
      disposition: 'refused',
      code: 'credential_unavailable',
      requestsSent: 0,
      cost: { settlement: 'none' },
    });
    expect(hits).toHaveLength(n);
    const it = await itemOf('acme');
    expect(it.members[1]!.reference.state).toBe('revoked');
    expect(it.members[0]!.health.current).toBe(false); // endpoint version moved on
  });

  it('a sender killed after transmission leaves the call claimed; its key never sends again', async () => {
    await putGroup('acme', 6, [['vault:KEY_A', true]]).expect(200);
    const body = await reviewed('acme', 'rotate', 'hang');
    const other = await startNative(db.runtimeUrl, { NODE_ENV: 'test', ...ENV });
    const doomed = client(other.publicUrl, 'alice@alpha.test');
    const key = idem();
    const before = chats('hang').length;
    const lost = doomed.post(batchPath('acme'), body, key).then(
      () => 'answered',
      () => 'lost',
    );
    for (let i = 0; i < 100 && chats('hang').length === before; i++)
      await new Promise((r) => setTimeout(r, 50));
    expect(chats('hang').length - before).toBe(1);
    other.child.kill('SIGKILL');
    await stopNative(other.child);
    expect(await lost).toBe('lost');
    // The same key on the surviving process reports the recorded state and sends nothing.
    const replay = ModelKeyBatch.parse(
      (await alice.post(batchPath('acme'), body, key).expect(200)).body,
    );
    expect(replay).toMatchObject({ result: null, pending: 'inFlight', approvedTotalMicros: 0 });
    expect(replay.attempts).toHaveLength(1);
    expect(replay.attempts[0]).toMatchObject({
      state: 'claimed',
      pending: 'inFlight',
      requestsSent: null,
      cost: { settlement: 'pending' },
    });
    // While the claim is recent, no other check of the group starts.
    await alice.post(batchPath('acme'), body, idem()).expect(409);
    expect(chats('hang').length - before).toBe(1);
  });

  it('never stores or prints a secret value', async () => {
    const values = Object.values(KEY);
    const tables = [
      'model_key_groups',
      'model_key_group_members',
      'model_key_batches',
      'model_key_attempts',
      'audit_events',
      'outbox_events',
    ];
    for (const t of tables) {
      const rows = await db.su.query(`SELECT row_to_json(x)::text AS j FROM ${t} x`);
      for (const r of rows.rows as { j: string }[])
        for (const v of values) expect(r.j.includes(v)).toBe(false);
    }
    const listed = JSON.stringify(await list());
    const logs = output.join('');
    for (const v of values) {
      expect(listed.includes(v)).toBe(false);
      expect(logs.includes(v)).toBe(false);
    }
  });
});
