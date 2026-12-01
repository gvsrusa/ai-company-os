import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/** SEC-001/SEC-012 for every M2 catalog route: Bob (tenant Beta) against Alpha's catalog. */
let db: TestDatabase;
let api: RustTestApi;
let bob: ApiClient;
let p: Portfolio;
let beta: string;
let betaApp: string;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  const alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  p = await seedPortfolio(alice, await createTenant(alice, 'alpha-cat'));
  beta = await createTenant(bob, 'beta-cat');
  betaApp = (await seedPortfolio(bob, beta, 'beta-co')).analyticsApp;
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

describe('catalog cross-tenant access is denied as 404 on every route', () => {
  it('denies reads and writes with either tenant header', async () => {
    const cases: [string, () => Promise<{ status: number; body: { code?: string } }>][] = [];
    for (const tenant of [p.tenant, beta]) {
      const h = { 'X-Tenant-Id': tenant };
      cases.push(
        [
          `GET departments (${tenant === beta ? 'own hdr' : 'alpha hdr'})`,
          () => bob.get(`/v1/companies/${p.company}/departments`, h),
        ],
        [
          'POST department',
          () => bob.post(`/v1/companies/${p.company}/departments`, { slug: 'evil', name: 'x' }, h),
        ],
        ['GET products', () => bob.get(`/v1/companies/${p.company}/products`, h)],
        [
          'POST product',
          () => bob.post(`/v1/companies/${p.company}/products`, { slug: 'evil', name: 'x' }, h),
        ],
        ['GET applications', () => bob.get(`/v1/companies/${p.company}/applications`, h)],
        ['GET application', () => bob.get(`/v1/applications/${p.commerceApp}`, h)],
        [
          'POST repository',
          () =>
            bob.post(
              `/v1/applications/${p.commerceApp}/repositories`,
              { url: 'https://github.com/evil/repo' },
              h,
            ),
        ],
        [
          'POST interface',
          () =>
            bob.post(
              `/v1/applications/${p.commerceApp}/interfaces`,
              { slug: 'evil', name: 'x' },
              h,
            ),
        ],
        [
          'POST data asset',
          () =>
            bob.post(
              `/v1/applications/${p.commerceApp}/data-assets`,
              { slug: 'evil', name: 'x' },
              h,
            ),
        ],
        ['GET interface', () => bob.get(`/v1/interfaces/${p.ordersInterface}`, h)],
        [
          'POST version',
          () =>
            bob.post(
              `/v1/interfaces/${p.ordersInterface}/versions`,
              { semanticVersion: '9.0.0', environments: ['staging'], contract: ordersV1() },
              h,
            ),
        ],
        ['GET version', () => bob.get(`/v1/interface-versions/${p.ordersV1}`, h)],
        ['GET search', () => bob.get(`/v1/companies/${p.company}/catalog/search?q=orders`, h)],
        [
          'POST dependency from alpha app',
          () =>
            bob.post(
              `/v1/applications/${p.analyticsApp}/dependencies`,
              { interfaceVersionId: p.ordersV1, environment: 'staging' },
              h,
            ),
        ],
      );
    }
    // Own app (beta) depending on Alpha's contract version must also fail: the version is invisible.
    cases.push([
      'POST dependency on alpha version from own app',
      () =>
        bob.post(
          `/v1/applications/${betaApp}/dependencies`,
          { interfaceVersionId: p.ordersV1, environment: 'staging' },
          { 'X-Tenant-Id': beta },
        ),
    ]);
    for (const [name, run] of cases) {
      const r = await run();
      expect({ name, status: r.status, code: r.body.code }).toEqual({
        name,
        status: 404,
        code: 'not_found',
      });
    }
  });

  it("Beta's own catalog search never returns Alpha's assets", async () => {
    const r = await bob
      .get(
        `/v1/companies/${(await bob.get(`/v1/applications/${betaApp}`, { 'X-Tenant-Id': beta })).body.application.companyId}/catalog/search?q=orders`,
        { 'X-Tenant-Id': beta },
      )
      .expect(200);
    expect(
      r.body.items.every((i: { applicationId: string }) => i.applicationId !== p.commerceApp),
    ).toBe(true);
  });

  it('nothing was written into Alpha', async () => {
    const n = await db.su.query(
      `SELECT (SELECT count(*) FROM departments WHERE tenant_id = $1)::int AS d, (SELECT count(*) FROM interface_versions WHERE tenant_id = $1)::int AS v,
              (SELECT count(*) FROM dependency_edges WHERE tenant_id = $1)::int AS e, (SELECT count(*) FROM repositories WHERE tenant_id = $1)::int AS r`,
      [p.tenant],
    );
    expect(n.rows[0]).toEqual({ d: 0, v: 1, e: 0, r: 0 });
  });

  it('auditor reads the catalog but cannot write it', async () => {
    const carol = await api.as('carol@alpha.test');
    await carol.get('/v1/me').expect(200);
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role) SELECT $1, id, 'auditor' FROM users WHERE display_name = 'Carol Alpha'`,
      [p.tenant],
    );
    const h = { 'X-Tenant-Id': p.tenant };
    await carol.get(`/v1/applications/${p.commerceApp}`, h).expect(200);
    await carol.get(`/v1/companies/${p.company}/catalog/search?q=orders`, h).expect(200);
    await carol
      .post(`/v1/applications/${p.commerceApp}/interfaces`, { slug: 'aud', name: 'x' }, h)
      .expect(403);
    await carol
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: '5.0.0', environments: ['staging'], contract: ordersV1() },
        h,
      )
      .expect(403);
  });
});
