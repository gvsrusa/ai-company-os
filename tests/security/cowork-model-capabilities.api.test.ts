import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, MemberList, ModelCapabilityList } from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 08 security (ADR-0225): only active owners and admins declare or qualify; every active
 * member reads; another tenant, a suspended member, a foreign company id and stale revisions are
 * refused, and a refused request sends nothing to the provider. RLS is checked directly as
 * app_runtime. A local responder counts requests (Ollama stand-in).
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member, suspended and reinstated below
let bob: ApiClient; // another tenant's owner
let p: Portfolio;
let bp: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let responder: Server;
let hits = 0;
const ids: Record<string, string> = {};
const ROUTE = 'ollama:qwen3:4b';

const capPath = (company = p.company) => `/v1/companies/${company}/model-capabilities`;
const qualPath = (company = p.company) => `/v1/companies/${company}/model-qualifications`;
const declaration = (extra: Record<string, unknown> = {}) => ({
  route: ROUTE,
  expectedRevision: 0,
  inputModalities: ['text'],
  ...extra,
});
const qualification = (extra: Record<string, unknown> = {}) => ({
  route: ROUTE,
  operation: 'chat',
  reasoning: null,
  location: { kind: 'platform' },
  declarationRevision: null,
  endpointVersion: null,
  policyVersion: 0,
  maxChargeMicros: 0,
  ...extra,
});
const count = async (table: string) =>
  (await db.su.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}

beforeAll(async () => {
  responder = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          message: { role: 'assistant', content: 'ready' },
          prompt_eval_count: 1,
          eval_count: 1,
        }),
      );
    });
  });
  await new Promise<void>((r) => responder.listen(0, '127.0.0.1', r));
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: `cowork-capabilities-sec-${randomUUID()}`,
    env: { OLLAMA_URL: `http://127.0.0.1:${(responder.address() as AddressInfo).port}` },
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cowork-capabilities-sec');
  bobTenant = await createTenant(bob, 'cowork-capabilities-sec-b');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': bobTenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
  await new Promise((r) => responder?.close(r));
});

describe('roles', () => {
  it('members and auditors read; only owners and admins declare or qualify', async () => {
    for (const who of [carol, dave])
      ModelCapabilityList.parse((await who.get(capPath(), h).expect(200)).body);
    for (const who of [carol, dave]) {
      await who.post(capPath(), declaration(), h).expect(403);
      await who.post(qualPath(), qualification(), h).expect(403);
    }
    expect(hits).toBe(0);
    expect(await count('model_capability_declarations')).toBe(0);
    expect(await count('model_qualification_observations')).toBe(0);
    await alice.post(capPath(), declaration(), h).expect(201);
    await alice.post(qualPath(), qualification({ declarationRevision: 1 }), h).expect(201);
    expect(hits).toBe(1);
  });
});

describe('tenant and company scope', () => {
  it('another tenant cannot read or write, and a foreign company id is not found', async () => {
    await bob.get(capPath(), bh).expect(404);
    await bob.post(capPath(), declaration(), bh).expect(404);
    await bob.post(qualPath(), qualification(), bh).expect(404);
    // Alice's tenant with Bob's company id: not found, nothing sent or written.
    await alice.get(capPath(bp.company), h).expect(404);
    await alice.post(qualPath(bp.company), qualification(), h).expect(404);
    await alice.post(capPath(bp.company), declaration(), h).expect(404);
    expect(hits).toBe(1);
    // Bob's own list shows none of Alice's routes' evidence.
    const mine = ModelCapabilityList.parse(
      (await bob.get(capPath(bp.company), bh).expect(200)).body,
    );
    expect(mine.items.every((i) => i.history.length === 0 && i.declaration === null)).toBe(true);
  });

  it('RLS: another tenant reads no rows; a member cannot insert; nobody impersonates', async () => {
    const other = await asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: bobTenant }, (c) =>
      c.query(`SELECT 1 FROM model_qualification_observations`),
    );
    expect(other.rows).toHaveLength(0);
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.dave, tenantId: tenant }, (c) =>
        c.query(
          `INSERT INTO model_capability_declarations (tenant_id, company_id, route, revision, input_modalities, declared_by)
           VALUES ($1,$2,'ollama:x',1,'{text}',$3)`,
          [tenant, p.company, ids.dave],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // An owner cannot record a declaration as somebody else.
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: tenant }, (c) =>
        c.query(
          `INSERT INTO model_capability_declarations (tenant_id, company_id, route, revision, input_modalities, declared_by)
           VALUES ($1,$2,'ollama:x',1,'{text}',$3)`,
          [tenant, p.company, ids.dave],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('versions and input', () => {
  it('stale declaration, policy and endpoint revisions are refused before anything is sent', async () => {
    await alice.post(capPath(), declaration(), h).expect(412);
    await alice.post(qualPath(), qualification(), h).expect(412); // declaration is now 1
    await alice
      .post(qualPath(), qualification({ declarationRevision: 1, policyVersion: 3 }), h)
      .expect(412);
    await alice
      .post(qualPath(), qualification({ declarationRevision: 1, endpointVersion: 1 }), h)
      .expect(412);
    await alice
      .post(qualPath(), qualification({ declarationRevision: 1, maxChargeMicros: 5 }), h)
      .expect(412);
    expect(hits).toBe(1);
  });

  it('strict input: unknown keys, a fallback flag and malformed values are refused', async () => {
    for (const body of [
      qualification({ declarationRevision: 1, fallback: true }),
      qualification({ declarationRevision: 1, operation: 'listModels' }),
      qualification({ declarationRevision: 1, location: { kind: 'elsewhere' } }),
      qualification({ declarationRevision: 1, maxChargeMicros: -1 }),
      qualification({ declarationRevision: 1, route: 'Not A Route' }),
    ])
      await alice.post(qualPath(), body, h).expect(400);
    for (const body of [
      declaration({ expectedRevision: 1, inputModalities: ['image'] }),
      declaration({ expectedRevision: 1, reasoningLevels: ['extreme'] }),
      declaration({ expectedRevision: 1, declaredBy: ids.dave }),
    ])
      await alice.post(capPath(), body, h).expect(400);
    await alice
      .post(
        qualPath(),
        qualification({
          declarationRevision: 1,
          location: { kind: 'workerPool', workerPoolId: randomUUID() },
        }),
        h,
      )
      .expect(400);
    expect(hits).toBe(1);
  });
});

describe('membership state', () => {
  it('a suspended member reads nothing until reinstated', async () => {
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    expect([403, 404]).toContain((await dave.get(capPath(), h)).status);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(capPath(), h).expect(200);
  });
});
