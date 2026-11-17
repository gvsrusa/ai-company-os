import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0028_interface_protocols (LIF-011; ADR-0044): interfaces may be AsyncAPI or JSON Schema event
 * contracts besides OpenAPI; existing interfaces stay OpenAPI and no interface's protocol can
 * change.
 */
let db: TestDatabase;
let a: Seeded;
const ids: Record<string, string> = {};
const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
async function one(sqlText: string, params: unknown[]): Promise<string> {
  return (await db.su.query<{ id: string }>(sqlText + ' RETURNING id', params)).rows[0]!.id;
}
const iface = (slug: string, protocol?: string) =>
  protocol
    ? one(
        `INSERT INTO interfaces (tenant_id, company_id, application_id, slug, name, protocol) VALUES ($1,$2,$3,$4,$4,$5)`,
        [a.tenantId, a.companyId, ids.app, slug, protocol],
      )
    : one(
        `INSERT INTO interfaces (tenant_id, company_id, application_id, slug, name) VALUES ($1,$2,$3,$4,$4)`,
        [a.tenantId, a.companyId, ids.app, slug],
      );

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'protocols');
  ids.project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P')`,
    [a.tenantId, a.companyId],
  );
  ids.product = await one(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'commerce','Commerce')`,
    [a.tenantId, a.companyId],
  );
  ids.app = await one(
    `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'commerce-api','C')`,
    [a.tenantId, a.companyId, ids.product, ids.project],
  );
});
afterAll(async () => db.drop());

describe('0028 interface protocols', () => {
  it('defaults to openapi and admits asyncapi and json_schema_event only', async () => {
    const legacy = await iface('legacy-api');
    const events = await iface('order-events', 'asyncapi');
    const event = await iface('order-created', 'json_schema_event');
    const rows = await db.su.query<{ id: string; protocol: string }>(
      `SELECT id, protocol FROM interfaces WHERE id = ANY($1)`,
      [[legacy, events, event]],
    );
    expect(Object.fromEntries(rows.rows.map((r) => [r.id, r.protocol]))).toEqual({
      [legacy]: 'openapi',
      [events]: 'asyncapi',
      [event]: 'json_schema_event',
    });
    expect(await code(iface('grpc-api', 'grpc'))).toBe('23514');
    expect(await code(iface('swagger-api', 'OPENAPI'))).toBe('23514');
  });

  it('the protocol never changes, whoever asks', async () => {
    const id = await iface('fixed-api', 'asyncapi');
    expect(
      await code(db.su.query(`UPDATE interfaces SET protocol = 'openapi' WHERE id = $1`, [id])),
    ).toBe('42501');
    // Other columns stay updatable by the roles that had the privilege.
    await db.su.query(`UPDATE interfaces SET name = 'Renamed' WHERE id = $1`, [id]);
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await code(c.query(`UPDATE interfaces SET protocol = 'openapi' WHERE id = $1`, [id])),
      ).toBe('42501');
    });
  });
});
