import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0043_project_spend_targets (ADR-0051): one advisory target per project, bound to its tenant
 * and company by composite FKs, readable by active members, written only by owners/admins as
 * themselves, versioned on every change, never deleted and never moved.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let member: string;
let suspended: string;
let project: string;
let otherCompany: string;
let bProject: string;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const insertSql = `INSERT INTO project_spend_targets (tenant_id, company_id, project_id, monthly_target_micros, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$5) RETURNING id, version`;

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'spend-alpha');
  b = await seedTenant(db.su, 'spend-beta');
  const user = async (role: string, state = 'active') => {
    const u = await db.su.query<{ id: string }>(
      `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos', $1, $1) RETURNING id`,
      [`sub-${randomUUID()}`],
    );
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1,$2,$3,$4)`,
      [a.tenantId, u.rows[0]!.id, role, state],
    );
    return u.rows[0]!.id;
  };
  member = await user('member');
  suspended = await user('admin', 'suspended');
  project = (
    await db.su.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P') RETURNING id`,
      [a.tenantId, a.companyId],
    )
  ).rows[0]!.id;
  otherCompany = (
    await db.su.query<{ id: string }>(
      `INSERT INTO companies (tenant_id, slug, name) VALUES ($1,'other-co','Other') RETURNING id`,
      [a.tenantId],
    )
  ).rows[0]!.id;
  bProject = (
    await db.su.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P') RETURNING id`,
      [b.tenantId, b.companyId],
    )
  ).rows[0]!.id;
});
afterAll(async () => db?.drop());

describe('project_spend_targets', () => {
  it('has FORCE row level security', async () => {
    const r = await db.su.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'project_spend_targets'`,
    );
    expect(r.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it('binds the project to its tenant and company and refuses negative targets', async () => {
    // The project belongs to another company of the same tenant, or to another tenant.
    expect(
      await sqlState(db.su.query(insertSql, [a.tenantId, otherCompany, project, 1, a.userId])),
    ).toBe('23503');
    expect(
      await sqlState(db.su.query(insertSql, [a.tenantId, a.companyId, bProject, 1, a.userId])),
    ).toBe('23503');
    expect(
      await sqlState(db.su.query(insertSql, [a.tenantId, a.companyId, project, -1, a.userId])),
    ).toBe('23514');
  });

  it('only an active owner or admin writes, as themselves; members only read', async () => {
    await asRuntime(db.runtimeUrl, { userId: member, tenantId: a.tenantId }, async (c) => {
      expect(
        await sqlState(c.query(insertSql, [a.tenantId, a.companyId, project, 5, member])),
      ).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: suspended, tenantId: a.tenantId }, async (c) => {
      expect(
        await sqlState(c.query(insertSql, [a.tenantId, a.companyId, project, 5, suspended])),
      ).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      // Naming someone else as the writer is refused.
      expect(
        await sqlState(c.query(insertSql, [a.tenantId, a.companyId, project, 5, member])),
      ).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      const r = await c.query(insertSql, [a.tenantId, a.companyId, project, 5, a.userId]);
      expect(r.rows[0].version).toBe(1);
    });
  });

  it('is invisible to other tenants and to members without an active membership', async () => {
    await db.su.query(insertSql, [a.tenantId, a.companyId, project, 7, a.userId]);
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect((await c.query(`SELECT * FROM project_spend_targets`)).rowCount).toBe(0);
    });
    // Alice's tenant in context, but bob is no member of it.
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT * FROM project_spend_targets`)).rowCount).toBe(0);
    });
    await asRuntime(db.runtimeUrl, { userId: suspended, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT * FROM project_spend_targets`)).rowCount).toBe(0);
    });
    await asRuntime(db.runtimeUrl, { userId: member, tenantId: a.tenantId }, async (c) => {
      const r = await c.query(`SELECT monthly_target_micros FROM project_spend_targets`);
      expect(r.rows).toEqual([{ monthly_target_micros: '7' }]);
      // Reading is not writing.
      expect(
        await sqlState(
          c.query(`UPDATE project_spend_targets SET monthly_target_micros = 1, updated_by = $1`, [
            member,
          ]),
        ),
      ).toBe('42501');
    });
  });

  it('one target per project, versioned on each change, clearable, never moved or deleted', async () => {
    expect(
      await sqlState(db.su.query(insertSql, [a.tenantId, a.companyId, project, 8, a.userId])),
    ).toBe('23505');
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      const u = await c.query(
        `UPDATE project_spend_targets SET monthly_target_micros = NULL, updated_by = $1 RETURNING version, monthly_target_micros`,
        [a.userId],
      );
      expect(u.rows).toEqual([{ version: 2, monthly_target_micros: null }]);
      // Only the target and the writer are updatable by the runtime role.
    });
    for (const q of [
      [`UPDATE project_spend_targets SET project_id = $1`, [project]],
      [`DELETE FROM project_spend_targets`, []],
    ] as const)
      await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
        expect(await sqlState(c.query(q[0], [...q[1]]))).toBe('42501');
      });
    expect(
      await sqlState(
        db.su.query(`UPDATE project_spend_targets SET company_id = $1`, [otherCompany]),
      ),
    ).toBe('23514');
    expect(await sqlState(db.su.query(`DELETE FROM project_spend_targets`))).toBe('42501');
  });
});
