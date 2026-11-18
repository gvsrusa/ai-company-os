import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0010_traceability constraints (WORK-004, ORG-001): REQ-n keys per project, requirement status
 * rules, same-company link subjects, column privileges, and the member directory function.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const ids: Record<string, string> = {};
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;
const requirement = async (project: string, s: Seeded = a) =>
  (
    await db.su.query<{ id: string; key: string }>(
      `INSERT INTO requirements (tenant_id, company_id, project_id, statement, created_by)
       VALUES ($1,$2,$3,'statement',$4) RETURNING id, key`,
      [s.tenantId, s.companyId, project, s.userId],
    )
  ).rows[0]!;
const link = (req: string, type: string, subject: string, s: Seeded = a) =>
  db.su.query(
    `INSERT INTO requirement_links (tenant_id, company_id, requirement_id, subject_type, subject_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [s.tenantId, s.companyId, req, type, subject, s.userId],
  );

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  ids.p1 = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'one','One')`,
    [a.tenantId, a.companyId],
  );
  ids.p2 = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'two','Two')`,
    [a.tenantId, a.companyId],
  );
  ids.bp = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'other','O')`,
    [b.tenantId, b.companyId],
  );
  ids.task = await one(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'t',$4)`,
    [a.tenantId, a.companyId, ids.p1, a.userId],
  );
  ids.bTask = await one(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'t',$4)`,
    [b.tenantId, b.companyId, ids.bp, b.userId],
  );
});
afterAll(async () => db.drop());

describe('requirements (WORK-004)', () => {
  it('assigns REQ-n per project, ignoring any key the writer supplies', async () => {
    const keys = [
      (await requirement(ids.p1)).key,
      (await requirement(ids.p1)).key,
      (await requirement(ids.p2)).key,
    ];
    expect(keys).toEqual(['REQ-1', 'REQ-2', 'REQ-1']);
    const forged = await db.su.query<{ key: string }>(
      `INSERT INTO requirements (tenant_id, company_id, project_id, seq, key, statement, created_by)
       VALUES ($1,$2,$3,1,'REQ-1','s',$4) RETURNING key`,
      [a.tenantId, a.companyId, ids.p1, a.userId],
    );
    expect(forged.rows[0]!.key).toBe('REQ-3');
  });

  it('enforces the status rules and freezes agreed statements', async () => {
    const r = (await requirement(ids.p2)).id;
    const upd = (set: string) =>
      sqlState(db.su.query(`UPDATE requirements SET ${set} WHERE id = $1`, [r]));
    expect(await upd(`status = 'agreed'`)).toBeUndefined();
    expect(await upd(`statement = 'changed'`)).toBe('23514');
    expect(await upd(`status = 'draft'`)).toBe('23514');
    expect(await upd(`rationale = 'why'`)).toBeUndefined();
    expect(await upd(`status = 'superseded'`)).toBeUndefined();
    expect(await upd(`rationale = 'late'`)).toBe('23514');
  });

  it('links only to subjects in the same tenant and company', async () => {
    const r = (await requirement(ids.p1)).id;
    expect(await sqlState(link(r, 'task', ids.task!))).toBeUndefined();
    expect(await sqlState(link(r, 'task', ids.bTask!))).toBe('23503');
    expect(await sqlState(link(r, 'design_brief', ids.task!))).toBe('23503');
    expect(await sqlState(link(r, 'task', ids.task!))).toBe('23505');
    expect(await sqlState(link(r, 'bogus', ids.task!))).toBe('23514');
    // The subject type is spelled `pull_request`, like the table and the spec.
    expect(await sqlState(link(r, 'pull_req', ids.task!))).toBe('23514');
    expect(await sqlState(link(r, 'pull_request', ids.task!))).toBe('23503');
  });

  it('the runtime edits only statement, rationale and status, within its own tenant', async () => {
    const r = (await requirement(ids.p1)).id;
    const bReq = (await requirement(ids.bp, b)).id;
    const as = <T>(fn: (c: pg.Client) => Promise<T>) =>
      asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, fn);
    expect(
      await as((c) =>
        sqlState(c.query(`UPDATE requirements SET key = 'REQ-99' WHERE id = $1`, [r])),
      ),
    ).toBe('42501');
    expect(
      await as((c) =>
        sqlState(c.query(`UPDATE requirements SET project_id = $2 WHERE id = $1`, [r, ids.p2])),
      ),
    ).toBe('42501');
    expect(
      await as(
        async (c) => (await c.query(`SELECT id FROM requirements WHERE id = $1`, [bReq])).rowCount,
      ),
    ).toBe(0);
    expect(
      await as(
        async (c) =>
          (await c.query(`UPDATE requirements SET rationale = 'x' WHERE id = $1`, [r])).rowCount,
      ),
    ).toBe(1);
  });
});

describe('auth.tenant_members() (ORG-001)', () => {
  it('returns the current tenant’s members with names to an active member only', async () => {
    const member = (
      await db.su.query<{ id: string }>(
        `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('iss','dir-member','Mia') RETURNING id`,
      )
    ).rows[0]!.id;
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1,$2,'member','active')`,
      [a.tenantId, member],
    );
    const members = (s: { userId: string; tenantId: string }) =>
      asRuntime(
        db.runtimeUrl,
        s,
        async (c) =>
          (await c.query(`SELECT user_id, display_name, role, state FROM auth.tenant_members()`))
            .rows,
      );
    expect(await members({ userId: member, tenantId: a.tenantId })).toEqual([
      { user_id: member, display_name: 'Mia', role: 'member', state: 'active' },
      { user_id: a.userId, display_name: 'User alpha', role: 'owner', state: 'active' },
    ]);
    // A tenant the caller does not belong to discloses nothing.
    expect(await members({ userId: member, tenantId: b.tenantId })).toEqual([]);
    expect(await members({ userId: b.userId, tenantId: a.tenantId })).toEqual([]);
    // A suspended member sees nothing either.
    await db.su.query(`UPDATE memberships SET state = 'suspended' WHERE user_id = $1`, [member]);
    expect(await members({ userId: member, tenantId: a.tenantId })).toEqual([]);
    // The flag never leaks past the function: the owner role sees no foreign memberships after.
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      await c.query(`SELECT * FROM auth.tenant_members()`);
      expect(
        (await c.query(`SELECT current_setting('app.definer', true) AS f`)).rows[0].f ?? '',
      ).toBe('');
    });
  });
});
