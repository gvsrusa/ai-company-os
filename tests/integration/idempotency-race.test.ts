import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';

/**
 * Regression for code-review finding 1: concurrent retries with one Idempotency-Key must all
 * receive the original 201, never a 409 from the slug constraint. Many overlapping requests
 * over several rounds so the test cannot pass by timing luck.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient;
let tenant: string;
let company: string;
const ROUNDS = 5;
const PARALLEL = 6;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { tenantCreateLimit: 1000 });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'race-host');
  company = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'race-co', name: 'Race' })
      .expect(201)
  ).body.id;
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

async function burst(send: () => Promise<{ status: number; body: { id?: string } }>) {
  const rs = await Promise.all(Array.from({ length: PARALLEL }, send));
  expect(rs.map((r) => r.status)).toEqual(Array(PARALLEL).fill(201));
  expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
}

describe('idempotent creates under real concurrency', () => {
  it('tenants', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const h = { 'Idempotency-Key': `race-tenant-key-${i}` };
      await burst(() => alice.post('/v1/tenants', { slug: `race-tenant-${i}`, name: 'R' }, h));
    }
    const n = await db.su.query(
      `SELECT count(*)::int AS n FROM tenants WHERE slug LIKE 'race-tenant-%'`,
    );
    expect(n.rows[0].n).toBe(ROUNDS);
  });
  it('companies', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const h = { 'Idempotency-Key': `race-company-key-${i}` };
      await burst(() =>
        alice.post(`/v1/tenants/${tenant}/companies`, { slug: `race-co-${i}`, name: 'C' }, h),
      );
    }
  });
  it('projects', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const h = { 'Idempotency-Key': `race-project-key-${i}`, 'X-Tenant-Id': tenant };
      await burst(() =>
        alice.post(`/v1/companies/${company}/projects`, { slug: `race-p-${i}`, name: 'P' }, h),
      );
    }
    const n = await db.su.query(
      `SELECT count(*)::int AS n FROM projects WHERE slug LIKE 'race-p-%'`,
    );
    expect(n.rows[0].n).toBe(ROUNDS);
  });
  it('a replay differing only in UUID case is the same request (finding 6)', async () => {
    const h = { 'Idempotency-Key': 'case-key-0001' };
    const a = await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'case-co', name: 'Case' }, h)
      .expect(201);
    const b = await alice
      .post(`/v1/tenants/${tenant.toUpperCase()}/companies`, { slug: 'case-co', name: 'Case' }, h)
      .expect(201);
    expect(b.body.id).toBe(a.body.id);
  });
});

describe('rate limit never blocks a replay (finding 4)', () => {
  it('returns the stored 201 after the limit is exhausted', async () => {
    const limited = await startRustApi(db, { tenantCreateLimit: 1 });
    try {
      const bob = await limited.as('bob@beta.test');
      const h = { 'Idempotency-Key': 'rl-replay-0001' };
      const first = await bob.post('/v1/tenants', { slug: 'rl-replay', name: 'R' }, h).expect(201);
      await bob.post('/v1/tenants', { slug: 'rl-other', name: 'O' }).expect(429);
      const replay = await bob.post('/v1/tenants', { slug: 'rl-replay', name: 'R' }, h).expect(201);
      expect(replay.body).toEqual(first.body);
    } finally {
      await limited.close();
    }
  });
});
