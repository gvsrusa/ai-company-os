import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0204_skill_versions (ADR-0223). Versions are immutable; a draft is its author's and the
 * reviewers'; only owners/admins approve, install, revoke and assign; an active installation is
 * backed by an approval of its exact revision and a revoked version never becomes active again.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let member: string;
let other: string;
const digest = (c: string) => 'sha256:' + c.repeat(64);
const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const as =
  (user: string, tenant = () => a.tenantId) =>
  <T>(fn: (c: pg.Client) => Promise<T>) =>
    asRuntime(db.runtimeUrl, { userId: user, tenantId: tenant() }, fn);

/** Like `as`, but commits what `fn` wrote. */
const w =
  (who: string) =>
  <T>(fn: (c: pg.Client) => Promise<T>) =>
    as(who)(async (c) => {
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    });

async function user(role: string, tenant: string) {
  const u = await db.su.query<{ id: string }>(
    `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos', $1, 'U') RETURNING id`,
    [`skv-${role}-${randomUUID()}`],
  );
  await db.su.query(
    `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1, $2, $3, 'active')`,
    [tenant, u.rows[0]!.id, role],
  );
  return u.rows[0]!.id;
}
const version = (
  c: pg.Client,
  by: string,
  v: string,
  d = digest('a'),
  source = 'company',
  publisher = 'company',
) =>
  c.query<{ id: string }>(
    `INSERT INTO skill_versions (tenant_id, company_id, skill_key, version, name, source, publisher_kind,
       publisher_name, package, package_digest, required_tools, created_by)
     VALUES ($1, $2, 'release-notes', $3, 'Release notes', $5, $6, 'Acme', '{"manifest":{},"files":[]}', $4,
       '{task_details}', $7) RETURNING id`,
    [a.tenantId, a.companyId, v, d, source, publisher, by],
  );

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, `skv-${randomUUID().slice(0, 8)}`);
  b = await seedTenant(db.su, `skv-b-${randomUUID().slice(0, 8)}`);
  member = await user('member', a.tenantId);
  other = await user('member', a.tenantId);
});
afterAll(async () => {
  await db?.drop();
});

describe('0204_skill_versions', () => {
  const ids: Record<string, string> = {};

  it('a member authors a private draft that other members cannot see; reviewers can', async () => {
    ids.draft = (await w(member)((c) => version(c, member, '1.0.0'))).rows[0]!.id;
    // Authored as someone else, or claiming the platform publisher for a company source: refused.
    expect(await code(as(member)((c) => version(c, other, '1.0.1')))).toBe('42501');
    expect(
      await code(
        as(member)((c) => version(c, member, '1.0.2', digest('b'), 'company', 'platform')),
      ),
    ).toBe('23514');
    expect(await code(as(member)((c) => version(c, member, '1.0.3', 'md5:abc')))).toBe('23514');
    const seen = (who: string) =>
      as(who)(async (c) => (await c.query('SELECT id FROM skill_versions')).rows.length);
    expect(await seen(member)).toBe(1);
    expect(await seen(other)).toBe(0);
    expect(await seen(a.userId)).toBe(1);
    expect(
      await as(
        b.userId,
        () => b.tenantId,
      )(async (c) => (await c.query('SELECT id FROM skill_versions')).rows.length),
    ).toBe(0);
    await expect(
      db.su.query(`UPDATE skill_versions SET name = 'x' WHERE id = $1`, [ids.draft]),
    ).rejects.toThrow();
  });

  it('only owners/admins approve and install, and only through an approval of that revision', async () => {
    const approve = (who: string, rev: number, d = digest('a')) =>
      as(who)((c) =>
        c.query(
          `INSERT INTO skill_approvals (tenant_id, company_id, skill_key, version_id, package_digest,
             installation_revision, approved_by) VALUES ($1, $2, 'release-notes', $3, $4, $5, $6)`,
          [a.tenantId, a.companyId, ids.draft, d, rev, who],
        ),
      );
    expect(await code(approve(member, 1))).toBe('42501');
    // A different digest than the version's own bytes: no such version.
    expect(await code(approve(a.userId, 1, digest('f')))).toBe('23503');
    // An installation without an approval of its revision.
    expect(
      await code(
        as(a.userId)((c) =>
          c.query(
            `INSERT INTO skill_installations (tenant_id, company_id, skill_key, version_id, state, revision, updated_by)
             VALUES ($1, $2, 'release-notes', $3, 'active', 1, $4)`,
            [a.tenantId, a.companyId, ids.draft, a.userId],
          ),
        ),
      ),
    ).toBe('23514');
    await as(a.userId)(async (c) => {
      await c.query(
        `INSERT INTO skill_approvals (tenant_id, company_id, skill_key, version_id, package_digest,
           installation_revision, approved_by) VALUES ($1, $2, 'release-notes', $3, $4, 1, $5)`,
        [a.tenantId, a.companyId, ids.draft, digest('a'), a.userId],
      );
      await c.query(
        `INSERT INTO skill_installations (tenant_id, company_id, skill_key, version_id, state, revision, updated_by)
         VALUES ($1, $2, 'release-notes', $3, 'active', 1, $4)`,
        [a.tenantId, a.companyId, ids.draft, a.userId],
      );
      await c.query('COMMIT');
    });
    // Approved: every member reads it now.
    expect(
      await as(other)(async (c) => (await c.query('SELECT id FROM skill_versions')).rows.length),
    ).toBe(1);
  });

  it('a revocation is the only way to a revoked installation, and that version never returns', async () => {
    expect(
      await code(
        as(member)((c) =>
          c.query(
            `INSERT INTO skill_revocations (tenant_id, company_id, skill_key, version_id, installation_revision, reason, revoked_by)
             VALUES ($1, $2, 'release-notes', $3, 2, 'no', $4)`,
            [a.tenantId, a.companyId, ids.draft, member],
          ),
        ),
      ),
    ).toBe('42501');
    expect(
      await code(
        as(a.userId)((c) =>
          c.query(
            `UPDATE skill_installations SET state = 'revoked', revision = 2, updated_by = $1`,
            [a.userId],
          ),
        ),
      ),
    ).toBe('23514');
    await as(a.userId)(async (c) => {
      await c.query(
        `INSERT INTO skill_revocations (tenant_id, company_id, skill_key, version_id, installation_revision, reason, revoked_by)
         VALUES ($1, $2, 'release-notes', $3, 2, 'Wrong release format', $4)`,
        [a.tenantId, a.companyId, ids.draft, a.userId],
      );
      await c.query(
        `UPDATE skill_installations SET state = 'revoked', revision = 2, updated_by = $1`,
        [a.userId],
      );
      await c.query('COMMIT');
    });
    // Re-approving the revoked version as revision 3 cannot make it active again.
    expect(
      await code(
        as(a.userId)(async (c) => {
          await c.query(
            `INSERT INTO skill_approvals (tenant_id, company_id, skill_key, version_id, package_digest,
               installation_revision, approved_by) VALUES ($1, $2, 'release-notes', $3, $4, 3, $5)`,
            [a.tenantId, a.companyId, ids.draft, digest('a'), a.userId],
          );
          await c.query(
            `UPDATE skill_installations SET state = 'active', revision = 3, updated_by = $1`,
            [a.userId],
          );
        }),
      ),
    ).toBe('23514');
    // Skipping a revision is refused too.
    expect(
      await code(
        as(a.userId)((c) =>
          c.query(`UPDATE skill_installations SET revision = 9, updated_by = $1`, [a.userId]),
        ),
      ),
    ).toBe('23514');
    await expect(db.su.query('DELETE FROM skill_revocations')).rejects.toThrow();
    await expect(db.su.query('DELETE FROM skill_approvals')).rejects.toThrow();
  });

  it('assignments are owner/admin writes on the company’s own employees', async () => {
    const agent = await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest,
         allowed_tools, model_routes, status, design_role, created_by)
       VALUES ($1, $2, 'ada', 'Ada', 'Analyst', 'x', $3, '{}', '{ollama:qwen3:4b}', 'active', 'none', $4) RETURNING id`,
      [a.tenantId, a.companyId, digest('c'), a.userId],
    );
    const assign = (who: string, company = a.companyId) =>
      as(who)((c) =>
        c.query(
          `INSERT INTO skill_assignments (tenant_id, company_id, agent_id, skill_key, state, updated_by)
           VALUES ($1, $2, $3, 'release-notes', 'assigned', $4)`,
          [a.tenantId, company, agent.rows[0]!.id, who],
        ),
      );
    expect(await code(assign(member))).toBe('42501');
    expect(await code(assign(a.userId, b.companyId))).toBe('23503');
    expect(await code(assign(a.userId))).toBeUndefined();
  });

  it('the worker role has no direct access; the runtime has no update/delete on immutable rows', async () => {
    const can = async (role: string, t: string, priv: string) =>
      (
        await db.su.query<{ ok: boolean }>(
          `SELECT has_table_privilege($1, $2, $3) OR ($3 <> 'DELETE' AND has_any_column_privilege($1, $2, $3)) AS ok`,
          [role, t, priv],
        )
      ).rows[0]!.ok;
    for (const t of [
      'skill_versions',
      'skill_approvals',
      'skill_revocations',
      'skill_run_receipts',
    ]) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
        expect([t, priv, await can('aicos_worker', t, priv)]).toEqual([t, priv, false]);
      expect([
        t,
        await can('app_runtime', t, 'UPDATE'),
        await can('app_runtime', t, 'DELETE'),
      ]).toEqual([t, false, false]);
    }
    const rls = await db.su.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname LIKE 'skill\\_%' AND relkind = 'r'`,
    );
    // 7 from 0204 + 5 from 0209 (Cowork 06b intake/revocation batches/plan receipts) + 1 from
    // 0220 (Cowork 25 registry provenance) + 4 from 0234 (Cowork 06c chat drafts, sources,
    // revisions and submissions).
    expect(rls.rows).toHaveLength(17);
    for (const r of rls.rows)
      expect([r.relname, r.relrowsecurity, r.relforcerowsecurity]).toEqual([r.relname, true, true]);
  });
});
