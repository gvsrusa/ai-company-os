import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelEndpoint } from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 07a follow-up — retention consent for stored completions in the native API
 * (docs/design/cowork/BATCH3.md "Batch 2 follow-ups", ADR-0088 addendum). Real PostgreSQL under
 * app_runtime and real Keycloak tokens. The acknowledgement is required on create-with-storage,
 * false→true and a destination change while storing, and once for rows turned on before it was
 * recorded; it is bound to actor, company, destination and reviewed revision and recorded in the
 * change audit. Default-off, disable, version checks and idempotent replay are unchanged.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let p: Portfolio;
let h: Record<string, string>;
let aliceId: string;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const URL_A = 'https://llm-a.example.com/v1';
const URL_B = 'https://llm-b.example.com/v1';
const ack = (baseUrl: string, reviewedVersion: number | null, companyId = p.company) => ({
  acknowledged: true,
  companyId,
  baseUrl,
  reviewedVersion,
});
const create = (alias: string, extra: Record<string, unknown> = {}, headers = h) =>
  alice.post(
    `/v1/companies/${p.company}/model-endpoints`,
    {
      alias,
      baseUrl: URL_A,
      pricePer1kPromptMicros: 0,
      pricePer1kCompletionMicros: 0,
      ...extra,
    },
    headers,
  );
const acks = async (id: string) =>
  (
    await db.su.query<{ action: string; actor: string; a: Record<string, unknown> | null }>(
      `SELECT action, actor_id::text AS actor, event_metadata->'retentionAcknowledgement' AS a
         FROM audit_events WHERE resource_id = $1 ORDER BY created_at, id`,
      [id],
    )
  ).rows;

const marker = async (id: string) =>
  (
    await db.su.query<{ store: boolean; marker: string | null }>(
      `SELECT store_completions AS store, retention_ack_base_url AS marker FROM model_endpoints WHERE id = $1`,
      [id],
    )
  ).rows[0];

/** Turns storage on the way a pre-07a write did: as the owner, with no acknowledgement. */
const legacyOn = (id: string) =>
  asRuntime(db.runtimeUrl, { userId: aliceId, tenantId: h['X-Tenant-Id'] }, async (c) => {
    const r = await c.query(`UPDATE model_endpoints SET store_completions = true WHERE id = $1`, [
      id,
    ]);
    expect(r.rowCount).toBe(1);
    await c.query('COMMIT');
  });

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `cowork-store-consent-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'cowork-store-consent');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  aliceId = (await alice.get('/v1/me').expect(200)).body.id;
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('retention consent for stored completions', () => {
  it('stays off by default and needs no acknowledgement then', async () => {
    const e = ModelEndpoint.parse((await create('plain').expect(201)).body);
    expect(e).toMatchObject({ storeCompletions: false, version: 1 });
    expect((await acks(e.id)).map((r) => r.a)).toEqual([null]);
  });

  it('records the acknowledgement on create with storage, bound to actor, company and destination', async () => {
    const e = ModelEndpoint.parse(
      (
        await create('stored', {
          storeCompletions: true,
          retentionAcknowledgement: ack(URL_A, null),
        }).expect(201)
      ).body,
    );
    expect(e).toMatchObject({ storeCompletions: true, version: 1 });
    const rows = await acks(e.id);
    expect(rows).toEqual([
      {
        action: 'model_endpoint.created',
        actor: aliceId,
        a: {
          actorId: aliceId,
          companyId: p.company,
          baseUrl: URL_A,
          reviewedVersion: null,
          reason: 'create',
          resultingVersion: 1,
        },
      },
    ]);
  });

  it('enables, edits, moves, disables and re-enables with the acknowledgements each step needs', async () => {
    const e = ModelEndpoint.parse((await create('lifecycle').expect(201)).body);
    const path = `/v1/model-endpoints/${e.id}`;
    // false → true needs one, bound to the reviewed revision.
    await alice.patch(path, { storeCompletions: true }, ifm(1)).expect(400);
    const on = ModelEndpoint.parse(
      (
        await alice
          .patch(path, { storeCompletions: true, retentionAcknowledgement: ack(URL_A, 1) }, ifm(1))
          .expect(200)
      ).body,
    );
    expect(on).toMatchObject({ storeCompletions: true, version: 2 });
    // An ordinary edit that keeps storage and destination needs none.
    const priced = ModelEndpoint.parse(
      (await alice.patch(path, { pricePer1kPromptMicros: 5 }, ifm(2)).expect(200)).body,
    );
    expect(priced).toMatchObject({ storeCompletions: true, pricePer1kPromptMicros: 5, version: 3 });
    // So does resubmitting the whole form with storage still on.
    await alice
      .patch(path, { baseUrl: URL_A, storeCompletions: true, pricePer1kPromptMicros: 6 }, ifm(3))
      .expect(200);
    // Moving stored calls to another destination needs a new one for that destination.
    await alice.patch(path, { baseUrl: URL_B }, ifm(4)).expect(400);
    await alice
      .patch(path, { baseUrl: URL_B, retentionAcknowledgement: ack(URL_A, 4) }, ifm(4))
      .expect(400);
    const moved = ModelEndpoint.parse(
      (
        await alice
          .patch(path, { baseUrl: URL_B, retentionAcknowledgement: ack(URL_B, 4) }, ifm(4))
          .expect(200)
      ).body,
    );
    expect(moved).toMatchObject({ baseUrl: URL_B, storeCompletions: true, version: 5 });
    // Disabling needs none; an acknowledgement with storage off is refused.
    await alice
      .patch(path, { storeCompletions: false, retentionAcknowledgement: ack(URL_B, 5) }, ifm(5))
      .expect(400);
    await alice.patch(path, { storeCompletions: false }, ifm(5)).expect(200);
    // Moving a non-storing endpoint needs none either.
    await alice.patch(path, { baseUrl: URL_A }, ifm(6)).expect(200);
    // Re-enabling needs a fresh one, even though one was given for this URL before.
    await alice.patch(path, { storeCompletions: true }, ifm(7)).expect(400);
    await alice
      .patch(path, { storeCompletions: true, retentionAcknowledgement: ack(URL_A, 7) }, ifm(7))
      .expect(200);

    const rows = (await acks(e.id)).filter((r) => r.a);
    expect(
      rows.map((r) => [r.a!.reason, r.a!.baseUrl, r.a!.reviewedVersion, r.a!.resultingVersion]),
    ).toEqual([
      ['enable', URL_A, 1, 2],
      ['destination', URL_B, 4, 5],
      ['enable', URL_A, 7, 8],
    ]);
    expect(rows.every((r) => r.actor === aliceId && r.a!.actorId === aliceId)).toBe(true);
  });

  it('refuses storage turned on without the consent marker (0206); the API writes and clears it', async () => {
    const e = ModelEndpoint.parse((await create('legacy').expect(201)).body);
    // A pre-07a style write (owner, no acknowledgement) is refused by the database itself.
    await expect(legacyOn(e.id)).rejects.toMatchObject({ code: '23514' });
    // A marker for another destination does not count either.
    await expect(
      asRuntime(db.runtimeUrl, { userId: aliceId, tenantId: h['X-Tenant-Id'] }, (c) =>
        c.query(
          `UPDATE model_endpoints SET store_completions = true, retention_ack_base_url = $2 WHERE id = $1`,
          [e.id, URL_B],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await marker(e.id)).toEqual({ store: false, marker: null });
    const path = `/v1/model-endpoints/${e.id}`;
    const on = ModelEndpoint.parse(
      (
        await alice
          .patch(path, { storeCompletions: true, retentionAcknowledgement: ack(URL_A, 1) }, ifm(1))
          .expect(200)
      ).body,
    );
    expect(await marker(e.id)).toEqual({ store: true, marker: URL_A });
    const moved = ModelEndpoint.parse(
      (
        await alice
          .patch(
            path,
            { baseUrl: URL_B, retentionAcknowledgement: ack(URL_B, on.version) },
            ifm(on.version),
          )
          .expect(200)
      ).body,
    );
    expect(await marker(e.id)).toEqual({ store: true, marker: URL_B });
    await alice.patch(path, { storeCompletions: false }, ifm(moved.version)).expect(200);
    expect(await marker(e.id)).toEqual({ store: false, marker: null });
    const rows = (await acks(e.id)).filter((r) => r.a);
    expect(rows.map((r) => r.a!.reason)).toEqual(['enable', 'destination']);
  });

  it('replays a lost create response without a second write or acknowledgement', async () => {
    const key = randomUUID();
    const body = { storeCompletions: true, retentionAcknowledgement: ack(URL_A, null) };
    const first = await create('replayed', body, { ...h, 'Idempotency-Key': key }).expect(201);
    const again = await create('replayed', body, { ...h, 'Idempotency-Key': key }).expect(201);
    expect(again.body).toEqual(first.body);
    expect((await acks(first.body.id)).length).toBe(1);
    // A different acknowledgement under the same key is a different request.
    await create(
      'replayed',
      { storeCompletions: true, retentionAcknowledgement: ack(URL_B, null) },
      { ...h, 'Idempotency-Key': key },
    ).expect(422);
  });

  it('refuses a retried edit whose response was lost, leaving one recorded change', async () => {
    const e = ModelEndpoint.parse((await create('retried').expect(201)).body);
    const path = `/v1/model-endpoints/${e.id}`;
    const body = { storeCompletions: true, retentionAcknowledgement: ack(URL_A, 1) };
    await alice.patch(path, body, ifm(1)).expect(200);
    await alice.patch(path, body, ifm(1)).expect(412);
    const rows = (await acks(e.id)).filter((r) => r.a);
    expect(rows.length).toBe(1);
  });
});
