import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Deployment, InvitationCreated, ReleaseOverviewPage } from '@aicos/contracts';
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
 * Portfolio release status (LIF-009): per application, the live (last succeeded) deployment in
 * staging and production and the latest attempt when it differs, so a failed promotion after a
 * success leaves both visible. Nothing recorded is `unknown`, never guessed. Real PostgreSQL with
 * RLS and Keycloak tokens; deployments go through the public API (local git, platform-only).
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;

const overview = async (query = '', as: ApiClient = alice) =>
  ReleaseOverviewPage.parse(
    await compareApiRead(
      migrated.get(as)!,
      as,
      `/v1/companies/${p.company}/release-overview${query}`,
      h,
    ),
  );
const deployment = async (id: string) =>
  Deployment.parse((await alice.get(`/v1/deployments/${id}`, h).expect(200)).body);
const recordBuild = (revision: string, digest: string) =>
  alice
    .post(
      `/v1/applications/${p.commerceApp}/builds`,
      {
        repositoryId: ids.repo,
        revision,
        source: 'api',
        externalId: `pipeline-${randomUUID()}`,
        status: 'succeeded',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        finishedAt: new Date().toISOString(),
        artifacts: [{ name: 'orders', digest, kind: 'container' }],
      },
      h,
    )
    .expect(201);
const request = async (environment: string, revision: string, digest: string) =>
  Deployment.parse(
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
const deploy = async (revision: string, digest: string, outcome: 'succeeded' | 'failed') => {
  const d = await request('staging', revision, digest);
  await alice
    .post(`/v1/deployments/${d.id}/promote`, {}, { ...h, 'If-Match': `"${d.version}"` })
    .expect(200);
  const cur = await deployment(d.id);
  expect(cur.status).toBe('in_progress');
  await alice
    .post(`/v1/deployments/${d.id}/report`, { outcome }, { ...h, 'If-Match': `"${cur.version}"` })
    .expect(200);
  return d.id;
};

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  const tenant = await createTenant(alice, 'overview-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'overview-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.repo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','acme','orders','local_git','file:///srv/git/acme/orders',$4) RETURNING id`,
      [p.tenant, p.company, p.commerceApp, ids.alice],
    )
  ).rows[0]!.id;
});

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('release overview', () => {
  it('is unknown in both environments when nothing is recorded', async () => {
    const page = await overview();
    expect(page.items.map((i) => i.applicationId)).toEqual([p.commerceApp, p.analyticsApp]);
    for (const item of page.items)
      for (const env of [item.staging, item.production])
        expect(env).toEqual({
          lastSuccess: { status: 'unknown', reason: expect.stringMatching(/No deployment/) },
          latestAttempt: null,
        });
  });

  it('keeps the live deployment and a later failed attempt both visible', async () => {
    await recordBuild(sha('a'), dg('a'));
    await recordBuild(sha('b'), dg('b'));
    ids.good = await deploy(sha('a'), dg('a'), 'succeeded');
    let item = (await overview()).items.find((i) => i.applicationId === p.commerceApp)!;
    expect(item.staging.lastSuccess).toMatchObject({
      status: 'known',
      value: {
        deploymentId: ids.good,
        revision: sha('a'),
        shortRevision: 'a'.repeat(12),
        outcomeSource: 'platform',
      },
    });
    expect(item.staging.latestAttempt).toBeNull(); // the latest attempt is the live one

    ids.bad = await deploy(sha('b'), dg('b'), 'failed');
    item = (await overview()).items.find((i) => i.applicationId === p.commerceApp)!;
    expect(item.staging.lastSuccess).toMatchObject({
      status: 'known',
      value: { deploymentId: ids.good, revision: sha('a') },
    });
    if (item.staging.lastSuccess.status === 'known')
      expect(item.staging.lastSuccess.value.finishedAt).not.toBeNull();
    expect(item.staging.latestAttempt).toMatchObject({
      deploymentId: ids.bad,
      shortRevision: 'b'.repeat(12),
      status: 'failed',
    });
    // Production has nothing recorded; the other application is untouched.
    expect(item.production).toEqual({
      lastSuccess: { status: 'unknown', reason: expect.any(String) },
      latestAttempt: null,
    });
  });

  it('shows an attempt without a success as unknown live plus the attempt', async () => {
    const d = await request('production', sha('a'), dg('a'));
    const item = (await overview()).items.find((i) => i.applicationId === p.commerceApp)!;
    expect(item.production.lastSuccess).toEqual({
      status: 'unknown',
      reason: 'No succeeded deployment to production is recorded.',
    });
    expect(item.production.latestAttempt).toMatchObject({
      deploymentId: d.id,
      status: 'requested',
    });
  });

  it('pages by application with a cursor bound to the listing', async () => {
    const first = await overview('?limit=1');
    expect(first.items.map((i) => i.applicationId)).toEqual([p.commerceApp]);
    expect(first.nextCursor).not.toBeNull();
    const second = await overview(`?limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect(second.items.map((i) => i.applicationId)).toEqual([p.analyticsApp]);
    expect(second.nextCursor).toBeNull();
    // A cursor from another listing is refused.
    const apps = (await alice.get(`/v1/companies/${p.company}/applications?limit=1`, h).expect(200))
      .body as { nextCursor: string };
    const r = await migrated
      .get(alice)!
      .get(
        `/v1/companies/${p.company}/release-overview?cursor=${encodeURIComponent(apps.nextCursor)}`,
        h,
      )
      .expect(400);
    expect(r.body.code).toBe('invalid_cursor');
    await migrated
      .get(alice)!
      .get(`/v1/companies/${p.company}/release-overview?limit=0`, h)
      .expect(400);
    await migrated
      .get(alice)!
      .get(`/v1/companies/${p.company}/release-overview?extra=1`, h)
      .expect(400);
  });

  it('lets a member read it', async () => {
    const page = await overview('', dave);
    expect(page.items).toHaveLength(2);
  });

  it("is 404 for another tenant's company and refused without membership", async () => {
    const r = await migrated
      .get(bob)!
      .get(`/v1/companies/${p.company}/release-overview`, bh)
      .expect(404);
    expect(r.body.code).toBe('not_found');
    // Bob naming Alice's tenant is not a member there.
    const denied = await migrated.get(bob)!.get(`/v1/companies/${p.company}/release-overview`, h);
    expect([403, 404]).toContain(denied.status);
    await migrated.get(alice)!.get(`/v1/companies/${randomUUID()}/release-overview`, h).expect(404);
  });
});
