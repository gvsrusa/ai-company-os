import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  ExecutionPolicy,
  InvitationCreated,
  ModelEndpoint,
  ModelRouteVerificationList,
  ModelRouteVerificationResult,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 07a — configure and verify a provider route (docs/design/cowork/BATCH2.md "07a").
 * Real PostgreSQL (RLS), real Keycloak tokens and a real vault keyring. The metadata responder
 * below is a controlled local HTTP server standing in for an endpoint's model list and for
 * Ollama's tag list (OLLAMA_URL points at it): it answers exactly what each test arranges and
 * counts every request, so "sent nothing" is observable. It qualifies no real provider: private
 * Ollama and the organization's OpenAI test model stay not yet qualified (see the e2e note).
 */
const K1 = randomBytes(32).toString('base64');
const KEY_V1 = `model-key-${randomBytes(8).toString('hex')}-one`;
const KEY_V2 = `model-key-${randomBytes(8).toString('hex')}-two`;
let accepted = KEY_V1;

let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let responder: Server;
let base: string;
const hits: { path: string; auth: string | undefined }[] = [];
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const ROUTES = {
  local: 'ollama:qwen3:4b',
  missingLocal: 'ollama:qwen3:8b',
  keyed: 'openai-compatible:keyed:gpt-test',
  open: 'openai-compatible:open:m1',
  nolist: 'openai-compatible:nolist:m1',
  absent: 'openai-compatible:open:not-there',
};

const verify = (body: Record<string, unknown>, who = alice) =>
  who.post(`/v1/companies/${p.company}/model-route-verifications`, body, h);
const verified = async (body: Record<string, unknown>) =>
  ModelRouteVerificationResult.parse((await verify(body).expect(200)).body);
const receipts = async (who = alice) =>
  ModelRouteVerificationList.parse(
    (await who.get(`/v1/companies/${p.company}/model-route-verifications`, h).expect(200)).body,
  );
const policy = async () =>
  ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
const agentNow = async (id: string) =>
  Agent.parse((await alice.get(`/v1/agents/${id}`, h).expect(200)).body);
const hire = async (slug: string, modelRoutes: string[]) =>
  Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Analyst',
            instructions: 'Do the task.',
            allowedTools: ['task_details'],
            modelRoutes,
          },
          h,
        )
        .expect(201)
    ).body,
  );
const addEndpoint = async (
  alias: string,
  path: string,
  extra: Record<string, unknown> = {},
  key: string = randomUUID(),
) =>
  ModelEndpoint.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/model-endpoints`,
          {
            alias,
            baseUrl: `${base}/${path}/v1`,
            pricePer1kPromptMicros: 0,
            pricePer1kCompletionMicros: 0,
            ...extra,
          },
          { ...h, 'Idempotency-Key': key },
        )
        .expect(201)
    ).body,
  );

const ids: Record<string, string> = {};
const endpoints: Record<string, ModelEndpoint> = {};

beforeAll(async () => {
  responder = createServer((req, res) => {
    const path = req.url ?? '';
    hits.push({ path, auth: req.headers.authorization });
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (path === '/api/tags')
      return json(200, { models: [{ name: 'qwen3:4b', model: 'qwen3:4b' }] });
    if (path === '/keyed/v1/models')
      return req.headers.authorization === `Bearer ${accepted}`
        ? json(200, { object: 'list', data: [{ id: 'gpt-test', object: 'model' }] })
        : json(401, { error: { message: 'invalid key' } });
    if (path === '/open/v1/models') return json(200, { object: 'list', data: [{ id: 'm1' }] });
    return json(404, { error: 'no such path' });
  });
  await new Promise<void>((r) => responder.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(responder.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: `cowork-models-${randomUUID()}`,
    env: {
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: K1,
      OLLAMA_URL: base,
      ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
    },
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'cowork-models');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
});

afterAll(async () => {
  await api?.close();
  await db?.drop();
  await new Promise((r) => responder?.close(r));
});

describe('Cowork 07a: configure and verify a provider route', () => {
  it('creates an endpoint once per idempotency key and keeps prices as integer micro-dollars', async () => {
    const key = randomUUID();
    const first = await addEndpoint(
      'keyed',
      'keyed',
      { pricePer1kPromptMicros: 150, pricePer1kCompletionMicros: 600 },
      key,
    );
    const replay = await addEndpoint(
      'keyed',
      'keyed',
      { pricePer1kPromptMicros: 150, pricePer1kCompletionMicros: 600 },
      key,
    );
    expect(replay.id).toBe(first.id);
    expect(replay.version).toBe(1);
    expect(first.pricePer1kPromptMicros).toBe(150);
    expect(first.pricePer1kCompletionMicros).toBe(600);
    expect(first.credentialRef).toBeNull();
    // A fractional micro-dollar price is not a price.
    await alice
      .post(
        `/v1/companies/${p.company}/model-endpoints`,
        {
          alias: 'fraction',
          baseUrl: `${base}/open/v1`,
          pricePer1kPromptMicros: 1.5,
          pricePer1kCompletionMicros: 0,
        },
        h,
      )
      .expect(400);
    endpoints.keyed = first;
    endpoints.open = await addEndpoint('open', 'open');
    endpoints.nolist = await addEndpoint('nolist', 'nolist');
  });

  it('verifies a local route against the default policy (version 0)', async () => {
    const before = await policy();
    expect(before.isDefault).toBe(true);
    expect(before.version).toBe(0);
    const ada = await hire('ada', [ROUTES.local, ROUTES.missingLocal]);
    ids.ada = ada.id;
    hits.length = 0;
    const r = await verified({
      agentId: ada.id,
      agentVersion: ada.version,
      route: ROUTES.local,
      policyVersion: 0,
    });
    expect(r.outcome).toMatchObject({
      status: 'observed',
      operation: 'ollamaTags',
      httpStatus: 200,
      modelListed: true,
      modelsReported: 1,
    });
    expect(r.requestsSent).toBe(1);
    expect(r.location).toEqual({ kind: 'platform' });
    expect(r.price).toEqual({ kind: 'zero', local: true });
    expect(r.checked).toMatchObject({ agentVersion: ada.version, policyVersion: 0 });
    expect(r.checked.endpointId).toBeNull();
    expect(r.recordedUse).toEqual({ calls: 0, succeeded: 0, costMicros: 0, lastCallAt: null });
    expect(r.evidenceRef).not.toBeNull();
    expect(hits.map((x) => x.path)).toEqual(['/api/tags']);
    expect(hits[0]!.auth).toBeUndefined();

    // The fallback is configured on the employee but not allowed by the default policy: denied
    // before anything is sent.
    hits.length = 0;
    const fallback = await verified({
      agentId: ada.id,
      agentVersion: ada.version,
      route: ROUTES.missingLocal,
      policyVersion: 0,
    });
    expect(fallback.outcome).toMatchObject({ status: 'policyDenied', code: 'route_not_allowed' });
    expect(fallback.requestsSent).toBe(0);
    expect(hits).toEqual([]);
  });

  it('reports a model the endpoint does not list, and a missing model list, as unsupported', async () => {
    await alice
      .put(
        `/v1/companies/${p.company}/execution-policy`,
        {
          allowedTools: ['task_details'],
          allowedModelRoutes: [
            ROUTES.local,
            ROUTES.keyed,
            ROUTES.open,
            ROUTES.nolist,
            ROUTES.absent,
          ],
          maxSteps: 3,
          maxToolCalls: 2,
          maxTotalTokens: 50_000,
          maxDurationSeconds: 120,
        },
        ifm(0),
      )
      .expect(200);
    const ben = await hire('ben', [ROUTES.open, ROUTES.absent, ROUTES.nolist]);
    ids.ben = ben.id;
    const pol = await policy();
    const base = {
      agentId: ben.id,
      agentVersion: ben.version,
      policyVersion: pol.version,
    };
    const ok = await verified({
      ...base,
      route: ROUTES.open,
      endpointVersion: endpoints.open!.version,
    });
    expect(ok.outcome).toMatchObject({ status: 'observed', operation: 'listModels' });
    expect(ok.price).toEqual({ kind: 'zero', local: false });
    const absent = await verified({
      ...base,
      route: ROUTES.absent,
      endpointVersion: endpoints.open!.version,
    });
    expect(absent.outcome).toMatchObject({ status: 'unsupported', httpStatus: 200 });
    const nolist = await verified({
      ...base,
      route: ROUTES.nolist,
      endpointVersion: endpoints.nolist!.version,
    });
    expect(nolist.outcome).toMatchObject({ status: 'unsupported', httpStatus: 404 });
  });

  it('refuses stale employee, policy and endpoint versions and sends nothing', async () => {
    const pol = await policy();
    const ben = await agentNow(ids.ben!);
    const good = {
      agentId: ben.id,
      agentVersion: ben.version,
      route: ROUTES.open,
      policyVersion: pol.version,
      endpointVersion: endpoints.open!.version,
    };
    hits.length = 0;
    const stale = async (body: Record<string, unknown>) => {
      const r = await verify(body).expect(412);
      expect(r.body.code).toBe('precondition_failed');
    };
    await stale({ ...good, agentVersion: ben.version + 1 });
    await stale({ ...good, policyVersion: pol.version + 1 });
    await stale({ ...good, endpointVersion: endpoints.open!.version + 1 });
    expect(hits).toEqual([]);
    // A route the employee does not have, and an unknown employee.
    await verify({ ...good, route: ROUTES.keyed }).expect(400);
    await verify({ ...good, agentId: randomUUID() }).expect(404);
    // Strict input.
    await verify({ ...good, extra: true }).expect(400);
    await verify({ ...good, route: 'not a route' }).expect(400);
  });

  it('keeps ordered fallback: the preferred route first, then allowed fallbacks only', async () => {
    const cy = await hire('cyd', [ROUTES.open, ROUTES.local]);
    const moved = Agent.parse(
      (
        await alice
          .patch(
            `/v1/agents/${cy.id}`,
            { modelRoutes: [ROUTES.local, ROUTES.open] },
            ifm(cy.version),
          )
          .expect(200)
      ).body,
    );
    expect(moved.modelRoutes).toEqual([ROUTES.local, ROUTES.open]);
    expect(moved.modelRoute).toBe(ROUTES.local);
    // The old version is stale for both a route edit and a verification.
    await alice
      .patch(`/v1/agents/${cy.id}`, { modelRoutes: [ROUTES.open] }, ifm(cy.version))
      .expect(412);
    const pol = await policy();
    await verify({
      agentId: cy.id,
      agentVersion: cy.version,
      route: ROUTES.local,
      policyVersion: pol.version,
    }).expect(412);
    const r = await verified({
      agentId: cy.id,
      agentVersion: moved.version,
      route: ROUTES.local,
      policyVersion: pol.version,
    });
    expect(r.outcome.status).toBe('observed');
  });

  it('rotating the credential invalidates the earlier verification', async () => {
    // Without a credential the endpoint refuses: authRequired, distinct from unreachable.
    const dex = await hire('dex', [ROUTES.keyed]);
    ids.dex = dex.id;
    const pol = await policy();
    const req = () => ({
      agentId: dex.id,
      agentVersion: dex.version,
      route: ROUTES.keyed,
      policyVersion: pol.version,
      endpointVersion: endpoints.keyed!.version,
    });
    const noKey = await verified(req());
    expect(noKey.outcome.status).toBe('authRequired');
    expect(noKey.requestsSent).toBe(1);
    expect(noKey.price).toEqual({
      kind: 'configured',
      promptPer1kMicros: 150,
      completionPer1kMicros: 600,
    });

    await alice
      .put(`/v1/companies/${p.company}/secrets/MODEL_KEY`, { value: KEY_V1 }, h)
      .expect(201);
    endpoints.keyed = ModelEndpoint.parse(
      (
        await alice
          .patch(
            `/v1/model-endpoints/${endpoints.keyed!.id}`,
            { credentialRef: 'vault:MODEL_KEY' },
            ifm(endpoints.keyed!.version),
          )
          .expect(200)
      ).body,
    );
    // The endpoint changed: the old receipt is no longer current.
    let list = await receipts();
    let mine = list.items.find((i) => i.agentId === dex.id && i.route === ROUTES.keyed)!;
    expect(mine.current).toBe(false);
    expect(mine.staleReason).toMatch(/endpoint changed/);

    hits.length = 0;
    const ok = await verified(req());
    expect(ok.outcome.status).toBe('observed');
    expect(ok.checked).toMatchObject({ credentialRef: 'vault:MODEL_KEY', credentialRevision: 1 });
    expect(hits[0]!.auth).toBe(`Bearer ${KEY_V1}`);
    list = await receipts();
    mine = list.items.find((i) => i.agentId === dex.id && i.route === ROUTES.keyed)!;
    expect(mine.current).toBe(true);
    expect(mine.outcome.status).toBe('observed');

    // Rotate the key: same reference, new revision. The receipt stops being current.
    await alice
      .put(`/v1/companies/${p.company}/secrets/MODEL_KEY`, { value: KEY_V2 }, ifm(1))
      .expect(200);
    accepted = KEY_V2;
    list = await receipts();
    mine = list.items.find((i) => i.agentId === dex.id && i.route === ROUTES.keyed)!;
    expect(mine.current).toBe(false);
    expect(mine.staleReason).toBe('The credential changed after this check.');
    expect(mine.checked.credentialRevision).toBe(1);
    const again = await verified({ ...req(), endpointVersion: endpoints.keyed!.version });
    expect(again.outcome.status).toBe('observed');
    expect(again.checked.credentialRevision).toBe(2);
    expect(hits.at(-1)!.auth).toBe(`Bearer ${KEY_V2}`);
  });

  it('auditors read receipts; they cannot run a check', async () => {
    const list = await receipts(carol);
    expect(list.items.length).toBeGreaterThan(0);
    for (const item of list.items) expect(JSON.stringify(item)).not.toContain(KEY_V1);
    const ada = await agentNow(ids.ada!);
    await verify(
      { agentId: ada.id, agentVersion: ada.version, route: ROUTES.local, policyVersion: 1 },
      carol,
    ).expect(403);
  });
});
