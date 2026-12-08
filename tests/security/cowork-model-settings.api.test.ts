import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  InvitationCreated,
  MemberList,
  ModelEndpoint,
  ModelRouteVerificationResult,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 07a — who may verify a model route, where a check may go, and what it never discloses
 * (docs/design/cowork/BATCH2.md "07a"). Real PostgreSQL (RLS), real Keycloak tokens and a real
 * vault keyring. A controlled local responder counts every request, so a policy denial is shown
 * to send nothing; it echoes the Authorization header it receives back in an error body, so a
 * leaked key would surface in the API's answer, receipt, outbox or logs.
 */
/** The env: namespace of a tenant (ADR-0028), as the API checks it. */
const tenantSecretPrefix = (t: string) => `T_${t.replace(/-/g, '').toUpperCase()}_`;
const K1 = randomBytes(32).toString('base64');
const SECRET = `sk-PLAINTEXT-${randomBytes(9).toString('hex')}`;
const ENV_SECRET = `env-PLAINTEXT-${randomBytes(9).toString('hex')}`;

let db: TestDatabase;
let api: RustTestApi;
let noLoopback: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member, then suspended
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let responder: Server;
let base: string;
const hits: { path: string; auth: string | undefined }[] = [];
const output: string[] = [];
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const ROUTES = {
  echo: 'openai-compatible:echo:m1',
  redirect: 'openai-compatible:redirect:m1',
  badport: 'openai-compatible:badport:m1',
  hang: 'openai-compatible:hang:m1',
  paid: 'openai-compatible:paid:m1',
  free: 'openai-compatible:free:m1',
  envkey: 'openai-compatible:envkey:m1',
};
const path = (company = p.company) => `/v1/companies/${company}/model-route-verifications`;

async function endpoint(alias: string, baseUrl: string, extra: Record<string, unknown> = {}) {
  return ModelEndpoint.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/model-endpoints`,
          {
            alias,
            baseUrl,
            pricePer1kPromptMicros: 0,
            pricePer1kCompletionMicros: 0,
            ...extra,
          },
          h,
        )
        .expect(201)
    ).body,
  );
}
async function hire(slug: string, modelRoutes: string[], workerPoolId: string | null = null) {
  return Agent.parse(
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
            workerPoolId,
          },
          h,
        )
        .expect(201)
    ).body,
  );
}
const eps: Record<string, ModelEndpoint> = {};
const agents: Record<string, Agent> = {};
const body = (agent: Agent, route: string, endpointVersion: number | null = 1) => ({
  agentId: agent.id,
  agentVersion: agent.version,
  route,
  policyVersion: 1,
  endpointVersion,
});

beforeAll(async () => {
  responder = createServer((req, res) => {
    const url = req.url ?? '';
    hits.push({ path: url, auth: req.headers.authorization });
    if (url.startsWith('/hang/')) return; // never answers
    if (url.startsWith('/redirect/')) {
      res.writeHead(302, { location: `${base}/target/v1/models` });
      return res.end();
    }
    res.writeHead(url.startsWith('/echo/') ? 500 : 200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        url.startsWith('/echo/')
          ? { error: `echo ${req.headers.authorization ?? ''}` }
          : { data: [{ id: 'm1' }] },
      ),
    );
  });
  await new Promise<void>((r) => responder.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(responder.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  const onOutput = (line: string) => output.push(line);
  // The tenant id is known only after creation; the env-referenced key is set for a restart.
  api = await startRustApi(db, {
    taskQueue: `cowork-models-sec-${randomUUID()}`,
    onOutput,
    env: {
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: K1,
      ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
      OLLAMA_URL: base,
    },
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cowork-models-sec');
  bobTenant = await createTenant(bob, 'cowork-models-sec-b');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': bobTenant };
  // An env: reference in this organization's namespace, readable by a restarted process.
  const envName = `${tenantSecretPrefix(tenant)}MODEL`;
  await api.close();
  api = await startRustApi(db, {
    taskQueue: `cowork-models-sec-${randomUUID()}`,
    onOutput,
    env: {
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: K1,
      ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
      OLLAMA_URL: base,
      [envName]: ENV_SECRET,
    },
  });
  noLoopback = await startRustApi(db, {
    taskQueue: `cowork-models-sec-${randomUUID()}`,
    onOutput,
    env: { ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'false', OLLAMA_URL: base },
  });
  for (const who of [
    'alice@alpha.test',
    'carol@alpha.test',
    'dave@alpha.test',
    'bob@beta.test',
  ] as const) {
    const c = client(api.server, who);
    if (who === 'alice@alpha.test') alice = c;
    if (who === 'carol@alpha.test') carol = c;
    if (who === 'dave@alpha.test') dave = c;
    if (who === 'bob@beta.test') bob = c;
  }

  await alice.put(`/v1/companies/${p.company}/secrets/MODEL_KEY`, { value: SECRET }, h).expect(201);
  eps.echo = await endpoint('echo', `${base}/echo/v1`, { credentialRef: 'vault:MODEL_KEY' });
  eps.redirect = await endpoint('redirect', `${base}/redirect/v1`);
  eps.badport = await endpoint('badport', 'http://127.0.0.1:6000/v1');
  eps.hang = await endpoint('hang', `${base}/hang/v1`);
  eps.paid = await endpoint('paid', `${base}/paid/v1`, { pricePer1kPromptMicros: 10 });
  eps.free = await endpoint('free', `${base}/free/v1`);
  eps.envkey = await endpoint('envkey', `${base}/echo/v1`, { credentialRef: `env:${envName}` });
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: Object.values(ROUTES),
        maxSteps: 3,
        maxToolCalls: 2,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
      },
      ifm(0),
    )
    .expect(200);
  agents.eve = await hire('eve', [
    ROUTES.echo,
    ROUTES.redirect,
    ROUTES.badport,
    ROUTES.hang,
    ROUTES.free,
  ]);
  agents.eva = await hire('eva', [ROUTES.envkey]);
  const pool = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Private' }, h)
        .expect(201)
    ).body,
  );
  agents.pia = await hire('pia', [ROUTES.free, ROUTES.paid], pool.id);
});

afterAll(async () => {
  await api?.close();
  await noLoopback?.close();
  await db?.drop();
  await new Promise((r) => responder?.close(r));
});

const verifyAs = (who: ApiClient, b: Record<string, unknown>, headers = h, company = p.company) =>
  who.post(path(company), b, headers);
const result = async (b: Record<string, unknown>, who = alice) =>
  ModelRouteVerificationResult.parse((await verifyAs(who, b).expect(200)).body);

describe('Cowork 07a security: model route verification', () => {
  it('rejects foreign vault: and env: references when an endpoint is saved', async () => {
    const foreignEnv = `env:${tenantSecretPrefix(bobTenant)}MODEL`;
    for (const credentialRef of [foreignEnv, 'vault:NOT_HERE', 'env:PATH', 'sk-raw-key-value']) {
      await alice
        .post(
          `/v1/companies/${p.company}/model-endpoints`,
          {
            alias: `ref-${randomBytes(3).toString('hex')}`,
            baseUrl: `${base}/free/v1`,
            credentialRef,
            pricePer1kPromptMicros: 0,
            pricePer1kCompletionMicros: 0,
          },
          h,
        )
        .expect(400);
    }
    // Bob's vault secret of the same name is not this company's.
    await bob.put(`/v1/companies/${bp.company}/secrets/ONLY_BOB`, { value: 'x' }, bh);
    await alice
      .patch(
        `/v1/model-endpoints/${eps.free!.id}`,
        { credentialRef: 'vault:ONLY_BOB' },
        ifm(eps.free!.version),
      )
      .expect(400);
  });

  it('denies by policy before sending: loopback disabled, bad destination, private paid route', async () => {
    hits.length = 0;
    const off = await noLoopback.as('alice@alpha.test');
    const r = ModelRouteVerificationResult.parse(
      (await off.post(path(), body(agents.eve!, ROUTES.free), h).expect(200)).body,
    );
    expect(r.outcome).toMatchObject({ status: 'policyDenied', code: 'loopback_disabled' });
    expect(r.requestsSent).toBe(0);
    const bad = await result(body(agents.eve!, ROUTES.badport));
    expect(bad.outcome).toMatchObject({ status: 'policyDenied', code: 'destination_not_allowed' });
    expect(bad.requestsSent).toBe(0);
    // Private worker pool: a paid cloud fallback is refused; a free one has no private probe.
    const paid = await result(body(agents.pia!, ROUTES.paid));
    expect(paid.outcome).toMatchObject({ status: 'policyDenied', code: 'pool_paid_route' });
    expect(paid.location).toMatchObject({ kind: 'workerPool' });
    const free = await result(body(agents.pia!, ROUTES.free));
    expect(free.outcome.status).toBe('unavailable');
    expect(free.requestsSent).toBe(0);
    expect(hits).toEqual([]);
  });

  it('never follows a redirect and reports a hanging endpoint as unreachable', async () => {
    hits.length = 0;
    const r = await result(body(agents.eve!, ROUTES.redirect));
    expect(r.outcome.status).toBe('unreachable');
    expect(hits.map((x) => x.path)).toEqual(['/redirect/v1/models']);
    const started = Date.now();
    const hang = await result(body(agents.eve!, ROUTES.hang));
    expect(hang.outcome).toMatchObject({ status: 'unreachable' });
    expect(hang.outcome.status === 'unreachable' && hang.outcome.reason).toMatch(/10 seconds/);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 30_000);

  it('refuses unauthorized callers: member, auditor, other tenant, wrong company, suspended', async () => {
    const b = body(agents.eve!, ROUTES.free);
    hits.length = 0;
    await verifyAs(dave, b).expect(403);
    await verifyAs(carol, b).expect(403);
    await dave.get(path(), h).expect(403); // receipts are audit records
    await verifyAs(bob, b, bh).expect(404);
    await verifyAs(bob, b, h).expect(404);
    await bob.get(path(), h).expect(404);
    // Alice's employee checked through Bob's company: not found, from either side.
    await verifyAs(alice, b, h, bp.company).expect(404);
    await verifyAs(bob, b, bh, bp.company).expect(404);
    await verifyAs(alice, b, h, 'not-a-uuid').expect(400);
    expect(hits).toEqual([]);
    const members = MemberList.parse(
      (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
    );
    const version = members.items.find((m) => m.userId === ids.dave)!.version;
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${version}"` },
      )
      .expect(200);
    await verifyAs(dave, b).expect(404);
    await dave.get(path(), h).expect(404);
  });

  it('never discloses a credential in the answer, receipt, outbox or logs', async () => {
    hits.length = 0;
    const vaulted = await result(body(agents.eve!, ROUTES.echo));
    const env = await result(body(agents.eva!, ROUTES.envkey));
    // The responder did receive the keys (the check is real) and echoed them back.
    expect(hits.map((x) => x.auth)).toEqual([`Bearer ${SECRET}`, `Bearer ${ENV_SECRET}`]);
    for (const r of [vaulted, env]) {
      expect(r.outcome.status).toBe('unreachable');
      expect(JSON.stringify(r)).not.toContain(SECRET);
      expect(JSON.stringify(r)).not.toContain(ENV_SECRET);
    }
    expect(vaulted.checked.credentialRef).toBe('vault:MODEL_KEY');
    const list = JSON.stringify((await alice.get(path(), h).expect(200)).body);
    const audit = await db.su.query<{ m: string }>(
      `SELECT event_metadata::text AS m FROM audit_events WHERE action='model_route.verified'`,
    );
    const outbox = await db.su.query<{ m: string }>(
      `SELECT payload::text AS m FROM outbox_events WHERE event_type='ModelRouteVerified'`,
    );
    expect(audit.rows.length).toBeGreaterThan(0);
    expect(outbox.rows.length).toBe(audit.rows.length);
    const logs = output.join('\n');
    for (const text of [
      list,
      logs,
      ...audit.rows.map((r) => r.m),
      ...outbox.rows.map((r) => r.m),
    ]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(ENV_SECRET);
    }
  });
});
