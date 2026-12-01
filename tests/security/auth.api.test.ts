import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { tokenFor } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { OIDC } from '../support/env.js';

let db: TestDatabase;
let api: RustTestApi;
beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

const routes: [string, string][] = [
  ['get', '/v1/me'],
  ['post', '/v1/tenants'],
  ['get', `/v1/tenants/${crypto.randomUUID()}`],
  ['get', `/v1/companies/${crypto.randomUUID()}`],
  ['get', `/v1/projects/${crypto.randomUUID()}`],
];

describe('authentication at the API boundary (SAD §15.2)', () => {
  it.each(routes)('%s %s without a token → 401 problem', async (m, p) => {
    const r = await (request(api.server) as unknown as Record<string, (p: string) => request.Test>)[
      m
    ]!(p);
    expect(r.status).toBe(401);
    expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(r.body.code).toBe('unauthenticated');
  });

  it.each([
    ['garbage', 'Bearer not-a-token'],
    ['basic scheme', 'Basic YWxpY2U6cHc='],
    ['empty bearer', 'Bearer '],
  ])('rejects %s', async (_n, header) => {
    await request(api.server).get('/v1/me').set('Authorization', header).expect(401);
  });

  it('rejects a real token whose payload was altered', async () => {
    const [h, p, s] = (await tokenFor('alice@alpha.test')).split('.');
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, sub: 'someone-else' })).toString(
      'base64url',
    );
    await request(api.server)
      .get('/v1/me')
      .set('Authorization', `Bearer ${h}.${forged}.${s}`)
      .expect(401);
  });

  it('rejects an ID token (wrong audience) even though it is validly signed', async () => {
    const res = await fetch(OIDC.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: OIDC.testClientId,
        username: 'alice@alpha.test',
        password: OIDC.password,
        scope: 'openid',
      }),
    });
    const { id_token } = (await res.json()) as { id_token: string };
    await request(api.server).get('/v1/me').set('Authorization', `Bearer ${id_token}`).expect(401);
  });

  it('accepts a real Keycloak access token', async () => {
    await request(api.server)
      .get('/v1/me')
      .set('Authorization', `Bearer ${await tokenFor('bob@beta.test')}`)
      .expect(200);
  });

  it('health/live is public and leaks nothing', async () => {
    const r = await request(api.server).get('/health/live').expect(200);
    expect(r.body).toEqual({ status: 'ok' });
  });
});
