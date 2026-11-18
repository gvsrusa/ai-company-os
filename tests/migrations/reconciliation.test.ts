import { randomUUID } from 'node:crypto';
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
 * 0018_reconciliation constraints (INT-011, LIF-010; ADR-0037): local git repositories, interface
 * source locations, reconciliation schedules (interval >= 15 minutes, leased cross-tenant claim,
 * versioning that ignores the scheduler's bookkeeping), immutable runs naming their actor's kind,
 * and drift findings (kind/subject pairing, one open per subject, terminal resolution).
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let app: string;
let repo: string;
let iface: string;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

async function committed<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: db.runtimeUrl });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'recon-alpha');
  b = await seedTenant(db.su, 'recon-beta');
  const proj = await db.su.query(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P') RETURNING id`,
    [a.tenantId, a.companyId],
  );
  const prod = await db.su.query(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod','Prod') RETURNING id`,
    [a.tenantId, a.companyId],
  );
  app = (
    await db.su.query(
      `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'app-one','App') RETURNING id`,
      [a.tenantId, a.companyId, prod.rows[0].id, proj.rows[0].id],
    )
  ).rows[0].id;
  repo = (
    await db.su.query(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by) VALUES ($1,$2,$3,'local_git','acme','orders','manual','file:///srv/git/acme/orders',$4) RETURNING id`,
      [a.tenantId, a.companyId, app, a.userId],
    )
  ).rows[0].id;
  iface = (
    await db.su.query(
      `INSERT INTO interfaces (tenant_id, company_id, application_id, slug, name) VALUES ($1,$2,$3,'orders','Orders') RETURNING id`,
      [a.tenantId, a.companyId, app],
    )
  ).rows[0].id;
});
afterAll(async () => db?.drop());

describe('repositories and interface sources', () => {
  it('local_git repositories have file:// sources and no connection; github ones are https', async () => {
    const insert = (provider: string, uri: string) =>
      db.su.query(
        `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by) VALUES ($1,$2,$3,$4,'acme',$5,'manual',$6,$7)`,
        [a.tenantId, a.companyId, app, provider, `r${randomUUID().slice(0, 8)}`, uri, a.userId],
      );
    expect(await sqlState(insert('local_git', 'https://github.com/acme/x'))).toBe('23514');
    expect(await sqlState(insert('github', 'file:///srv/git/acme/x'))).toBe('23514');
    expect(await sqlState(insert('gitlab', 'https://gitlab.com/acme/x'))).toBe('23514');
  });

  it('an interface source is a safe relative path in a repository of its own company', async () => {
    const set = (repoId: string | null, path: string | null) =>
      db.su.query(
        `UPDATE interfaces SET source_repository_id = $1, source_path = $2 WHERE id = $3`,
        [repoId, path, iface],
      );
    for (const bad of ['../etc/passwd', '/etc/passwd', 'a//b', 'a/./b', '.hidden', '-x', 'a b'])
      expect(await sqlState(set(repo, bad)), bad).toBe('23514');
    expect(await sqlState(set(repo, null))).toBe('23514');
    expect(await sqlState(set(null, 'api/openapi.json'))).toBe('23514');
    // The composite FK binds the repository to the interface's tenant and company.
    expect(await sqlState(set(randomUUID(), 'api/openapi.json'))).toBe('23503');
    expect(await sqlState(set(repo, 'api/openapi.json'))).toBeUndefined();
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      // Only the source columns are updatable by the runtime role.
      expect(
        await sqlState(c.query(`UPDATE interfaces SET name = 'x' WHERE id = $1`, [iface])),
      ).toBe('42501');
    });
  });
});

describe('reconciliation schedules', () => {
  let schedule: string;
  it('needs an interval of at least 15 minutes, one per company', async () => {
    const insert = (minutes: number) =>
      db.su.query(
        `INSERT INTO reconciliation_schedules (tenant_id, company_id, interval_minutes, enabled, created_by, updated_by) VALUES ($1,$2,$3,true,$4,$4) RETURNING id`,
        [a.tenantId, a.companyId, minutes, a.userId],
      );
    expect(await sqlState(insert(14))).toBe('23514');
    expect(await sqlState(insert(10081))).toBe('23514');
    schedule = (await insert(15)).rows[0].id;
    expect(await sqlState(insert(30))).toBe('23505');
  });

  it('versions only interval/enabled changes, never the scheduler bookkeeping', async () => {
    await db.su.query(
      `UPDATE reconciliation_schedules SET next_run_at = now() + interval '1 hour', last_run_at = now() WHERE id = $1`,
      [schedule],
    );
    expect(
      (await db.su.query(`SELECT version FROM reconciliation_schedules WHERE id = $1`, [schedule]))
        .rows[0].version,
    ).toBe(1);
    await db.su.query(`UPDATE reconciliation_schedules SET interval_minutes = 20 WHERE id = $1`, [
      schedule,
    ]);
    expect(
      (await db.su.query(`SELECT version FROM reconciliation_schedules WHERE id = $1`, [schedule]))
        .rows[0].version,
    ).toBe(2);
    expect(
      await sqlState(
        db.su.query(`UPDATE reconciliation_schedules SET company_id = $1 WHERE id = $2`, [
          b.companyId,
          schedule,
        ]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(db.su.query(`DELETE FROM reconciliation_schedules WHERE id = $1`, [schedule])),
    ).toBe('42501');
  });

  it('is claimed across tenants with a lease, once, and only when due and enabled', async () => {
    await db.su.query(
      `UPDATE reconciliation_schedules SET next_run_at = now() - interval '1 minute' WHERE id = $1`,
      [schedule],
    );
    expect(
      await sqlState(
        committed((c) => c.query(`SELECT * FROM auth.claim_reconciliation_schedules(0, 600)`)),
      ),
    ).toBe('22023');
    expect(
      await sqlState(
        committed((c) => c.query(`SELECT * FROM auth.claim_reconciliation_schedules(5, 10)`)),
      ),
    ).toBe('22023');
    const claim = await committed(
      async (c) =>
        (await c.query(`SELECT * FROM auth.claim_reconciliation_schedules(5, 600)`)).rows,
    );
    expect(claim).toEqual([
      {
        tenant_id: a.tenantId,
        company_id: a.companyId,
        schedule_id: schedule,
        claim_token: expect.any(String),
      },
    ]);
    const again = await committed(
      async (c) =>
        (await c.query(`SELECT * FROM auth.claim_reconciliation_schedules(5, 600)`)).rows,
    );
    expect(again).toEqual([]);
    await db.su.query(
      `UPDATE reconciliation_schedules SET claim_token = NULL, claimed_until = NULL, enabled = false WHERE id = $1`,
      [schedule],
    );
    expect(
      await committed(
        async (c) =>
          (await c.query(`SELECT * FROM auth.claim_reconciliation_schedules(5, 600)`)).rows,
      ),
    ).toEqual([]);
    // Without the claim function, a person of another tenant sees no schedule.
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect((await c.query(`SELECT id FROM reconciliation_schedules`)).rows).toEqual([]);
    });
  });
});

describe('reconciliation runs', () => {
  it('name their actor with its own kind and are immutable', async () => {
    const run = (c: pg.Client, actorType: string, actor: string, trigger = 'manual') =>
      c.query(
        `INSERT INTO reconciliation_runs (tenant_id, company_id, trigger, actor_type, actor_id, status, counts, failures, started_at, schedule_id)
         VALUES ($1,$2,$3,$4,$5,'succeeded','{}','[]',now(), NULL) RETURNING id`,
        [a.tenantId, a.companyId, trigger, actorType, actor],
      );
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(run(c, 'service', a.userId))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(run(c, 'human', b.userId))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      // A scheduled run is always the service principal's.
      expect(await sqlState(run(c, 'human', a.userId, 'schedule'))).toBe('23514');
    });
    const id = await asRuntime(
      db.runtimeUrl,
      { userId: a.userId, tenantId: a.tenantId },
      async (c) => {
        const r = await run(c, 'human', a.userId);
        expect(await sqlState(c.query(`UPDATE reconciliation_runs SET status = 'succeeded'`))).toBe(
          '42501',
        );
        return r.rows[0].id as string;
      },
    );
    expect(id).toBeTruthy();
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO reconciliation_runs (tenant_id, company_id, trigger, actor_type, actor_id, status, counts, failures, started_at)
           VALUES ($1,$2,'manual','human',$3,'succeeded','{}','[{"kind":"x","id":null,"error":"e"}]',now())`,
          [a.tenantId, a.companyId, a.userId],
        ),
      ),
    ).toBe('23514');
  });
});

describe('drift findings', () => {
  const insert = (kind: string, subjectType: string, subject = iface, fp = 'a'.repeat(64)) =>
    db.su.query(
      `INSERT INTO drift_findings (tenant_id, company_id, kind, subject_type, subject_id, fingerprint, details, detected_by)
       VALUES ($1,$2,$3,$4,$5,$6,'{}',$7) RETURNING id, version`,
      [a.tenantId, a.companyId, kind, subjectType, subject, fp, a.userId],
    );
  let finding: string;

  it('pairs each kind with its subject type and keeps one open finding per subject', async () => {
    expect(await sqlState(insert('api_spec_drift', 'repository'))).toBe('23514');
    expect(await sqlState(insert('schema_drift', 'interface'))).toBe('23514');
    expect(await sqlState(insert('api_spec_drift', 'interface', iface, 'nothex'))).toBe('23514');
    finding = (await insert('api_spec_drift', 'interface')).rows[0].id;
    expect(await sqlState(insert('api_spec_drift', 'interface', iface, 'b'.repeat(64)))).toBe(
      '23505',
    );
  });

  it('is seen again without a new version, resolved once (terminal), never deleted', async () => {
    await db.su.query(
      `UPDATE drift_findings SET last_seen_at = now() + interval '1 second' WHERE id = $1`,
      [finding],
    );
    const v = async () =>
      (await db.su.query(`SELECT version FROM drift_findings WHERE id = $1`, [finding])).rows[0]
        .version as number;
    expect(await v()).toBe(1);
    expect(
      await sqlState(
        db.su.query(`UPDATE drift_findings SET subject_id = $1 WHERE id = $2`, [repo, finding]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(`UPDATE drift_findings SET resolved_at = now() WHERE id = $1`, [finding]),
      ),
    ).toBe('23514');
    await db.su.query(
      `UPDATE drift_findings SET resolved_at = now(), resolved_by = $1, resolution = 'resolved', resolution_reason = 'known' WHERE id = $2`,
      [a.userId, finding],
    );
    expect(await v()).toBe(2);
    expect(
      await sqlState(
        db.su.query(`UPDATE drift_findings SET resolution_reason = 'changed' WHERE id = $1`, [
          finding,
        ]),
      ),
    ).toBe('23514');
    expect(await sqlState(db.su.query(`DELETE FROM drift_findings WHERE id = $1`, [finding]))).toBe(
      '42501',
    );
    // A person-resolved fingerprint cannot be recorded again; an automatic resolution can recur.
    expect(await sqlState(insert('api_spec_drift', 'interface'))).toBe('23505');
    const other = (await insert('api_spec_drift', 'interface', iface, 'c'.repeat(64))).rows[0].id;
    await db.su.query(
      `UPDATE drift_findings SET resolved_at = now(), resolved_by = $1, resolution = 'no_longer_detected', resolution_reason = 'gone' WHERE id = $2`,
      [a.userId, other],
    );
    expect(
      await sqlState(insert('api_spec_drift', 'interface', iface, 'c'.repeat(64))),
    ).toBeUndefined();
  });

  it('is tenant-scoped under RLS and updatable only in its resolution columns', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect((await c.query(`SELECT id FROM drift_findings`)).rows).toEqual([]);
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT id FROM drift_findings`)).rows.length).toBeGreaterThan(0);
      expect(await sqlState(c.query(`UPDATE drift_findings SET kind = 'stale_repository'`))).toBe(
        '42501',
      );
    });
  });
});

describe('fix round 1 constraints', () => {
  it('application lifecycle moves forward only; retired is terminal', async () => {
    const set = (state: string) =>
      db.su.query(`UPDATE applications SET lifecycle_state = $1 WHERE id = $2`, [state, app]);
    expect(await sqlState(set('live'))).toBeUndefined();
    expect(await sqlState(set('development'))).toBe('23514');
    expect(await sqlState(set('retired'))).toBeUndefined();
    for (const back of ['deprecated', 'live', 'planned'])
      expect(await sqlState(set(back))).toBe('23514');
  });

  it('findings name their detector and resolver; a resolved acknowledgement lapses once', async () => {
    const repoSubject = repo;
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await sqlState(
          c.query(
            `INSERT INTO drift_findings (tenant_id, company_id, kind, subject_type, subject_id, fingerprint, details, detected_by)
             VALUES ($1,$2,'stale_repository','repository',$3,$4,'{}',$5)`,
            [a.tenantId, a.companyId, repoSubject, 'd'.repeat(64), b.userId],
          ),
        ),
      ).toBe('42501');
    });
    const f = (
      await db.su.query(
        `INSERT INTO drift_findings (tenant_id, company_id, kind, subject_type, subject_id, fingerprint, details, detected_by)
         VALUES ($1,$2,'stale_repository','repository',$3,$4,'{}',$5) RETURNING id`,
        [a.tenantId, a.companyId, repoSubject, 'd'.repeat(64), a.userId],
      )
    ).rows[0].id as string;
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      // Resolving in someone else's name is refused.
      expect(
        await sqlState(
          c.query(
            `UPDATE drift_findings SET resolved_at = now(), resolved_by = $1, resolution = 'resolved', resolution_reason = 'x' WHERE id = $2`,
            [b.userId, f],
          ),
        ),
      ).toBe('42501');
    });
    // An open finding's acknowledgement cannot lapse.
    expect(
      await sqlState(
        db.su.query(`UPDATE drift_findings SET acknowledgement_lapsed_at = now() WHERE id = $1`, [
          f,
        ]),
      ),
    ).toBe('23514');
    await db.su.query(
      `UPDATE drift_findings SET resolved_at = now(), resolved_by = $1, resolution = 'resolved', resolution_reason = 'ack' WHERE id = $2`,
      [a.userId, f],
    );
    // The reconciling actor (here the service principal) may lapse it; it lapses only once.
    const s = await committed(
      async (c) =>
        (await c.query<{ id: string }>(`SELECT auth.service_principal($1) AS id`, [a.tenantId]))
          .rows[0]!.id,
    );
    await asRuntime(db.runtimeUrl, { userId: s, tenantId: a.tenantId }, async (c) => {
      const r = await c.query(
        `UPDATE drift_findings SET acknowledgement_lapsed_at = now() WHERE id = $1`,
        [f],
      );
      expect(r.rowCount).toBe(1);
    });
    await db.su.query(`UPDATE drift_findings SET acknowledgement_lapsed_at = now() WHERE id = $1`, [
      f,
    ]);
    expect(
      await sqlState(
        db.su.query(`UPDATE drift_findings SET acknowledgement_lapsed_at = now() WHERE id = $1`, [
          f,
        ]),
      ),
    ).toBe('23514');
    // After it lapsed, the same fingerprint may be recorded again.
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO drift_findings (tenant_id, company_id, kind, subject_type, subject_id, fingerprint, details, detected_by)
           VALUES ($1,$2,'stale_repository','repository',$3,$4,'{}',$5)`,
          [a.tenantId, a.companyId, repoSubject, 'd'.repeat(64), a.userId],
        ),
      ),
    ).toBeUndefined();
  });

  it('counts restricted API-spec knowledge for anyone who cannot read it (0037)', async () => {
    const s = await committed(
      async (c) =>
        (await c.query<{ id: string }>(`SELECT auth.service_principal($1) AS id`, [a.tenantId]))
          .rows[0]!.id,
    );
    const count = (userId: string) =>
      asRuntime(
        db.runtimeUrl,
        { userId, tenantId: a.tenantId },
        async (c) =>
          (await c.query(`SELECT auth.restricted_api_spec_knowledge($1) AS n`, [iface])).rows[0].n,
      );
    expect(await count(s)).toBe(0);
    const v = (
      await db.su.query<{ id: string }>(
        `INSERT INTO interface_versions (tenant_id, company_id, application_id, interface_id, semantic_version, contract_digest, contract, operations, environments, published_by)
         VALUES ($1,$2,$3,$4,'9.0.0',$5,'{}','[]',ARRAY['production'],$6) RETURNING id`,
        [a.tenantId, a.companyId, app, iface, `sha256:${'9'.repeat(64)}`, a.userId],
      )
    ).rows[0]!.id;
    await db.su.query(
      `INSERT INTO knowledge_items (tenant_id, company_id, scope_type, scope_id, kind, title, body, source_type, classification, origin_interface_version_id, author_type, author_id)
       VALUES ($1,$2,'company',$2,'fact','Orders internals','restricted notes','api_spec','restricted',$3,'human',$4)`,
      [a.tenantId, a.companyId, v, a.userId],
    );
    const member = (
      await db.su.query<{ id: string }>(
        `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos','recon-member','M') RETURNING id`,
      )
    ).rows[0]!.id;
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1,$2,'member','active')`,
      [a.tenantId, member],
    );
    // The service principal and a member cannot read it: counted. The owner reads (and marks)
    // it: 0. Someone of another tenant (not a member here): nothing.
    expect(await count(s)).toBe(1);
    expect(await count(member)).toBe(1);
    expect(await count(a.userId)).toBe(0);
    expect(
      await asRuntime(
        db.runtimeUrl,
        { userId: b.userId, tenantId: a.tenantId },
        async (c) =>
          (await c.query(`SELECT auth.restricted_api_spec_knowledge($1) AS n`, [iface])).rows[0].n,
      ),
    ).toBeNull();
  });
});
