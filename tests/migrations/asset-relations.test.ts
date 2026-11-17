import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateToLatest } from '@aicos/database';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0012_asset_relations constraints (KNW-004, KNW-005, KNW-007): the one-time backfill of
 * catalog-implied relations when upgrading from 0011, relation shapes, endpoints in the same
 * tenant and company, immutability, origin columns on knowledge, evidence links that hide with a
 * restricted item, append-only ingest failures, and the runtime grants.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const ids: Record<string, string> = {};
const digest = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;
const relate = (
  from: [string, string],
  relation: string,
  to: [string, string],
  s: Seeded = a,
  origin = relation === 'derives_from' ? 'declared' : 'catalog',
) =>
  db.su.query(
    `INSERT INTO asset_relations (tenant_id, company_id, from_type, from_id, relation, to_type, to_id, origin, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [s.tenantId, s.companyId, from[0], from[1], relation, to[0], to[1], origin, s.userId],
  );

beforeAll(async () => {
  // Arrange a pre-0012 catalog, then upgrade, so the backfill runs against real rows.
  db = await createTestDatabase('0011_knowledge');
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  const t = [a.tenantId, a.companyId];
  ids.project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P')`,
    t,
  );
  ids.product = await one(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod','P')`,
    t,
  );
  for (const k of ['provider', 'consumer', 'candidate'])
    ids[k] = await one(
      `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,$5,$5)`,
      [...t, ids.product, ids.project, `${k}-app`],
    );
  ids.repo = await one(
    `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
     VALUES ($1,$2,$3,'github','acme','orders','manual','https://github.com/acme/orders',$4)`,
    [...t, ids.provider, a.userId],
  );
  ids.iface = await one(
    `INSERT INTO interfaces (tenant_id, company_id, application_id, slug, name) VALUES ($1,$2,$3,'orders','Orders')`,
    [...t, ids.provider],
  );
  ids.v1 = await one(
    `INSERT INTO interface_versions (tenant_id, company_id, application_id, interface_id, semantic_version, contract_digest, contract, operations, environments, published_by)
     VALUES ($1,$2,$3,$4,'1.0.0',$5,'{}','[]',ARRAY['production'],$6)`,
    [...t, ids.provider, ids.iface, digest(1), a.userId],
  );
  ids.asset = await one(
    `INSERT INTO data_assets (tenant_id, company_id, owning_application_id, slug, name) VALUES ($1,$2,$3,'orders-table','Orders table')`,
    [...t, ids.provider],
  );
  ids.evidence = await one(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, verifier_id)
     VALUES ($1,$2,'dependency_edge',gen_random_uuid(),'declaration','api:declare',$3)`,
    [...t, a.userId],
  );
  await db.su.query(
    `INSERT INTO dependency_edges (tenant_id, company_id, consumer_application_id, provider_application_id, interface_version_id, environment, provenance, evidence_id, created_by)
     VALUES ($1,$2,$3,$4,$5,'production','declared',$6,$7)`,
    [...t, ids.consumer, ids.provider, ids.v1, ids.evidence, a.userId],
  );
  // A candidate edge is not known consumption: it is not backfilled.
  await db.su.query(
    `INSERT INTO dependency_edges (tenant_id, company_id, consumer_application_id, provider_application_id, interface_version_id, environment, provenance, created_by)
     VALUES ($1,$2,$3,$4,$5,'production','inferred_candidate',$6)`,
    [...t, ids.candidate, ids.provider, ids.v1, a.userId],
  );
  await migrateToLatest(db.ownerUrl);
}, 120_000);
afterAll(async () => db.drop());

describe('0012 backfill', () => {
  it('derives contains, produces and consumes relations from the existing catalog', async () => {
    const r = await db.su.query(
      `SELECT from_type, from_id, relation, to_type, to_id, origin, evidence_id FROM asset_relations
       WHERE tenant_id = $1 ORDER BY relation, from_type, to_type`,
      [a.tenantId],
    );
    expect(r.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relation: 'contains',
          from_id: ids.product,
          to_id: ids.provider,
        }),
        expect.objectContaining({
          relation: 'contains',
          from_id: ids.product,
          to_id: ids.consumer,
        }),
        expect.objectContaining({
          relation: 'contains',
          from_id: ids.product,
          to_id: ids.candidate,
        }),
        expect.objectContaining({ relation: 'contains', from_id: ids.provider, to_id: ids.repo }),
        expect.objectContaining({ relation: 'produces', from_id: ids.provider, to_id: ids.iface }),
        expect.objectContaining({ relation: 'produces', from_id: ids.provider, to_id: ids.asset }),
        expect.objectContaining({
          relation: 'consumes',
          from_id: ids.consumer,
          to_type: 'interface',
          to_id: ids.iface,
          evidence_id: ids.evidence,
        }),
      ]),
    );
    expect(r.rows).toHaveLength(7);
    expect(r.rows.every((x) => x.origin === 'catalog')).toBe(true);
  });

  it('leaves row security forced on every table it relaxed', async () => {
    const r = await db.su.query(
      `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
         AND relrowsecurity AND NOT relforcerowsecurity`,
    );
    expect(r.rows).toEqual([]);
  });
});

describe('asset_relations constraints', () => {
  it('refuses relation shapes the model does not define', async () => {
    expect(
      await sqlState(relate(['interface', ids.iface], 'contains', ['application', ids.provider])),
    ).toBe('23514');
    expect(
      await sqlState(relate(['product', ids.product], 'consumes', ['interface', ids.iface])),
    ).toBe('23514');
    // derives_from is declared lineage; catalog relations are never "declared".
    expect(
      await sqlState(
        relate(['data_asset', ids.asset], 'derives_from', ['interface', ids.iface], a, 'catalog'),
      ),
    ).toBe('23514');
    expect(
      await sqlState(relate(['data_asset', ids.asset], 'derives_from', ['data_asset', ids.asset])),
    ).toBe('23514');
  });

  it('requires both endpoints in the same tenant and company', async () => {
    const foreignProduct = await one(
      `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'bprod','B')`,
      [b.tenantId, b.companyId],
    );
    expect(
      await sqlState(
        relate(['product', foreignProduct], 'contains', ['application', ids.provider]),
      ),
    ).toBe('23503');
    // A deployment record does not exist yet, so nothing can point at one.
    expect(
      await sqlState(
        relate(['deployment', ids.asset], 'deployed_as', ['artifact', ids.asset], a, 'catalog'),
      ),
    ).toBe('23503');
    await relate(['data_asset', ids.asset], 'derives_from', ['interface', ids.iface]);
    expect(
      await sqlState(relate(['data_asset', ids.asset], 'derives_from', ['interface', ids.iface])),
    ).toBe('23505');
  });

  it('is immutable, and the runtime role may only read and insert in its own tenant', async () => {
    expect(await sqlState(db.su.query(`UPDATE asset_relations SET observed_at = now()`))).toBe(
      '42501',
    );
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        (await c.query(`SELECT count(*)::int AS n FROM asset_relations`)).rows[0].n,
      ).toBeGreaterThan(0);
      expect(await sqlState(c.query(`DELETE FROM asset_relations`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(c.query(`UPDATE asset_relations SET origin = 'catalog'`))).toBe(
        '42501',
      );
    });
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect((await c.query(`SELECT count(*)::int AS n FROM asset_relations`)).rows[0].n).toBe(0);
      expect(
        await sqlState(
          c.query(
            `INSERT INTO asset_relations (tenant_id, company_id, from_type, from_id, relation, to_type, to_id, origin, created_by)
             VALUES ($1,$2,'data_asset',$3,'derives_from','interface',$4,'declared',$5)`,
            [a.tenantId, a.companyId, ids.asset, ids.iface, b.userId],
          ),
        ),
        // The endpoint trigger runs with the caller's visibility: alpha's assets do not exist.
      ).toBe('23503');
    });
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      // A row for another tenant is refused by the row policy.
      expect(
        await sqlState(
          c.query(
            `INSERT INTO knowledge_ingest_failures (tenant_id, company_id, subject_type, subject_id, error, actor_id, correlation_id)
             VALUES ($1,$2,'task',gen_random_uuid(),'x',$3,gen_random_uuid())`,
            [a.tenantId, a.companyId, b.userId],
          ),
        ),
      ).toBe('42501');
    });
  });
});

describe('knowledge origin, evidence links and ingest failures', () => {
  it('keeps a single, same-company origin that is immutable', async () => {
    const insert = (origin: { task?: string | null; version?: string | null }, s = a) =>
      db.su.query<{ id: string }>(
        `INSERT INTO knowledge_items (tenant_id, company_id, scope_type, scope_id, kind, title, body, source_type, source_revision,
           origin_task_id, origin_interface_version_id, author_type, author_id)
         VALUES ($1,$2,'company',$2,'fact','Orders 1.0.0','Contract','api_spec',$3,$4,$5,'human',$6) RETURNING id`,
        [s.tenantId, s.companyId, digest(1), origin.task ?? null, origin.version ?? null, s.userId],
      );
    const task = await one(
      `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'T',$4)`,
      [a.tenantId, a.companyId, ids.project, a.userId],
    );
    expect(await sqlState(insert({ task, version: ids.v1 }))).toBe('23514');
    expect(await sqlState(insert({ version: ids.v1 }, b))).toBe('23503');
    const item = (await insert({ version: ids.v1 })).rows[0]!.id;
    expect(
      await sqlState(
        db.su.query(`UPDATE knowledge_items SET origin_interface_version_id = NULL WHERE id = $1`, [
          item,
        ]),
      ),
    ).toBe('23514');
    ids.item = item;
  });

  it('hides evidence links of restricted items from members and keeps failures append-only', async () => {
    const member = await one(
      `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos', 'sub-member-0012', 'M')`,
      [],
    );
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1,$2,'member','active')`,
      [a.tenantId, member],
    );
    const restricted = await one(
      `INSERT INTO knowledge_items (tenant_id, company_id, scope_type, scope_id, kind, title, body, source_type, classification, author_type, author_id)
       VALUES ($1,$2,'company',$2,'summary','Secret','Body','human','restricted','human',$3)`,
      [a.tenantId, a.companyId, a.userId],
    );
    for (const k of [ids.item, restricted])
      await db.su.query(
        `INSERT INTO knowledge_evidence (tenant_id, company_id, knowledge_item_id, evidence_id) VALUES ($1,$2,$3,$4)`,
        [a.tenantId, a.companyId, k, ids.evidence],
      );
    const seen = (userId: string) =>
      asRuntime(db.runtimeUrl, { userId, tenantId: a.tenantId }, async (c) =>
        (await c.query(`SELECT knowledge_item_id FROM knowledge_evidence ORDER BY 1`)).rows.map(
          (r) => r.knowledge_item_id,
        ),
      );
    expect((await seen(a.userId)).sort()).toEqual([ids.item, restricted].sort());
    expect(await seen(member)).toEqual([ids.item]);

    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      const f = await c.query<{ id: string }>(
        `INSERT INTO knowledge_ingest_failures (tenant_id, company_id, subject_type, subject_id, error_code, error, actor_id, correlation_id)
         VALUES ($1,$2,'task',gen_random_uuid(),'23514','too big',$3,gen_random_uuid()) RETURNING id`,
        [a.tenantId, a.companyId, a.userId],
      );
      expect(f.rows).toHaveLength(1);
      expect(await sqlState(c.query(`DELETE FROM knowledge_ingest_failures`))).toBe('42501');
    });
    await db.su.query(
      `INSERT INTO knowledge_ingest_failures (tenant_id, company_id, subject_type, subject_id, error, actor_id, correlation_id)
       VALUES ($1,$2,'interface_version',$3,'refused',$4,gen_random_uuid())`,
      [a.tenantId, a.companyId, ids.v1, a.userId],
    );
    expect(await sqlState(db.su.query(`UPDATE knowledge_ingest_failures SET error = 'x'`))).toBe(
      '42501',
    );
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect(
        (await c.query(`SELECT count(*)::int AS n FROM knowledge_ingest_failures`)).rows[0].n,
      ).toBe(0);
    });
  });
});
