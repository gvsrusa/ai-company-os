import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTenant, startApi, tokenFor, type TestApi } from '../support/api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { OIDC } from '../support/env.js';

let db: TestDatabase;
let legacy: TestApi;
let native: ChildProcess;
let base: string;
let tenant: string;
let alice: string;
let bob: string;

beforeAll(async () => {
  db = await createTestDatabase();
  legacy = await startApi(db);
  tenant = await createTenant(await legacy.as('alice@alpha.test'), 'rust-migration');
  alice = await tokenFor('alice@alpha.test');
  bob = await tokenFor('bob@beta.test');
  const binary = process.env.AICOS_API_BIN;
  native = spawn(
    binary || 'cargo',
    binary ? [] : ['run', '--quiet', '--locked', '--bin', 'aicos-api'],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env,
        API_PORT: '0',
        DATABASE_URL: db.runtimeUrl,
        OIDC_ISSUER: OIDC.issuer,
        OIDC_AUDIENCE: OIDC.audience,
        OIDC_JWKS_URL: OIDC.jwksUrl,
      },
    },
  );
  let output = '';
  for await (const chunk of native.stdout!) {
    output += String(chunk);
    const port = /listening on 127\.0\.0\.1:(\d+)\n/.exec(output)?.[1];
    if (port) {
      base = 'http://127.0.0.1:' + port;
      break;
    }
  }
  if (!base) throw new Error('Rust API exited before listening');
});

afterAll(async () => {
  if (native && native.exitCode === null && native.signalCode === null && native.pid) {
    const closed = once(native, 'exit');
    native.kill('SIGTERM');
    await closed;
  }
  await legacy?.close();
  await db?.drop();
});

describe('standalone Rust API against existing HTTP and PostgreSQL contracts', () => {
  const cases = [
    ['liveness', () => '/health/live', () => '', 200],
    ['identity', () => '/v1/me', () => alice, 200],
    ['independent identity', () => '/v1/me', () => bob, 200],
    ['member tenant', () => '/v1/tenants/' + tenant, () => alice, 200],
    ['nonmember tenant', () => '/v1/tenants/' + tenant, () => bob, 404],
    ['missing tenant', () => '/v1/tenants/00000000-0000-4000-8000-000000000000', () => alice, 404],
    ['invalid tenant ID', () => '/v1/tenants/bad', () => alice, 400],
    ['missing credentials', () => '/v1/me', () => '', 401],
    ['invalid credentials', () => '/v1/me', () => 'invalid', 401],
    ['authentication before tenant validation', () => '/v1/tenants/bad', () => '', 401],
  ] as const;
  it.each(cases)('%s', async (_case, path, token, expected) => {
    const headers = {
      'x-request-id': crypto.randomUUID(),
      ...(token() ? { authorization: 'Bearer ' + token() } : {}),
    };
    const [current, next] = await Promise.all([
      request(legacy.server).get(path()).set(headers),
      fetch(base + path(), { headers }),
    ]);
    expect(current.status).toBe(expected);
    expect(next.status).toBe(expected);
    expect(await next.json()).toEqual(current.body);
    for (const name of [
      'x-request-id',
      'cache-control',
      'referrer-policy',
      'x-content-type-options',
    ]) {
      expect(next.headers.get(name)).toBe(current.get(name));
    }
    expect(next.headers.get('content-type')?.split(';')[0]).toBe(current.type);
  });
});

describe('tenant creation across Rust and NestJS', () => {
  const post = (body: unknown, key?: string, token = alice) =>
    fetch(base + '/v1/tenants', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: JSON.stringify(body),
    });

  it('replays an existing NestJS create with the same user and key', async () => {
    const key = crypto.randomUUID();
    const body = { slug: 'before-rust', name: 'Before Rust' };
    const old = await request(legacy.server)
      .post('/v1/tenants')
      .set('authorization', 'Bearer ' + alice)
      .set('idempotency-key', key)
      .send(body)
      .expect(201);
    const next = await post(body, key);
    expect(next.status).toBe(201);
    expect(await next.json()).toEqual(old.body);
  });

  it('concurrent Rust requests commit one tenant, one audit record and one outbox event, then replay from NestJS', async () => {
    const key = crypto.randomUUID();
    const body = { name: '  Migrated ✓  ', slug: 'native-tenant' };
    const writes = await Promise.all(Array.from({ length: 4 }, () => post(body, key)));
    expect(writes.map((w) => w.status)).toEqual([201, 201, 201, 201]);
    const records = await Promise.all(writes.map((w) => w.json()));
    expect(records.every((r) => r.id === records[0].id && r.name === 'Migrated ✓')).toBe(true);
    const again = await request(legacy.server)
      .post('/v1/tenants')
      .set('authorization', 'Bearer ' + alice)
      .set('idempotency-key', key)
      .send(body)
      .expect(201);
    expect(again.body).toEqual(records[0]);
    const { rows } = await db.su.query(
      'SELECT (SELECT count(*)::int FROM audit_events WHERE resource_id=$1 AND action=$2) AS audit, (SELECT count(*)::int FROM outbox_events WHERE aggregate_id=$1 AND event_type=$3) AS outbox',
      [records[0].id, 'tenant.created', 'TenantCreated'],
    );
    expect(rows).toEqual([{ audit: 1, outbox: 1 }]);
    const reused = await post({ ...body, name: 'Changed' }, key);
    expect(reused.status).toBe(422);
    expect(await reused.json()).toMatchObject({
      code: 'idempotency_key_reuse',
      title: 'Unprocessable Content',
    });
    const conflict = await post(body);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: 'conflict' });
  });

  it('matches validation details for invalid input', async () => {
    for (const body of [{}, { slug: 'xx', name: ' ', extra: true }, { slug: 5, name: null }]) {
      const r = await post(body);
      const old = await request(legacy.server)
        .post('/v1/tenants')
        .set('authorization', 'Bearer ' + alice)
        .send(body);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ ...old.body, correlationId: r.headers.get('x-request-id') });
    }
  });
});
