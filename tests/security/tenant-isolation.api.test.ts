import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';

/**
 * SEC-001 / SEC-012 / NFR-001: every M1 route, exercised by an authenticated member of
 * ANOTHER tenant, with every way of pointing at Alpha's resources. All must fail without
 * disclosing existence (identical 404 body shape as a random UUID) and change nothing.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient;
let bob: ApiClient;
let ids: { alpha: string; beta: string; company: string; project: string };

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  const alpha = await createTenant(alice, 'alpha-iso');
  const beta = await createTenant(bob, 'beta-iso');
  const company = (
    await alice
      .post(`/v1/tenants/${alpha}/companies`, { slug: 'secret-co', name: 'Secret' })
      .expect(201)
  ).body.id;
  const project = (
    await alice
      .post(
        `/v1/companies/${company}/projects`,
        { slug: 'secret-proj', name: 'S' },
        { 'X-Tenant-Id': alpha },
      )
      .expect(201)
  ).body.id;
  ids = { alpha, beta, company, project };
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

type Case = { name: string; run: () => Promise<{ status: number; body: { code?: string } }> };

const cases = (): Case[] => {
  const { alpha, beta, company, project } = ids;
  return [
    { name: 'GET alpha tenant', run: () => bob.get(`/v1/tenants/${alpha}`) },
    { name: 'LIST alpha companies', run: () => bob.get(`/v1/tenants/${alpha}/companies`) },
    {
      name: 'POST company into alpha',
      run: () => bob.post(`/v1/tenants/${alpha}/companies`, { slug: 'evil-co', name: 'x' }),
    },
    {
      name: 'GET alpha company with alpha header',
      run: () => bob.get(`/v1/companies/${company}`, { 'X-Tenant-Id': alpha }),
    },
    {
      name: 'GET alpha company with own (beta) header',
      run: () => bob.get(`/v1/companies/${company}`, { 'X-Tenant-Id': beta }),
    },
    {
      name: 'PATCH alpha company with own header',
      run: () =>
        bob.patch(
          `/v1/companies/${company}`,
          { name: 'pwned' },
          { 'X-Tenant-Id': beta, 'If-Match': '"1"' },
        ),
    },
    {
      name: 'PATCH alpha company with alpha header',
      run: () =>
        bob.patch(
          `/v1/companies/${company}`,
          { name: 'pwned' },
          { 'X-Tenant-Id': alpha, 'If-Match': '"1"' },
        ),
    },
    {
      name: 'POST project into alpha company (own header)',
      run: () =>
        bob.post(
          `/v1/companies/${company}/projects`,
          { slug: 'evil-p', name: 'x' },
          { 'X-Tenant-Id': beta },
        ),
    },
    {
      name: 'POST project into alpha company (alpha header)',
      run: () =>
        bob.post(
          `/v1/companies/${company}/projects`,
          { slug: 'evil-p', name: 'x' },
          { 'X-Tenant-Id': alpha },
        ),
    },
    {
      name: 'LIST alpha projects (own header)',
      run: () => bob.get(`/v1/companies/${company}/projects`, { 'X-Tenant-Id': beta }),
    },
    {
      name: 'GET alpha project (own header)',
      run: () => bob.get(`/v1/projects/${project}`, { 'X-Tenant-Id': beta }),
    },
    {
      name: 'GET alpha project (alpha header)',
      run: () => bob.get(`/v1/projects/${project}`, { 'X-Tenant-Id': alpha }),
    },
  ];
};

describe('cross-tenant access through every route is denied as 404', () => {
  it('denies all cases without disclosure', async () => {
    for (const c of cases()) {
      const r = await c.run();
      expect({ case: c.name, status: r.status, code: r.body.code }).toEqual({
        case: c.name,
        status: 404,
        code: 'not_found',
      });
    }
  });

  it('responses for existing-but-foreign and random ids are indistinguishable', async () => {
    const foreign = await bob.get(`/v1/companies/${ids.company}`, { 'X-Tenant-Id': ids.beta });
    const random = await bob.get(`/v1/companies/${crypto.randomUUID()}`, {
      'X-Tenant-Id': ids.beta,
    });
    const strip = (b: Record<string, unknown>) => ({ ...b, correlationId: undefined });
    expect(strip(foreign.body)).toEqual(strip(random.body));
    const foreignTenant = await bob.get(`/v1/tenants/${ids.alpha}`);
    const randomTenant = await bob.get(`/v1/tenants/${crypto.randomUUID()}`);
    expect(strip(foreignTenant.body)).toEqual(strip(randomTenant.body));
  });

  it('nothing in alpha was changed by the attempts', async () => {
    const c = await db.su.query(`SELECT name, version FROM companies WHERE id = $1`, [ids.company]);
    expect(c.rows[0]).toEqual({ name: 'Secret', version: 1 });
    const n = await db.su.query(`SELECT count(*)::int AS n FROM companies WHERE tenant_id = $1`, [
      ids.alpha,
    ]);
    expect(n.rows[0].n).toBe(1);
    const p = await db.su.query(`SELECT count(*)::int AS n FROM projects WHERE tenant_id = $1`, [
      ids.alpha,
    ]);
    expect(p.rows[0].n).toBe(1);
  });

  it('own tenant list never contains foreign rows', async () => {
    const r = await bob.get(`/v1/tenants/${ids.beta}/companies`).expect(200);
    expect(r.body.items).toEqual([]);
  });

  it('a cursor minted for alpha is rejected in beta', async () => {
    for (const s of ['c-two', 'c-three'])
      await alice.post(`/v1/tenants/${ids.alpha}/companies`, { slug: s, name: s }).expect(201);
    const page = await alice.get(`/v1/tenants/${ids.alpha}/companies?limit=1`).expect(200);
    const r = await bob
      .get(`/v1/tenants/${ids.beta}/companies?cursor=${encodeURIComponent(page.body.nextCursor)}`)
      .expect(400);
    expect(r.body.code).toBe('invalid_cursor');
  });

  it('suspended membership loses access immediately', async () => {
    const dave = await api.as('dave@alpha.test');
    await dave.get('/v1/me').expect(200);
    const daveId = (await db.su.query(`SELECT id FROM users WHERE display_name = 'Dave Alpha'`))
      .rows[0].id;
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1, $2, 'admin', 'active')`,
      [ids.alpha, daveId],
    );
    await dave.get(`/v1/tenants/${ids.alpha}/companies`).expect(200);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE tenant_id = $1 AND user_id = $2`,
      [ids.alpha, daveId],
    );
    await dave.get(`/v1/tenants/${ids.alpha}/companies`).expect(404);
    await dave.get(`/v1/companies/${ids.company}`, { 'X-Tenant-Id': ids.alpha }).expect(404);
  });

  it('auditor role is read-only', async () => {
    const carol = await api.as('carol@alpha.test');
    await carol.get('/v1/me').expect(200);
    const carolId = (await db.su.query(`SELECT id FROM users WHERE display_name = 'Carol Alpha'`))
      .rows[0].id;
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'auditor')`,
      [ids.alpha, carolId],
    );
    await carol.get(`/v1/companies/${ids.company}`, { 'X-Tenant-Id': ids.alpha }).expect(200);
    await carol
      .patch(
        `/v1/companies/${ids.company}`,
        { name: 'x' },
        { 'X-Tenant-Id': ids.alpha, 'If-Match': '"1"' },
      )
      .expect(403);
    await carol
      .post(
        `/v1/companies/${ids.company}/projects`,
        { slug: 'aud-p', name: 'x' },
        { 'X-Tenant-Id': ids.alpha },
      )
      .expect(403);
    await carol
      .post(`/v1/tenants/${ids.alpha}/companies`, { slug: 'aud-c', name: 'x' })
      .expect(403);
  });
});
