import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0026_blueprints_trackers constraints (ORG-006, WORK-003, INT-006; ADR-0042): immutable
 * blueprints and versions, the per-company template key that makes re-applying idempotent, the
 * tracker link's immutable task/issue pair and sticky untrusted-text mark, one open conflict per
 * link resolved once by the person in context, tenant isolation, the flag-gated `issues` webhook
 * definer and the runtime column grants.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let project: string;
let task: string;
let repo: string;
let conn: string;
const DIGEST = `sha256:${'a'.repeat(64)}`;
const state = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const as = <T>(userId: string, tenantId: string, fn: Parameters<typeof asRuntime<T>>[2]) =>
  asRuntime(db.runtimeUrl, { userId, tenantId }, fn);

async function version() {
  const bp = await db.su.query<{ id: string }>(
    `INSERT INTO blueprints (tenant_id, company_id, name, created_by) VALUES ($1,$2,$3,$4) RETURNING id`,
    [a.tenantId, a.companyId, `bp-${Math.random()}`, a.userId],
  );
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO blueprint_versions (tenant_id, blueprint_id, number, captured_from_company_id, content, digest, created_by)
       VALUES ($1,$2,1,$3,'{}'::jsonb,$4,$5) RETURNING id`,
      [a.tenantId, bp.rows[0]!.id, a.companyId, DIGEST, a.userId],
    )
  ).rows[0]!.id;
}
async function link(extra: Record<string, unknown> = {}) {
  const t = await db.su.query<{ id: string }>(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'Linked',$4) RETURNING id`,
    [a.tenantId, a.companyId, project, a.userId],
  );
  const cols = {
    task_id: t.rows[0]!.id,
    provider: 'github_issues',
    repository_id: repo,
    issue_number: Math.floor(Math.random() * 1e6) + 1,
    issue_url: 'https://github.com/acme/orders/issues/1',
    ...extra,
  };
  const keys = Object.keys(cols);
  return (
    await db.su.query<{ id: string; task_id: string; issue_number: number }>(
      `INSERT INTO tracker_links (tenant_id, company_id, created_by, ${keys.join(',')})
       VALUES ($1,$2,$3,${keys.map((_, i) => `$${i + 4}`).join(',')}) RETURNING id, task_id, issue_number`,
      [a.tenantId, a.companyId, a.userId, ...Object.values(cols)],
    )
  ).rows[0]!;
}

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'bpt-alpha');
  b = await seedTenant(db.su, 'bpt-beta');
  project = (
    await db.su.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'core','Core') RETURNING id`,
      [a.tenantId, a.companyId],
    )
  ).rows[0]!.id;
  task = (
    await db.su.query<{ id: string }>(
      `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'Fix',$4) RETURNING id`,
      [a.tenantId, a.companyId, project, a.userId],
    )
  ).rows[0]!.id;
  const prod = await db.su.query<{ id: string }>(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod','Prod') RETURNING id`,
    [a.tenantId, a.companyId],
  );
  const app = await db.su.query<{ id: string }>(
    `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'orders','Orders') RETURNING id`,
    [a.tenantId, a.companyId, prod.rows[0]!.id, project],
  );
  conn = (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
       VALUES ($1,$2,'github','GitHub','env:T_X_GH','active',$3,'bot',now()) RETURNING id`,
      [a.tenantId, a.companyId, a.userId],
    )
  ).rows[0]!.id;
  repo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by, connection_id)
       VALUES ($1,$2,$3,'github','acme','orders','manual','https://github.com/acme/orders',$4,$5) RETURNING id`,
      [a.tenantId, a.companyId, app.rows[0]!.id, a.userId, conn],
    )
  ).rows[0]!.id;
});
afterAll(async () => db?.drop());

describe('blueprints', () => {
  it('blueprints and versions are immutable and need a digest', async () => {
    const v = await version();
    expect(
      await state(db.su.query(`UPDATE blueprint_versions SET number = 2 WHERE id = $1`, [v])),
    ).toBe('42501');
    expect(await state(db.su.query(`DELETE FROM blueprint_versions WHERE id = $1`, [v]))).toBe(
      '42501',
    );
    const bp = (await db.su.query(`SELECT blueprint_id FROM blueprint_versions WHERE id = $1`, [v]))
      .rows[0].blueprint_id;
    expect(
      await state(
        db.su.query(
          `INSERT INTO blueprint_versions (tenant_id, blueprint_id, number, captured_from_company_id, content, digest, created_by)
           VALUES ($1,$2,2,$3,'{}'::jsonb,'md5:x',$4)`,
          [a.tenantId, bp, a.companyId, a.userId],
        ),
      ),
    ).toBe('23514');
  });

  it('a template key is unique per company and needs its version; created objects keep it', async () => {
    const v = await version();
    const dept = (slug: string, key: string | null, ver: string | null = v) =>
      db.su.query<{ id: string }>(
        `INSERT INTO departments (tenant_id, company_id, slug, name, blueprint_version_id, blueprint_key)
         VALUES ($1,$2,$3,'Eng',$4,$5) RETURNING id`,
        [a.tenantId, a.companyId, slug, key ? ver : null, key],
      );
    const d = (await dept('eng-bp', 'department:eng')).rows[0]!.id;
    expect(await state(dept('eng-bp-2', 'department:eng'))).toBe('23505');
    expect(await state(dept('eng-bp-3', 'Bad Key'))).toBe('23514');
    expect(
      await state(
        db.su.query(
          `INSERT INTO departments (tenant_id, company_id, slug, name, blueprint_key) VALUES ($1,$2,'x-dept','X','department:x')`,
          [a.tenantId, a.companyId],
        ),
      ),
    ).toBe('23514');
    // Another tenant's version cannot be referenced.
    expect(
      await state(
        db.su.query(
          `INSERT INTO departments (tenant_id, company_id, slug, name, blueprint_version_id, blueprint_key)
           VALUES ($1,$2,'b-dept','B',$3,'department:b')`,
          [b.tenantId, b.companyId, v],
        ),
      ),
    ).toBe('23503');
    expect(
      await as(a.userId, a.tenantId, (c) =>
        state(c.query(`UPDATE departments SET blueprint_key = 'department:y' WHERE id = $1`, [d])),
      ),
    ).toBe('42501');
    expect(
      await as(a.userId, a.tenantId, (c) =>
        state(c.query(`UPDATE tasks SET blueprint_version_id = NULL WHERE id = $1`, [task])),
      ),
    ).toBe('42501');
  });

  it('another tenant sees no blueprints; the runtime inserts only as itself', async () => {
    await version();
    await as(b.userId, b.tenantId, async (c) => {
      expect((await c.query(`SELECT count(*)::int AS n FROM blueprints`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM blueprint_versions`)).rows[0].n).toBe(
        0,
      );
    });
    await as(a.userId, a.tenantId, async (c) => {
      expect(
        (await c.query(`SELECT count(*)::int AS n FROM blueprints`)).rows[0].n,
      ).toBeGreaterThan(0);
      expect(
        await state(
          c.query(
            `INSERT INTO blueprints (tenant_id, company_id, name, created_by) VALUES ($1,$2,'spoof',$3)`,
            [a.tenantId, a.companyId, b.userId],
          ),
        ),
      ).toBe('42501');
    });
  });
});

describe('tracker links and conflicts', () => {
  it('one link per task and per issue; task and issue never change; no deletes', async () => {
    const l = await link();
    expect(await state(link({ task_id: l.task_id }))).toBe('23505');
    expect(await state(link({ issue_number: l.issue_number }))).toBe('23505');
    expect(await state(link({ provider: 'jira' }))).toBe('23514');
    expect(await state(link({ issue_url: 'https://evil.example/x' }))).toBe('23514');
    expect(await state(link({ conflict_policy: 'last_write' }))).toBe('23514');
    expect(
      await state(db.su.query(`UPDATE tracker_links SET issue_number = 9 WHERE id = $1`, [l.id])),
    ).toBe('23514');
    expect(await state(db.su.query(`DELETE FROM tracker_links WHERE id = $1`, [l.id]))).toBe(
      '42501',
    );
    expect(
      await as(a.userId, a.tenantId, (c) =>
        state(c.query(`UPDATE tracker_links SET task_id = $2 WHERE id = $1`, [l.id, task])),
      ),
    ).toBe('42501');
    await as(a.userId, a.tenantId, async (c) => {
      const r = await c.query(
        `UPDATE tracker_links SET conflict_policy = 'platform_wins' WHERE id = $1 RETURNING version`,
        [l.id],
      );
      expect(r.rows[0].version).toBe(2);
    });
  });

  it('a failed sync names its error; the untrusted-text mark is sticky', async () => {
    const l = await link();
    expect(
      await state(
        db.su.query(
          `UPDATE tracker_links SET last_synced_at = now(), last_sync_status = 'failed' WHERE id = $1`,
          [l.id],
        ),
      ),
    ).toBe('23514');
    await db.su.query(`UPDATE tracker_links SET tracker_text_at = now() WHERE id = $1`, [l.id]);
    expect(
      await state(
        db.su.query(`UPDATE tracker_links SET tracker_text_at = NULL WHERE id = $1`, [l.id]),
      ),
    ).toBe('23514');
  });

  it('one open conflict per link, resolved once by the person in context', async () => {
    const l = await link();
    const conflict = () =>
      db.su.query<{ id: string }>(
        `INSERT INTO tracker_conflicts (tenant_id, company_id, link_id, task_id, reason, local_snapshot, external_snapshot, detected_by)
         VALUES ($1,$2,$3,$4,'both_changed','{}','{}',$5) RETURNING id`,
        [a.tenantId, a.companyId, l.id, l.task_id, a.userId],
      );
    const c1 = (await conflict()).rows[0]!.id;
    expect(await state(conflict())).toBe('23505');
    expect(
      await state(
        db.su.query(
          `UPDATE tracker_conflicts SET status = 'resolved', resolution = 'platform', resolved_by = $2, resolved_at = now() WHERE id = $1`,
          [c1, a.userId],
        ),
      ),
    ).toBe('23514'); // no person in context
    expect(
      await as(a.userId, a.tenantId, (c) =>
        state(c.query(`UPDATE tracker_conflicts SET reason = 'task_closed' WHERE id = $1`, [c1])),
      ),
    ).toBe('42501');
    await as(a.userId, a.tenantId, async (c) => {
      await c.query(
        `UPDATE tracker_conflicts SET status = 'resolved', resolution = 'tracker', resolved_by = $2, resolved_at = now() WHERE id = $1`,
        [c1, a.userId],
      );
      await c.query('COMMIT');
    });
    expect(
      await as(a.userId, a.tenantId, (c) =>
        state(
          c.query(
            `UPDATE tracker_conflicts SET resolution = 'platform', resolved_by = $2 WHERE id = $1`,
            [c1, a.userId],
          ),
        ),
      ),
    ).toBe('23514');
    await conflict(); // a new one may open after the first was resolved
  });

  it('another tenant sees no links; the worker reads only its own run task link', async () => {
    await link();
    await as(b.userId, b.tenantId, async (c) => {
      expect((await c.query(`SELECT count(*)::int AS n FROM tracker_links`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM tracker_conflicts`)).rows[0].n).toBe(0);
    });
    const g = await db.su.query(
      `SELECT has_table_privilege('aicos_worker', 'tracker_links', 'UPDATE') AS u,
              has_column_privilege('aicos_worker', 'tracker_links', 'tracker_text_at', 'SELECT') AS s,
              has_column_privilege('aicos_worker', 'tracker_links', 'issue_url', 'SELECT') AS url`,
    );
    expect(g.rows[0]).toEqual({ u: false, s: true, url: false });
  });

  it('an issues delivery flags matching links only through the definer and a recorded delivery', async () => {
    const l = await link();
    const flag = (delivery: string) =>
      as(a.userId, a.tenantId, async (c) => {
        const r = await c.query(
          `SELECT auth.flag_tracker_links($1::uuid, $2, 'ACME/Orders', $3) AS n`,
          [conn, delivery, l.issue_number],
        );
        await c.query('COMMIT');
        return r.rows[0].n as number;
      });
    expect(await flag('not-recorded')).toBe(0);
    await db.su.query(
      `INSERT INTO webhook_deliveries (tenant_id, company_id, connection_id, delivery_id, event, payload_sha256)
       VALUES ($1,$2,$3,'d-pr','pull_request',$4), ($1,$2,$3,'d-issue','issues',$4)`,
      [a.tenantId, a.companyId, conn, `sha256:${'b'.repeat(64)}`],
    );
    expect(await flag('d-pr')).toBe(0);
    expect(await flag('d-issue')).toBe(1);
    const r = await db.su.query(`SELECT needs_sync FROM tracker_links WHERE id = $1`, [l.id]);
    expect(r.rows[0].needs_sync).toBe(true);
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      // Without the definer, the runtime sees nothing.
      expect((await c.query(`SELECT count(*)::int AS n FROM tracker_links`)).rows[0].n).toBe(0);
    });
  });

  it('the shared webhook definer context may only read and flag links, never insert or delete (0029)', async () => {
    const l = await link();
    const policies = await db.su.query<{ policyname: string; cmd: string }>(
      `SELECT policyname, cmd FROM pg_policies
        WHERE tablename = 'tracker_links' AND 'aicos_owner' = ANY(roles) ORDER BY policyname`,
    );
    expect(policies.rows).toEqual([
      { policyname: 'tracker_links_definer_flag', cmd: 'UPDATE' },
      { policyname: 'tracker_links_definer_read', cmd: 'SELECT' },
      // The scheduled-sync claim (0035): read and lease only, in its own definer context.
      { policyname: 'tracker_links_sync_claim', cmd: 'UPDATE' },
      { policyname: 'tracker_links_sync_claim_read', cmd: 'SELECT' },
    ]);
    const owner = new pg.Client({ connectionString: db.ownerUrl });
    await owner.connect();
    try {
      await owner.query('BEGIN');
      await owner.query(`SELECT set_config('app.definer', 'webhook', true)`);
      const del = await owner.query(`DELETE FROM tracker_links WHERE id = $1`, [l.id]);
      expect(del.rowCount).toBe(0);
      const upd = await owner.query(
        `UPDATE tracker_links SET needs_sync = true WHERE id = $1 RETURNING id`,
        [l.id],
      );
      expect(upd.rowCount).toBe(1);
      await owner.query('SAVEPOINT s');
      expect(
        await state(
          owner.query(
            `INSERT INTO tracker_links (tenant_id, company_id, created_by, task_id, provider, repository_id, issue_number, issue_url)
             VALUES ($1,$2,$3,$4,'github_issues',$5,999999,'https://github.com/acme/orders/issues/9')`,
            [a.tenantId, a.companyId, a.userId, task, repo],
          ),
        ),
      ).toBe('42501');
      await owner.query('ROLLBACK');
    } finally {
      await owner.end();
    }
    const still = await db.su.query(`SELECT 1 FROM tracker_links WHERE id = $1`, [l.id]);
    expect(still.rowCount).toBe(1);
  });
});

describe('scheduled tracker sync claim (0035)', () => {
  const claim = async (limit: number, lease: number) => {
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      return (await c.query(`SELECT * FROM auth.claim_tracker_syncs($1, $2)`, [limit, lease])).rows;
    } finally {
      await c.end();
    }
  };

  it('leases flagged links across tenants once; never a link waiting on a conflict', async () => {
    expect(await state(claim(0, 300))).toBe('22023');
    expect(await state(claim(5, 10))).toBe('22023');
    // Earlier tests may have flagged links: clear them so the claim below is exact.
    await db.su.query(`UPDATE tracker_links SET needs_sync = false`);
    const flagged = await link({ needs_sync: true });
    await link({ needs_sync: true, last_sync_status: 'conflict', last_synced_at: new Date() });
    await link();
    const v0 = (await db.su.query(`SELECT version FROM tracker_links WHERE id = $1`, [flagged.id]))
      .rows[0].version;
    const rows = await claim(10, 300);
    expect(rows).toEqual([
      {
        tenant_id: a.tenantId,
        company_id: a.companyId,
        link_id: flagged.id,
        claim_token: expect.any(String),
      },
    ]);
    expect(await claim(10, 300)).toEqual([]);
    // The lease alone is bookkeeping: the link's version (If-Match) does not move.
    const after = (
      await db.su.query(
        `SELECT version, sync_claim_token, sync_claimed_until FROM tracker_links WHERE id = $1`,
        [flagged.id],
      )
    ).rows[0];
    expect(after.version).toBe(v0);
    expect(after.sync_claim_token).toBe(rows[0].claim_token);
    // A token without an expiry (or the reverse) is refused.
    expect(
      await state(
        db.su.query(`UPDATE tracker_links SET sync_claimed_until = NULL WHERE id = $1`, [
          flagged.id,
        ]),
      ),
    ).toBe('23514');
    // Another tenant's person never sees the claimed link.
    await as(b.userId, b.tenantId, async (c) => {
      expect(
        (await c.query(`SELECT id FROM tracker_links WHERE id = $1`, [flagged.id])).rows,
      ).toEqual([]);
    });
    const ver = async () =>
      (await db.su.query(`SELECT version FROM tracker_links WHERE id = $1`, [flagged.id])).rows[0]
        .version as number;
    // The failure count (0039) is bookkeeping too.
    await db.su.query(`UPDATE tracker_links SET sync_failures = 3 WHERE id = $1`, [flagged.id]);
    expect(await ver()).toBe(v0);
    expect(
      await state(
        db.su.query(`UPDATE tracker_links SET sync_failures = -1 WHERE id = $1`, [flagged.id]),
      ),
    ).toBe('23514');
    // A real change bumps the version, and so does a no-op write (e.g. a PATCH with the same
    // policy): every person's write gets a new ETag.
    await db.su.query(`UPDATE tracker_links SET needs_sync = false WHERE id = $1`, [flagged.id]);
    expect(await ver()).toBe(v0 + 1);
    await db.su.query(`UPDATE tracker_links SET conflict_policy = conflict_policy WHERE id = $1`, [
      flagged.id,
    ]);
    expect(await ver()).toBe(v0 + 2);
  });
});
