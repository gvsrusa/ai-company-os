import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { createMgmtServer } from '../../apps/api/src/health/mgmt-server.js';
import { createHash, randomBytes } from 'node:crypto';
import { masterKeyringFromEnv, openSecret } from '@aicos/integrations';
import { once } from 'node:events';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTenant, startApi, tokenFor, type TestApi } from '../support/api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { seedPortfolio } from '../support/catalog.js';
import { OIDC } from '../support/env.js';

const origins = 'https://frontend.example.test, https://other.example.test';
let db: TestDatabase;
let legacy: TestApi;
let native: ChildProcess;
let base: string;
let management: string;
let tenant: string;
let alice: string;
let bob: string;

beforeAll(async () => {
  db = await createTestDatabase();
  legacy = await startApi(db, { env: { CORS_ORIGINS: origins } });
  tenant = await createTenant(await legacy.as('alice@alpha.test'), 'rust-migration');
  alice = await tokenFor('alice@alpha.test');
  bob = await tokenFor('bob@beta.test');
  const app = await startNative(db.runtimeUrl);
  native = app.child;
  base = app.publicUrl;
  management = app.managementUrl;
});

async function startNative(databaseUrl: string, env: Record<string, string> = {}) {
  const binary = process.env.AICOS_API_BIN;
  const child = spawn(
    binary || 'cargo',
    binary ? [] : ['run', '--quiet', '--locked', '--bin', 'aicos-api'],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env,
        API_PORT: '0',
        MGMT_PORT: '0',
        DATABASE_POOL_MAX: '4',
        CORS_ORIGINS: origins,
        DATABASE_URL: databaseUrl,
        CURSOR_HMAC_KEY: 'test-only-cursor-key-0123456789abcdef',
        OIDC_ISSUER: OIDC.issuer,
        OIDC_AUDIENCE: OIDC.audience,
        OIDC_JWKS_URL: OIDC.jwksUrl,
        ...env,
      },
    },
  );
  await once(child, 'spawn');
  let output = '';
  for await (const chunk of child.stdout!) {
    output += String(chunk);
    const port = /listening on 127\.0\.0\.1:(\d+)\n/.exec(output)?.[1];
    const ops = /management on 127\.0\.0\.1:(\d+)\n/.exec(output)?.[1];
    if (port && ops)
      return {
        child,
        publicUrl: 'http://127.0.0.1:' + port,
        managementUrl: 'http://127.0.0.1:' + ops,
      };
  }
  throw new Error('Rust API exited before both listeners started');
}

async function stopNative(child?: ChildProcess) {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'exit');
    child.kill('SIGTERM');
    await closed;
  }
}

afterAll(async () => {
  await stopNative(native);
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
    expect(next.headers.get('content-type')).toBe(current.get('content-type'));
    expect(next.headers.get('etag')).toBe(current.get('etag'));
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

describe('company and project operations across runtimes', () => {
  let company: string;
  let project: string;
  beforeAll(async () => {
    const client = await legacy.as('alice@alpha.test');
    const createCompany = (slug: string) =>
      client.post('/v1/tenants/' + tenant + '/companies', { slug, name: slug }).expect(201);
    company = (await createCompany('company-one')).body.id;
    await createCompany('company-two');
    const createProject = (slug: string) =>
      client
        .post(
          '/v1/companies/' + company + '/projects',
          { slug, name: slug },
          { 'x-tenant-id': tenant },
        )
        .expect(201);
    project = (await createProject('project-one')).body.id;
    await createProject('project-two');
  });

  async function compare(path: string, auth: string, selected: string | null, status: number) {
    const headers = {
      authorization: 'Bearer ' + auth,
      'x-request-id': crypto.randomUUID(),
      ...(selected ? { 'x-tenant-id': selected } : {}),
    };
    const [old, next] = await Promise.all([
      request(legacy.server).get(path).set(headers),
      fetch(base + path, { headers }),
    ]);
    expect(old.status).toBe(status);
    expect(next.status).toBe(status);
    const body = await next.json();
    expect(body).toEqual(old.body);
    expect(next.headers.get('etag')).toBe(old.get('etag'));
    return body;
  }

  it('preserves project and company details, ETags, and membership checks', async () => {
    for (const path of ['/v1/companies/' + company, '/v1/projects/' + project]) {
      await compare(path, alice, tenant, 200);
      await compare(path, bob, tenant, 404);
      await compare(path, alice, null, 400);
      await compare(path, alice, 'invalid', 400);
    }
  });
  it('preserves page order and byte-identical signed continuation tokens in both lists', async () => {
    for (const path of [
      '/v1/tenants/' + tenant + '/companies',
      '/v1/companies/' + company + '/projects',
    ]) {
      const first = await compare(path + '?limit=1', alice, tenant, 200);
      expect(first.items).toHaveLength(1);
      expect(first.nextCursor).toEqual(expect.any(String));
      const last = await compare(
        path + '?limit=1&cursor=' + encodeURIComponent(first.nextCursor),
        alice,
        tenant,
        200,
      );
      expect(last.items).toHaveLength(1);
      expect(last.nextCursor).toBeNull();
      await compare(path + '?limit=0', alice, tenant, 400);
      await compare(path + '?cursor=bad', alice, tenant, 400);
      await compare(path + '?other=x&limit=1.5', alice, tenant, 400);
    }
  });
  it.each(['company', 'project'] as const)(
    'preserves %s write errors, ETags, audit and outbox effects',
    async (kind) => {
      const resourceId = kind === 'company' ? company : project;
      const path = (kind === 'company' ? '/v1/companies/' : '/v1/projects/') + resourceId;
      const headers = {
        'x-tenant-id': tenant,
        authorization: 'Bearer ' + alice,
        'content-type': 'application/json',
      };
      const original = await fetch(base + path, { headers });
      const tag = original.headers.get('etag')!;
      const options: [Record<string, unknown>, string | null, number][] = [
        [{ name: 'new' }, null, 428],
        [{ name: 'new' }, 'W/' + tag, 412],
        [{ name: 'new' }, '"9999999999"', 412],
        [{}, tag, 400],
        [{ name: 5, status: 'bad' }, tag, 400],
        [{ extra: 1 }, tag, 400],
      ];
      if (kind === 'project')
        options.push(
          [{ objectiveId: 'invalid' }, tag, 400],
          [{ objectiveId: crypto.randomUUID() }, tag, 404],
        );
      for (const [input, match, status] of options) {
        const h = {
          ...headers,
          'x-request-id': crypto.randomUUID(),
          ...(match ? { 'if-match': match } : {}),
        };
        const [a, b] = await Promise.all([
          request(legacy.server).patch(path).set(h).send(input),
          fetch(base + path, { method: 'PATCH', headers: h, body: JSON.stringify(input) }),
        ]);
        expect(a.status).toBe(status);
        expect(b.status).toBe(a.status);
        expect(await b.json()).toEqual(a.body);
        expect(b.headers.get('etag')).toBe(a.get('etag'));
      }
      const input =
        kind === 'company'
          ? { status: 'paused', name: '  After migration  ' }
          : {
              objectiveId: null,
              description: ' trimmed ',
              name: 'After migration',
              status: 'paused',
            };
      const writes = await Promise.all(
        [0, 1].map(() =>
          fetch(base + path, {
            method: 'PATCH',
            headers: { ...headers, 'if-match': tag },
            body: JSON.stringify(input),
          }),
        ),
      );
      expect(writes.map((r) => r.status).sort()).toEqual([200, 412]);
      const success = writes.find((r) => r.status === 200)!;
      const updated = await success.json();
      const legacyRead = await request(legacy.server).get(path).set(headers).expect(200);
      expect(updated).toEqual(legacyRead.body);
      expect(success.headers.get('etag')).toBe(legacyRead.get('etag'));
      const audit = await db.su.query(
        'SELECT event_metadata, correlation_id FROM audit_events WHERE resource_id=$1 AND action=$2',
        [resourceId, kind + '.updated'],
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0].correlation_id).toBe(success.headers.get('x-request-id'));
      expect(audit.rows[0].event_metadata).toMatchObject({
        changed:
          kind === 'company'
            ? ['name', 'status']
            : ['name', 'description', 'status', 'objective_id'],
        fromVersion: updated.version - 1,
        toVersion: updated.version,
      });
      const events = await db.su.query(
        'SELECT payload FROM outbox_events WHERE aggregate_id=$1 AND event_type=$2',
        [resourceId, kind === 'company' ? 'CompanyUpdated' : 'ProjectUpdated'],
      );
      expect(events.rows).toHaveLength(1);
      expect(events.rows[0].payload).toMatchObject({
        correlationId: success.headers.get('x-request-id'),
        [kind + 'Id']: resourceId,
      });
    },
  );
});

describe('company and project creates across runtimes', () => {
  const post = (path: string, body: Record<string, unknown>, key: string, rust: boolean) => {
    const headers = {
      'x-request-id': crypto.randomUUID(),
      authorization: 'Bearer ' + alice,
      'x-tenant-id': tenant,
      'idempotency-key': key,
      'content-type': 'application/json',
    };
    if (rust)
      return fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) }).then(
        async (r) => ({ status: r.status, body: await r.json(), etag: r.headers.get('etag') }),
      );
    return request(legacy.server)
      .post(path)
      .set(headers)
      .send(body)
      .then((r) => ({ status: r.status, body: r.body, etag: r.get('etag') }));
  };
  it('replays writes in both directions and serializes the first-project race across servers', async () => {
    const companies = '/v1/tenants/' + tenant + '/companies';
    for (const rust of [true, false]) {
      const key = crypto.randomUUID();
      const slug = 'native-create-' + (rust ? 'before' : 'after');
      const first = await post(companies, { slug, name: '   Création   ' }, key, rust);
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ name: 'Création', status: 'active' });
      expect(
        await post(companies, { slug, name: 'Création', status: 'active' }, key, !rust),
      ).toEqual(first);
      expect((await post(companies, { slug, name: 'Other' }, key, !rust)).status).toBe(422);
      expect(
        (await post(companies, { slug, name: 'Création' }, crypto.randomUUID(), !rust)).status,
      ).toBe(409);
      const projects = '/v1/companies/' + first.body.id + '/projects';
      const attempts = await Promise.all(
        [true, false].map((native) =>
          post(
            projects,
            { slug: 'first-' + String(native), name: 'First', onlyIfFirst: true },
            crypto.randomUUID(),
            native,
          ),
        ),
      );
      expect(attempts.map((v) => v.status).sort()).toEqual([201, 409]);
      expect(attempts.find((v) => v.status === 409)!.body.code).toBe('first_project_exists');
      const projectKey = crypto.randomUUID();
      const created = await post(
        projects,
        { slug: 'next-project', name: 'Project', description: ' description ' },
        projectKey,
        rust,
      );
      expect(created.status).toBe(201);
      expect(
        await post(
          projects,
          {
            slug: 'next-project',
            name: 'Project',
            description: 'description',
            objectiveId: null,
            status: 'active',
          },
          projectKey,
          !rust,
        ),
      ).toEqual(created);
      for (const [record, event, kind] of [
        [first, 'CompanyCreated', 'company'],
        [created, 'ProjectCreated', 'project'],
      ] as const) {
        const audit = await db.su.query(
          'SELECT event_metadata FROM audit_events WHERE resource_id=$1 AND action=$2',
          [record.body.id, kind + '.created'],
        );
        expect(audit.rows).toHaveLength(1);
        expect(audit.rows[0].event_metadata).toMatchObject({
          slug: record.body.slug,
          name: record.body.name,
          status: 'active',
        });
        const events = await db.su.query(
          'SELECT payload FROM outbox_events WHERE aggregate_id=$1 AND event_type=$2',
          [record.body.id, event],
        );
        expect(events.rows).toHaveLength(1);
        expect(events.rows[0].payload).toMatchObject({
          [kind + 'Id']: record.body.id,
          slug: record.body.slug,
        });
      }
      const invalid = await post(
        projects,
        { slug: 'bad-objective', name: 'oops', objectiveId: crypto.randomUUID() },
        crypto.randomUUID(),
        true,
      );
      expect(invalid.body.detail).toBe('The objective was not found in this company.');
    }
  });
});

it('answers a conditional liveness request with the existing entity tag', async () => {
  const live = await request(legacy.server).get('/health/live');
  const headers = { 'if-none-match': live.headers.etag as string, 'cache-control': 'max-age=0' };
  const [old, next] = await Promise.all([
    request(legacy.server).get('/health/live').set(headers),
    fetch(base + '/health/live', { headers }),
  ]);
  expect(old.status).toBe(304);
  expect(next.status).toBe(old.status);
  expect(await next.text()).toBe('');
  expect(next.headers.get('content-type')).toBeNull();
});

describe('native browser and JSON middleware', () => {
  const permitted = 'https://frontend.example.test';
  it.each([
    ['get', permitted],
    ['get', 'https://denied.example.test'],
    ['get', ''],
    ['options', permitted],
    ['options', 'https://denied.example.test'],
    ['options', ''],
  ] as const)('%s with origin %s', async (method, origin) => {
    const headers = {
      ...(origin ? { origin } : {}),
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,x-tenant-id',
      'x-request-id': crypto.randomUUID(),
    };
    const path = '/v1/me';
    const [legacyReply, rustReply] = await Promise.all([
      request(legacy.server)[method](path).set(headers),
      fetch(base + path, { method, headers }),
    ]);
    expect(rustReply.status).toBe(legacyReply.status);
    expect(await rustReply.text()).toBe(legacyReply.text);
    for (const k of [
      'access-control-allow-origin',
      'access-control-allow-methods',
      'access-control-allow-headers',
      'vary',
      'x-request-id',
    ]) {
      expect(rustReply.headers.get(k)).toBe(legacyReply.get(k) ?? null);
    }
  });

  it.each([
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ] as const)(
    'accepts %s encoded JSON with a repeatable creation result',
    async (encoding, compress) => {
      const slug = 'native-body-' + encoding;
      const input = { slug, name: 'Unicode café' };
      const key = crypto.randomUUID();
      const original = await request(legacy.server)
        .post('/v1/tenants')
        .set('authorization', 'Bearer ' + alice)
        .set('idempotency-key', key)
        .send(input)
        .expect(201);
      const reply = await fetch(base + '/v1/tenants', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + alice,
          'content-type': 'application/json',
          'idempotency-key': key,
          'content-encoding': encoding,
        },
        body: new Uint8Array(compress(JSON.stringify(input))),
      });
      expect(reply.status).toBe(201);
      expect(await reply.json()).toEqual(original.body);
    },
  );

  it.each([
    ['syntax', 'application/json', '{'],
    ['scalar', 'application/json', 'true'],
    ['charset', 'application/json; charset=latin1', '{}'],
    ['over limit', 'application/json', 'x'.repeat(1024 * 1024 + 1)],
  ])(
    'preserves the original %s parser response before CORS and guards',
    async (_label, mediaType, body) => {
      const headers = {
        'x-request-id': crypto.randomUUID(),
        origin: permitted,
        'content-type': mediaType!,
      };
      const [a, b] = await Promise.all([
        request(legacy.server).post('/unknown').set(headers).send(body),
        fetch(base + '/unknown', { method: 'POST', headers, body }),
      ]);
      expect(a.status).toBeGreaterThanOrEqual(400);
      expect(b.status).toBe(a.status);
      expect(await b.json()).toEqual(a.body);
      expect(b.headers.get('access-control-allow-origin')).toBe(
        a.get('access-control-allow-origin') ?? null,
      );
    },
  );
});

it('shows suspension and reinstatement reasons only to the same roles as the original directory', async () => {
  const owner = await legacy.as('alice@alpha.test');
  const org = await createTenant(owner, 'native-directory');
  const prefix = '/v1/tenants/' + org;
  const path = prefix + '/members';
  let memberId = '';
  for (const [email, role] of [
    ['dave@alpha.test', 'member'],
    ['carol@alpha.test', 'auditor'],
  ] as const) {
    const who = await legacy.as(email);
    const invite = await owner.post(prefix + '/invitations', { role }).expect(201);
    await who.post('/v1/invitations/redeem', { code: invite.body.code }).expect(200);
    if (role === 'member') memberId = (await who.get('/v1/me').expect(200)).body.id;
  }
  const auditor = await tokenFor('carol@alpha.test');
  const compare = async (token: string) => {
    const headers = { authorization: 'Bearer ' + token, 'x-request-id': crypto.randomUUID() };
    const [a, b] = await Promise.all([
      request(legacy.server).get(path).set(headers),
      fetch(base + path, { headers }),
    ]);
    expect(b.status).toBe(a.status);
    expect(await b.json()).toEqual(a.body);
    expect(b.headers.get('etag')).toBe(a.get('etag'));
    return a.body;
  };
  expect((await compare(bob)).code).toBe('not_found');
  await compare(alice);
  const suspend = await owner
    .post(
      path + '/' + memberId + '/suspension',
      { reason: 'assignment ended' },
      { 'if-match': '"1"' },
    )
    .expect(200);
  for (const [token, detail] of [
    [alice, true],
    [auditor, false],
  ] as const) {
    const row = (await compare(token)).items.find((m: { userId: string }) => m.userId === memberId);
    expect(row.state).toBe('suspended');
    expect(row.suspension?.reason ?? null).toBe(detail ? 'assignment ended' : null);
  }
  await owner
    .post(
      path + '/' + memberId + '/reinstatement',
      { reason: 'assignment resumed' },
      { 'if-match': '"' + suspend.body.version + '"' },
    )
    .expect(200);
  for (const [token, detail] of [
    [alice, true],
    [auditor, false],
  ] as const) {
    const row = (await compare(token)).items.find((m: { userId: string }) => m.userId === memberId);
    expect(row.state).toBe('active');
    expect(row.reinstatement?.reason ?? null).toBe(detail ? 'assignment resumed' : null);
  }
});

it('issues, redeems, pages and revokes invitations across the two servers', async () => {
  const owner = await legacy.as('alice@alpha.test');
  const org = await createTenant(owner, 'native-invitations');
  const path = '/v1/tenants/' + org + '/invitations';
  const call = (path: string, token: string, method = 'GET', body?: object) =>
    fetch(base + path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const created = await call(path, alice, 'POST', { role: 'member', note: '  newly invited  ' });
  expect(created.status).toBe(201);
  const invitation = await created.json();
  expect(invitation.note).toBe('newly invited');
  expect(invitation.code).toMatch(/^[A-Za-z0-9_-]{32}$/);
  const oldBob = await legacy.as('bob@beta.test');
  expect(
    (await oldBob.post('/v1/invitations/redeem', { code: invitation.code }).expect(200)).body
      .tenantId,
  ).toBe(org);
  const existing = (await owner.post(path, { role: 'admin', expiresInHours: 2 }).expect(201)).body;
  const carol = await tokenFor('carol@alpha.test');
  const redeemed = await call('/v1/invitations/redeem', carol, 'POST', { code: existing.code });
  expect(await redeemed.json()).toEqual({ tenantId: org });
  const open = (await owner.post(path, { role: 'auditor' }).expect(201)).body;
  const openNext = await call(path, alice, 'POST', { role: 'member' });
  expect(openNext.status).toBe(201);
  for (const suffix of ['', '?status=open&limit=1', '?status=invalid&limit=0']) {
    const headers = { authorization: 'Bearer ' + alice, 'x-request-id': crypto.randomUUID() };
    const [a, b] = await Promise.all([
      request(legacy.server)
        .get(path + suffix)
        .set(headers),
      fetch(base + path + suffix, { headers }),
    ]);
    expect(b.status).toBe(a.status);
    const body = await b.json();
    expect(body).toEqual(a.body);
    expect(b.headers.get('etag')).toBe(a.get('etag'));
    expect(JSON.stringify(body)).not.toContain(invitation.code);
    if (body.nextCursor) {
      const q = '?status=open&limit=1&cursor=' + encodeURIComponent(body.nextCursor);
      expect(await (await call(path + q, alice)).json()).toEqual((await owner.get(path + q)).body);
    }
  }
  const revoked = await call(path + '/' + open.id + '/revoke', alice, 'POST');
  expect((await revoked.json()).status).toBe('revoked');
  const repeat = await call(path + '/' + open.id + '/revoke', alice, 'POST');
  expect((await repeat.json()).code).toBe('invitation_not_open');
  const rejected = await call('/v1/invitations/redeem', bob, 'POST', { code: open.code });
  expect(rejected.status).toBe(404);
  expect((await call(path, bob)).status).toBe(403);
  const effects = await db.su.query(
    "SELECT action,event_metadata FROM audit_events WHERE tenant_id=$1 AND resource_type='invitation'",
    [org],
  );
  expect(effects.rows.map((r) => r.action).sort()).toEqual([
    'invitation.created',
    'invitation.created',
    'invitation.created',
    'invitation.created',
    'invitation.redeemed',
    'invitation.redeemed',
    'invitation.revoked',
  ]);
  expect(JSON.stringify(effects.rows)).not.toContain(invitation.code);
});

describe('standalone Rust management listener', () => {
  it('matches internal probe responses and Prometheus series from the running API', async () => {
    const previous = createMgmtServer(legacy.deps.db, { metrics: legacy.deps.metrics! });
    await new Promise<void>((done) => previous.listen(0, '127.0.0.1', done));
    const legacyUrl = 'http://127.0.0.1:' + (previous.address() as AddressInfo).port;
    try {
      for (const [method, path] of [
        ['GET', '/health/live'],
        ['GET', '/health/ready'],
        ['GET', '/metrics?q=1'],
        ['POST', '/health/ready'],
      ] as const) {
        const [a, b] = await Promise.all(
          [legacyUrl, management].map((url) => fetch(url + path, { method })),
        );
        expect(b!.status).toBe(a!.status);
        expect(b!.headers.get('cache-control')).toBe(a!.headers.get('cache-control'));
        expect(await b!.json()).toEqual(await a!.json());
      }
      const privateId = crypto.randomUUID();
      const matched = '/v1/companies/' + privateId;
      const headers = { authorization: 'Bearer ' + alice, 'x-tenant-id': tenant };
      const series =
        'http_requests_total{route="/v1/companies/:companyId",method="GET",status_class="4xx"}';
      const baseline = await (await fetch(management + '/metrics')).text();
      const counter = (scrape: string) =>
        Number(
          scrape
            .split('\n')
            .find((l) => l.startsWith(series + ' '))
            ?.slice(series.length + 1) ?? 0,
        );
      const response = await fetch(base + matched, { headers });
      expect(response.status).toBe(404);
      await response.text();
      await request(legacy.server).get(matched).set(headers).expect(404);
      expect((await fetch(base + '/metrics')).status).toBe(404);
      expect(
        (
          await fetch(base + matched, {
            method: 'OPTIONS',
            headers: { origin: 'https://frontend.example.test' },
          })
        ).status,
      ).toBe(204);
      const scrape = await fetch(management + '/metrics');
      const old = await fetch(legacyUrl + '/metrics');
      expect(scrape.headers.get('content-type')).toBe(old.headers.get('content-type'));
      const body = await scrape.text();
      expect(counter(body)).toBe(counter(baseline) + 1);
      expect(body).toContain(
        'http_requests_total{route="unmatched",method="GET",status_class="4xx"}',
      );
      expect(body).toContain(
        'http_requests_total{route="unmatched",method="OPTIONS",status_class="2xx"}',
      );
      expect(body).not.toContain(privateId);
      const reference = await old.text();
      for (const line of reference
        .split('\n')
        .filter(
          (l) =>
            l.startsWith('# TYPE') ||
            /^(aicos_operational_metrics_up|db_pool_max_connections|outbox_unpublished_events) /.test(
              l,
            ),
        )) {
        expect(body.split('\n')).toContain(line);
      }
    } finally {
      await new Promise<void>((done) => previous.close(() => done()));
    }
  });

  it('keeps liveness and request metrics available when the database is unreachable', async () => {
    const offline = createServer((socket) => socket.destroy());
    await new Promise<void>((done) => offline.listen(0, '127.0.0.1', done));
    const url = new URL(db.runtimeUrl);
    url.hostname = '127.0.0.1';
    url.port = String((offline.address() as AddressInfo).port);
    let child: ChildProcess | undefined;
    try {
      const app = await startNative(url.toString());
      child = app.child;
      const [live, ready, metrics] = await Promise.all(
        ['/health/live', '/health/ready', '/metrics'].map((path) =>
          fetch(app.managementUrl + path),
        ),
      );
      expect(live!.status).toBe(200);
      expect(ready!.status).toBe(503);
      expect(await ready!.json()).toEqual({ status: 'not_ready' });
      expect(metrics!.status).toBe(200);
      const body = await metrics!.text();
      expect(body).toContain('aicos_operational_metrics_up 0');
      expect(body).toContain('db_pool_max_connections 4');
      expect(body).not.toMatch(/^outbox_lag_seconds /m);
    } finally {
      await stopNative(child);
      await new Promise<void>((done) => offline.close(() => done()));
    }
  });
});

it('preserves role replacement, suspension previews, audit, and restored access across runtimes', async () => {
  const owner = await legacy.as('alice@alpha.test');
  const targetClient = await legacy.as('bob@beta.test');
  const org = await createTenant(owner, 'native-membership-changes');
  const prefix = '/v1/tenants/' + org;
  const invite = await owner.post(prefix + '/invitations', { role: 'admin' }).expect(201);
  await targetClient.post('/v1/invitations/redeem', { code: invite.body.code }).expect(200);
  const target = (await targetClient.get('/v1/me').expect(200)).body.id;
  const member = prefix + '/members/' + target;
  const call = (path: string, method = 'GET', body?: unknown, token = alice, version?: string) =>
    fetch(base + path, {
      method,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        ...(version ? { 'if-match': version } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const preview = async (kind: string) => {
    const path = member + '/' + kind;
    const prev = await owner.get(path).expect(200);
    const next = await call(path);
    expect(await next.json()).toEqual(prev.body);
    expect(next.headers.get('etag')).toEqual(prev.get('etag'));
    return prev.body;
  };
  const roles = member + '/design-roles';
  for (const value of [
    { roles: ['creative_director', 'creative_director'] },
    { roles: ['invalid'] },
    { roles: false },
    { roles: [], other: 1 },
  ]) {
    const response = await call(roles, 'PUT', value);
    const legacy = await owner.put(roles, value).expect(400);
    expect(await response.json()).toEqual({
      ...legacy.body,
      correlationId: response.headers.get('x-request-id'),
    });
  }
  const selection = { roles: ['product_designer', 'creative_director'] };
  const race = await Promise.all([
    owner.put(roles, selection).expect(200),
    call(roles, 'PUT', selection),
  ]);
  expect(await race[1].json()).toEqual(race[0].body);
  const count = await db.su.query(
    "SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND resource_id=$2 AND action='member.design_roles_changed'",
    [org, target],
  );
  expect(count.rows[0].n).toBe(1);
  const portfolio = await seedPortfolio(owner, org);
  const h = { 'x-tenant-id': org };
  const task = await owner
    .post(
      '/v1/projects/' + portfolio.commerceProject + '/tasks',
      { title: 'Review handoff', reviewerUserId: target },
      h,
    )
    .expect(201);
  const objective = await owner
    .post('/v1/companies/' + portfolio.company + '/objectives', { title: 'Quarterly plan' }, h)
    .expect(201);
  const {
    rows: [agent],
  } = await db.su.query(
    `INSERT INTO agents(tenant_id,company_id,slug,name,role_title,instructions,instructions_digest,model_routes,created_by)
    VALUES($1,$2,'planner','Planner','Planner','Plan',$3,ARRAY['test:scripted'],$4) RETURNING id`,
    [org, portfolio.company, 'sha256:' + 'a'.repeat(64), target],
  );
  const {
    rows: [draft],
  } = await db.su.query(
    `INSERT INTO plan_drafts (tenant_id,company_id,objective_id,objective_version,objective_title,objective_description,project_id,project_name,
    agent_id,agent_version,planner_name,planner_instructions,model_routes,limits,status,planning_run_id,created_by,updated_by,dispatch_deadline)
    VALUES($1,$2,$3,1,'Quarterly plan','',$4,'Commerce',$5,1,'Planner','Plan',ARRAY['test:scripted'],'{}','generating',gen_random_uuid(),$6,$6,now()+interval '1 hour') RETURNING id`,
    [org, portfolio.company, objective.body.id, portfolio.commerceProject, agent.id, target],
  );
  await db.su.query("UPDATE plan_drafts SET status='ready',generated_at=now() WHERE id=$1", [
    draft.id,
  ]);
  expect(await preview('suspension')).toMatchObject({
    canSuspend: true,
    namedReviews: [{ taskId: task.body.id }],
    readyPlans: [{ draftId: draft.id, heldAs: 'creator' }],
  });
  const path = member + '/suspension';
  expect((await call(path, 'POST', { reason: 'why' }, bob, '"1"')).status).toBe(403);
  expect((await call(path, 'POST', { reason: 'why' })).status).toBe(428);
  expect((await call(path, 'POST', { reason: 'why' }, alice, '"9999999999"')).status).toBe(412);
  const suspended = await call(path, 'POST', { reason: '  assignment ended ' }, alice, '"1"');
  expect(suspended.status).toBe(200);
  expect(suspended.headers.get('etag')).toBe('"2"');
  expect(await suspended.json()).toMatchObject({
    state: 'suspended',
    version: 2,
    suspension: { reason: 'assignment ended' },
  });
  await targetClient.get(prefix).expect(404);
  expect((await call(prefix, 'GET', undefined, bob)).status).toBe(404);
  expect(await preview('reinstatement')).toMatchObject({
    canReinstate: true,
    elevatedRole: true,
    roleCanReview: true,
  });
  const reinstate = member + '/reinstatement';
  const needsRole = await call(reinstate, 'POST', { reason: 'return' }, alice, '"2"');
  const old = await owner.post(reinstate, { reason: 'return' }, { 'if-match': '"2"' }).expect(400);
  expect(await needsRole.json()).toEqual({
    ...old.body,
    correlationId: needsRole.headers.get('x-request-id'),
  });
  const restored = await call(
    reinstate,
    'POST',
    { reason: 'back', confirmRole: 'admin' },
    alice,
    '"2"',
  );
  expect(restored.status).toBe(200);
  expect(restored.headers.get('etag')).toBe('"3"');
  expect(await restored.json()).toMatchObject({
    role: 'admin',
    state: 'active',
    version: 3,
    reinstatement: { reason: 'back' },
  });
  await targetClient.get(prefix).expect(200);
  expect((await preview('reinstatement')).canReinstate).toBe(false);
  const audit = await db.su.query(
    "SELECT action,event_metadata AS m FROM audit_events WHERE tenant_id=$1 AND resource_id=$2 AND action IN ('member.suspended','member.reinstated') ORDER BY action",
    [org, target],
  );
  expect(audit.rows).toMatchObject([
    { action: 'member.reinstated', m: { version: 3, role: 'admin', openNamedReviews: 1 } },
    { action: 'member.suspended', m: { version: 2, heldReadyPlans: 1, openNamedReviews: 1 } },
  ]);
  const events = await db.su.query(
    "SELECT event_type, aggregate_version FROM outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND aggregate_type='membership' ORDER BY aggregate_version",
    [org, target],
  );
  expect(events.rows).toMatchObject([
    { event_type: 'MemberDesignRolesChanged', aggregate_version: 1 },
    { event_type: 'MemberSuspended', aggregate_version: 2 },
    { event_type: 'MemberReinstated', aggregate_version: 3 },
  ]);
});

it('matches catalog browsing, signed page cursors and conditional detail responses', async () => {
  const owner = await legacy.as('alice@alpha.test');
  const p = await seedPortfolio(owner, tenant, 'native-catalog');
  const h = { 'x-tenant-id': tenant };
  await owner
    .post('/v1/companies/' + p.company + '/departments', { slug: 'sales', name: 'Sales' }, h)
    .expect(201);
  await owner
    .post(
      '/v1/applications/' + p.commerceApp + '/repositories',
      { url: 'https://github.com/acme-demo/commerce-api.git' },
      h,
    )
    .expect(201);
  await owner
    .post(
      '/v1/applications/' + p.commerceApp + '/data-assets',
      {
        slug: 'orders-table',
        name: 'Orders',
        classification: 'internal',
        supportedAccessMethods: ['api'],
      },
      h,
    )
    .expect(201);
  const sunsetDate = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  await owner
    .post(
      '/v1/interface-versions/' + p.ordersV1 + '/deprecate',
      { sunsetDate, reason: 'Move to the supported interface' },
      { ...h, 'if-match': '"1"' },
    )
    .expect(200);
  const edgePath = '/v1/applications/' + p.analyticsApp + '/dependencies';
  const pin = { interfaceVersionId: p.ordersV1, environment: 'staging' };
  const replay = { ...h, 'idempotency-key': crypto.randomUUID() };
  const postNative = (path: string, body: object, extra: Record<string, string> = {}) =>
    request(base)
      .post(path)
      .set({ ...h, authorization: 'Bearer ' + alice, ...extra })
      .send(body);
  const declared = await postNative(edgePath, pin, replay).expect(201);
  expect((await owner.post(edgePath, pin, replay).expect(201)).body).toEqual(declared.body);
  expect((await postNative(edgePath, pin).expect(409)).body.detail).toBe(
    'This dependency is already recorded.',
  );
  for (const [url, input] of [
    [edgePath, { ...pin, environment: 'production' }],
    ['/v1/applications/' + p.commerceApp + '/dependencies', pin],
  ] as const) {
    const correlation = { 'x-request-id': crypto.randomUUID() };
    const prev = await owner.post(url, input, { ...h, ...correlation }).expect(400);
    expect((await postNative(url, input, correlation).expect(400)).body).toEqual(prev.body);
  }
  const migration = await db.su.query(
    `SELECT t.title,t.description,t.project_id::text,t.source_ref,e.origin,ar.evidence_id::text
      FROM consumer_migrations m JOIN tasks t ON t.id=m.migration_task_id
      JOIN evidence_records e ON e.subject_id=m.edge_id JOIN asset_relations ar ON ar.evidence_id=e.id WHERE m.edge_id=$1`,
    [declared.body.id],
  );
  expect(migration.rows).toEqual([
    {
      title: 'Migrate Analytics Service off Orders API 1.0.0',
      description: expect.stringContaining(sunsetDate),
      project_id: p.analyticsProject,
      source_ref: 'interface_version:' + p.ordersV1,
      origin: 'api:declare',
      evidence_id: declared.body.evidenceId,
    },
  ]);
  const compare = async (
    path: string,
    status = 200,
    token = alice,
    extra: Record<string, string> = {},
  ) => {
    const headers = {
      ...h,
      authorization: 'Bearer ' + token,
      'x-request-id': crypto.randomUUID(),
      ...extra,
    };
    const prev = await request(legacy.server).get(path).set(headers).expect(status);
    const next = await request(base).get(path).set(headers);
    expect(next.status, path).toBe(status);
    if (status !== 304) expect(next.body, path).toEqual(prev.body);
    expect(next.get('etag') ?? null, path).toBe(prev.get('etag') ?? null);
    return prev;
  };
  const company = '/v1/companies/' + p.company;
  const products = (await compare(company + '/products?limit=1')).body;
  await compare(company + '/products?cursor=' + encodeURIComponent(products.nextCursor));
  await compare('/v1/products/' + products.items[0].id);
  await compare(company + '/departments');
  for (const q of ['Orders', 'Commerce', '%_', String.raw`a\b`])
    await compare(company + '/catalog/search?q=' + encodeURIComponent(q));
  await compare(company + '/catalog/search?q=a&extra=true', 400);
  await compare(company + '/catalog/search?q=orders&q=orders', 400);
  await compare(company + '/applications?project=' + p.commerceProject);
  const apps = (await compare(company + '/applications?limit=1')).body;
  await compare(company + '/applications?cursor=' + encodeURIComponent(apps.nextCursor));
  await compare(
    company +
      '/applications?project=' +
      p.commerceProject +
      '&cursor=' +
      encodeURIComponent(apps.nextCursor),
    400,
  );
  await compare(company + '/applications?limit=invalid&project=bad&extra=yes', 400);
  const paths = [
    '/v1/applications/' + p.commerceApp,
    '/v1/applications/' + p.analyticsApp,
    '/v1/interfaces/' + p.ordersInterface,
    '/v1/interface-versions/' + p.ordersV1,
  ];
  for (const path of paths) {
    const detail = await compare(path);
    await compare(path, 304, alice, { 'if-none-match': detail.get('etag')! });
    await compare(path, 404, bob);
  }
});

it('preserves catalog write retries, lifecycle preconditions, graph links and audit events', async () => {
  const owner = await legacy.as('alice@alpha.test');
  const company = (
    await owner
      .post('/v1/tenants/' + tenant + '/companies', {
        slug: 'catalog-writes',
        name: 'Catalog writes',
      })
      .expect(201)
  ).body.id;
  const path = '/v1/companies/' + company;
  const headers = { authorization: 'Bearer ' + alice, 'x-tenant-id': tenant };
  const project = (
    await owner.post(path + '/projects', { slug: 'core', name: 'Core' }, headers).expect(201)
  ).body;
  const mutate = (
    native: boolean,
    method: 'post' | 'patch',
    path: string,
    data: object,
    extra: Record<string, string> = {},
  ) =>
    request(native ? base : legacy.server)
      [method](path)
      .set({ ...headers, ...extra })
      .send(data);
  const create = async (route: string, data: object, native: boolean) => {
    const h = { 'idempotency-key': crypto.randomUUID() };
    const first = await mutate(native, 'post', route, data, h).expect(201);
    const replay = await mutate(!native, 'post', route, data, h).expect(201);
    expect(replay.body).toEqual(first.body);
    if (first.body.version !== undefined) expect(replay.get('etag')).toBe(first.get('etag'));
    else {
      const digest = createHash('sha1').update(first.text).digest('base64').slice(0, 27);
      expect(first.get('etag')).toBe(
        'W/"' + Buffer.byteLength(first.text).toString(16) + '-' + digest + '"',
      );
      // PostgreSQL JSONB returns stored fields in its own order on replay.
      const sameRuntimeReplay = await mutate(native, 'post', route, data, h).expect(201);
      expect(sameRuntimeReplay.text).toBe(replay.text);
      expect(sameRuntimeReplay.get('etag')).toBe(replay.get('etag'));
    }
    return first.body;
  };
  const department = await create(
    path + '/departments',
    { slug: 'ops', name: '  Operations  ' },
    true,
  );
  const product = await create(
    path + '/products',
    { slug: 'commerce', name: 'Commerce', ownerDepartmentId: department.id },
    false,
  );
  const input = {
    slug: 'catalog-api',
    name: 'Catalog',
    owningDepartmentId: department.id,
    productId: product.id,
    owningProjectId: project.id,
  };
  const app = await create(path + '/applications', input, true);
  const fail = async (
    method: 'post' | 'patch',
    url: string,
    body: object,
    status: number,
    tag?: string,
  ) => {
    const h = { 'x-request-id': crypto.randomUUID(), ...(tag ? { 'if-match': tag } : {}) };
    const a = await mutate(false, method, url, body, h).expect(status);
    const b = await mutate(true, method, url, body, h).expect(status);
    expect(b.body).toEqual(a.body);
    expect(b.get('etag')).toBe(a.get('etag'));
  };
  const contents = '/v1/applications/' + app.id;
  const repo = await create(
    contents + '/repositories',
    { url: 'https://github.com/acme-demo/catalog.git/' },
    true,
  );
  expect(repo).toMatchObject({
    repoName: 'catalog',
    ownerName: 'acme-demo',
    sourceSystem: 'manual',
    verificationStatus: 'unverified',
  });
  const iface = await create(contents + '/interfaces', { slug: 'orders', name: 'Orders' }, true);
  const asset = await create(
    contents + '/data-assets',
    { slug: 'sales', name: 'Sales', supportedAccessMethods: ['export', 'api', 'export'] },
    true,
  );
  expect(asset.supportedAccessMethods).toEqual(['export', 'api']);
  const endpoint = '/v1/interfaces/' + iface.id;
  const linked = await mutate(true, 'patch', endpoint, {
    sourceRepositoryId: repo.id,
    sourcePath: 'api/orders.JSON',
  }).expect(200);
  expect(linked.body).toMatchObject({ sourcePath: 'api/orders.JSON', sourceRepositoryId: repo.id });
  await mutate(false, 'patch', endpoint, { sourceRepositoryId: null, sourcePath: null }).expect(
    200,
  );
  await fail(
    'patch',
    endpoint,
    { sourceRepositoryId: crypto.randomUUID(), sourcePath: 'api/orders.json' },
    404,
  );
  await fail('patch', endpoint, { sourceRepositoryId: null, sourcePath: '../orders.yaml' }, 400);
  await fail(
    'post',
    contents + '/repositories',
    { url: 'https://github.com/acme-demo/catalog' },
    409,
  );
  await fail('post', contents + '/repositories', { url: 'https://unrelated.example/catalog' }, 400);
  await fail(
    'post',
    contents + '/data-assets',
    { slug: 'more', name: 'More', supportedAccessMethods: [] },
    400,
  );
  const childEdges = await db.su.query(
    'SELECT to_type,relation FROM asset_relations WHERE from_id=$1 AND to_id=ANY($2::uuid[]) ORDER BY to_type',
    [app.id, [asset.id, iface.id, repo.id]],
  );
  expect(childEdges.rows).toEqual([
    { to_type: 'data_asset', relation: 'produces' },
    { to_type: 'interface', relation: 'produces' },
    { to_type: 'repository', relation: 'contains' },
  ]);
  const root = '/tmp/native-catalog-fixtures';
  const local = await startNative(db.runtimeUrl, {
    ALLOW_LOCAL_GIT_REPOSITORIES: 'true',
    LOCAL_GIT_ROOT: root,
  });
  try {
    const add = (url: string) =>
      request(local.publicUrl)
        .post(contents + '/repositories')
        .set(headers)
        .send({ url });
    const localRepo = await add('file://' + root + '/acme/project.git/').expect(201);
    expect(localRepo.body).toMatchObject({
      provider: 'local_git',
      ownerName: 'acme',
      repoName: 'project',
      sourceUri: 'file://' + root + '/acme/project',
    });
    await add('file://' + root + '/../outside/project').expect(400);
    await add('file://' + root + '/acme/deeper/project').expect(400);
  } finally {
    await stopNative(local.child);
  }
  await fail('post', path + '/applications', input, 409);
  await fail(
    'post',
    path + '/applications',
    { ...input, slug: 'missing-target', owningProjectId: crypto.randomUUID() },
    404,
  );
  await fail(
    'post',
    path + '/departments',
    { slug: 'badmanager', name: 'Ops', managerUserId: crypto.randomUUID() },
    400,
  );
  await fail(
    'post',
    path + '/products',
    { slug: '?', name: ' ', ownerDepartmentId: 3, extra: 1 },
    400,
  );
  const d = '/v1/departments/' + department.id;
  await fail('patch', d, { parentDepartmentId: department.id }, 409, '"1"');
  const changed = await mutate(
    true,
    'patch',
    d,
    { managerUserId: null, name: 'Renamed' },
    { 'if-match': '"1"' },
  ).expect(200);
  expect(changed.body).toMatchObject({ name: 'Renamed', version: 2 });
  await fail('patch', d, { name: 'Old' }, 412, '"1"');
  const a = '/v1/applications/' + app.id;
  const tag = { 'if-match': '"1"' };
  const race = await Promise.all([
    mutate(true, 'patch', a, { lifecycleState: 'live' }, tag),
    mutate(false, 'patch', a, { lifecycleState: 'live' }, tag),
  ]);
  expect(race.map((r) => r.status).sort()).toEqual([200, 412]);
  await fail('patch', a, { lifecycleState: 'planned' }, 409, '"2"');
  await mutate(true, 'patch', a, { lifecycleState: 'retired' }, { 'if-match': '"2"' }).expect(200);
  const { rows } = await db.su.query(
    `SELECT
    (SELECT count(*)::int FROM asset_relations WHERE from_id=$1 AND to_id=$2 AND relation='contains' AND origin='catalog') AS links,
    (SELECT count(*)::int FROM audit_events WHERE resource_id=$2 AND action='application.created') AS created,
    (SELECT count(*)::int FROM outbox_events WHERE aggregate_id=$2 AND event_type='ApplicationUpdated') AS updates`,
    [product.id, app.id],
  );
  expect(rows).toEqual([{ links: 1, created: 1, updates: 2 }]);
});

describe('write-only secret lifecycle across Rust and NestJS', () => {
  let configured: TestApi;
  let enabled: Awaited<ReturnType<typeof startNative>>;
  let path: string;
  let companyId: string;
  const env = {
    SECRET_STORE_MASTER_KEY_REF: '2=env:TEST_VAULT_KEY',
    TEST_VAULT_KEY: randomBytes(32).toString('base64'),
  };
  const ring = masterKeyringFromEnv(env)!;
  beforeAll(async () => {
    const owner = await legacy.as('alice@alpha.test');
    companyId = (
      await owner
        .post('/v1/tenants/' + tenant + '/companies', {
          slug: 'vault-interop',
          name: 'Vault interop',
        })
        .expect(201)
    ).body.id;
    path = '/v1/companies/' + companyId + '/secrets';
    configured = await startApi(db, { env });
    enabled = await startNative(db.runtimeUrl, env);
  });
  afterAll(async () => {
    await stopNative(enabled?.child);
    await configured?.close();
  });
  const headers = () => ({
    authorization: 'Bearer ' + alice,
    'x-tenant-id': tenant,
    'x-request-id': crypto.randomUUID(),
  });
  const send = (method: string, suffix: string, body?: unknown, version?: number) =>
    fetch(enabled.publicUrl + path + suffix, {
      method,
      headers: {
        ...headers(),
        'content-type': 'application/json',
        ...(version === undefined ? {} : { 'if-match': '"' + version + '"' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  it('seals against the correct row and version, revokes the stored keys, then reactivates a tombstone', async () => {
    const suffix = '/DEPLOY_KEY';
    const first = ' \u0000 secret ' + crypto.randomUUID() + ' ✓ ';
    const created = await send('PUT', suffix, { value: first });
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"1"');
    const original = await created.json();
    expect(original).toMatchObject({
      companyId,
      name: 'DEPLOY_KEY',
      reference: 'vault:DEPLOY_KEY',
      version: 1,
      status: 'active',
    });
    expect(JSON.stringify(original)).not.toContain(first);
    const readStored = async () =>
      (
        await db.su.query(
          'SELECT id, value_ct AS "valueCt",data_key_ct AS "dataKeyCt", key_version AS "keyVersion" FROM tenant_secrets WHERE company_id=$1 AND name=$2',
          [companyId, 'DEPLOY_KEY'],
        )
      ).rows[0];
    const sealed = await readStored();
    expect(sealed.keyVersion).toBe(2);
    expect(
      openSecret(ring, { tenantId: tenant, companyId, name: 'DEPLOY_KEY', version: 1 }, sealed),
    ).toBe(first);
    const h = headers();
    const listed = await fetch(enabled.publicUrl + path, { headers: h });
    const old = await request(configured.server).get(path).set(h).expect(200);
    expect(await listed.json()).toEqual(old.body);
    expect(old.body).toEqual({ items: [original], storeConfigured: true });
    expect(listed.headers.get('etag')).toBe(old.get('etag'));
    const replaced = await request(configured.server)
      .put(path + suffix)
      .set(headers())
      .set('if-match', '"1"')
      .send({ value: 'rotated' })
      .expect(200);
    expect(replaced.body.version).toBe(2);
    expect((await send('DELETE', suffix, undefined, 1)).status).toBe(412);
    expect((await send('DELETE', suffix, undefined, 2)).status).toBe(200);
    expect(await readStored()).toMatchObject({ valueCt: null, dataKeyCt: null, keyVersion: null });
    expect((await send('DELETE', suffix, undefined, 3)).status).toBe(409);
    const restored = await send('PUT', suffix, { value: 'restored' }, 3);
    expect(await restored.json()).toMatchObject({ status: 'active', version: 4, revokedAt: null });
    const events = (
      await db.su.query(
        'SELECT event_type,payload FROM outbox_events WHERE aggregate_id=$1 ORDER BY aggregate_version',
        [sealed.id],
      )
    ).rows;
    expect(events.map((e) => e.event_type)).toEqual([
      'TenantSecretCreated',
      'TenantSecretReplaced',
      'TenantSecretRevoked',
      'TenantSecretReplaced',
    ]);
    expect(events[3].payload).toMatchObject({ wasRevoked: true });
    for (const event of events)
      expect(Object.keys(event.payload).sort()).toEqual(
        [
          'actorId',
          'companyId',
          'correlationId',
          'id',
          'name',
          'version',
          ...('wasRevoked' in event.payload ? ['wasRevoked'] : []),
        ].sort(),
      );
  });
  it('matches disabled-store, role, validation and version responses', async () => {
    const off = await startNative(db.runtimeUrl, { SECRET_STORE_MASTER_KEY_REF: '' });
    try {
      const h = headers();
      const current = await request(legacy.server)
        .put(path + '/OFF')
        .set(h)
        .send({ value: 'test' })
        .expect(503);
      const next = await fetch(off.publicUrl + path + '/OFF', {
        method: 'PUT',
        headers: { ...h, 'content-type': 'application/json' },
        body: JSON.stringify({ value: 'test' }),
      });
      expect(next.status).toBe(503);
      expect(await next.json()).toEqual(current.body);
      const testCases = [
        ['/bad', { value: 'yes' }, alice, 400],
        ['/NEW', { value: '💡'.repeat(4100), extra: true }, alice, 400],
        ['/NEW', {}, alice, 400],
        ['/NEW', { value: 'yes' }, bob, 404],
      ] as const;
      for (const [suffix, body, token, status] of testCases) {
        const h = { ...headers(), authorization: 'Bearer ' + token };
        const current = await request(configured.server)
          .put(path + suffix)
          .set(h)
          .send(body)
          .expect(status);
        const next = await fetch(enabled.publicUrl + path + suffix, {
          method: 'PUT',
          headers: { ...h, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(next.status).toBe(status);
        expect(await next.json()).toEqual(current.body);
      }
      const created = await send('PUT', '/CONCURRENT', { value: 'initial' });
      expect(created.status).toBe(201);
      expect((await send('PUT', '/CONCURRENT', { value: 'new' })).status).toBe(428);
      const race = await Promise.all([
        send('PUT', '/CONCURRENT', { value: 'rust' }, 1),
        request(configured.server)
          .put(path + '/CONCURRENT')
          .set(headers())
          .set('if-match', '"1"')
          .send({ value: 'node' }),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([200, 412]);
    } finally {
      await stopNative(off.child);
    }
  });
});

it('preserves the default repository test runner and versioned updates across both servers', async () => {
  const owner = await legacy.as('alice@alpha.test');
  const h = { 'x-tenant-id': tenant };
  const p = await seedPortfolio(owner, tenant, 'native-profile');
  const repo = (
    await owner
      .post(
        '/v1/applications/' + p.commerceApp + '/repositories',
        { url: 'https://github.com/acme/test-profile' },
        h,
      )
      .expect(201)
  ).body.id;
  const path = '/v1/repositories/' + repo + '/test-profile';
  const native = request(base);
  const headers = { ...h, authorization: 'Bearer ' + alice };
  async function compareRead() {
    const current = await owner.get(path, h).expect(200);
    const next = await native.get(path).set(headers).expect(200);
    expect(next.body).toEqual(current.body);
    expect(next.get('etag')).toBe(current.get('etag'));
    return next.body;
  }
  expect(await compareRead()).toMatchObject({
    version: 0,
    runner: 'node_test',
    timeoutSeconds: 120,
  });
  const put = (runner: string, version: number) =>
    native
      .put(path)
      .set(headers)
      .set('if-match', '"' + version + '"')
      .send({ runner });
  const python = { runner: 'python_unittest', timeoutSeconds: 37 };
  const writers = await Promise.all([
    put('node_test', 0),
    owner.put(path, python, { ...h, 'if-match': '"0"' }),
  ]);
  expect(writers.map((r) => r.status).sort()).toEqual([200, 412]);
  expect((await compareRead()).version).toBe(1);
  const second = await native
    .put(path)
    .set(headers)
    .set('if-match', '"1"')
    .send(python)
    .expect(200);
  expect(second.body).toMatchObject({ version: 2, runner: 'python_unittest', timeoutSeconds: 37 });
  expect(await compareRead()).toEqual(second.body);
  await put('node_test', 9999999999).expect(412);
  for (const body of [
    {},
    { runner: 'unknown', timeoutSeconds: 2, extra: 1 },
    { runner: 'python_unittest', timeoutSeconds: 1e17 },
  ]) {
    const correlated = { ...headers, 'x-request-id': crypto.randomUUID() };
    const current = await owner.put(path, body, correlated).expect(400);
    const migrated = await native.put(path).set(correlated).send(body).expect(400);
    expect(migrated.body).toEqual(current.body);
  }
  await native
    .get(path)
    .set({ ...headers, authorization: 'Bearer ' + bob })
    .expect(404);
  const res = await db.su.query(
    "SELECT payload FROM outbox_events WHERE aggregate_id=$1 AND event_type='RepositoryTestProfileUpdated' ORDER BY created_at",
    [repo],
  );
  expect(res.rows.map((r) => r.payload.version)).toEqual([1, 2]);
});
