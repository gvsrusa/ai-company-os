import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApplicationDetail,
  CatalogSearchResult,
  DependencyEdge,
  InterfaceDetail,
  InterfaceVersionDetail,
  ProductPage,
  Repository,
} from '@aicos/contracts';
import { contractDigest } from '@aicos/application-catalog';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { startNative, stopNative } from '../support/native-api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient;
let p: Portfolio;
let h: Record<string, string>;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  alice = client(native.publicUrl, 'alice@alpha.test');
  const tenant = await createTenant(alice, 'catalog-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
});
afterAll(async () => {
  await stopNative(native?.child);
  await db.drop();
});

describe('M2 catalog: two registered systems (exit gate)', () => {
  it('application detail shows ownership, product and published contract', async () => {
    const d = ApplicationDetail.parse(
      (await alice.get(`/v1/applications/${p.commerceApp}`, h).expect(200)).body,
    );
    expect(d.owningProject).toEqual({ id: p.commerceProject, name: 'Commerce' });
    expect(d.product.name).toBe('Commerce');
    expect(d.interfaces).toHaveLength(1);
    expect(d.interfaces[0]!.versions[0]).toMatchObject({
      semanticVersion: '1.0.0',
      contractDigest: contractDigest(ordersV1()),
      environments: ['staging'],
    });
    expect(d.interfaces[0]!.versions[0]!.operations.map((o) => `${o.method} ${o.path}`)).toEqual([
      'GET /orders',
      'GET /orders/{orderId}',
    ]);
  });

  it('stores the exact contract snapshot with contract_snapshot evidence', async () => {
    const v = InterfaceVersionDetail.parse(
      (await alice.get(`/v1/interface-versions/${p.ordersV1}`, h).expect(200)).body,
    );
    expect(v.contract).toEqual(ordersV1());
    expect(v.evidenceIds).toHaveLength(1);
    const e = await db.su.query(
      `SELECT evidence_type, content_sha256, origin FROM evidence_records WHERE id = $1`,
      [v.evidenceIds[0]],
    );
    expect(e.rows[0]).toEqual({
      evidence_type: 'contract_snapshot',
      content_sha256: v.contractDigest,
      origin: 'api:publish',
    });
  });

  it("Product B's team discovers Product A's contract, version and owner via scoped search", async () => {
    const r = CatalogSearchResult.parse(
      (await alice.get(`/v1/companies/${p.company}/catalog/search?q=orders`, h).expect(200)).body,
    );
    expect(r.coverage).toBe('registered_only');
    const ops = r.items.filter((i) => i.kind === 'operation');
    expect(ops.map((o) => `${o.method} ${o.path}`).sort()).toEqual([
      'GET /orders',
      'GET /orders/{orderId}',
    ]);
    expect(ops[0]).toMatchObject({
      applicationId: p.commerceApp,
      owningProjectName: 'Commerce',
      semanticVersion: '1.0.0',
      interfaceVersionId: p.ordersV1,
    });
    expect(r.items.some((i) => i.kind === 'interface' && i.title === 'Orders API')).toBe(true);
  });

  it('search treats LIKE wildcards literally', async () => {
    const r = CatalogSearchResult.parse(
      (await alice.get(`/v1/companies/${p.company}/catalog/search?q=%25%25`, h).expect(200)).body,
    );
    expect(r.items).toEqual([]);
  });

  it('declares a consumer→provider dependency with declaration evidence, not verification', async () => {
    const r = await alice
      .post(
        `/v1/applications/${p.analyticsApp}/dependencies`,
        { interfaceVersionId: p.ordersV1, environment: 'staging' },
        h,
      )
      .expect(201);
    const e = DependencyEdge.parse(r.body);
    expect(e).toMatchObject({
      consumerApplicationId: p.analyticsApp,
      providerApplicationId: p.commerceApp,
      provenance: 'declared',
      verifiedAt: null,
      semanticVersion: '1.0.0',
    });
    const ev = await db.su.query(
      `SELECT evidence_type, subject_id FROM evidence_records WHERE id = $1`,
      [e.evidenceId],
    );
    expect(ev.rows[0]).toEqual({ evidence_type: 'declaration', subject_id: e.id });
    const provider = ApplicationDetail.parse(
      (await alice.get(`/v1/applications/${p.commerceApp}`, h).expect(200)).body,
    );
    expect(provider.consumedBy.map((c) => c.consumerName)).toEqual(['Analytics Service']);
  });

  it('rejects duplicate, self and wrong-environment dependencies', async () => {
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/dependencies`,
        { interfaceVersionId: p.ordersV1, environment: 'staging' },
        h,
      )
      .expect(409);
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/dependencies`,
        { interfaceVersionId: p.ordersV1, environment: 'staging' },
        h,
      )
      .expect(400);
    const r = await alice
      .post(
        `/v1/applications/${p.analyticsApp}/dependencies`,
        { interfaceVersionId: p.ordersV1, environment: 'production' },
        h,
      )
      .expect(400);
    expect(r.body.detail).toMatch(/not published for production/);
  });
});

describe('contract publication rules (LIF-004)', () => {
  it('refuses to republish identical content under a new version', async () => {
    const r = await alice
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: '1.0.1', environments: ['staging'], contract: ordersV1() },
        h,
      )
      .expect(409);
    expect(r.body.detail).toMatch(/already published as version 1.0.0/);
  });
  it('refuses to reuse a version number for different content', async () => {
    const changed = ordersV1();
    (changed.info as Record<string, unknown>).description = 'changed';
    await alice
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: '1.0.0', environments: ['staging'], contract: changed },
        h,
      )
      .expect(409);
  });
  it('rejects invalid documents and external $ref with field errors', async () => {
    const r = await alice
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: '2.0.0', environments: ['staging'], contract: { openapi: '3.1.0' } },
        h,
      )
      .expect(400);
    expect(r.body.errors[0].path).toBe('contract');
    const ext = ordersV1();
    (ext.components as { schemas: Record<string, unknown> }).schemas.Order = {
      $ref: 'https://example.com/order.json',
    };
    const r2 = await alice
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: '2.0.0', environments: ['staging'], contract: ext },
        h,
      )
      .expect(400);
    expect(r2.body.errors[0].message).toMatch(/external \$ref/);
  });
  it('lists versions newest first on the interface record', async () => {
    const changed = ordersV1();
    (changed.info as Record<string, unknown>).version = '1.1.0';
    await alice
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: '1.1.0', environments: ['staging', 'production'], contract: changed },
        h,
      )
      .expect(201);
    const i = InterfaceDetail.parse(
      (await alice.get(`/v1/interfaces/${p.ordersInterface}`, h).expect(200)).body,
    );
    expect(i.versions.map((v) => v.semanticVersion)).toEqual(['1.1.0', '1.0.0']);
    expect(i.applicationName).toBe('Commerce API');
  });
});

describe('repositories and data assets carry honest provenance (LIF-002, NFR-013)', () => {
  it('a manually registered repository is unverified with no observation time', async () => {
    const r = Repository.parse(
      (
        await alice
          .post(
            `/v1/applications/${p.commerceApp}/repositories`,
            { url: 'https://github.com/acme-demo/commerce-api.git' },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(r).toMatchObject({
      ownerName: 'acme-demo',
      repoName: 'commerce-api',
      sourceSystem: 'manual',
      verificationStatus: 'unverified',
      observedAt: null,
      sourceUri: 'https://github.com/acme-demo/commerce-api',
    });
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/repositories`,
        { url: 'https://github.com/acme-demo/commerce-api' },
        h,
      )
      .expect(409);
  });
  it('rejects non-GitHub or non-https repository URLs', async () => {
    for (const url of [
      'http://github.com/a/b',
      'https://gitlab.com/a/b',
      'https://github.com/a',
      'https://github.com/../etc/passwd',
      'file:///etc/passwd',
    ]) {
      await alice.post(`/v1/applications/${p.commerceApp}/repositories`, { url }, h).expect(400);
    }
  });
  it('registers a data asset owned by the application', async () => {
    const r = await alice
      .post(
        `/v1/applications/${p.commerceApp}/data-assets`,
        {
          slug: 'orders-table',
          name: 'Orders',
          classification: 'confidential',
          supportedAccessMethods: ['api', 'export'],
        },
        h,
      )
      .expect(201);
    expect(r.body).toMatchObject({
      owningApplicationId: p.commerceApp,
      classification: 'confidential',
      supportedAccessMethods: ['api', 'export'],
    });
  });
});

describe('products and departments', () => {
  it('pages products and validates department ownership references', async () => {
    const page = ProductPage.parse(
      (await alice.get(`/v1/companies/${p.company}/products?limit=1`, h).expect(200)).body,
    );
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
    const dept = await alice
      .post(`/v1/companies/${p.company}/departments`, { slug: 'platform', name: 'Platform' }, h)
      .expect(201);
    await alice
      .post(
        `/v1/companies/${p.company}/products`,
        { slug: 'billing', name: 'Billing', ownerDepartmentId: dept.body.id },
        h,
      )
      .expect(201);
    await alice
      .post(
        `/v1/companies/${p.company}/products`,
        { slug: 'ghost', name: 'Ghost', ownerDepartmentId: crypto.randomUUID() },
        h,
      )
      .expect(404);
    // A taken slug is a 409 that names the field, so forms can mark "URL name".
    const taken = await alice
      .post(`/v1/companies/${p.company}/departments`, { slug: 'platform', name: 'Again' }, h)
      .expect(409);
    expect(taken.body.code).toBe('conflict');
    expect(taken.body.detail).toMatch(/URL name already exists/);
    expect(taken.body.errors).toEqual([{ path: 'slug', message: expect.any(String) }]);
    const depts = await alice.get(`/v1/companies/${p.company}/departments`, h).expect(200);
    expect(depts.body.items.map((d: { slug: string }) => d.slug)).toEqual(['platform']);
  });
  it('rejects an application whose project belongs to another company', async () => {
    const other = (
      await alice
        .post(`/v1/tenants/${p.tenant}/companies`, { slug: 'other-co', name: 'Other' })
        .expect(201)
    ).body.id;
    const otherProject = (
      await alice
        .post(`/v1/companies/${other}/projects`, { slug: 'elsewhere', name: 'Elsewhere' }, h)
        .expect(201)
    ).body.id;
    const product = (await alice.get(`/v1/companies/${p.company}/products?limit=1`, h).expect(200))
      .body.items[0].id;
    await alice
      .post(
        `/v1/companies/${p.company}/applications`,
        { slug: 'cross', name: 'Cross', productId: product, owningProjectId: otherProject },
        h,
      )
      .expect(404);
  });
});
