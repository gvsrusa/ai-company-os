import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

let db: TestDatabase;
let a: Seeded;
beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
});
afterAll(async () => db.drop());

const code = async (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe('least privilege for app_runtime (SEC-002, SAD §7 follow-up 4)', () => {
  it('is not superuser, cannot bypass RLS and cannot create roles/databases', async () => {
    const r = await db.su.query(
      `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'app_runtime'`,
    );
    expect(r.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
    });
  });
  it('owns no tables', async () => {
    const r = await db.su.query(
      `SELECT count(*)::int AS n FROM pg_tables WHERE tableowner = 'app_runtime'`,
    );
    expect(r.rows[0].n).toBe(0);
  });
  it('has FORCE RLS on every tenant-owned table', async () => {
    const r = await db.su.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = ANY($1) ORDER BY relname`,
      [
        [
          'tenants',
          'memberships',
          'companies',
          'projects',
          'audit_events',
          'outbox_events',
          'idempotency_keys',
        ],
      ],
    );
    expect(r.rows).toHaveLength(7);
    for (const row of r.rows)
      expect([row.relname, row.relrowsecurity, row.relforcerowsecurity]).toEqual([
        row.relname,
        true,
        true,
      ]);
  });
  it('cannot read the global users table directly', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`SELECT * FROM users`))).toBe('42501');
    });
  });
  it('cannot update or delete audit events, nor read them', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`UPDATE audit_events SET action = 'x'`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`DELETE FROM audit_events`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`SELECT * FROM audit_events`))).toBe('42501');
    });
  });
  it('cannot delete companies, tenants or memberships', async () => {
    for (const t of ['companies', 'tenants', 'memberships', 'projects']) {
      await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
        expect(await code(c.query(`DELETE FROM ${t}`)), t).toBe('42501');
      });
    }
  });
  it('cannot change company slug or tenant via column privileges', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await code(
          c.query(`UPDATE companies SET slug = 'renamed-slug' WHERE id = $1`, [a.companyId]),
        ),
      ).toBe('42501');
    });
  });
  it('cannot execute DDL', async () => {
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      expect(await code(c.query(`CREATE TABLE evil (id int)`))).toBe('42501');
    });
  });
  it('cannot disable RLS or alter policies', async () => {
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      expect(await code(c.query(`ALTER TABLE companies DISABLE ROW LEVEL SECURITY`))).toBe('42501');
    });
  });
});
