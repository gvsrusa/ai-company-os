import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, ModelEndpoint } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 07a follow-up — negative cases for retention consent on stored completions
 * (docs/design/cowork/BATCH3.md "Batch 2 follow-ups"). Raw POST/PATCH without acknowledgement,
 * a forged prior value, an acknowledgement for another company, destination or revision, stale
 * versions, the wrong role and another tenant. Each refusal leaves the row and the change audit
 * unchanged. Real PostgreSQL under app_runtime and real Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let otherCompany: string;
const URL_A = 'https://llm-a.example.com/v1';
const URL_B = 'https://llm-b.example.com/v1';
const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const ack = (baseUrl: string, reviewedVersion: number | null, companyId = p.company) => ({
  acknowledged: true,
  companyId,
  baseUrl,
  reviewedVersion,
});
const fields = { baseUrl: URL_A, pricePer1kPromptMicros: 0, pricePer1kCompletionMicros: 0 };
const post = (who: ApiClient, body: Record<string, unknown>, headers = h, company = p.company) =>
  who.post(`/v1/companies/${company}/model-endpoints`, { ...fields, ...body }, headers);
const auditCount = async (id: string) =>
  Number(
    (
      await db.su.query<{ n: string }>(
        `SELECT count(*) AS n FROM audit_events WHERE resource_id = $1`,
        [id],
      )
    ).rows[0]!.n,
  );
const row = async (id: string) =>
  (
    await db.su.query<{ store: boolean; version: number; base_url: string }>(
      `SELECT store_completions AS store, version, base_url FROM model_endpoints WHERE id = $1`,
      [id],
    )
  ).rows[0]!;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `cowork-store-consent-sec-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'cowork-store-consent-sec');
  const bobTenant = await createTenant(bob, 'cowork-store-consent-sec-b');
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
  otherCompany = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { name: 'Second Co', slug: 'second-co' })
      .expect(201)
  ).body.id;
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('raw create', () => {
  it('refuses storage without an acknowledgement and writes nothing', async () => {
    const r = await post(alice, { alias: 'no-ack', storeCompletions: true }).expect(400);
    expect(r.body.errors).toEqual([expect.objectContaining({ path: 'retentionAcknowledgement' })]);
    const n = await db.su.query(`SELECT 1 FROM model_endpoints WHERE alias = 'no-ack'`);
    expect(n.rowCount).toBe(0);
  });

  it('refuses a malformed, mismatched or unused acknowledgement', async () => {
    const bad: [string, Record<string, unknown>][] = [
      ['not-true', { ...ack(URL_A, null), acknowledged: false }],
      ['actor-key', { ...ack(URL_A, null), actorId: randomUUID() }],
      ['other-url', ack(URL_B, null)],
      ['other-company', ack(URL_A, null, otherCompany)],
      ['other-tenant', ack(URL_A, null, bp.company)],
      ['has-version', ack(URL_A, 1)],
      ['string', 'yes' as unknown as Record<string, unknown>],
    ];
    for (const [alias, a] of bad)
      await post(alice, { alias, storeCompletions: true, retentionAcknowledgement: a }).expect(400);
    // An acknowledgement without storage is refused rather than recorded.
    await post(alice, { alias: 'unused', retentionAcknowledgement: ack(URL_A, null) }).expect(400);
    const n = await db.su.query(`SELECT 1 FROM model_endpoints WHERE company_id = $1`, [p.company]);
    expect(n.rowCount).toBe(0);
  });

  it('keeps role and tenant checks ahead of consent', async () => {
    const body = {
      alias: 'roles',
      storeCompletions: true,
      retentionAcknowledgement: ack(URL_A, null),
    };
    await post(dave, body).expect(403);
    await post(carol, body).expect(403);
    await post(bob, body, bh).expect(404);
    await post(client(api.server), body).expect(401);
  });
});

describe('raw edit', () => {
  let id: string;
  let path: string;
  beforeAll(async () => {
    id = ModelEndpoint.parse((await post(alice, { alias: 'edited' }).expect(201)).body).id;
    path = `/v1/model-endpoints/${id}`;
  });

  it('derives the prior setting from the row, not from anything the client sends', async () => {
    const before = await auditCount(id);
    const r = await alice.patch(path, { storeCompletions: true }, ifm(1)).expect(400);
    expect(r.body.errors).toEqual([expect.objectContaining({ path: 'retentionAcknowledgement' })]);
    // A forged "was already stored" hint is not part of the contract.
    await alice
      .patch(path, { storeCompletions: true, previousStoreCompletions: true }, ifm(1))
      .expect(400);
    await alice.patch(path, { storeCompletions: true, wasStored: true }, ifm(1)).expect(400);
    expect(await row(id)).toMatchObject({ store: false, version: 1 });
    expect(await auditCount(id)).toBe(before);
  });

  it('binds the acknowledgement to the company, destination and reviewed revision', async () => {
    await alice
      .patch(
        path,
        { storeCompletions: true, retentionAcknowledgement: ack(URL_A, 1, otherCompany) },
        ifm(1),
      )
      .expect(400);
    await alice
      .patch(path, { storeCompletions: true, retentionAcknowledgement: ack(URL_B, 1) }, ifm(1))
      .expect(400);
    // A stale revision: the acknowledgement names a version other than the one being changed.
    const stale = await alice
      .patch(path, { storeCompletions: true, retentionAcknowledgement: ack(URL_A, 2) }, ifm(1))
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    // A stale If-Match is refused before consent is considered.
    await alice
      .patch(path, { storeCompletions: true, retentionAcknowledgement: ack(URL_A, 1) }, ifm(9))
      .expect(412);
    await alice.patch(path, { storeCompletions: true }, h).expect(428);
    expect(await row(id)).toMatchObject({ store: false, version: 1 });
    // The matching one succeeds, and an acknowledgement from an earlier revision cannot be reused.
    await alice
      .patch(path, { storeCompletions: true, retentionAcknowledgement: ack(URL_A, 1) }, ifm(1))
      .expect(200);
    await alice
      .patch(path, { baseUrl: URL_B, retentionAcknowledgement: ack(URL_B, 1) }, ifm(2))
      .expect(412);
    expect(await row(id)).toMatchObject({ store: true, version: 2, base_url: URL_A });
  });

  it('keeps role and tenant checks ahead of consent', async () => {
    const body = { storeCompletions: false };
    await dave.patch(path, body, ifm(2)).expect(403);
    await carol.patch(path, body, ifm(2)).expect(403);
    await bob.patch(path, body, ifm(2, bh)).expect(404);
    await client(api.server).patch(path, body, ifm(2)).expect(401);
    expect(await row(id)).toMatchObject({ store: true, version: 2 });
  });
});
