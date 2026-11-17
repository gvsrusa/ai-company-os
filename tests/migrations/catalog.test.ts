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
const ids: Record<string, string> = {};
const digest = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
const code = async (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

async function one(sqlText: string, params: unknown[]): Promise<string> {
  return (await db.su.query<{ id: string }>(sqlText + ' RETURNING id', params)).rows[0]!.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  ids.project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P')`,
    [a.tenantId, a.companyId],
  );
  ids.product = await one(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'commerce','Commerce')`,
    [a.tenantId, a.companyId],
  );
  for (const s of ['commerce-api', 'analytics']) {
    ids[s] = await one(
      `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,$5,$5)`,
      [a.tenantId, a.companyId, ids.product, ids.project, s],
    );
  }
  ids.iface = await one(
    `INSERT INTO interfaces (tenant_id, company_id, application_id, slug, name) VALUES ($1,$2,$3,'orders','Orders')`,
    [a.tenantId, a.companyId, ids['commerce-api']],
  );
  ids.v1 = await one(
    `INSERT INTO interface_versions (tenant_id, company_id, application_id, interface_id, semantic_version, contract_digest, contract, operations, environments, published_by)
     VALUES ($1,$2,$3,$4,'1.0.0',$5,'{}','[]',ARRAY['staging'],$6)`,
    [a.tenantId, a.companyId, ids['commerce-api'], ids.iface, digest(1), a.userId],
  );
  ids.evidence = await one(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, verifier_id) VALUES ($1,$2,'interface_version',$3,'declaration','test',$4)`,
    [a.tenantId, a.companyId, ids.v1, a.userId],
  );
});
afterAll(async () => db.drop());

const edge = (
  consumer: string,
  provider: string,
  version: string,
  provenance = 'declared',
  evidence: string | null = ids.evidence!,
  verifiedAt: Date | null = null,
) =>
  db.su.query(
    `INSERT INTO dependency_edges (tenant_id, company_id, consumer_application_id, provider_application_id, interface_version_id, environment, provenance, evidence_id, verified_at, created_by)
     VALUES ($1,$2,$3,$4,$5,'staging',$6,$7::uuid,$8::timestamptz,$9)`,
    [
      a.tenantId,
      a.companyId,
      consumer,
      provider,
      version,
      provenance,
      evidence,
      verifiedAt,
      a.userId,
    ],
  );

describe('catalog constraints (M2)', () => {
  it('published interface versions are immutable', async () => {
    expect(
      await code(db.su.query(`UPDATE interface_versions SET semantic_version = '9.9.9'`)),
    ).toBe('42501');
    expect(await code(db.su.query(`DELETE FROM interface_versions`))).toBe('42501');
  });
  it('rejects duplicate version numbers and duplicate content under one interface', async () => {
    const ins = (v: string, d: string) =>
      db.su.query(
        `INSERT INTO interface_versions (tenant_id, company_id, application_id, interface_id, semantic_version, contract_digest, contract, operations, environments, published_by) VALUES ($1,$2,$3,$4,$5,$6,'{}','[]',ARRAY['staging'],$7)`,
        [a.tenantId, a.companyId, ids['commerce-api'], ids.iface, v, d, a.userId],
      );
    expect(await code(ins('1.0.0', digest(2)))).toBe('23505');
    expect(await code(ins('1.0.1', digest(1)))).toBe('23505');
    expect(await code(ins('one', digest(3)))).toBe('23514');
  });
  it('evidence is immutable', async () => {
    expect(await code(db.su.query(`UPDATE evidence_records SET origin = 'x'`))).toBe('42501');
  });
  it('accepts a declared consumer→provider edge', async () => {
    expect(await code(edge(ids.analytics!, ids['commerce-api']!, ids.v1!))).toBeUndefined();
  });
  it('rejects duplicate active edges, self edges and edges to another provider’s version', async () => {
    expect(await code(edge(ids.analytics!, ids['commerce-api']!, ids.v1!))).toBe('23505');
    expect(await code(edge(ids['commerce-api']!, ids['commerce-api']!, ids.v1!))).toBe('23514');
    expect(await code(edge(ids['commerce-api']!, ids.analytics!, ids.v1!))).toBe('23503');
  });
  it('a verified provenance requires verified_at, and declared requires evidence', async () => {
    expect(
      await code(edge(ids.analytics!, ids['commerce-api']!, ids.v1!, 'verified_contract')),
    ).toBe('23514');
    expect(await code(edge(ids.analytics!, ids['commerce-api']!, ids.v1!, 'declared', null))).toBe(
      '23514',
    );
  });
  it('rejects edges across tenants or companies (composite keys)', async () => {
    const otherCompany = await one(
      `INSERT INTO companies (tenant_id, slug, name) VALUES ($1,'second-co','Second')`,
      [a.tenantId],
    );
    const p2 = await one(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj-two','P2')`,
      [a.tenantId, otherCompany],
    );
    const prod2 = await one(
      `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod2','P')`,
      [a.tenantId, otherCompany],
    );
    const app2 = await one(
      `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'other-app','O')`,
      [a.tenantId, otherCompany, prod2, p2],
    );
    expect(await code(edge(app2, ids['commerce-api']!, ids.v1!))).toBe('23503');
    expect(
      await code(
        db.su.query(
          `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'x-app','X')`,
          [b.tenantId, b.companyId, ids.product, ids.project],
        ),
      ),
    ).toBe('23503');
  });
  it('a repository can only claim verified with an observation time', async () => {
    expect(
      await code(
        db.su.query(
          `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, verification_status, created_by) VALUES ($1,$2,$3,'github','acme','shop','manual','https://github.com/acme/shop','verified',$4)`,
          [a.tenantId, a.companyId, ids['commerce-api'], a.userId],
        ),
      ),
    ).toBe('23514');
  });
  it('runtime role cannot rewrite versions, evidence or edge endpoints', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await code(
          c.query(`UPDATE dependency_edges SET provider_application_id = consumer_application_id`),
        ),
      ).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await code(c.query(`DELETE FROM evidence_records`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect((await c.query(`SELECT * FROM interface_versions`)).rowCount).toBe(0);
      expect((await c.query(`SELECT * FROM dependency_edges`)).rowCount).toBe(0);
    });
  });
});
