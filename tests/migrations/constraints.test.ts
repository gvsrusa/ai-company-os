import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, seedTenant, type Seeded, type TestDatabase } from '../support/db.js';

let db: TestDatabase;
let a: Seeded;
let b: Seeded;

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
});
afterAll(async () => db.drop());

const sqlState = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe('schema constraints (M1-07)', () => {
  it('rejects malformed tenant slugs', async () => {
    expect(
      await sqlState(db.su.query(`INSERT INTO tenants (slug, name) VALUES ('Bad_Slug', 'x')`)),
    ).toBe('23514');
    expect(await sqlState(db.su.query(`INSERT INTO tenants (slug, name) VALUES ('ab', 'x')`))).toBe(
      '23514',
    );
  });

  it('enforces company slug uniqueness per tenant but not across tenants', async () => {
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO companies (tenant_id, slug, name) VALUES ($1, 'alpha-co', 'dup')`,
          [a.tenantId],
        ),
      ),
    ).toBe('23505');
    expect(
      await sqlState(
        db.su.query(`INSERT INTO companies (tenant_id, slug, name) VALUES ($1, 'alpha-co', 'ok')`, [
          b.tenantId,
        ]),
      ),
    ).toBeUndefined();
  });

  it('rejects a project whose company belongs to another tenant (composite FK)', async () => {
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1, $2, 'cross', 'x')`,
          [b.tenantId, a.companyId],
        ),
      ),
    ).toBe('23503');
  });

  it('rejects unknown statuses and roles', async () => {
    expect(
      await sqlState(
        db.su.query(`UPDATE companies SET status = 'deleted' WHERE id = $1`, [a.companyId]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(`UPDATE memberships SET role = 'ceo' WHERE tenant_id = $1`, [a.tenantId]),
      ),
    ).toBe('23514');
  });

  it('advances version and updated_at on every update', async () => {
    const before = await db.su.query(`SELECT version, updated_at FROM companies WHERE id = $1`, [
      a.companyId,
    ]);
    await db.su.query(`UPDATE companies SET name = 'Renamed' WHERE id = $1`, [a.companyId]);
    await db.su.query(`UPDATE companies SET version = 1 WHERE id = $1`, [a.companyId]); // cannot rewind
    const after = await db.su.query(`SELECT version, updated_at FROM companies WHERE id = $1`, [
      a.companyId,
    ]);
    expect(after.rows[0].version).toBe(before.rows[0].version + 2);
    expect(after.rows[0].updated_at.getTime()).toBeGreaterThanOrEqual(
      before.rows[0].updated_at.getTime(),
    );
  });

  it('forbids moving a company to another tenant', async () => {
    expect(
      await sqlState(
        db.su.query(`UPDATE companies SET tenant_id = $1 WHERE id = $2`, [b.tenantId, a.companyId]),
      ),
    ).toBe('23514');
  });

  it('keeps audit events append-only even for the superuser path', async () => {
    await db.su.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type, correlation_id) VALUES ($1,'human',$2,'t','tenant',gen_random_uuid())`,
      [a.tenantId, a.userId],
    );
    expect(await sqlState(db.su.query(`UPDATE audit_events SET action = 'x'`))).toBe('42501');
    expect(await sqlState(db.su.query(`DELETE FROM audit_events`))).toBe('42501');
  });

  it('prevents deleting a tenant that still owns companies', async () => {
    expect(await sqlState(db.su.query(`DELETE FROM tenants WHERE id = $1`, [a.tenantId]))).toBe(
      '23503',
    );
  });
});

describe('project scope immutability', () => {
  it('forbids moving a project to another company', async () => {
    const other = await db.su.query<{ id: string }>(
      `INSERT INTO companies (tenant_id, slug, name) VALUES ($1, 'alpha-two', 'Two') RETURNING id`,
      [a.tenantId],
    );
    const p = await db.su.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1, $2, 'proj', 'P') RETURNING id`,
      [a.tenantId, a.companyId],
    );
    expect(
      await sqlState(
        db.su.query(`UPDATE projects SET company_id = $1 WHERE id = $2`, [
          other.rows[0]!.id,
          p.rows[0]!.id,
        ]),
      ),
    ).toBe('23514');
    await db.su.query(`UPDATE projects SET name = 'P2' WHERE id = $1`, [p.rows[0]!.id]);
    const v = await db.su.query(`SELECT version FROM projects WHERE id = $1`, [p.rows[0]!.id]);
    expect(v.rows[0].version).toBe(2);
  });
});
