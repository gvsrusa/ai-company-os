import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  MemberList,
  ModelEndpoint,
  ModelKeyBatch,
  ModelKeyGroupList,
} from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 08b security (ADR-0225 addendum): only active owners and admins change key groups or
 * send checks; every active member reads; another tenant, a suspended member, a foreign or
 * mismatched company id and unauthenticated callers are refused, and a refused request sends
 * nothing. RLS and the immutability guards are checked directly as app_runtime.
 */
const K1 = randomBytes(32).toString('base64');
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
let second: string; // a second company of Alice's tenant
let h: Record<string, string>;
let bh: Record<string, string>;
let responder: Server;
let hits = 0;
let endpoint: ModelEndpoint;
let batch: ModelKeyBatch;
const ids: Record<string, string> = {};

const groups = (company = p.company) => `/v1/companies/${company}/model-key-groups`;
const groupPath = (company = p.company, e = endpoint.id) => `${groups(company)}/${e}`;
const batches = (company = p.company, e = endpoint.id) => `${groupPath(company, e)}/batches`;
const members = (refs = ['vault:KEY_A']) => ({
  expectedRevision: 1,
  members: refs.map((credentialRef) => ({ credentialRef, enabled: true })),
});
const discover = (extra: Record<string, unknown> = {}) => ({
  kind: 'discover',
  groupRevision: 1,
  endpointVersion: 1,
  policyVersion: 0,
  model: null,
  position: null,
  maxTotalChargeMicros: 0,
  ...extra,
});
const idem = (headers: Record<string, string>) => ({
  ...headers,
  'Idempotency-Key': `sec-${randomUUID()}`,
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
      res.end(JSON.stringify({ data: [{ id: 'good' }] }));
    });
  });
  await new Promise<void>((r) => responder.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(responder.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: `cowork-key-groups-sec-${randomUUID()}`,
    env: {
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: K1,
      ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
    },
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cowork-key-groups-sec');
  bobTenant = await createTenant(bob, 'cowork-key-groups-sec-b');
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
  second = (
    await alice
      .post(
        `/v1/tenants/${tenant}/companies`,
        { slug: `second-${randomUUID().slice(0, 8)}`, name: 'Second' },
        h,
      )
      .expect(201)
  ).body.id;
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  await alice
    .put(`/v1/companies/${p.company}/secrets/KEY_A`, { value: `ka-${randomUUID()}` }, h)
    .expect(201);
  await alice
    .put(`/v1/companies/${second}/secrets/KEY_SECOND`, { value: `k2-${randomUUID()}` }, h)
    .expect(201);
  endpoint = ModelEndpoint.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/model-endpoints`,
          {
            alias: 'acme',
            baseUrl: `${base}/acme/v1`,
            pricePer1kPromptMicros: 0,
            pricePer1kCompletionMicros: 0,
          },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(201)
    ).body,
  );
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
  await new Promise((r) => responder?.close(r));
});

describe('roles', () => {
  it('members and auditors read; only owners and admins change groups or send', async () => {
    for (const who of [carol, dave])
      ModelKeyGroupList.parse((await who.get(groups(), h).expect(200)).body);
    for (const who of [carol, dave]) {
      await who.put(groupPath(), { ...members(), expectedRevision: 0 }, h).expect(403);
      await who.post(batches(), discover(), idem(h)).expect(403);
    }
    expect(await count('model_key_groups')).toBe(0);
    await alice.put(groupPath(), { ...members(), expectedRevision: 0 }, h).expect(200);
    for (const who of [carol, dave]) await who.post(batches(), discover(), idem(h)).expect(403);
    expect(hits).toBe(0);
    batch = ModelKeyBatch.parse(
      (await alice.post(batches(), discover(), idem(h)).expect(201)).body,
    );
    expect(hits).toBe(1);
    // Readers see the batch and its attempt.
    for (const who of [carol, dave]) {
      await who.get(`/v1/companies/${p.company}/model-key-batches/${batch.id}`, h).expect(200);
      await who
        .get(`/v1/companies/${p.company}/model-key-attempts/${batch.attempts[0]!.id}`, h)
        .expect(200);
    }
  });

  it('unauthenticated callers are refused', async () => {
    const anon = client(api.server);
    await anon.get(groups(), h).expect(401);
    await anon.post(batches(), discover(), idem(h)).expect(401);
    expect(hits).toBe(1);
  });
});

describe('tenant and company scope', () => {
  it('another tenant cannot read or write; a foreign company id is not found', async () => {
    await bob.get(groups(), bh).expect(404);
    await bob.put(groupPath(), members(), bh).expect(404);
    await bob.post(batches(), discover(), idem(bh)).expect(404);
    await bob.get(`/v1/companies/${p.company}/model-key-batches/${batch.id}`, bh).expect(404);
    await alice.get(groups(bp.company), h).expect(404);
    await alice.post(batches(bp.company), discover(), idem(h)).expect(404);
    const mine = ModelKeyGroupList.parse((await bob.get(groups(bp.company), bh).expect(200)).body);
    expect(mine.items).toEqual([]);
    expect(hits).toBe(1);
  });

  it('same tenant, mismatched company: endpoint, batch, attempt and secret do not cross', async () => {
    await alice.put(groupPath(second), members(), h).expect(404);
    await alice.post(batches(second), discover(), idem(h)).expect(404);
    await alice.get(`/v1/companies/${second}/model-key-batches/${batch.id}`, h).expect(404);
    await alice
      .get(`/v1/companies/${second}/model-key-attempts/${batch.attempts[0]!.id}`, h)
      .expect(404);
    // A secret of the second company is not a reference this company's group may hold.
    const r = await alice.put(groupPath(), members(['vault:KEY_SECOND']), h).expect(400);
    expect(r.body.errors[0].path).toBe('members.0.credentialRef');
    expect(hits).toBe(1);
  });

  it('RLS: another tenant reads no rows; a member cannot insert; nobody impersonates; rows are immutable', async () => {
    for (const t of ['model_key_groups', 'model_key_batches', 'model_key_attempts']) {
      const other = await asRuntime(
        db.runtimeUrl,
        { userId: ids.alice!, tenantId: bobTenant },
        (c) => c.query(`SELECT 1 FROM ${t}`),
      );
      expect(other.rows).toHaveLength(0);
    }
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.dave!, tenantId: tenant }, (c) =>
        c.query(
          `INSERT INTO model_key_groups (tenant_id, company_id, endpoint_id, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$4)`,
          [tenant, second, endpoint.id, ids.dave],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: tenant }, (c) =>
        c.query(
          `INSERT INTO model_key_groups (tenant_id, company_id, endpoint_id, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$4)`,
          [tenant, p.company, endpoint.id, ids.dave],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // A finished attempt cannot be rewritten, even by the person who claimed it.
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: tenant }, (c) =>
        c.query(`UPDATE model_key_attempts SET disposition='ok' WHERE id=$1`, [
          batch.attempts[0]!.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: tenant }, (c) =>
        c.query(`DELETE FROM model_key_attempts WHERE id=$1`, [batch.attempts[0]!.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('versions and input', () => {
  it('stale group, endpoint and policy revisions are refused before anything is sent', async () => {
    await alice.put(groupPath(), { ...members(), expectedRevision: 0 }, h).expect(412);
    await alice.post(batches(), discover({ groupRevision: 2 }), idem(h)).expect(412);
    await alice.post(batches(), discover({ endpointVersion: 2 }), idem(h)).expect(412);
    await alice.post(batches(), discover({ policyVersion: 9 }), idem(h)).expect(412);
    expect(hits).toBe(1);
  });

  it('strict input: unknown keys, values in place of references and malformed batches are refused', async () => {
    for (const body of [
      { ...members(), extra: true },
      {
        expectedRevision: 1,
        members: [{ credentialRef: 'vault:KEY_A', enabled: true, value: 'x' }],
      },
      { expectedRevision: 1, members: [{ credentialRef: 'sk-live-123', enabled: true }] },
      { expectedRevision: 1, members: [{ credentialRef: 'env:KEY_A', enabled: true }] },
      { expectedRevision: 1, members: [] },
      {
        expectedRevision: 1,
        members: Array.from({ length: 9 }, (_, i) => ({
          credentialRef: `vault:KEY_${i}AA`,
          enabled: true,
        })),
      },
    ])
      await alice.put(groupPath(), body, h).expect(400);
    for (const body of [
      discover({ fallback: true }),
      discover({ kind: 'listEverything' }),
      discover({ model: 'good' }),
      discover({ kind: 'testOne', model: 'good', position: null }),
      discover({ kind: 'rotate', model: 'good', position: 1 }),
      discover({ maxTotalChargeMicros: -1 }),
    ])
      await alice.post(batches(), body, idem(h)).expect(400);
    await alice.post(batches(), discover(), h).expect(400); // no Idempotency-Key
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
    expect([403, 404]).toContain((await dave.get(groups(), h)).status);
    expect([403, 404]).toContain(
      (await dave.get(`/v1/companies/${p.company}/model-key-batches/${batch.id}`, h)).status,
    );
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(groups(), h).expect(200);
  });
});
