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
let b: Seeded;
let suspended: Seeded;

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  suspended = await seedTenant(db.su, 'gamma', { state: 'suspended' });
  await db.su.query(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1, $2, 'a-proj', 'A1')`,
    [a.tenantId, a.companyId],
  );
});
afterAll(async () => db.drop());

const code = async (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe('RLS: missing context fails closed (SAD §5.3)', () => {
  it('reads nothing without tenant context', async () => {
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      for (const t of ['tenants', 'memberships', 'companies', 'projects']) {
        expect((await c.query(`SELECT * FROM ${t}`)).rowCount, t).toBe(0);
      }
    });
  });
  it('cannot insert without tenant context', async () => {
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      expect(
        await code(
          c.query(`INSERT INTO companies (tenant_id, slug, name) VALUES ($1, 'sneaky', 'x')`, [
            a.tenantId,
          ]),
        ),
      ).toBe('42501');
    });
  });
  it('treats an empty-string context as missing', async () => {
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      await c.query(`SELECT set_config('app.tenant_id', '', true)`);
      expect((await c.query(`SELECT * FROM companies`)).rowCount).toBe(0);
    });
  });
});

describe('RLS: cross-tenant isolation via direct SQL', () => {
  it('tenant B context cannot see tenant A rows', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect(
        (await c.query(`SELECT id FROM companies WHERE id = $1`, [a.companyId])).rowCount,
      ).toBe(0);
      expect((await c.query(`SELECT id FROM tenants WHERE id = $1`, [a.tenantId])).rowCount).toBe(
        0,
      );
      expect((await c.query(`SELECT * FROM projects`)).rowCount).toBe(0);
      const own = await c.query(`SELECT id FROM companies`);
      expect(own.rows).toEqual([{ id: b.companyId }]);
    });
  });
  it('tenant B context cannot update tenant A rows', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      const r = await c.query(`UPDATE companies SET name = 'pwned' WHERE id = $1`, [a.companyId]);
      expect(r.rowCount).toBe(0);
    });
    const check = await db.su.query(`SELECT name FROM companies WHERE id = $1`, [a.companyId]);
    expect(check.rows[0].name).not.toBe('pwned');
  });
  it('tenant B context cannot insert rows labelled with tenant A', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect(
        await code(
          c.query(`INSERT INTO companies (tenant_id, slug, name) VALUES ($1, 'inject', 'x')`, [
            a.tenantId,
          ]),
        ),
      ).toBe('42501');
    });
  });
  it('tenant B cannot attach a project to tenant A company (composite FK, even though FK checks bypass RLS)', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1, $2, 'xproj', 'x')`,
            [b.tenantId, a.companyId],
          ),
        ),
      ).toBe('23503');
    });
  });
  it('tenant B cannot add itself as a member of tenant A', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect(
        await code(
          c.query(`INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`, [
            a.tenantId,
            b.userId,
          ]),
        ),
      ).toBe('42501');
    });
  });
  it('cannot write audit/outbox for another tenant', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type, correlation_id) VALUES ($1,'human',$2,'x','y',gen_random_uuid())`,
            [a.tenantId, b.userId],
          ),
        ),
      ).toBe('42501');
    });
  });
});

describe('identity functions (ADR-0020)', () => {
  it('membership_role returns the active role only for the verified caller', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId }, async (c) => {
      expect((await c.query(`SELECT auth.membership_role($1) AS r`, [a.tenantId])).rows[0].r).toBe(
        'owner',
      );
      expect(
        (await c.query(`SELECT auth.membership_role($1) AS r`, [b.tenantId])).rows[0].r,
      ).toBeNull();
    });
  });
  it('membership_role is null for suspended members', async () => {
    await asRuntime(db.runtimeUrl, { userId: suspended.userId }, async (c) => {
      expect(
        (await c.query(`SELECT auth.membership_role($1) AS r`, [suspended.tenantId])).rows[0].r,
      ).toBeNull();
    });
  });
  it('membership_role is null without a user context', async () => {
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      expect(
        (await c.query(`SELECT auth.membership_role($1) AS r`, [a.tenantId])).rows[0].r,
      ).toBeNull();
    });
  });
  it('my_memberships lists only the caller memberships, across tenants', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId }, async (c) => {
      const r = await c.query(`SELECT tenant_id FROM auth.my_memberships()`);
      expect(r.rows).toEqual([{ tenant_id: a.tenantId }]);
    });
  });
  it('upsert_oidc_user is stable for the same issuer/subject', async () => {
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      const x = await c.query(`SELECT auth.upsert_oidc_user('iss', 'sub-1', 'One') AS id`);
      const y = await c.query(`SELECT auth.upsert_oidc_user('iss', 'sub-1', 'One Renamed') AS id`);
      expect(y.rows[0].id).toBe(x.rows[0].id);
    });
  });
});

describe('forged context: tenant id set without membership (security review M1)', () => {
  it('user B with tenant A context sees nothing and changes nothing', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: a.tenantId }, async (c) => {
      for (const t of ['tenants', 'memberships', 'companies', 'projects']) {
        expect((await c.query(`SELECT * FROM ${t}`)).rowCount, t).toBe(0);
      }
      expect((await c.query(`UPDATE companies SET name = 'pwned'`)).rowCount).toBe(0);
      expect((await c.query(`UPDATE projects SET name = 'pwned'`)).rowCount).toBe(0);
      expect(
        await code(
          c.query(`INSERT INTO companies (tenant_id, slug, name) VALUES ($1, 'forged', 'x')`, [
            a.tenantId,
          ]),
        ),
      ).toBe('42501');
    });
  });
  it('tenant context without any user context sees nothing', async () => {
    await asRuntime(db.runtimeUrl, { tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT * FROM companies`)).rowCount).toBe(0);
    });
  });
  it('a suspended member with their own tenant context sees nothing', async () => {
    await asRuntime(
      db.runtimeUrl,
      { userId: suspended.userId, tenantId: suspended.tenantId },
      async (c) => {
        expect((await c.query(`SELECT * FROM companies`)).rowCount).toBe(0);
      },
    );
  });
  it('the runtime role cannot insert memberships at all', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await code(
          c.query(`INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`, [
            a.tenantId,
            b.userId,
          ]),
        ),
      ).toBe('42501');
    });
  });
  it('audit rows must name the verified caller as actor', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type, correlation_id) VALUES ($1,'human',$2,'x','y',gen_random_uuid())`,
            [a.tenantId, b.userId],
          ),
        ),
      ).toBe('42501');
    });
  });
});

describe('tenant bootstrap through auth.create_tenant (runtime path)', () => {
  it('creates tenant + active owner membership for the caller, then tenant context works', async () => {
    const owner = await seedTenant(db.su, 'delta');
    await asRuntime(db.runtimeUrl, { userId: owner.userId }, async (c) => {
      const t = await c.query<{ id: string }>(
        `SELECT auth.create_tenant('fresh-tenant', 'Fresh') AS id`,
      );
      const id = t.rows[0]!.id;
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [id]);
      expect((await c.query(`SELECT role, state FROM memberships`)).rows).toEqual([
        { role: 'owner', state: 'active' },
      ]);
      await c.query(
        `INSERT INTO companies (tenant_id, slug, name) VALUES ($1, 'first-co', 'First')`,
        [id],
      );
      expect((await c.query(`SELECT slug FROM companies`)).rows).toEqual([{ slug: 'first-co' }]);
    });
  });
  it('refuses without a verified user context', async () => {
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      expect(await code(c.query(`SELECT auth.create_tenant('no-user-tenant', 'X')`))).toBe('42501');
    });
  });
});

describe('idempotency keys are private per user', () => {
  it('user B cannot read user A keys', async () => {
    await db.su.query(
      `INSERT INTO idempotency_keys (user_id, key, method, path, request_hash, status_code, response_body) VALUES ($1, 'key-aaaaaaa', 'POST', '/x', 'h', 201, '{}')`,
      [a.userId],
    );
    await asRuntime(db.runtimeUrl, { userId: b.userId }, async (c) => {
      expect((await c.query(`SELECT * FROM idempotency_keys`)).rowCount).toBe(0);
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId }, async (c) => {
      expect((await c.query(`SELECT key FROM idempotency_keys`)).rows).toEqual([
        { key: 'key-aaaaaaa' },
      ]);
    });
  });
  it('user B cannot write a key owned by user A', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId }, async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO idempotency_keys (user_id, key, method, path, request_hash, status_code, response_body) VALUES ($1, 'key-bbbbbbb', 'POST', '/x', 'h', 201, '{}')`,
            [a.userId],
          ),
        ),
      ).toBe('42501');
    });
  });
});
