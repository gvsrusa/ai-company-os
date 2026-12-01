import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Problem } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, tokenFor, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';

let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient;
let alpha: string;
let token: string;
beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  alpha = await createTenant(alice, 'errors-tenant');
  token = await tokenFor('alice@alpha.test');
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

describe('RFC 9457 problem details (SAD §8.3)', () => {
  it('unknown route → 404 problem with correlation id echoed in header', async () => {
    const cid = crypto.randomUUID();
    const r = await alice.get('/v1/nope', { 'X-Request-Id': cid }).expect(404);
    expect(Problem.parse(r.body)).toMatchObject({ code: 'not_found', correlationId: cid });
    expect(r.headers['x-request-id']).toBe(cid);
  });
  it('ignores a non-UUID X-Request-Id and generates one', async () => {
    const r = await alice.get('/v1/me', { 'X-Request-Id': 'not-a-uuid;drop' }).expect(200);
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
  it('malformed JSON → 400 without parser internals', async () => {
    const r = await request(api.server)
      .post('/v1/tenants')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/json')
      .send('{"slug":');
    expect(r.status).toBe(400);
    expect(Problem.parse(r.body).detail).toBe('The request could not be parsed.');
  });
  it('oversized body → 413', async () => {
    const r = await alice.post('/v1/tenants', { slug: 'big-body', name: 'x'.repeat(1_100_000) });
    expect(r.status).toBe(413);
    expect(r.body.code).toBe('payload_too_large');
  });
  it('non-JSON content type → 400 validation', async () => {
    const r = await request(api.server)
      .post('/v1/tenants')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'text/plain')
      .send('slug=abc');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('validation_failed');
  });
  it('malformed UUID path params → 400, never 500', async () => {
    expect(
      (await alice.get(`/v1/companies/not-a-uuid`, { 'X-Tenant-Id': alpha }).expect(400)).body.code,
    ).toBe('validation_failed');
    expect((await alice.get(`/v1/tenants/'%20OR%201=1`).expect(400)).body.code).toBe(
      'validation_failed',
    );
    expect(
      (await alice.get(`/v1/projects/123`, { 'X-Tenant-Id': alpha }).expect(400)).body.code,
    ).toBe('validation_failed');
  });
  it('missing or malformed X-Tenant-Id → 400', async () => {
    expect((await alice.get(`/v1/companies/${crypto.randomUUID()}`).expect(400)).body.code).toBe(
      'tenant_context_required',
    );
    expect(
      (
        await alice
          .get(`/v1/companies/${crypto.randomUUID()}`, { 'X-Tenant-Id': 'nope' })
          .expect(400)
      ).body.code,
    ).toBe('validation_failed');
  });
  it('validation errors list fields', async () => {
    const r = await alice
      .post(`/v1/tenants/${alpha}/companies`, { slug: 'Bad Slug', name: '' })
      .expect(400);
    expect(r.body.errors.map((e: { path: string }) => e.path).sort()).toEqual(['name', 'slug']);
  });
  it('invalid Idempotency-Key format → 400', async () => {
    await alice
      .post('/v1/tenants', { slug: 'idem-bad', name: 'x' }, { 'Idempotency-Key': 'short' })
      .expect(400);
  });
  it('sets defensive headers', async () => {
    const r = await alice.get('/v1/me').expect(200);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-powered-by']).toBeUndefined();
    expect(r.headers['cache-control']).toBe('no-store');
  });
  it('database failure → 500 problem without internals', async () => {
    // Break the runtime's ability to read companies, then restore it.
    await db.su.query(`REVOKE SELECT ON companies FROM app_runtime`);
    try {
      const r = await alice.get(`/v1/tenants/${alpha}/companies`).expect(500);
      expect(Problem.parse(r.body)).toMatchObject({
        code: 'internal_error',
        detail: 'An unexpected error occurred.',
      });
      expect(JSON.stringify(r.body)).not.toMatch(/permission|companies|SELECT|stack/i);
    } finally {
      await db.su.query(`GRANT SELECT ON companies TO app_runtime`);
    }
  });
});
