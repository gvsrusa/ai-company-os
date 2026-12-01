import { createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalJWKSet, jwtVerify, SignJWT } from 'jose';
import { Build, Deployment, ServiceCredentialIssued } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * LIF-009 (ADR-0038 decision 4, amended): a deployed application reports its own builds and the
 * outcome of its own non-production, platform-only deployments with a 5-minute ES256 build
 * token (audience `builds:<applicationId>`) minted from its own service credential. It acts as
 * the tenant's service principal and is audited as `service`, naming application and credential.
 * Everything is real: PostgreSQL with RLS, Keycloak tokens for people, our own signing key.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeAnon: ApiClient;
let alice: ApiClient; // owner
let bob: ApiClient; // another tenant
let p: Portfolio;
let bp: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let pem: string;
const ids: Record<string, string> = {};
const creds: Record<string, ReturnType<typeof ServiceCredentialIssued.parse>> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;

const exchange = (
  cred: { clientId: string; clientSecret: string },
  audience: string,
  extra: Record<string, unknown> = {},
) =>
  nativeAnon.post('/v1/service-tokens', {
    grant_type: 'client_credentials',
    client_id: cred.clientId,
    client_secret: cred.clientSecret,
    audience,
    ...extra,
  });
const tokenFor = async (name: string, app: string, scope?: string) =>
  (
    (await exchange(creds[name]!, `builds:${app}`, scope ? { scope } : {}).expect(200)).body as {
      access_token: string;
    }
  ).access_token;
const bearer = (t: string, extra: Record<string, string> = h) => ({
  ...extra,
  Authorization: `Bearer ${t}`,
});
const buildBody = (repositoryId: string, revision: string, digest?: string) => ({
  repositoryId,
  revision,
  source: 'api',
  externalId: `pipeline-${randomUUID()}`,
  name: 'release',
  status: 'succeeded',
  url: 'https://ci.example/acme/orders/1',
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  finishedAt: new Date().toISOString(),
  artifacts: digest ? [{ name: 'orders', digest, kind: 'container' }] : [],
});
/** Signs a token with the server's own key, to probe claims the exchange would never issue. */
const forge = (claims: Record<string, unknown>, aud: string, sub: string, exp: number | string) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt' })
    .setIssuer('aicos')
    .setSubject(sub)
    .setAudience(aud)
    .setIssuedAt(Math.floor(Date.now() / 1000) - 600)
    .setExpirationTime(exp)
    .sign(createPrivateKey(pem));
const getDeployment = async (id: string) =>
  Deployment.parse((await alice.get(`/v1/deployments/${id}`, h).expect(200)).body);
const stagedDeployment = async (environment: string, revision: string, digest: string) => {
  const d = Deployment.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/deployments`,
          { environment, revision, artifactDigest: digest },
          h,
        )
        .expect(201)
    ).body,
  );
  return d;
};
const audits = async (resourceId: string) =>
  (
    await db.su.query<{
      action: string;
      actor_type: string;
      actor_id: string;
      event_metadata: Record<string, unknown>;
    }>(
      `SELECT action, actor_type, actor_id, event_metadata FROM audit_events WHERE resource_id = $1 ORDER BY created_at`,
      [resourceId],
    )
  ).rows;

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  process.env.SERVICE_TOKEN_SIGNING_KEY = pem;
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  nativeAnon = client(native.publicUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'ingest-tenant');
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'ingest-other');
  bp = await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id;

  const localRepo = async (
    tenantId: string,
    company: string,
    app: string,
    name: string,
    by: string,
  ) =>
    (
      await db.su.query<{ id: string }>(
        `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
         VALUES ($1,$2,$3,'local_git','acme',$4,'local_git',$5,$6) RETURNING id`,
        [tenantId, company, app, name, `file:///srv/git/acme/${name}`, by],
      )
    ).rows[0]!.id;
  ids.commerceRepo = await localRepo(p.tenant, p.company, p.commerceApp, 'orders', ids.alice);
  ids.analyticsRepo = await localRepo(p.tenant, p.company, p.analyticsApp, 'insights', ids.alice);
  ids.otherRepo = await localRepo(bp.tenant, bp.company, bp.commerceApp, 'other', ids.bob);

  const issue = async (as: ApiClient, app: string, environment: string, hh = h) =>
    ServiceCredentialIssued.parse(
      (
        await as
          .post(`/v1/applications/${app}/service-credentials`, { environment }, hh)
          .expect(201)
      ).body,
    );
  creds.commerce = await issue(alice, p.commerceApp, 'staging');
  creds.commerceDev = await issue(alice, p.commerceApp, 'development');
  creds.analytics = await issue(alice, p.analyticsApp, 'staging');
  creds.other = await issue(bob, bp.commerceApp, 'staging', bh);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('build token exchange', () => {
  it("issues a 5-minute ES256 token for the credential's own application only", async () => {
    const res = (await exchange(creds.commerce!, `builds:${p.commerceApp}`).expect(200)).body as {
      access_token: string;
      expires_in: number;
      scope: string;
    };
    expect(res).toMatchObject({ expires_in: 300, scope: 'builds.write deployments.report' });
    const jwks = await compareApiRead(
      nativeAnon,
      api.anon,
      '/.well-known/aicos-service-jwks.json',
      {},
    );
    const { payload, protectedHeader } = await jwtVerify(
      res.access_token,
      createLocalJWKSet(jwks),
      { issuer: 'aicos', audience: `builds:${p.commerceApp}` },
    );
    expect(protectedHeader).toMatchObject({ alg: 'ES256', typ: 'at+jwt' });
    expect(payload).toMatchObject({
      sub: `application:${p.commerceApp}`,
      tenant: p.tenant,
      env: 'staging',
      cid: creds.commerce!.id,
      scope: 'builds.write deployments.report',
    });
    expect(payload.exp! - payload.iat!).toBe(300);
    expect(payload).not.toHaveProperty('grants');
  });

  it('refuses another application, a wrong secret, a revoked credential and unknown scopes', async () => {
    await exchange(creds.commerce!, `builds:${p.analyticsApp}`).expect(401);
    await exchange(creds.commerce!, `builds:${bp.commerceApp}`).expect(401);
    await exchange(
      { clientId: creds.commerce!.clientId, clientSecret: 'wrong-secret-wrong-secret-wrong' },
      `builds:${p.commerceApp}`,
    ).expect(401);
    await exchange(creds.commerce!, `builds:${p.commerceApp}`, { scope: 'catalog.write' }).expect(
      403,
    );
    const narrow = (
      (
        await exchange(creds.commerce!, `builds:${p.commerceApp}`, {
          scope: 'builds.write',
        }).expect(200)
      ).body as { scope: string }
    ).scope;
    expect(narrow).toBe('builds.write');
    // The build audience needs no access grant, but the interface audience still does.
    await exchange(creds.commerce!, `interface:${p.ordersInterface}`).expect(401);
  });
});

describe('builds reported by the application itself', () => {
  it('records a build as the service principal, audited with the application and credential', async () => {
    const token = await tokenFor('commerce', p.commerceApp);
    const key = `build-${randomUUID()}`;
    const body = buildBody(ids.commerceRepo!, sha('a'), dg('a'));
    const first = await nativeAnon
      .post(`/v1/applications/${p.commerceApp}/builds`, body, {
        ...bearer(token),
        'Idempotency-Key': key,
      })
      .expect(201);
    const build = Build.parse(first.body);
    const principal = (
      await db.su.query<{ kind: string; service_tenant_id: string }>(
        `SELECT kind, service_tenant_id FROM users WHERE id = $1`,
        [build.recordedBy],
      )
    ).rows[0];
    expect(principal).toEqual({ kind: 'service', service_tenant_id: p.tenant });
    expect(build.artifacts).toHaveLength(1);

    // Idempotent: the same key and body replays the same build.
    const again = await api.anon
      .post(`/v1/applications/${p.commerceApp}/builds`, body, {
        ...bearer(token),
        'Idempotency-Key': key,
      })
      .expect(201);
    expect(Build.parse(again.body).id).toBe(build.id);
    // Keys are per application: another application of the tenant reusing the key is unaffected.
    const analyticsToken = await tokenFor('analytics', p.analyticsApp);
    await nativeAnon
      .post(`/v1/applications/${p.analyticsApp}/builds`, buildBody(ids.analyticsRepo!, sha('b')), {
        ...bearer(analyticsToken),
        'Idempotency-Key': key,
      })
      .expect(201);

    const rows = await audits(build.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'build.recorded',
      actor_type: 'service',
      actor_id: build.recordedBy,
      event_metadata: {
        applicationId: p.commerceApp,
        viaApplicationId: p.commerceApp,
        viaCredentialId: creds.commerce!.id,
        viaClientId: creds.commerce!.clientId,
      },
    });
    expect(JSON.stringify(rows)).not.toContain(creds.commerce!.clientSecret);
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("an application token cannot record another application's build (403)", async () => {
    const token = await tokenFor('commerce', p.commerceApp);
    await nativeAnon
      .post(
        `/v1/applications/${p.analyticsApp}/builds`,
        buildBody(ids.analyticsRepo!, sha('c')),
        bearer(token),
      )
      .expect(403);
    // Its own application, but a repository of another application: not found for the token
    // (no existence oracle), the same as a repository that does not exist.
    const foreignRepo = await nativeAnon
      .post(
        `/v1/applications/${p.commerceApp}/builds`,
        buildBody(ids.analyticsRepo!, sha('c')),
        bearer(token),
      )
      .expect(404);
    const missingRepo = await nativeAnon
      .post(
        `/v1/applications/${p.commerceApp}/builds`,
        buildBody(randomUUID(), sha('c')),
        bearer(token),
      )
      .expect(404);
    expect(foreignRepo.body.code).toBe(missingRepo.body.code);
    // Reported as a person would be ('manual') is refused for an application.
    await nativeAnon
      .post(
        `/v1/applications/${p.commerceApp}/builds`,
        { ...buildBody(ids.commerceRepo!, sha('c')), source: 'manual' },
        bearer(token),
      )
      .expect(400);
  });

  it('another tenant is 404, whether named in the header or by its ids', async () => {
    const token = await tokenFor('commerce', p.commerceApp);
    await nativeAnon
      .post(
        `/v1/applications/${p.commerceApp}/builds`,
        buildBody(ids.commerceRepo!, sha('d')),
        bearer(token, bh),
      )
      .expect(404);
    const other = await tokenFor('other', bp.commerceApp);
    // bob's application's token in alice's tenant: the tenant does not match the credential.
    await nativeAnon
      .post(
        `/v1/applications/${bp.commerceApp}/builds`,
        buildBody(ids.otherRepo!, sha('d')),
        bearer(other, h),
      )
      .expect(404);
    await nativeAnon
      .post(
        `/v1/applications/${bp.commerceApp}/builds`,
        buildBody(ids.otherRepo!, sha('d')),
        bearer(other, bh),
      )
      .expect(201);
  });

  it('refuses expired, revoked, forged-audience and out-of-scope tokens', async () => {
    const path = `/v1/applications/${p.commerceApp}/builds`;
    const body = () => buildBody(ids.commerceRepo!, sha('e'));
    const claims = {
      scope: 'builds.write deployments.report',
      env: 'staging',
      tenant: p.tenant,
      cid: creds.commerce!.id,
    };
    const sub = `application:${p.commerceApp}`;
    // A well-formed token signed by our key is accepted (the probes below differ in one claim).
    await nativeAnon
      .post(path, body(), bearer(await forge(claims, `builds:${p.commerceApp}`, sub, '5m')))
      .expect(201);
    // Expired.
    const expired = await forge(
      claims,
      `builds:${p.commerceApp}`,
      sub,
      Math.floor(Date.now() / 1000) - 60,
    );
    await nativeAnon.post(path, body(), bearer(expired)).expect(401);
    // Wrong audience: an interface audience, or a build audience that is not the subject.
    await nativeAnon
      .post(path, body(), bearer(await forge(claims, `interface:${p.ordersInterface}`, sub, '5m')))
      .expect(401);
    await nativeAnon
      .post(path, body(), bearer(await forge(claims, `builds:${p.analyticsApp}`, sub, '5m')))
      .expect(401);
    // A credential of another application named in the claims.
    await nativeAnon
      .post(
        path,
        body(),
        bearer(
          await forge(
            { ...claims, cid: creds.analytics!.id },
            `builds:${p.commerceApp}`,
            sub,
            '5m',
          ),
        ),
      )
      .expect(401);
    // Signed by another key.
    const { privateKey: stranger } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const foreign = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt' })
      .setIssuer('aicos')
      .setSubject(sub)
      .setAudience(`builds:${p.commerceApp}`)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(stranger);
    await nativeAnon.post(path, body(), bearer(foreign)).expect(401);
    // A token without the builds.write scope.
    const reportOnly = await tokenFor('commerce', p.commerceApp, 'deployments.report');
    await nativeAnon.post(path, body(), bearer(reportOnly)).expect(403);
    // A build token is not accepted on routes that do not take one.
    const token = await tokenFor('commerce', p.commerceApp);
    await api.anon.get(path, bearer(token)).expect(401);
    await api.anon
      .post(`/v1/applications/${p.commerceApp}/deployments`, {}, bearer(token))
      .expect(401);

    // Revocation stops tokens already issued, at their next use.
    const spare = ServiceCredentialIssued.parse(
      (
        await alice
          .post(
            `/v1/applications/${p.commerceApp}/service-credentials`,
            { environment: 'staging' },
            h,
          )
          .expect(201)
      ).body,
    );
    creds.spare = spare;
    const live = await tokenFor('spare', p.commerceApp);
    await api.anon.post(path, body(), bearer(live)).expect(201);
    await alice.post(`/v1/service-credentials/${spare.id}/revoke`, {}, h).expect(200);
    await nativeAnon.post(path, body(), bearer(live)).expect(401);
    await exchange(spare, `builds:${p.commerceApp}`).expect(401);
  });

  it('the human path is unchanged', async () => {
    const b = Build.parse(
      (
        await alice
          .post(
            `/v1/applications/${p.commerceApp}/builds`,
            buildBody(ids.commerceRepo!, sha('f')),
            h,
          )
          .expect(201)
      ).body,
    );
    expect(b.recordedBy).toBe(ids.alice);
    expect((await audits(b.id))[0]).toMatchObject({ actor_type: 'human', actor_id: ids.alice });
    expect((await audits(b.id))[0]!.event_metadata).not.toHaveProperty('viaApplicationId');
    await bob
      .post(`/v1/applications/${p.commerceApp}/builds`, buildBody(ids.commerceRepo!, sha('f')), h)
      .expect(404);
  });
});

describe('deployment outcomes reported by the application itself', () => {
  const report = (token: string, id: string, version: number, outcome = 'succeeded') =>
    nativeAnon.post(
      `/v1/deployments/${id}/report`,
      { outcome, environmentUrl: 'https://staging.acme.example' },
      { ...bearer(token), 'If-Match': `"${version}"` },
    );

  beforeAll(async () => {
    for (const [c, revision] of [
      ['1', sha('1')],
      ['2', sha('2')],
      ['3', sha('3')],
    ] as const)
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/builds`,
          buildBody(ids.commerceRepo!, revision, dg(c)),
          h,
        )
        .expect(201);
  });

  it('reports a non-production platform-only deployment, audited as the application', async () => {
    const d = await stagedDeployment('staging', sha('1'), dg('1'));
    const promoted = Deployment.parse(
      (
        await alice
          .post(`/v1/deployments/${d.id}/promote`, {}, { ...h, 'If-Match': `"${d.version}"` })
          .expect(200)
      ).body,
    );
    expect(promoted).toMatchObject({ status: 'in_progress', provider: 'none' });
    const token = await tokenFor('commerce', p.commerceApp);
    await report(token, d.id, promoted.version - 1).expect(412);
    const done = Deployment.parse((await report(token, d.id, promoted.version).expect(200)).body);
    expect(done).toMatchObject({
      status: 'succeeded',
      environmentUrl: 'https://staging.acme.example',
    });
    const row = (await audits(d.id)).find((a) => a.action === 'deployment.succeeded');
    expect(row).toMatchObject({
      actor_type: 'service',
      event_metadata: { viaApplicationId: p.commerceApp, viaCredentialId: creds.commerce!.id },
    });
    // Finished: nothing more to report.
    await report(token, d.id, done.version).expect(409);
  });

  it("refuses production, another environment, another application's deployment and other tenants", async () => {
    const token = await tokenFor('commerce', p.commerceApp);
    // Production stays with owners and admins (any outcome).
    const prod = await stagedDeployment('production', sha('2'), dg('2'));
    await report(token, prod.id, prod.version).expect(403);
    await report(token, prod.id, prod.version, 'failed').expect(403);
    // A development deployment, with the staging credential's token.
    const dev = await stagedDeployment('development', sha('3'), dg('3'));
    const devPromoted = Deployment.parse(
      (
        await alice
          .post(`/v1/deployments/${dev.id}/promote`, {}, { ...h, 'If-Match': `"${dev.version}"` })
          .expect(200)
      ).body,
    );
    await report(token, dev.id, devPromoted.version).expect(403);
    // Another application's token, same tenant: not found, like a deployment that does not exist.
    await report(await tokenFor('analytics', p.analyticsApp), dev.id, devPromoted.version).expect(
      404,
    );
    await report(await tokenFor('analytics', p.analyticsApp), randomUUID(), 1).expect(404);
    // A token without the deployments.report scope.
    await report(
      await tokenFor('commerce', p.commerceApp, 'builds.write'),
      dev.id,
      devPromoted.version,
    ).expect(403);
    // Another tenant: its credential in its own tenant cannot see this deployment.
    const other = await tokenFor('other', bp.commerceApp);
    await api.anon
      .post(
        `/v1/deployments/${dev.id}/report`,
        { outcome: 'failed' },
        { ...bearer(other, bh), 'If-Match': `"${devPromoted.version}"` },
      )
      .expect(404);
    // The development credential reports its own environment.
    const devToken = await tokenFor('commerceDev', p.commerceApp);
    const failed = Deployment.parse(
      (await report(devToken, dev.id, devPromoted.version, 'failed').expect(200)).body,
    );
    expect(failed.status).toBe('failed');
    expect((await getDeployment(prod.id)).status).toBe('requested');
  });
});
