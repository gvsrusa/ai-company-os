import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApplicationReleasePolicy,
  ApprovalRequest,
  ArtifactChoice,
  Build,
  Deployment,
  DeploymentRestoreCandidates,
  DeploymentTrace,
  DeploymentVerification,
  InvitationCreated,
} from '@aicos/contracts';
import { tenantSecretPrefix } from '@aicos/integrations';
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
 * ADR-0087: deployments name the exact recorded build artifact.
 *
 * 1. Two builds of one commit with different digests (A, B) both went live in production; B's
 *    post-release check fails. Recovery offers A although its revision is B's, shows both
 *    digests and builds, and the rollback (and its approval) is derived entirely from A. The
 *    identical artifact, a staging-only deployment, another application's deployment and an
 *    execution after a hotfix replaced B are refused with zero provider writes; the database
 *    repeats the rule.
 * 2. Two successful builds with identical revision and digest (X1 older, X2 newer): "Deploy this
 *    artifact" names X1 by id and its ids survive staging, the production approval and the
 *    trace, whatever is imported later. Revision and digest alone succeed with one match and are
 *    refused with several (also on tied finish times), listing the choices.
 *
 * GitHub is a local stand-in for its REST API; everything else is real: PostgreSQL with RLS,
 * Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const builds: Record<string, Build> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const R1 = sha('1');
const R2 = sha('2');
const R3 = sha('3');
const R5 = sha('5');
const R6 = sha('6');
const R7 = sha('7');
const R8 = sha('8');
const soon = () => new Date(Date.now() + 1000).toISOString();

type Stored = { id: number; body: Record<string, unknown> };
const github = {
  server: undefined as Server | undefined,
  url: '',
  nextId: 9000,
  deployments: [] as Stored[],
  statuses: new Map<number, Record<string, unknown>[]>(),
  /** Every write (POST) the platform sent to GitHub. */
  writes: [] as string[],
};
const writes = () => github.writes.length;

const ifm = (v: number, headers = h) => ({ ...headers, 'If-Match': `"${v}"` });
const getDeployment = async (id: string) =>
  Deployment.parse((await alice.get(`/v1/deployments/${id}`, h).expect(200)).body);
const trace = async (id: string) =>
  DeploymentTrace.parse((await alice.get(`/v1/deployments/${id}/trace`, h).expect(200)).body);
const verification = async (id: string) =>
  DeploymentVerification.parse(
    (await alice.get(`/v1/deployments/${id}/verification`, h).expect(200)).body,
  );
const recordBuild = async (
  revision: string,
  digest: string,
  opts: { finishedAt?: string; app?: string; repo?: string; status?: string } = {},
) =>
  Build.parse(
    (
      await alice
        .post(
          `/v1/applications/${opts.app ?? p.commerceApp}/builds`,
          {
            repositoryId: opts.repo ?? ids.repo,
            revision,
            source: 'api',
            externalId: `pipeline-${randomUUID()}`,
            status: opts.status ?? 'succeeded',
            startedAt: new Date(Date.now() - 600_000).toISOString(),
            finishedAt: opts.finishedAt ?? new Date().toISOString(),
            artifacts:
              (opts.status ?? 'succeeded') === 'succeeded'
                ? [{ name: 'orders', digest, kind: 'container' }]
                : [],
          },
          h,
        )
        .expect(201)
    ).body,
  );
const artifactOf = (b: Build) => b.artifacts[0]!.id;
const request = (body: Record<string, unknown>, as = alice, headers = h, app = p.commerceApp) =>
  migrated.get(as)!.post(`/v1/applications/${app}/deployments`, body, headers);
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
  return req;
};
const approvalStatus = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body)
    .status;
const promote = async (id: string) =>
  carol.post(`/v1/deployments/${id}/promote`, {}, ifm((await getDeployment(id)).version));
const goLive = async (id: string) => {
  const d = await getDeployment(id);
  github.statuses.set(Number(d.externalId), [
    { id: 1, state: 'success', description: 'Rolled out', created_at: new Date().toISOString() },
  ]);
  const live = Deployment.parse(
    (await alice.post(`/v1/deployments/${id}/refresh`, {}, h).expect(200)).body,
  );
  expect(live.status).toBe('succeeded');
};
/** Requests, (approves,) promotes and reports live a deployment of `body`. */
const deploy = async (body: Record<string, unknown>) => {
  const d = Deployment.parse((await request(body).expect(201)).body);
  if (d.requiresApproval) await askApproval(d.id);
  expect((await promote(d.id)).status).toBe(200);
  await goLive(d.id);
  return d.id;
};
const failCheck = (id: string) =>
  carol.post(
    `/v1/deployments/${id}/checks`,
    {
      checked: 'Checkout 5xx rate above 2% for 10 minutes',
      observedAt: soon(),
      outcome: 'failed',
      evidenceUrls: ['https://grafana.example.test/d/checkout'],
    },
    h,
  );
const dbState = (q: string, params: unknown[]) =>
  db.su.query(q, params).then(
    () => undefined,
    (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`,
  );

let transport: Awaited<ReturnType<typeof githubTransport>> | undefined;

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const [path] = (req.url ?? '').split('?') as [string];
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const base = '/repos/acme/orders';
      const q = new URL(req.url ?? '', 'http://x').searchParams;
      if (req.method !== 'GET') github.writes.push(`${req.method} ${path}`);
      if (req.method === 'GET' && path === base)
        return reply(200, {
          id: 99,
          name: 'orders',
          owner: { login: 'acme' },
          default_branch: 'main',
          private: true,
        });
      if (path === `${base}/deployments`) {
        if (req.method === 'POST') {
          const body = JSON.parse(raw) as Record<string, unknown>;
          const id = github.nextId++;
          github.deployments.push({ id, body });
          return reply(201, {
            id,
            sha: body.ref,
            environment: body.environment,
            url: `https://api.github.com${base}/deployments/${id}`,
            created_at: new Date().toISOString(),
          });
        }
        const all = github.deployments
          .filter((d) => d.body.ref === q.get('sha') && d.body.environment === q.get('environment'))
          .reverse();
        const per = Number(q.get('per_page') ?? 30);
        const page = Number(q.get('page') ?? 1);
        return reply(
          200,
          all.slice((page - 1) * per, page * per).map((d) => ({
            id: d.id,
            sha: d.body.ref,
            environment: d.body.environment,
            url: `https://api.github.com${base}/deployments/${d.id}`,
            repository_url: `https://api.github.com${base}`,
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
  db = await createTestDatabase();
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  native = await startNative(db.runtimeUrl, transport.env);
  api = await startRustApi(db, {
    env: transport.env,
  });
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  const tenant = await createTenant(alice, 'exact-artifact');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'exact-artifact-other');
  bp = await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  await api.restart();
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
  // Another application of the same company, with a local git repository (no provider).
  ids.analyticsRepo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','acme','analytics','local_git','file:///srv/git/acme/analytics',$4) RETURNING id`,
      [p.tenant, p.company, p.analyticsApp, ids.alice],
    )
  ).rows[0]!.id;
  // Another tenant's recorded artifact (its id must never resolve here).
  const bobRepo = await db.su.query<{ id: string }>(
    `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
     VALUES ($1,$2,$3,'local_git','other','orders','local_git','file:///srv/git/other/orders',
       (SELECT user_id FROM memberships WHERE tenant_id = $1 LIMIT 1)) RETURNING id`,
    [bp.tenant, bp.company, bp.commerceApp],
  );
  ids.bobArtifact = Build.parse(
    (
      await bob
        .post(
          `/v1/applications/${bp.commerceApp}/builds`,
          {
            repositoryId: bobRepo.rows[0]!.id,
            revision: R5,
            source: 'api',
            status: 'succeeded',
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            finishedAt: new Date().toISOString(),
            artifacts: [{ name: 'orders', digest: dg('e'), kind: 'container' }],
          },
          bh,
        )
        .expect(201)
    ).body,
  ).artifacts[0]!.id;
});

afterAll(async () => {
  await transport?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  github.server?.close();
});

describe('restore a known-good artifact built from the same commit (ADR-0087)', () => {
  it('A and B, two artifacts of one revision, went live in production; B fails its check', async () => {
    builds.A = await recordBuild(R1, dg('a'));
    builds.B = await recordBuild(R1, dg('b'));
    // B ran once before A, so the identical artifact is also in production's history.
    ids.prodB0 = await deploy({ environment: 'production', artifactId: artifactOf(builds.B) });
    ids.prodA = await deploy({ environment: 'production', artifactId: artifactOf(builds.A) });
    ids.prodB = await deploy({ environment: 'production', artifactId: artifactOf(builds.B) });
    await failCheck(ids.prodB).expect(201);
    const v = await verification(ids.prodB);
    ids.checkB = v.summary.checkId!;
    const r = v.recovery!;
    expect(r.liveBuild).toMatchObject({
      buildId: builds.B.id,
      artifactId: artifactOf(builds.B),
      repositoryId: ids.repo,
    });
    // A is offered at the same revision; B's earlier run of the identical artifact is not.
    expect(r.rollbackTargets).toEqual([
      expect.objectContaining({
        deploymentId: ids.prodA,
        revision: R1,
        artifactDigest: dg('a'),
        sameRevision: true,
        build: expect.objectContaining({ buildId: builds.A.id, artifactId: artifactOf(builds.A) }),
      }),
    ]);
    expect(r.rollbackUnavailable).toBeNull();
  });

  it('refuses the identical artifact, a staging-only target and another application, with zero provider writes', async () => {
    builds.S = await recordBuild(R2, dg('c'));
    ids.stagingS = await deploy({ environment: 'staging', artifactId: artifactOf(builds.S) });
    // Another application's production release (local git: recorded in the platform only).
    const ab = await recordBuild(R1, dg('a'), { app: p.analyticsApp, repo: ids.analyticsRepo });
    const other = Deployment.parse(
      (
        await request(
          { environment: 'production', artifactId: artifactOf(ab) },
          alice,
          h,
          p.analyticsApp,
        ).expect(201)
      ).body,
    );
    await askApproval(other.id);
    expect((await promote(other.id)).status).toBe(200);
    await alice
      .post(
        `/v1/deployments/${other.id}/report`,
        { outcome: 'succeeded' },
        ifm((await getDeployment(other.id)).version),
      )
      .expect(200);
    ids.analyticsProd = other.id;

    const before = writes();
    const rollback = (body: Record<string, unknown>) =>
      request({ environment: 'production', rollsBackDeploymentId: ids.prodB, ...body });
    const identical = await rollback({ restoresDeploymentId: ids.prodB0 }).expect(409);
    expect(identical.body.detail).toMatch(/exactly the artifact live now/);
    const legacyIdentical = await rollback({ revision: R1, artifactDigest: dg('b') }).expect(409);
    expect(legacyIdentical.body.detail).toMatch(/exactly the artifact live now/);
    const stagingOnly = await rollback({ restoresDeploymentId: ids.stagingS }).expect(409);
    expect(stagingOnly.body.detail).toMatch(/is not one/);
    const otherApp = await rollback({ restoresDeploymentId: ids.analyticsProd }).expect(409);
    expect(otherApp.body.detail).toMatch(/is not one/);
    // A rollback is derived from a deployment, never from an artifact id.
    await rollback({
      restoresDeploymentId: ids.prodA,
      artifactId: artifactOf(builds.A),
    }).expect(400);
    // The failed-check recovery applies the same eligibility.
    for (const target of [ids.prodB0, ids.stagingS, ids.analyticsProd])
      await carol
        .at(native.publicUrl)
        .post(
          `/v1/deployments/${ids.prodB}/checks/${ids.checkB}/rollbacks`,
          { targetDeploymentId: target },
          h,
        )
        .expect(400);
    // The database repeats it: a rollback to the identical artifact, and to an artifact that
    // never went live there.
    expect(
      await dbState(
        `INSERT INTO deployments (tenant_id, company_id, application_id, environment, repository_id,
           build_id, artifact_id, revision, artifact_digest, rolls_back_deployment_id,
           restores_deployment_id, requested_by)
         SELECT tenant_id, company_id, application_id, environment, repository_id, build_id,
           artifact_id, revision, artifact_digest, $1, id, $2 FROM deployments WHERE id = $3`,
        [ids.prodB, ids.alice, ids.prodB0],
      ),
    ).toMatch(/^23514: a rollback names a succeeded deployment of another artifact/);
    expect(
      await dbState(
        `INSERT INTO deployments (tenant_id, company_id, application_id, environment, repository_id,
           build_id, artifact_id, revision, artifact_digest, rolls_back_deployment_id,
           restores_deployment_id, requested_by)
         SELECT tenant_id, company_id, application_id, 'production', repository_id, build_id,
           artifact_id, revision, artifact_digest, $1, id, $2 FROM deployments WHERE id = $3`,
        [ids.prodB, ids.alice, ids.stagingS],
      ),
    ).toMatch(/^23514: a rollback returns to an artifact deployed successfully there before/);
    const rows = await db.su.query(
      `SELECT 1 FROM deployments WHERE rolls_back_deployment_id = $1`,
      [ids.prodB],
    );
    expect(rows.rowCount).toBe(0);
    expect(writes()).toBe(before);
  });

  it('restores A through approval: repository, build, artifact and digest all come from A', async () => {
    const v = DeploymentVerification.parse(
      (
        await carol
          .at(native.publicUrl)
          .post(
            `/v1/deployments/${ids.prodB}/checks/${ids.checkB}/rollbacks`,
            { targetDeploymentId: ids.prodA, note: 'Back to the known-good build of 1111' },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(v.recovery?.state).toBe('rollback_unapproved');
    const made = await db.su.query<{ id: string }>(
      `SELECT id FROM deployments WHERE rolls_back_deployment_id = $1`,
      [ids.prodB],
    );
    expect(made.rowCount).toBe(1);
    ids.rb = made.rows[0]!.id;
    const a = await getDeployment(ids.prodA);
    const rb = await getDeployment(ids.rb);
    expect(rb).toMatchObject({
      status: 'requested',
      revision: R1,
      artifactDigest: dg('a'),
      repositoryId: a.repositoryId,
      buildId: builds.A.id,
      artifactId: artifactOf(builds.A),
      rollsBackDeploymentId: ids.prodB,
      restoresDeploymentId: ids.prodA,
    });
    const c = DeploymentRestoreCandidates.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/deployments/${ids.rb}/restore-candidates`,
        h,
      ),
    );
    expect(c.replaces).toMatchObject({
      deploymentId: ids.prodB,
      artifactDigest: dg('b'),
      build: { buildId: builds.B.id },
    });
    expect(c.items.map((t) => t.deploymentId)).toEqual([ids.prodA]);
    // The approval binds both digests and builds.
    const req = await askApproval(ids.rb);
    expect(req.target).toMatchObject({
      deploymentId: ids.rb,
      revision: R1,
      artifactDigest: dg('a'),
      artifactId: artifactOf(builds.A),
      buildId: builds.A.id,
      repositoryId: a.repositoryId,
      replaces: {
        deploymentId: ids.prodB,
        revision: R1,
        artifactDigest: dg('b'),
        buildId: builds.B.id,
      },
    });
    expect(req.title).toBe(
      `Promote ${R1.slice(0, 12)} (${'a'.repeat(12)}) to production, replacing ${R1.slice(0, 12)} (${'b'.repeat(12)})`,
    );
    const before = writes();
    expect((await promote(ids.rb)).status).toBe(200);
    expect(writes()).toBe(before + 1);
    expect(github.deployments.at(-1)!.body.ref).toBe(R1);
    await goLive(ids.rb);
    expect(await approvalStatus(req.id)).toBe('executed');
    expect((await getDeployment(ids.prodB)).status).toBe('rolled_back');
    const t = await trace(ids.rb);
    expect(t.artifact).toMatchObject({
      status: 'known',
      value: { id: artifactOf(builds.A), digest: dg('a'), build: { id: builds.A.id } },
    });
  });

  it('refuses to execute once hotfix C replaced B, with zero provider writes', async () => {
    // B goes live again, a rollback of it to A is approved, then hotfix C replaces B.
    ids.prodB2 = await deploy({ environment: 'production', artifactId: artifactOf(builds.B) });
    const rb = Deployment.parse(
      (
        await request({
          environment: 'production',
          rollsBackDeploymentId: ids.prodB2,
          restoresDeploymentId: ids.rb,
        }).expect(201)
      ).body,
    );
    expect(rb).toMatchObject({ revision: R1, artifactId: artifactOf(builds.A) });
    const req = await askApproval(rb.id);
    builds.C = await recordBuild(R3, dg('d'));
    ids.hotfix = await deploy({ environment: 'production', artifactId: artifactOf(builds.C) });
    const before = writes();
    const refused = await promote(rb.id);
    expect(refused.status).toBe(409);
    expect(refused.body.detail).toMatch(/newer release|is live there now/);
    expect(writes()).toBe(before);
    expect(await getDeployment(rb.id)).toMatchObject({ status: 'requested', externalId: null });
    expect(await approvalStatus(req.id)).toBe('failed');
  });
});

describe('choose the exact build artifact for a forward deployment (ADR-0087)', () => {
  it('two successful builds with identical revision and digest make revision-and-digest ambiguous', async () => {
    builds.X1 = await recordBuild(R5, dg('e'), {
      finishedAt: new Date(Date.now() - 120_000).toISOString(),
    });
    builds.X2 = await recordBuild(R5, dg('e'), {
      finishedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const before = writes();
    const r = await request({
      environment: 'staging',
      revision: R5,
      artifactDigest: dg('e'),
    }).expect(409);
    expect(r.body.code).toBe('artifact_ambiguous');
    const choices = (r.body.choices as unknown[]).map((c) => ArtifactChoice.parse(c));
    expect(choices.map((c) => c.artifactId).sort()).toEqual(
      [artifactOf(builds.X1), artifactOf(builds.X2)].sort(),
    );
    expect(choices.find((c) => c.artifactId === artifactOf(builds.X1))).toMatchObject({
      buildId: builds.X1.id,
      repositoryId: ids.repo,
      revision: R5,
      artifactDigest: dg('e'),
    });
    // Tied finish times are ambiguous too (no hidden tie-break).
    const tie = new Date(Date.now() - 30_000).toISOString();
    await recordBuild(R6, dg('f'), { finishedAt: tie });
    await recordBuild(R6, dg('f'), { finishedAt: tie });
    const tied = await request({
      environment: 'staging',
      revision: R6,
      artifactDigest: dg('f'),
    }).expect(409);
    expect(tied.body.code).toBe('artifact_ambiguous');
    expect(tied.body.choices).toHaveLength(2);
    // One match still works.
    builds.Z = await recordBuild(R7, dg('9'));
    const one = Deployment.parse(
      (await request({ environment: 'staging', revision: R7, artifactDigest: dg('9') }).expect(201))
        .body,
    );
    expect(one).toMatchObject({ artifactId: artifactOf(builds.Z), buildId: builds.Z.id });
    expect(writes()).toBe(before);
  });

  it('picking the older artifact keeps its ids through staging, the production approval and the trace', async () => {
    const s = Deployment.parse(
      (await request({ environment: 'staging', artifactId: artifactOf(builds.X1) }).expect(201))
        .body,
    );
    expect(s).toMatchObject({
      buildId: builds.X1.id,
      artifactId: artifactOf(builds.X1),
      repositoryId: ids.repo,
      revision: R5,
      artifactDigest: dg('e'),
    });
    // A later import of the same revision and digest does not move the binding.
    builds.X3 = await recordBuild(R5, dg('e'));
    expect((await getDeployment(s.id)).artifactId).toBe(artifactOf(builds.X1));
    expect((await promote(s.id)).status).toBe(200);
    await goLive(s.id);
    ids.stagingX1 = s.id;
    await dave
      .post(
        `/v1/deployments/${s.id}/checks`,
        {
          checked: 'Checkout 5xx rate under 0.1% for 30 minutes',
          observedAt: soon(),
          outcome: 'verified',
          evidenceUrls: ['https://grafana.example.test/d/checkout'],
        },
        h,
      )
      .expect(201);
    const prod = Deployment.parse(
      (await alice.post(`/v1/deployments/${s.id}/promote-verified-staging`, {}, h).expect(201))
        .body,
    );
    expect(prod).toMatchObject({
      environment: 'production',
      buildId: builds.X1.id,
      artifactId: artifactOf(builds.X1),
      repositoryId: ids.repo,
      stagingDeploymentId: s.id,
    });
    const req = await askApproval(prod.id);
    expect(req.target).toMatchObject({
      artifactId: artifactOf(builds.X1),
      buildId: builds.X1.id,
      repositoryId: ids.repo,
    });
    expect((await promote(prod.id)).status).toBe(200);
    await goLive(prod.id);
    for (const id of [s.id, prod.id])
      expect((await trace(id)).artifact).toMatchObject({
        status: 'known',
        value: { id: artifactOf(builds.X1), build: { id: builds.X1.id } },
      });
  });

  it('editing a requested deployment uses the same binding; an approval of another record lapses', async () => {
    const d = Deployment.parse(
      (await request({ environment: 'production', artifactId: artifactOf(builds.X2) }).expect(201))
        .body,
    );
    expect(d.buildId).toBe(builds.X2.id);
    const toX1 = Deployment.parse(
      (
        await migrated
          .get(alice)!
          .patch(`/v1/deployments/${d.id}`, { artifactId: artifactOf(builds.X1) }, ifm(d.version))
          .expect(200)
      ).body,
    );
    expect(toX1).toMatchObject({ buildId: builds.X1.id, artifactId: artifactOf(builds.X1) });
    const ambiguous = await migrated
      .get(alice)!
      .patch(
        `/v1/deployments/${d.id}`,
        { revision: R5, artifactDigest: dg('e') },
        ifm(toX1.version),
      )
      .expect(409);
    expect(ambiguous.body.code).toBe('artifact_ambiguous');
    expect(ambiguous.body.choices).toHaveLength(3);
    await migrated
      .get(alice)!
      .patch(
        `/v1/deployments/${d.id}`,
        { artifactId: artifactOf(builds.X2) },
        ifm(toX1.version + 1),
      )
      .expect(412);
    await migrated
      .get(bob)!
      .patch(
        `/v1/deployments/${d.id}`,
        { artifactId: artifactOf(builds.X2) },
        ifm(toX1.version, bh),
      )
      .expect(404);
    // A rollback is re-pointed only with restoresDeploymentId.
    await migrated
      .get(alice)!
      .patch(
        `/v1/deployments/${d.id}`,
        { artifactId: artifactOf(builds.X2), restoresDeploymentId: ids.prodA },
        ifm(toX1.version),
      )
      .expect(400);

    // Approved for X1; then re-pointed at X2 (identical revision and digest).
    const req = await askApproval(d.id);
    const cur = await getDeployment(d.id);
    await migrated
      .get(alice)!
      .patch(`/v1/deployments/${d.id}`, { artifactId: artifactOf(builds.X2) }, ifm(cur.version))
      .expect(200);
    const before = writes();
    const r = await promote(d.id);
    expect(r.status).toBe(409);
    expect(r.body.detail).toMatch(/changed after approval/);
    expect(writes()).toBe(before);
    expect(await approvalStatus(req.id)).toBe('failed');
    expect((await getDeployment(d.id)).status).toBe('requested');
    // The database repeats it: an approval naming X2 does not cover X1.
    const req2 = await askApproval(d.id);
    const x1 = await db.su.query<{ build_id: string }>(
      `SELECT build_id FROM artifacts_built WHERE id = $1`,
      [artifactOf(builds.X1)],
    );
    await db.su.query(`UPDATE deployments SET artifact_id = $2, build_id = $3 WHERE id = $1`, [
      d.id,
      artifactOf(builds.X1),
      x1.rows[0]!.build_id,
    ]);
    expect(
      await dbState(
        `UPDATE deployments SET status = 'approved', approval_request_id = $2, promoted_by = $3, started_at = now() WHERE id = $1`,
        [d.id, req2.id, ids.alice],
      ),
    ).toMatch(/^23514: the approval does not cover this deployment, revision and artifact/);
    expect(writes()).toBe(before);
  });

  it('rejects a failed build, mismatched fields, foreign artifacts and the wrong role', async () => {
    const before = writes();
    const failed = await recordBuild(R8, dg('8'), { status: 'failed' });
    // A failed build has no artifact: its build id is not an artifact, and nothing matches.
    expect(
      (await request({ environment: 'staging', artifactId: failed.id }).expect(400)).body.errors,
    ).toEqual([expect.objectContaining({ path: 'artifactId' })]);
    expect(
      (await request({ environment: 'staging', revision: R8, artifactDigest: dg('8') }).expect(409))
        .body.code,
    ).toBe('conflict');
    const x1 = artifactOf(builds.X1);
    const mismatchedRevision = await request({
      environment: 'staging',
      artifactId: x1,
      revision: R6,
    }).expect(400);
    expect(mismatchedRevision.body.errors).toEqual([expect.objectContaining({ path: 'revision' })]);
    const mismatchedDigest = await request({
      environment: 'staging',
      artifactId: x1,
      artifactDigest: dg('f'),
    }).expect(400);
    expect(mismatchedDigest.body.errors).toEqual([
      expect.objectContaining({ path: 'artifactDigest' }),
    ]);
    // Matching fields are accepted alongside the id.
    await request({
      environment: 'development',
      artifactId: x1,
      revision: R5,
      artifactDigest: dg('e'),
    }).expect(201);
    // Another tenant's artifact is invisible; another application's is not this one's.
    await request({ environment: 'staging', artifactId: ids.bobArtifact }).expect(400);
    const ab = await db.su.query<{ id: string }>(
      `SELECT a.id FROM artifacts_built a JOIN builds b ON b.id = a.build_id WHERE b.application_id = $1 LIMIT 1`,
      [p.analyticsApp],
    );
    await request({ environment: 'staging', artifactId: ab.rows[0]!.id }).expect(400);
    // Another tenant cannot deploy this tenant's artifact into its own application.
    await request({ environment: 'staging', artifactId: x1 }, bob, bh, bp.commerceApp).expect(400);
    // An auditor cannot request deployments.
    await db.su.query(
      `UPDATE memberships SET role = 'auditor' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, p.tenant],
    );
    try {
      await request({ environment: 'staging', artifactId: x1 }, dave).expect(403);
    } finally {
      await db.su.query(
        `UPDATE memberships SET role = 'member' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, p.tenant],
      );
    }
    expect(writes()).toBe(before);
  });

  it('keeps the verified-staging policy on forward production requests by artifact', async () => {
    const on = ApplicationReleasePolicy.parse(
      (
        await carol
          .put(
            `/v1/applications/${p.commerceApp}/release-policy`,
            { requireVerifiedStaging: true },
            ifm(0),
          )
          .expect(200)
      ).body,
    );
    expect(on.requireVerifiedStaging).toBe(true);
    const r = await request({
      environment: 'production',
      artifactId: artifactOf(builds.X1),
    }).expect(409);
    expect(r.body.code).toBe('staging_evidence_required');
    // Staging by artifact is unaffected.
    await request({ environment: 'staging', artifactId: artifactOf(builds.X2) }).expect(201);
  });
});
