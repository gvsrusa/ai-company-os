import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  Build,
  Deployment,
  DeploymentRestoreCandidates,
  DeploymentVerification,
  InvitationCreated,
} from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0078: a rollback restores exactly the earlier deployment that ran, not any build of that
 * revision; and a retried promotion never creates a second GitHub deployment because the first
 * one's response was lost and it sits beyond the first page of the listing.
 *
 * GitHub is a local stand-in for its REST API (paged deployments listing, newest first); the
 * real adapter talks HTTP to it. Everything else is real: PostgreSQL with RLS, Keycloak tokens.
 */
let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const R1 = sha('1');
const R2 = sha('2');
const R3 = sha('3');
const DEV = sha('7');

type Stored = { id: number; body: Record<string, unknown>; repo?: string };
/** GitHub stand-in for acme/orders. */
const github = {
  server: undefined as Server | undefined,
  url: '',
  nextId: 5000,
  deployments: [] as Stored[],
  statuses: new Map<number, Record<string, unknown>[]>(),
  /** Every write (POST) the platform sent. */
  writes: [] as string[],
  /** Create the deployment but answer 503, as if the response were lost. */
  loseResponse: false,
  /** Fail this listing page (status 500). */
  failPage: 0,
  /** Answer every later page with the first page again (a shifting list). */
  repeatPage: false,
};
const creates = () => github.writes.filter((w) => w === 'POST /repos/acme/orders/deployments');
/** Records `n` deployments by someone else (newest), at the revision and environment. */
const noise = (n: number, ref: string, environment: string) => {
  for (let i = 0; i < n; i += 1)
    github.deployments.push({
      id: github.nextId++,
      body: { ref, environment, payload: { pipeline: 'other', run: i } },
    });
};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const getDeployment = async (id: string) =>
  Deployment.parse((await alice.get(`/v1/deployments/${id}`, h).expect(200)).body);
const recordBuild = async (revision: string, digest: string, as = alice, hh = h, app?: string) =>
  Build.parse(
    (
      await as
        .post(
          `/v1/applications/${app ?? p.commerceApp}/builds`,
          {
            repositoryId: app ? ids.bobRepo : ids.repo,
            revision,
            source: 'api',
            externalId: `pipeline-${randomUUID()}`,
            name: 'release',
            status: 'succeeded',
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            finishedAt: new Date().toISOString(),
            artifacts: [{ name: 'orders', digest, kind: 'container' }],
          },
          hh,
        )
        .expect(201)
    ).body,
  );
const request = (body: Record<string, unknown>, as = alice, hh = h, app = p.commerceApp) =>
  migrated.get(as)!.post(`/v1/applications/${app}/deployments`, body, hh);
const askApproval = async (deploymentId: string) => {
  const r = await carol.post(
    `/v1/companies/${p.company}/approval-requests`,
    { action: 'deployment.promote', target: { deploymentId }, reason: 'Release' },
    h,
  );
  if (r.status !== 201) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  const req = ApprovalRequest.parse(r.body);
  await alice
    .post(
      `/v1/approval-requests/${req.id}/decisions`,
      { decision: 'approve', reason: 'checked' },
      ifm(req.version),
    )
    .expect(200);
  return req.id;
};
const approvalStatus = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body)
    .status;
const promote = async (id: string, status = 200) =>
  carol
    .at(native.publicUrl)
    .post(`/v1/deployments/${id}/promote`, {}, ifm((await getDeployment(id)).version))
    .expect(status);
/** The deploying pipeline reports success on GitHub; the platform reads it. */
const goLive = async (id: string) => {
  const d = await getDeployment(id);
  github.statuses.set(Number(d.externalId), [
    {
      id: 1,
      state: 'success',
      description: 'Rolled out',
      environment_url: null,
      log_url: null,
      created_at: new Date().toISOString(),
    },
  ]);
  const live = Deployment.parse(
    (await alice.post(`/v1/deployments/${id}/refresh`, {}, h).expect(200)).body,
  );
  expect(live.status).toBe('succeeded');
  return live;
};
const deploy = async (environment: string, revision: string, artifactDigest: string) => {
  const d = Deployment.parse(
    (await request({ environment, revision, artifactDigest }).expect(201)).body,
  );
  if (environment === 'production') await askApproval(d.id);
  await promote(d.id);
  await goLive(d.id);
  return d.id;
};

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const [path, query = ''] = (req.url ?? '').split('?') as [string, string?];
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method !== 'GET') github.writes.push(`${req.method} ${path}`);
      const base = '/repos/acme/orders';
      if (req.method === 'GET' && path === base)
        return reply(200, {
          id: 99,
          name: 'orders',
          owner: { login: 'acme' },
          default_branch: 'main',
          private: true,
        });
      if (req.method === 'POST' && path === `${base}/deployments`) {
        const body = JSON.parse(raw) as Record<string, unknown>;
        const id = github.nextId++;
        github.deployments.push({ id, body });
        if (github.loseResponse) return reply(503, { message: 'Service Unavailable' });
        return reply(201, {
          id,
          sha: body.ref,
          environment: body.environment,
          url: `https://api.github.com/repos/acme/orders/deployments/${id}`,
          created_at: new Date().toISOString(),
        });
      }
      if (req.method === 'GET' && path === `${base}/deployments`) {
        const q = new URLSearchParams(query);
        const per = Number(q.get('per_page') ?? 30);
        const page = Number(q.get('page') ?? 1);
        if (github.failPage && page === github.failPage)
          return reply(500, { message: 'Server Error' });
        const all = github.deployments
          .filter((d) => d.body.ref === q.get('sha') && d.body.environment === q.get('environment'))
          .reverse();
        const from = github.repeatPage ? 0 : (page - 1) * per;
        return reply(
          200,
          all.slice(from, from + per).map((d) => ({
            id: d.id,
            sha: d.body.ref,
            environment: d.body.environment,
            url: `https://api.github.com/repos/${d.repo ?? 'acme/orders'}/deployments/${d.id}`,
            repository_url: `https://api.github.com/repos/${d.repo ?? 'acme/orders'}`,
            created_at: new Date().toISOString(),
            payload: d.body.payload,
          })),
        );
      }
      const st = /^\/repos\/acme\/orders\/deployments\/(\d+)\/statuses$/.exec(path);
      if (st && req.method === 'GET')
        return reply(200, [...(github.statuses.get(Number(st[1])) ?? [])].reverse());
      return reply(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetch, github.url),
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'rollback-pinning');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'rollback-pinning-other');
  bp = await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id;

  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  native = await startNative(db.runtimeUrl, transport.env);
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  ids.secretVar = ref.slice(4);
  ids.connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: ref },
        h,
      )
      .expect(201)
  ).body.id;
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/orders' },
        h,
      )
      .expect(201)
  ).body.id;
  await db.su.query(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [ids.connection],
  );
  await db.su.query(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection],
  );
  // Another tenant's application with its own (local git) deployment history.
  ids.bobRepo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','other','orders','local_git','file:///srv/git/other/orders',$4) RETURNING id`,
      [bp.tenant, bp.company, bp.commerceApp, ids.bob],
    )
  ).rows[0]!.id;
  await recordBuild(R1, dg('a'), bob, bh, bp.commerceApp);
  const bd = Deployment.parse(
    (
      await request(
        { environment: 'staging', revision: R1, artifactDigest: dg('a') },
        bob,
        bh,
        bp.commerceApp,
      ).expect(201)
    ).body,
  );
  await bob
    .at(native.publicUrl)
    .post(`/v1/deployments/${bd.id}/promote`, {}, { ...bh, 'If-Match': '"1"' })
    .expect(200);
  const bcur = Deployment.parse((await bob.get(`/v1/deployments/${bd.id}`, bh).expect(200)).body);
  await bob
    .post(
      `/v1/deployments/${bd.id}/report`,
      { outcome: 'succeeded' },
      { ...bh, 'If-Match': `"${bcur.version}"` },
    )
    .expect(200);
  ids.bobDeployment = bd.id;
});

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  github.server?.close();
});

describe('a rollback restores exactly the earlier deployment that ran (ADR-0078)', () => {
  it('sets up two artifacts of one revision; only A ran in production, B only in staging', async () => {
    ids.buildA = (await recordBuild(R1, dg('a'))).artifacts[0]!.id;
    ids.buildB = (await recordBuild(R1, dg('b'))).artifacts[0]!.id;
    await recordBuild(R2, dg('c'));
    await recordBuild(R3, dg('e'));
    ids.prodA = await deploy('production', R1, dg('a'));
    ids.stagingB = await deploy('staging', R1, dg('b'));
    ids.prodC = await deploy('production', R2, dg('c'));
    expect((await getDeployment(ids.prodA)).artifactId).toBe(ids.buildA);
    expect((await getDeployment(ids.stagingB)).artifactId).toBe(ids.buildB);
  });

  it('refuses a rollback to B, an artifact of the revision that never ran there', async () => {
    const writes = github.writes.length;
    const r = await request({
      environment: 'production',
      revision: R1,
      artifactDigest: dg('b'),
      rollsBackDeploymentId: ids.prodC,
    }).expect(409);
    expect(r.body.code).toBe('conflict');
    expect(r.body.detail).toMatch(/No earlier deployment of this application in production ran/);
    // Staging's deployment of B cannot be supplied as the production target.
    const staging = await request({
      environment: 'production',
      rollsBackDeploymentId: ids.prodC,
      restoresDeploymentId: ids.stagingB,
    }).expect(409);
    expect(staging.body.detail).toMatch(/is not one/);
    // Neither can another tenant's deployment (not found), nor the live one itself.
    await request({
      environment: 'production',
      rollsBackDeploymentId: ids.prodC,
      restoresDeploymentId: ids.bobDeployment,
    }).expect(404);
    await request({
      environment: 'production',
      rollsBackDeploymentId: ids.prodC,
      restoresDeploymentId: ids.prodC,
    }).expect(409);
    // A digest that contradicts the chosen deployment is refused rather than mixed.
    const mixed = await request({
      environment: 'production',
      revision: R1,
      artifactDigest: dg('b'),
      rollsBackDeploymentId: ids.prodC,
      restoresDeploymentId: ids.prodA,
    }).expect(409);
    expect(mixed.body.detail).toMatch(/do not match it/);
    // restoresDeploymentId belongs to a rollback; a plain request needs revision and digest.
    await request({ environment: 'production', restoresDeploymentId: ids.prodA }).expect(400);
    await request({ environment: 'production', revision: R1 }).expect(400);
    // Another tenant cannot roll back this tenant's deployment at all.
    await request(
      {
        environment: 'production',
        revision: R1,
        artifactDigest: dg('a'),
        rollsBackDeploymentId: ids.prodC,
      },
      bob,
      bh,
      bp.commerceApp,
    ).expect(404);
    expect(github.writes).toHaveLength(writes);
  });

  it('pins a rollback named by id, or by revision and digest, to A and its artifact', async () => {
    const byId = Deployment.parse(
      (
        await request({
          environment: 'production',
          rollsBackDeploymentId: ids.prodC,
          restoresDeploymentId: ids.prodA,
        }).expect(201)
      ).body,
    );
    expect(byId).toMatchObject({
      status: 'requested',
      revision: R1,
      artifactDigest: dg('a'),
      artifactId: ids.buildA,
      rollsBackDeploymentId: ids.prodC,
      restoresDeploymentId: ids.prodA,
    });
    const legacy = Deployment.parse(
      (
        await request({
          environment: 'production',
          revision: R1,
          artifactDigest: dg('a'),
          rollsBackDeploymentId: ids.prodC,
        }).expect(201)
      ).body,
    );
    expect(legacy).toMatchObject({ restoresDeploymentId: ids.prodA, artifactId: ids.buildA });
    ids.rollbackById = byId.id;
    ids.rollbackLegacy = legacy.id;
    const c = DeploymentRestoreCandidates.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/deployments/${byId.id}/restore-candidates`,
        h,
      ),
    );
    expect(c).toEqual({
      items: [expect.objectContaining({ deploymentId: ids.prodA, artifactDigest: dg('a') })],
      // ADR-0087: the deployment it replaces, with the build of its artifact.
      replaces: expect.objectContaining({ deploymentId: ids.prodC, artifactDigest: dg('c') }),
      unavailable: null,
    });
    await migrated.get(bob)!.get(`/v1/deployments/${byId.id}/restore-candidates`, bh).expect(404);
  });

  it('refuses to re-point a rollback at B, or at a stale version, and lets nobody else edit it', async () => {
    const d = await getDeployment(ids.rollbackById!);
    const toB = await migrated
      .get(alice)!
      .patch(`/v1/deployments/${d.id}`, { revision: R1, artifactDigest: dg('b') }, ifm(d.version))
      .expect(409);
    expect(toB.body.detail).toMatch(/No earlier deployment of this application in production ran/);
    await migrated
      .get(alice)!
      .patch(`/v1/deployments/${d.id}`, { restoresDeploymentId: ids.stagingB }, ifm(d.version))
      .expect(409);
    await migrated
      .get(alice)!
      .patch(`/v1/deployments/${d.id}`, { restoresDeploymentId: ids.prodA }, ifm(d.version + 1))
      .expect(412);
    await migrated
      .get(bob)!
      .patch(
        `/v1/deployments/${d.id}`,
        { restoresDeploymentId: ids.prodA },
        { ...bh, 'If-Match': `"${d.version}"` },
      )
      .expect(404);
    // A plain (non-rollback) deployment cannot be turned into a restore.
    const plain = Deployment.parse(
      (await request({ environment: 'staging', revision: R2, artifactDigest: dg('c') }).expect(201))
        .body,
    );
    await migrated
      .get(alice)!
      .patch(`/v1/deployments/${plain.id}`, { restoresDeploymentId: ids.prodA }, ifm(plain.version))
      .expect(400);
    expect(await getDeployment(d.id)).toMatchObject({
      version: d.version,
      artifactDigest: dg('a'),
      restoresDeploymentId: ids.prodA,
    });
  });

  it('is refused by the database too: a rollback to B, an unbound rollback, a late change', async () => {
    const d = await getDeployment(ids.rollbackById!);
    await expect(
      db.su.query(
        `INSERT INTO deployments (tenant_id, company_id, application_id, environment, repository_id,
           build_id, artifact_id, revision, artifact_digest, rolls_back_deployment_id,
           restores_deployment_id, requested_by)
         SELECT tenant_id, company_id, application_id, 'production', repository_id, build_id,
           artifact_id, revision, artifact_digest, $1, id, $2
           FROM deployments WHERE id = $3`,
        [ids.prodC, ids.alice, ids.stagingB],
      ),
      // B's artifact never went live in production (migration 0074 says so first).
    ).rejects.toThrow(/returns to an artifact deployed successfully there before/);
    await expect(
      db.su.query(
        `INSERT INTO deployments (tenant_id, company_id, application_id, environment, repository_id,
           build_id, artifact_id, revision, artifact_digest, rolls_back_deployment_id, requested_by)
         SELECT tenant_id, company_id, application_id, environment, repository_id, build_id,
           artifact_id, revision, artifact_digest, $1, $2 FROM deployments WHERE id = $3`,
        [ids.prodC, ids.alice, ids.prodA],
      ),
    ).rejects.toThrow(/names the earlier deployment it restores/);
    // Re-pointing the artifact at B while it restores A.
    const b = await db.su.query<{ build_id: string }>(
      `SELECT build_id FROM artifacts_built WHERE id = $1`,
      [ids.buildB],
    );
    await expect(
      db.su.query(
        `UPDATE deployments SET artifact_digest = $2, artifact_id = $3, build_id = $4 WHERE id = $1`,
        [d.id, dg('b'), ids.buildB, b.rows[0]!.build_id],
      ),
    ).rejects.toThrow(/restores exactly an earlier deployment/);
    expect(await getDeployment(d.id)).toMatchObject({ version: d.version, artifactId: ids.buildA });
  });

  it('invalidates an approved rollback once a newer release went live, with zero provider writes', async () => {
    const approval = await askApproval(ids.rollbackById!);
    ids.prodE = await deploy('production', R3, dg('e'));
    const writes = github.writes.length;
    const refused = await promote(ids.rollbackById!, 409);
    expect(refused.body.detail).toMatch(/newer release .* went live/);
    expect(github.writes).toHaveLength(writes);
    expect(await getDeployment(ids.rollbackById!)).toMatchObject({
      status: 'requested',
      externalId: null,
    });
    expect(await approvalStatus(approval)).toBe('failed');
    const c = DeploymentRestoreCandidates.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/deployments/${ids.rollbackById}/restore-candidates`,
        h,
      ),
    );
    expect(c.items).toEqual([]);
    expect(c.unavailable).toMatch(/newer release .* went live/);
  });

  it('refuses B from a failed check, and promotes A with its original artifact', async () => {
    const v = DeploymentVerification.parse(
      (
        await carol
          .post(
            `/v1/deployments/${ids.prodE}/checks`,
            {
              checked: 'Checkout 5xx rate above 2% for 10 minutes',
              observedAt: new Date(Date.now() + 1000).toISOString(),
              outcome: 'failed',
              evidenceUrls: ['https://grafana.example.test/d/checkout'],
            },
            h,
          )
          .expect(201)
      ).body,
    );
    const checkId = v.checks[0]!.id;
    expect(v.recovery!.rollbackTargets.map((t) => t.deploymentId)).not.toContain(ids.stagingB);
    await carol
      .post(
        `/v1/deployments/${ids.prodE}/checks/${checkId}/rollbacks`,
        { targetDeploymentId: ids.stagingB },
        h,
      )
      .expect(400);
    const r = DeploymentVerification.parse(
      (
        await carol
          .post(
            `/v1/deployments/${ids.prodE}/checks/${checkId}/rollbacks`,
            { targetDeploymentId: ids.prodA },
            h,
          )
          .expect(201)
      ).body,
    );
    const rollbackId = r.checks[0]!.responses[0]!.rollback!.deploymentId;
    const rb = await getDeployment(rollbackId);
    expect(rb).toMatchObject({
      rollsBackDeploymentId: ids.prodE,
      restoresDeploymentId: ids.prodA,
      artifactId: ids.buildA,
    });
    // Editing the recovery rollback to B is refused like the generic request.
    await migrated
      .get(alice)!
      .patch(
        `/v1/deployments/${rollbackId}`,
        { revision: R1, artifactDigest: dg('b') },
        ifm(rb.version),
      )
      .expect(409);
    await askApproval(rollbackId);
    const before = creates().length;
    const promoted = Deployment.parse((await promote(rollbackId)).body);
    expect(promoted).toMatchObject({
      status: 'in_progress',
      artifactId: ids.buildA,
      artifactDigest: dg('a'),
      restoresDeploymentId: ids.prodA,
    });
    expect(creates()).toHaveLength(before + 1);
    expect(github.deployments.at(-1)!.body.payload).toEqual({
      aicosDeploymentId: rollbackId,
      artifactDigest: dg('a'),
    });
    // The binding is fixed once promoted.
    await expect(
      db.su.query(`UPDATE deployments SET restores_deployment_id = $2 WHERE id = $1`, [
        rollbackId,
        ids.prodC,
      ]),
    ).rejects.toThrow(/chosen only while it is requested/);
    await goLive(rollbackId);
    expect((await getDeployment(ids.prodE)).status).toBe('rolled_back');
    ids.prodLive = rollbackId;
  });

  it('requires reselection before promoting a rollback that names no restored deployment', async () => {
    // A rollback requested before restores_deployment_id existed and not resolvable (simulated:
    // the binding is cleared with the new guard set aside, in one transaction).
    const d = Deployment.parse(
      (
        await request({
          environment: 'production',
          rollsBackDeploymentId: ids.prodLive,
          restoresDeploymentId: ids.prodC,
        }).expect(201)
      ).body,
    );
    await db.su.query(
      `ALTER TABLE deployments DISABLE TRIGGER deployments_restore_guard;
       UPDATE deployments SET restores_deployment_id = NULL WHERE id = '${d.id}';
       ALTER TABLE deployments ENABLE TRIGGER deployments_restore_guard;`,
    );
    expect((await getDeployment(d.id)).restoresDeploymentId).toBeNull();
    const approval = await askApproval(d.id);
    const writes = github.writes.length;
    const refused = await promote(d.id, 409);
    expect(refused.body.detail).toMatch(/does not name the earlier deployment it restores/);
    expect(github.writes).toHaveLength(writes);
    expect(await approvalStatus(approval)).toBe('approved');
    await expect(
      db.su.query(
        `ALTER TABLE deployments DISABLE TRIGGER deployments_guard;
         UPDATE deployments SET status = 'approved' WHERE id = '${d.id}';`,
      ),
    ).rejects.toThrow(/choose the earlier deployment this rollback restores/);
    // The candidates offer exactly what ran; reselection binds it and promotion proceeds.
    const c = DeploymentRestoreCandidates.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/deployments/${d.id}/restore-candidates`,
        h,
      ),
    );
    expect(c.items.map((t) => t.deploymentId)).toContain(ids.prodC);
    expect(c.items.map((t) => t.deploymentId)).not.toContain(ids.stagingB);
    const cur = await getDeployment(d.id);
    const reselected = Deployment.parse(
      (
        await migrated
          .get(alice)!
          .patch(`/v1/deployments/${d.id}`, { restoresDeploymentId: ids.prodC }, ifm(cur.version))
          .expect(200)
      ).body,
    );
    expect(reselected).toMatchObject({ restoresDeploymentId: ids.prodC, revision: R2 });
    expect(Deployment.parse((await promote(d.id)).body).status).toBe('in_progress');
    await carol
      .post(
        `/v1/deployments/${d.id}/abandon`,
        { reason: 'test cleanup' },
        ifm((await getDeployment(d.id)).version),
      )
      .expect(200);
  });
});

describe('a retried promotion never creates a second GitHub deployment (ADR-0078)', () => {
  const dev = async () =>
    Deployment.parse(
      (
        await request({
          environment: 'development',
          revision: DEV,
          artifactDigest: dg('d'),
        }).expect(201)
      ).body,
    );
  /** Promotes once with the create response lost, then buries it under `n` newer records. */
  const lost = async (n: number) => {
    github.deployments = github.deployments.filter((x) => x.body.environment !== 'development');
    const d = await dev();
    github.loseResponse = true;
    await promote(d.id, 503);
    github.loseResponse = false;
    const created = github.deployments.at(-1)!;
    expect(created.body.payload).toMatchObject({ aicosDeploymentId: d.id });
    noise(n, DEV, 'development');
    return { d, created };
  };
  const cleanup = async (id: string) =>
    carol
      .post(
        `/v1/deployments/${id}/abandon`,
        { reason: 'test cleanup' },
        ifm((await getDeployment(id)).version),
      )
      .expect(200);

  it('sets up a development build', async () => {
    await recordBuild(DEV, dg('d'));
  });

  it('finds the lost deployment behind more than a page of newer records', async () => {
    const { d, created } = await lost(130);
    const before = creates().length;
    const retried = Deployment.parse((await promote(d.id)).body);
    expect(retried).toMatchObject({ status: 'in_progress', externalId: String(created.id) });
    expect(retried.statusDetail).toMatch(/found \(created by an earlier attempt\)/);
    expect(creates()).toHaveLength(before);
    await cleanup(d.id);
  });

  it('creates nothing when a later page fails, a page repeats or the budget runs out', async () => {
    for (const [what, arrange, n] of [
      ['page two fails', () => (github.failPage = 2), 130],
      ['a page repeats', () => (github.repeatPage = true), 130],
      ['the budget runs out', () => undefined, 1100],
    ] as const) {
      const { d } = await lost(n);
      arrange();
      const before = creates().length;
      const r = await promote(d.id, 503);
      github.failPage = 0;
      github.repeatPage = false;
      expect(r.body.code, what).toBe('not_ready');
      expect(r.body.detail, what).toMatch(/could not list existing deployments completely/);
      expect(creates(), what).toHaveLength(before);
      expect(await getDeployment(d.id), what).toMatchObject({
        status: 'requested',
        externalId: null,
      });
    }
  });

  it('asks for reconciliation when the matching record names another artifact, or two match', async () => {
    const { d, created } = await lost(40);
    created.body.payload = { aicosDeploymentId: d.id, artifactDigest: dg('f') };
    const before = creates().length;
    const r = await promote(d.id, 409);
    expect(r.body.detail).toMatch(/records artifact sha256:ffff.*Reconcile/);
    expect(creates()).toHaveLength(before);
    // Two records for one platform deployment.
    created.body.payload = { aicosDeploymentId: d.id, artifactDigest: dg('d') };
    github.deployments.push({ id: github.nextId++, body: { ...created.body } });
    const twice = await promote(d.id, 409);
    expect(twice.body.detail).toMatch(/holds 2 deployments for this platform deployment/);
    // A record carrying the id in another repository.
    github.deployments.pop();
    github.deployments.push({ id: github.nextId++, body: { ...created.body }, repo: 'acme/fork' });
    const fork = await promote(d.id, 409);
    expect(fork.body.detail).toMatch(/records another repository/);
    expect(creates()).toHaveLength(before);
    expect(await getDeployment(d.id)).toMatchObject({ status: 'requested', externalId: null });
  });

  it('creates exactly once after a complete listing without a match', async () => {
    github.deployments = github.deployments.filter((x) => x.body.environment !== 'development');
    noise(150, DEV, 'development');
    const d = await dev();
    const before = creates().length;
    const r = Deployment.parse((await promote(d.id)).body);
    expect(creates()).toHaveLength(before + 1);
    expect(r).toMatchObject({
      status: 'in_progress',
      externalId: String(github.deployments.at(-1)!.id),
    });
    expect(r.statusDetail).toMatch(/created for/);
    await cleanup(d.id);
  });
});
