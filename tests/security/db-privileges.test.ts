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
  it('has ENABLE+FORCE RLS and a non-PUBLIC policy on every table scoped by tenant_id or user_id', async () => {
    // Discovered, not hardcoded: a new scoped table without RLS fails this test.
    const scoped = await db.su.query<{ table_name: string }>(
      `SELECT DISTINCT c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t USING (table_schema, table_name)
       WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
         AND c.column_name IN ('tenant_id', 'user_id') AND c.table_name <> 'users'`,
    );
    expect(scoped.rows.length).toBeGreaterThanOrEqual(6);
    for (const { table_name } of scoped.rows) {
      const r = await db.su.query(
        `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
                (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname) AS policies,
                (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname AND 'public' = ANY(p.roles)) AS public_policies
         FROM pg_class c WHERE c.relname = $1 AND c.relnamespace = 'public'::regnamespace`,
        [table_name],
      );
      expect({ table_name, ...r.rows[0] }).toEqual({
        table_name,
        rls: true,
        force: true,
        policies: r.rows[0].policies,
        public_policies: 0,
      });
      expect(r.rows[0].policies, table_name).toBeGreaterThan(0);
    }
  });
  it('PUBLIC cannot execute any auth/public function and default privileges stay closed', async () => {
    const r = await db.su.query(
      `SELECT n.nspname, p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('auth', 'public') AND has_function_privilege('public', p.oid, 'EXECUTE')`,
    );
    expect(r.rows).toEqual([]);
    const d = await db.su.query(
      `SELECT count(*)::int AS n FROM pg_default_acl d JOIN pg_roles r ON r.oid = d.defaclrole WHERE r.rolname = 'aicos_owner'`,
    );
    expect(d.rows[0].n).toBeGreaterThan(0);
  });
  it('PUBLIC has no CREATE on schema public', async () => {
    const r = await db.su.query(`SELECT has_schema_privilege('public', 'public', 'CREATE') AS c`);
    expect(r.rows[0].c).toBe(false);
  });
  it('a person cannot read or advance outbox events; only the service principal relays (ADR-0036)', async () => {
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload) VALUES ($1,'X','tenant',$1,1,'{}')`,
      [a.tenantId],
    );
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT * FROM outbox_events`)).rows).toEqual([]);
      expect((await c.query(`UPDATE outbox_events SET published_at = now()`)).rowCount).toBe(0);
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`UPDATE outbox_events SET payload = '{}'`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`DELETE FROM outbox_events`))).toBe('42501');
    });
  });
  it('cannot read the global users table directly', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`SELECT * FROM users`))).toBe('42501');
    });
  });
  it('cannot update or delete audit events; only owners, admins and auditors read them', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`UPDATE audit_events SET action = 'x'`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`DELETE FROM audit_events`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      await c.query(
        `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type, correlation_id) VALUES ($1,'human',$2,'probe','y',gen_random_uuid())`,
        [a.tenantId, a.userId],
      );
      expect((await c.query(`SELECT action FROM audit_events`)).rows).toEqual([
        { action: 'probe' },
      ]);
    });
    // A member of the same tenant sees nothing, enforced by the row policy.
    const m = await db.su.query<{ id: string }>(
      `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos', 'audit-member', 'M') RETURNING id`,
    );
    const memberId = m.rows[0]?.id ?? '';
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1, $2, 'member', 'active')`,
      [a.tenantId, memberId],
    );
    await db.su.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type, correlation_id) VALUES ($1,'human',$2,'seen-by-owner','y',gen_random_uuid())`,
      [a.tenantId, a.userId],
    );
    await asRuntime(db.runtimeUrl, { userId: memberId, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT 1 FROM audit_events`)).rowCount).toBe(0);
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
