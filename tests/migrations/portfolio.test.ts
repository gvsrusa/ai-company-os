import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0020_portfolio constraints (CAP-012..015, LIF-008; ADR-0039): pg_trgm in a private schema,
 * consolidation guard, scheduled/consolidated decision shapes, interface version lifecycle
 * (forward only, contract columns immutable), retired versions refuse new edges and grants,
 * consumer migration state machine, plan approver ≠ proposer, reuse proposals, tenant isolation
 * and runtime column grants.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let proj: string;
let provider: string;
let consumer: string;
let iface: string;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const digest = (c: string) => `sha256:${c.repeat(64)}`;
let n = 0;
async function addVersion() {
  n += 1;
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO interface_versions (tenant_id, company_id, application_id, interface_id, semantic_version, contract_digest, contract, operations, environments, published_by)
       VALUES ($1,$2,$3,$4,$5,$6,'{}','[]',ARRAY['staging'],$7) RETURNING id`,
      [a.tenantId, a.companyId, provider, iface, `1.${n}.0`, digest(n.toString(16)), a.userId],
    )
  ).rows[0]!.id;
}
async function addEdge(version: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO dependency_edges (tenant_id, company_id, consumer_application_id, provider_application_id, interface_version_id, environment, provenance, created_by)
       VALUES ($1,$2,$3,$4,$5,'staging','inferred_candidate',$6) RETURNING id`,
      [a.tenantId, a.companyId, consumer, provider, version, a.userId],
    )
  ).rows[0]!.id;
}
async function addRequest(title: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO capability_requests (tenant_id, company_id, requester_project_id, consumer_application_id, provider_application_id, provider_project_id, title, requested_outcome, acceptance_criteria, gap_evidence, target_environment, data_classification, priority, requested_by)
       VALUES ($1,$2,$3,$4,$5,$3,$6,'outcome','["x"]','gap','staging','internal',3,$7) RETURNING id`,
      [a.tenantId, a.companyId, proj, consumer, provider, title, a.userId],
    )
  ).rows[0]!.id;
}
const deprecate = (id: string) =>
  db.su.query(
    `UPDATE interface_versions SET lifecycle = 'deprecated', deprecated_at = now(), sunset_date = '2030-01-01' WHERE id = $1`,
    [id],
  );

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'pf-alpha');
  b = await seedTenant(db.su, 'pf-beta');
  proj = (
    await db.su.query(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P') RETURNING id`,
      [a.tenantId, a.companyId],
    )
  ).rows[0].id;
  const prod = await db.su.query(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod','Prod') RETURNING id`,
    [a.tenantId, a.companyId],
  );
  const mk = async (slug: string) =>
    (
      await db.su.query(
        `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,$5,'App') RETURNING id`,
        [a.tenantId, a.companyId, prod.rows[0].id, proj, slug],
      )
    ).rows[0].id as string;
  provider = await mk('provider');
  consumer = await mk('consumer');
  iface = (
    await db.su.query(
      `INSERT INTO interfaces (tenant_id, company_id, application_id, slug, name) VALUES ($1,$2,$3,'orders','Orders') RETURNING id`,
      [a.tenantId, a.companyId, provider],
    )
  ).rows[0].id;
});
afterAll(async () => db?.drop());

describe('trigram similarity', () => {
  it('lives in a schema only app_runtime can use', async () => {
    const ns = await db.su.query(
      `SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'`,
    );
    expect(ns.rows).toEqual([{ nspname: 'extensions' }]);
    const r = await db.su.query(
      `SELECT has_schema_privilege('public', 'extensions', 'USAGE') AS pub,
              has_schema_privilege('app_runtime', 'extensions', 'USAGE') AS rt`,
    );
    expect(r.rows[0]).toEqual({ pub: false, rt: true });
    const s = await asRuntime(db.runtimeUrl, {}, (c) =>
      c.query(`SELECT extensions.similarity('refund totals', 'refund total') > 0.45 AS close`),
    );
    expect(s.rows[0].close).toBe(true);
  });
});

describe('interface version lifecycle', () => {
  it('moves forward only and never changes the contract', async () => {
    const v = await addVersion();
    expect(
      await sqlState(
        db.su.query(`UPDATE interface_versions SET semantic_version = '9.9.9' WHERE id = $1`, [v]),
      ),
    ).toBe('42501');
    expect(await sqlState(db.su.query(`DELETE FROM interface_versions WHERE id = $1`, [v]))).toBe(
      '42501',
    );
    // Shape: a deprecation needs its date and sunset; active → retired skips a stage.
    expect(
      await sqlState(
        db.su.query(`UPDATE interface_versions SET lifecycle = 'deprecated' WHERE id = $1`, [v]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(
          `UPDATE interface_versions SET lifecycle = 'retired', retired_at = now(), deprecated_at = now(), sunset_date = '2030-01-01' WHERE id = $1`,
          [v],
        ),
      ),
    ).toBe('23514');
    await deprecate(v);
    // A deprecation is recorded once (0021).
    expect(
      await sqlState(
        db.su.query(`UPDATE interface_versions SET sunset_date = '2031-01-01' WHERE id = $1`, [v]),
      ),
    ).toBe('23514');
    const row = await db.su.query(
      `SELECT lifecycle_version FROM interface_versions WHERE id = $1`,
      [v],
    );
    expect(row.rows[0].lifecycle_version).toBe(2);
    expect(
      await sqlState(
        db.su.query(
          `UPDATE interface_versions SET lifecycle = 'active', deprecated_at = NULL, sunset_date = NULL WHERE id = $1`,
          [v],
        ),
      ),
    ).toBe('23514');
    await db.su.query(
      `UPDATE interface_versions SET lifecycle = 'retired', retired_at = now() WHERE id = $1`,
      [v],
    );
    expect(
      await sqlState(
        db.su.query(`UPDATE interface_versions SET sunset_date = '2031-01-01' WHERE id = $1`, [v]),
      ),
    ).toBe('23514');
  });

  it('a replacement is an active version of the same interface', async () => {
    const v = await addVersion();
    const retired = await addVersion();
    await deprecate(retired);
    await db.su.query(
      `UPDATE interface_versions SET lifecycle = 'retired', retired_at = now() WHERE id = $1`,
      [retired],
    );
    expect(
      await sqlState(
        db.su.query(
          `UPDATE interface_versions SET lifecycle = 'deprecated', deprecated_at = now(), sunset_date = '2030-01-01', replacement_version_id = $2 WHERE id = $1`,
          [v, retired],
        ),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(
          `UPDATE interface_versions SET lifecycle = 'deprecated', deprecated_at = now(), sunset_date = '2030-01-01', replacement_version_id = $1 WHERE id = $1`,
          [v],
        ),
      ),
    ).toBe('23514');
  });

  it('retired versions take no new edges; all-retired interfaces no new or approved grants', async () => {
    const v = await addVersion();
    await addEdge(v);
    await deprecate(v);
    await db.su.query(
      `UPDATE interface_versions SET lifecycle = 'retired', retired_at = now() WHERE id = $1`,
      [v],
    );
    expect(await sqlState(addEdge(v))).toBe('23514');
    // A grant requested while a live version exists cannot be approved once all are retired.
    await addVersion();
    const g = await db.su.query(
      `INSERT INTO access_grants (tenant_id, company_id, consumer_application_id, provider_application_id, interface_id, environment, operations, justification, requested_by)
       VALUES ($1,$2,$3,$4,$5,'staging',ARRAY['GET /x'],'j',$6) RETURNING id`,
      [a.tenantId, a.companyId, consumer, provider, iface, a.userId],
    );
    await db.su.query(
      `UPDATE interface_versions SET lifecycle = 'deprecated', deprecated_at = now(), sunset_date = '2030-01-01' WHERE lifecycle = 'active' AND interface_id = $1`,
      [iface],
    );
    await db.su.query(
      `UPDATE interface_versions SET lifecycle = 'retired', retired_at = now() WHERE lifecycle <> 'retired' AND interface_id = $1`,
      [iface],
    );
    expect(
      await sqlState(
        db.su.query(
          `UPDATE access_grants SET status = 'approved', decided_by = $2, decided_at = now(), expires_at = now() + interval '1 day' WHERE id = $1`,
          [g.rows[0].id, b.userId],
        ),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO access_grants (tenant_id, company_id, consumer_application_id, provider_application_id, interface_id, environment, operations, justification, requested_by)
           VALUES ($1,$2,$3,$4,$5,'staging',ARRAY['GET /x'],'j',$6)`,
          [a.tenantId, a.companyId, consumer, provider, iface, a.userId],
        ),
      ),
    ).toBe('23514');
    // Rejection stays possible.
    await db.su.query(
      `UPDATE access_grants SET status = 'rejected', decided_by = $2, decided_at = now() WHERE id = $1`,
      [g.rows[0].id, b.userId],
    );
  });
});

describe('capability requests: consolidation and scheduling', () => {
  it('consolidates once into an unconsolidated primary of the same provider', async () => {
    const primary = await addRequest('primary');
    const dup = await addRequest('dup');
    const other = await addRequest('other');
    expect(
      await sqlState(
        db.su.query(`UPDATE capability_requests SET consolidated_into_id = id WHERE id = $1`, [
          dup,
        ]),
      ),
    ).toBe('23514');
    await db.su.query(`UPDATE capability_requests SET consolidated_into_id = $2 WHERE id = $1`, [
      dup,
      primary,
    ]);
    // No chains, and a primary cannot itself be consolidated.
    expect(
      await sqlState(
        db.su.query(`UPDATE capability_requests SET consolidated_into_id = $2 WHERE id = $1`, [
          other,
          dup,
        ]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(`UPDATE capability_requests SET consolidated_into_id = $2 WHERE id = $1`, [
          primary,
          other,
        ]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(`UPDATE capability_requests SET consolidated_into_id = $2 WHERE id = $1`, [
          dup,
          other,
        ]),
      ),
    ).toBe('23514');
  });

  it('scheduled and consolidated decisions carry their values; history is append-only', async () => {
    const r = await addRequest('sched');
    const ins = (kind: string, prio: number | null, related: string | null) =>
      db.su.query(
        `INSERT INTO capability_decisions (tenant_id, company_id, request_id, kind, actor_id, reason, from_state, to_state, provider_priority, scheduled_for, related_request_id)
         VALUES ($1,$2,$3,$4,$5,'r','submitted','submitted',$6,$7,$8) RETURNING id`,
        [a.tenantId, a.companyId, r, kind, a.userId, prio, prio ? '2027-01-01' : null, related],
      );
    expect(await sqlState(ins('scheduled', null, null))).toBe('23514');
    expect(await sqlState(ins('triage', 2, null))).toBe('23514');
    expect(await sqlState(ins('consolidated', null, null))).toBe('23514');
    const d = await ins('scheduled', 2, null);
    expect(
      await sqlState(
        db.su.query(`UPDATE capability_decisions SET provider_priority = 1 WHERE id = $1`, [
          d.rows[0].id,
        ]),
      ),
    ).toBe('42501');
    expect(await sqlState(ins('scheduled', 5, null))).toBe('23514');
  });
});

describe('consumer migrations, plans and reuse proposals', () => {
  it('migrations move pending → in_progress → migrated or to an approved exception only', async () => {
    const v = await addVersion();
    const edge = await addEdge(v);
    const task = (
      await db.su.query(
        `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'Migrate',$4) RETURNING id`,
        [a.tenantId, a.companyId, proj, a.userId],
      )
    ).rows[0].id;
    const m = (
      await db.su.query(
        `INSERT INTO consumer_migrations (tenant_id, company_id, interface_version_id, edge_id, consumer_application_id, owning_project_id, migration_task_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [a.tenantId, a.companyId, v, edge, consumer, proj, task],
      )
    ).rows[0].id;
    expect(
      await sqlState(
        db.su.query(`UPDATE consumer_migrations SET status = 'exception' WHERE id = $1`, [m]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(`UPDATE consumer_migrations SET status = 'migrated' WHERE id = $1`, [m]),
      ),
    ).toBe('23514');
    await db.su.query(`UPDATE consumer_migrations SET status = 'in_progress' WHERE id = $1`, [m]);
    await db.su.query(
      `UPDATE consumer_migrations SET status = 'migrated', migrated_at = now() WHERE id = $1`,
      [m],
    );
    expect(
      await sqlState(
        db.su.query(
          `UPDATE consumer_migrations SET status = 'in_progress', migrated_at = NULL WHERE id = $1`,
          [m],
        ),
      ),
    ).toBe('23514');
    expect(await sqlState(db.su.query(`DELETE FROM consumer_migrations WHERE id = $1`, [m]))).toBe(
      '42501',
    );
    const ver = await db.su.query(`SELECT version FROM consumer_migrations WHERE id = $1`, [m]);
    expect(ver.rows[0].version).toBe(3);
  });

  it('the plan approver is never the proposer', async () => {
    const c = await db.su.query(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'change_proposals_plan_not_proposer'`,
    );
    expect(c.rows[0].d).toMatch(/plan_approved_by <> proposed_by/);
  });

  it('accepted reuse proposals are final; rows stay in their tenant', async () => {
    const r1 = await addRequest('reuse-1');
    const p = (
      await db.su.query(
        `INSERT INTO reuse_proposals (tenant_id, company_id, rationale, proposed_owner_project_id, proposed_by)
         VALUES ($1,$2,'one capability',$3,$4) RETURNING id`,
        [a.tenantId, a.companyId, proj, a.userId],
      )
    ).rows[0].id;
    await db.su.query(
      `INSERT INTO reuse_proposal_requests (tenant_id, company_id, proposal_id, request_id) VALUES ($1,$2,$3,$4)`,
      [a.tenantId, a.companyId, p, r1],
    );
    expect(
      await sqlState(
        db.su.query(
          `UPDATE reuse_proposals SET status = 'accepted', accepted_at = now() WHERE id = $1`,
          [p],
        ),
      ),
    ).toBe('23514'); // needs its approval request
    expect(
      await sqlState(
        db.su.query(`UPDATE reuse_proposals SET rationale = 'other' WHERE id = $1`, [p]),
      ),
    ).toBe('23514');
    // Cross-tenant: the other tenant's member sees nothing; app_runtime cannot change rationale.
    const seen = await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, (c) =>
      c.query(`SELECT count(*)::int AS n FROM reuse_proposals`),
    );
    expect(seen.rows[0].n).toBe(0);
    expect(
      await sqlState(
        asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, (c) =>
          c.query(`UPDATE reuse_proposals SET rationale = 'x' WHERE id = $1`, [p]),
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlState(
        asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, (c) =>
          c.query(`UPDATE interface_versions SET contract = '{}'`),
        ),
      ),
    ).toBe('42501');
  });
});
