import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';

let db: TestDatabase;
let api: RustTestApi;
beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { tenantCreateLimit: 3 });
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

describe('tenant creation is rate limited per user', () => {
  it('returns 429 problem after the configured limit, other users unaffected', async () => {
    const alice = await api.as('alice@alpha.test');
    for (let i = 0; i < 3; i++)
      await alice.post('/v1/tenants', { slug: `rl-tenant-${i}`, name: 'x' }).expect(201);
    const r = await alice.post('/v1/tenants', { slug: 'rl-tenant-x', name: 'x' }).expect(429);
    expect(r.body).toMatchObject({ code: 'rate_limited', status: 429 });
    const bob = await api.as('bob@beta.test');
    await bob.post('/v1/tenants', { slug: 'rl-bob', name: 'b' }).expect(201);
  });
});
