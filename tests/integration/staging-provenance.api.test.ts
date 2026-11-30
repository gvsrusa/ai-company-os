import { githubTransport } from '../support/github-transport.js';
import { compareTrace } from '../support/deployment-verification.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApplicationReleasePolicy,
  ApprovalRequest,
  Build,
  ChangeRecord,
  Deployment,
  DeploymentVerification,
  InvitationCreated,
  SignalIntake,
} from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0085: promote the exact artifact verified in staging. Two builds (A and B) of one revision;
 * only A is verified in staging, and only A can use that evidence. The production deployment
 * derives repository, revision, build, artifact and digest from the staging deployment and binds
 * it and its deciding check into the approval. Execution re-evaluates under the verification lock
 * shared with check corrections and link withdrawals: a failed check, a withdrawn link or a later
 * correction blocks it with zero deployment calls; a withdrawal racing the execution is ordered
 * before (blocked) or after (promoted) it, never in between. Recovery rollbacks keep their exact
 * historical-production target. GitHub is a local stand-in for its REST API; everything else is
 * real: PostgreSQL with RLS, Keycloak tokens.
 */
let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const R0 = sha('0');
const R1 = sha('1');
const soon = () => new Date(Date.now() + 1000).toISOString();

type Stored = { id: number; body: Record<string, unknown> };
/** GitHub stand-in for acme/orders (deployments and their statuses). */
const github = {
  server: undefined as Server | undefined,
  url: '',
  nextId: 7000,
  deployments: [] as Stored[],
  statuses: new Map<number, Record<string, unknown>[]>(),
  /** Every call to the deployments API (listing or create). */
  calls: [] as string[],
  /** While set, the deployments listing waits for it (holds a promotion mid-transaction). */
  hold: null as Promise<void> | null,
  /** Resolved when a held listing has been requested. */
  held: null as (() => void) | null,
};
const deploymentCalls = () => github.calls.length;

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const getDeployment = async (id: string) =>
  Deployment.parse(await compareApiRead(migrated.get(alice)!, alice, `/v1/deployments/${id}`, h));
const trace = (id: string) => compareTrace(alice, native.publicUrl, id, h);
const recordBuild = async (revision: string, digest: string) =>
  Build.parse(
    (
      await alice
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
        .expect(201)
    ).body,
  );
const request = (body: Record<string, unknown>) =>
  migrated.get(alice)!.post(`/v1/applications/${p.commerceApp}/deployments`, body, h);
const askApproval = async (deploymentId: string) => {
  const r = await carol
    .at(native.publicUrl)
    .post(
      `/v1/companies/${p.company}/approval-requests`,
      { action: 'deployment.promote', target: { deploymentId }, reason: 'Release' },
      h,
    );
  if (r.status !== 201) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  const req = ApprovalRequest.parse(r.body);
  await alice
    .at(native.publicUrl)
    .post(
      `/v1/approval-requests/${req.id}/decisions`,
      { decision: 'approve', reason: 'checked' },
      ifm(req.version),
    )
    .expect(200);
  return req;
};
const approval = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body);
const promote = async (id: string) =>
  carol
    .at(native.publicUrl)
    .post(`/v1/deployments/${id}/promote`, {}, ifm((await getDeployment(id)).version));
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
const deploy = async (environment: string, revision: string, artifactDigest: string) => {
  const d = Deployment.parse(
    (await request({ environment, revision, artifactDigest }).expect(201)).body,
  );
  if (environment === 'production') await askApproval(d.id);
  await promote(d.id).then((r) => expect(r.status).toBe(200));
  await goLive(d.id);
  return d.id;
};
const promoteVerified = (stagingId: string, as: ApiClient = alice, headers = h) =>
  migrated.get(as)!.post(`/v1/deployments/${stagingId}/promote-verified-staging`, {}, headers);
const check = (id: string, body: Record<string, unknown>) =>
  dave
    .at(native.publicUrl)
    .post(
      `/v1/deployments/${id}/checks`,
      { checked: 'Checkout 5xx rate under 0.1% for 30 minutes', observedAt: soon(), ...body },
      h,
    );
const latestCheck = async (id: string) =>
  DeploymentVerification.parse(
    (await alice.get(`/v1/deployments/${id}/verification`, h).expect(200)).body,
  ).summary.checkId!;
const withdraw = (id: string, linkId: string) =>
  dave
    .at(native.publicUrl)
    .post(
      `/v1/deployments/${id}/verification-links/${linkId}/withdraw`,
      { reason: 'The change record belongs to another release.' },
      h,
    );
const step = async (id: string, action: string, as: ApiClient, body: unknown = {}) => {
  const cur = ChangeRecord.parse((await alice.get(`/v1/change-records/${id}`, h).expect(200)).body);
  return ChangeRecord.parse(
    (await as.post(`/v1/change-records/${id}/${action}`, body, ifm(cur.version)).expect(200)).body,
  );
};
/** A staging signal with a verified change record, both linked to `deploymentId`. */
const linkedChange = async (deploymentId: string) => {
  const s = SignalIntake.parse(
    (
      await dave
        .post(
          `/v1/companies/${p.company}/signals`,
          {
            kind: 'incident',
            severity: 'high',
            title: 'Checkout 5xx spike',
            applicationId: p.commerceApp,
            environment: 'staging',
          },
          h,
        )
        .expect(201)
    ).body,
  ).signal;
  await dave
    .post(`/v1/deployments/${deploymentId}/verification-links`, { signalId: s.id }, h)
    .expect(201);
  const c0 = ChangeRecord.parse(
    (
      await dave
        .post(
          `/v1/tasks/${s.taskId!}/change-records`,
          {
            summary: 'Raise the checkout connection pool to 50',
            rollbackPlan: 'Revert the pool size to 20 and redeploy',
            risk: 'low',
            verificationPlan: 'Checkout 5xx rate below 0.1% for 30 minutes',
          },
          h,
        )
        .expect(201)
    ).body,
  );
  await step(c0.id, 'approve', alice);
  await step(c0.id, 'implement', dave);
  const c = await step(c0.id, 'verify', dave, { summary: '5xx rate 0.02% over 30 minutes' });
  const v = DeploymentVerification.parse(
    (
      await dave
        .post(`/v1/deployments/${deploymentId}/verification-links`, { changeRecordId: c.id }, h)
        .expect(201)
    ).body,
  );
  const l = v.links.find((x) => x.target.type === 'change_record' && x.target.id === c.id)!;
  if (l.target.type !== 'change_record') throw new Error('unreachable');
  return { linkId: l.id, evidenceId: l.target.evidenceIds[0]! };
};
/** A verified check of staging A citing a fresh linked change record's evidence. */
const verifiedCheckWithEvidence = async (correctsId?: string) => {
  const ln = await linkedChange(ids.stagingA!);
  await check(ids.stagingA!, {
    outcome: 'verified',
    evidenceIds: [ln.evidenceId],
    ...(correctsId ? { correctsId } : {}),
  }).expect(201);
  return { ...ln, checkId: await latestCheck(ids.stagingA!) };
};

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const [path] = (req.url ?? '').split('?') as [string];
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      void (async () => {
        const reply = (status: number, body: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        const base = '/repos/acme/orders';
        const q = new URL(req.url ?? '', 'http://x').searchParams;
        if (req.method === 'GET' && path === base)
          return reply(200, {
            id: 99,
            name: 'orders',
            owner: { login: 'acme' },
            default_branch: 'main',
            private: true,
          });
        if (path === `${base}/deployments`) {
          github.calls.push(`${req.method} ${path}`);
          if (req.method === 'GET' && github.hold) {
            github.held?.();
            await github.hold;
          }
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
            .filter(
              (d) => d.body.ref === q.get('sha') && d.body.environment === q.get('environment'),
            )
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
      })();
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
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'staging-provenance');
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
  const bobTenant = await createTenant(bob, 'staging-provenance-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  native = await startNative(db.runtimeUrl, transport.env);
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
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
});

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  github.server?.close();
});

describe('promote the exact artifact verified in staging (ADR-0085)', () => {
  it('builds A and B at one revision; only A is verified in staging', async () => {
    ids.artifactA = (await recordBuild(R1, dg('a'))).artifacts[0]!.id;
    ids.artifactB = (await recordBuild(R1, dg('b'))).artifacts[0]!.id;
    const build = await recordBuild(R0, dg('0'));
    expect(await compareApiRead(migrated.get(alice)!, alice, `/v1/builds/${build.id}`, h)).toEqual(
      build,
    );
    // An earlier production release, made before the policy is turned on (rollback target).
    ids.prod0 = await deploy('production', R0, dg('0'));
    ids.stagingA = await deploy('staging', R1, dg('a'));
    ids.stagingB = await deploy('staging', R1, dg('b'));
    const list = await compareApiRead(
      migrated.get(alice)!,
      alice,
      `/v1/applications/${p.commerceApp}/deployments?environment=staging&limit=1`,
      h,
    );
    expect(list.items).toHaveLength(1);
    expect(list.items[0].environment).toBe('staging');
    const first = await verifiedCheckWithEvidence();
    ids.checkA1 = first.checkId;
    const ta = await trace(ids.stagingA);
    expect(ta.stagingEvidence).toMatchObject({
      kind: 'staging',
      eligible: true,
      checkId: ids.checkA1,
      productionDeployments: [],
    });
    const tb = await trace(ids.stagingB);
    expect(tb.stagingEvidence).toMatchObject({ kind: 'staging', eligible: false, checkId: null });
    expect(tb.stagingEvidence?.kind === 'staging' && tb.stagingEvidence.reason).toMatch(
      /No post-release check/,
    );
  });

  it('only A can use the evidence: B is refused, and nothing is created', async () => {
    const calls = deploymentCalls();
    const r = await promoteVerified(ids.stagingB!).expect(409);
    expect(r.body.code).toBe('staging_evidence_stale');
    // Production cannot be promoted "from" staging, nor development from anything.
    expect((await promoteVerified(ids.prod0!).expect(409)).body.code).toBe('conflict');
    const rows = await db.su.query(`SELECT 1 FROM deployments WHERE staging_deployment_id = $1`, [
      ids.stagingB,
    ]);
    expect(rows.rowCount).toBe(0);
    expect(deploymentCalls()).toBe(calls);
  });

  it('derives revision, build, artifact and digest from staging A and binds its deciding check', async () => {
    const created = Deployment.parse((await promoteVerified(ids.stagingA!).expect(201)).body);
    const a = await getDeployment(ids.stagingA!);
    expect(created).toMatchObject({
      environment: 'production',
      status: 'requested',
      requiresApproval: true,
      revision: R1,
      artifactDigest: dg('a'),
      artifactId: ids.artifactA,
      buildId: a.buildId,
      repositoryId: a.repositoryId,
      stagingDeploymentId: ids.stagingA,
      stagingCheckId: ids.checkA1,
      rollsBackDeploymentId: null,
    });
    ids.prodA = created.id;
    // Asking again returns the same request (200), not a second one.
    const again = Deployment.parse((await promoteVerified(ids.stagingA!).expect(200)).body);
    expect(again.id).toBe(ids.prodA);
    const t = await trace(ids.prodA);
    expect(t.stagingEvidence).toMatchObject({
      kind: 'production',
      stagingDeploymentId: ids.stagingA,
      checkId: ids.checkA1,
      holds: true,
    });
    expect((await trace(ids.stagingA!)).stagingEvidence).toMatchObject({
      productionDeployments: [{ deploymentId: ids.prodA, checkId: ids.checkA1 }],
    });
  });

  it('the bound artifact cannot change, and the database refuses B or another application', async () => {
    const d = await getDeployment(ids.prodA!);
    const r = await migrated
      .get(alice)!
      .patch(
        `/v1/deployments/${ids.prodA}`,
        { revision: R1, artifactDigest: dg('b') },
        ifm(d.version),
      )
      .expect(409);
    expect(r.body.detail).toMatch(/exact artifact verified in staging/);
    const state = async (q: string, params: unknown[]) =>
      db.su.query(q, params).then(
        () => undefined,
        (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`,
      );
    // B's artifact bound to A's evidence.
    expect(
      await state(
        `INSERT INTO deployments (tenant_id, company_id, application_id, environment, repository_id, build_id, artifact_id, revision, artifact_digest, requested_by, staging_deployment_id, staging_check_id)
         SELECT tenant_id, company_id, application_id, 'production', repository_id, build_id, artifact_id, revision, artifact_digest, requested_by, $2, $3 FROM deployments WHERE id = $1`,
        [ids.stagingB, ids.stagingA, ids.checkA1],
      ),
    ).toMatch(/^23514: a production deployment from staging carries exactly the artifact/);
    // Another application's production deployment (of its own built artifact, same revision and
    // digest) cannot claim staging A.
    const analyticsRepo = (
      await db.su.query<{ id: string }>(
        `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
         VALUES ($1,$2,$3,'local_git','acme','analytics','local_git','file:///srv/git/acme/analytics',$4) RETURNING id`,
        [p.tenant, p.company, p.analyticsApp, ids.alice],
      )
    ).rows[0]!.id;
    const ab = Build.parse(
      (
        await alice
          .post(
            `/v1/applications/${p.analyticsApp}/builds`,
            {
              repositoryId: analyticsRepo,
              revision: R1,
              source: 'api',
              status: 'succeeded',
              startedAt: new Date(Date.now() - 60_000).toISOString(),
              finishedAt: new Date().toISOString(),
              artifacts: [{ name: 'analytics', digest: dg('a'), kind: 'container' }],
            },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(
      await state(
        `INSERT INTO deployments (tenant_id, company_id, application_id, environment, repository_id, build_id, artifact_id, revision, artifact_digest, requested_by, staging_deployment_id, staging_check_id)
         VALUES ($1,$2,$3,'production',$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          p.tenant,
          p.company,
          p.analyticsApp,
          analyticsRepo,
          ab.id,
          ab.artifacts[0]!.id,
          R1,
          dg('a'),
          ids.alice,
          ids.stagingA,
          ids.checkA1,
        ],
      ),
    ).toMatch(/^23514: a production deployment from staging carries exactly the artifact/);
    // A check of another deployment is not this staging deployment's check (composite FK).
    const other = Deployment.parse(
      (
        await request({ environment: 'production', revision: R1, artifactDigest: dg('b') }).expect(
          201,
        )
      ).body,
    );
    ids.prodB = other.id;
    expect(
      await state(
        `UPDATE deployments SET staging_deployment_id = $2, staging_check_id = $3 WHERE id = $1`,
        [ids.prodB, ids.stagingB, ids.checkA1],
      ),
    ).toMatch(/^23503/);
    expect(
      await state(
        `UPDATE deployments SET staging_deployment_id = $2, staging_check_id = $3 WHERE id = $1`,
        [ids.prodB, ids.stagingA, ids.checkA1],
      ),
    ).toMatch(/^23514: a production deployment from staging carries exactly the artifact/);
  });

  it('the opt-in policy refuses a forward production release without staging evidence', async () => {
    const path = `/v1/applications/${p.commerceApp}/release-policy`;
    const pol = async () => {
      const [actual, original] = await Promise.all(
        [migrated.get(alice)!, alice].map((c) => c.get(path, h).expect(200)),
      );
      expect(actual.body).toEqual(original.body);
      expect(actual.headers.etag).toBe(original.headers.etag);
      return ApplicationReleasePolicy.parse(actual.body);
    };
    expect(await pol()).toMatchObject({ requireVerifiedStaging: false, version: 0 });
    const put = (as: ApiClient, v: number, value = true, headers = h) =>
      migrated
        .get(as)!
        .put(path, { requireVerifiedStaging: value }, { ...headers, 'If-Match': `"${v}"` });
    await put(dave, 0).expect(403);
    await put(bob, 0, true, bh).expect(404);
    await put(alice, 3).expect(412);
    await migrated
      .get(alice)!
      .put(path, { requireVerifiedStaging: true, x: 1 }, ifm(0))
      .expect(400);
    const on = ApplicationReleasePolicy.parse((await put(carol, 0).expect(200)).body);
    expect(on).toMatchObject({ requireVerifiedStaging: true, version: 1 });
    expect(await pol()).toEqual(on);
    const race = await Promise.all(
      [carol, migrated.get(carol)!].map((c) =>
        c.put(path, { requireVerifiedStaging: true }, ifm(1)),
      ),
    );
    expect(race.map((r) => r.status).sort()).toEqual([200, 412]);
    expect(await pol()).toMatchObject({ requireVerifiedStaging: true, version: 2 });
    const audits = await db.su.query(
      "SELECT event_metadata FROM audit_events WHERE resource_id=$1 AND action='application.release_policy_set' ORDER BY event_metadata->>'previous'",
      [p.commerceApp],
    );
    expect(audits.rows.map((row) => row.event_metadata)).toEqual([
      { requireVerifiedStaging: true, previous: false },
      { requireVerifiedStaging: true, previous: true },
    ]);
    const events = await db.su.query(
      "SELECT aggregate_version,payload->>'id' AS id FROM outbox_events WHERE aggregate_id=$1 AND event_type='ApplicationReleasePolicySet' ORDER BY aggregate_version",
      [p.commerceApp],
    );
    expect(events.rows).toEqual(
      [1, 2].map((aggregate_version) => ({ aggregate_version, id: p.commerceApp })),
    );
    // A direct production request is refused; the unbound one requested earlier cannot get an
    // approval, nor be promoted (the database repeats the rule).
    const r = await request({
      environment: 'production',
      revision: R1,
      artifactDigest: dg('b'),
    }).expect(409);
    expect(r.body.code).toBe('staging_evidence_required');
    const ask = await carol
      .at(native.publicUrl)
      .post(
        `/v1/companies/${p.company}/approval-requests`,
        { action: 'deployment.promote', target: { deploymentId: ids.prodB }, reason: 'Release' },
        h,
      );
    expect(ask.status).toBe(409);
    expect(ask.body.code).toBe('staging_evidence_required');
    // Staging is unaffected.
    await request({ environment: 'staging', revision: R1, artifactDigest: dg('b') }).expect(201);
  });

  it('a failed check blocks execution of the approval with zero deployment calls', async () => {
    const req = await askApproval(ids.prodA!);
    expect(req.target).toMatchObject({
      stagingEvidence: { deploymentId: ids.stagingA, checkId: ids.checkA1 },
    });
    ids.approval1 = req.id;
    await check(ids.stagingA!, { outcome: 'failed', correctsId: ids.checkA1 }).expect(201);
    const calls = deploymentCalls();
    const r = await promote(ids.prodA!);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('staging_evidence_stale');
    expect(r.body.detail).toMatch(/deciding staging check failed/);
    expect(deploymentCalls()).toBe(calls);
    expect((await approval(ids.approval1)).status).toBe('failed');
    expect((await getDeployment(ids.prodA!)).status).toBe('requested');
    expect((await trace(ids.prodA!)).stagingEvidence).toMatchObject({ holds: false });
    // Not eligible now either.
    expect((await promoteVerified(ids.stagingA!).expect(409)).body.code).toBe(
      'staging_evidence_stale',
    );
  });

  it('a later correction changes the deciding check: review again after re-binding', async () => {
    const failed = await latestCheck(ids.stagingA!);
    const next = await verifiedCheckWithEvidence(failed);
    ids.checkA2 = next.checkId;
    ids.linkA2 = next.linkId;
    expect(ids.checkA2).not.toBe(ids.checkA1);
    // The deployment is still bound to the first check: an approval cannot even be asked.
    const ask = await carol
      .at(native.publicUrl)
      .post(
        `/v1/companies/${p.company}/approval-requests`,
        { action: 'deployment.promote', target: { deploymentId: ids.prodA }, reason: 'Release' },
        h,
      );
    expect(ask.status).toBe(409);
    expect(ask.body.detail).toMatch(/deciding staging check changed/);
    expect((await trace(ids.prodA!)).stagingEvidence).toMatchObject({ holds: false });
    // Promoting staging A again re-binds the requested deployment to the new deciding check.
    const before = await getDeployment(ids.prodA!);
    const rebound = Deployment.parse((await promoteVerified(ids.stagingA!).expect(200)).body);
    expect(rebound).toMatchObject({ id: ids.prodA, stagingCheckId: ids.checkA2 });
    expect(rebound.version).toBeGreaterThan(before.version);
    expect((await trace(ids.prodA!)).stagingEvidence).toMatchObject({ holds: true });
  });

  it('a withdrawal that commits first blocks the execution waiting behind it (no deployment call)', async () => {
    const req = await askApproval(ids.prodA!);
    expect(req.target).toMatchObject({ stagingEvidence: { checkId: ids.checkA2 } });
    // Another session withdraws the link the deciding check relies on and holds the lock.
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO deployment_verification_link_withdrawals (tenant_id, company_id, deployment_id, link_id, reason, withdrawn_by)
         VALUES ($1,$2,$3,$4,'Belongs to another release.',$5)`,
        [p.tenant, p.company, ids.stagingA, ids.linkA2, ids.alice],
      );
      const calls = deploymentCalls();
      let settled = false;
      const execution = promote(ids.prodA!).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 600));
      expect(settled).toBe(false); // waiting for the verification lock
      await c.query('COMMIT');
      const r = await execution;
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('staging_evidence_stale');
      expect(r.body.detail).toMatch(/withdrawn link/);
      expect(deploymentCalls()).toBe(calls);
      expect((await approval(req.id)).status).toBe('failed');
      expect((await getDeployment(ids.prodA!)).status).toBe('requested');
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  });

  it('an execution that holds the lock first is promoted; the racing withdrawal commits after it', async () => {
    // checkA2 still decides but relies on a withdrawn link: a correction of it decides again.
    const next = await verifiedCheckWithEvidence(ids.checkA2);
    ids.checkA3 = next.checkId;
    await promoteVerified(ids.stagingA!).expect(200);
    const req = await askApproval(ids.prodA!);
    let release!: () => void;
    github.hold = new Promise<void>((r) => (release = r));
    const held = new Promise<void>((r) => (github.held = r));
    const order: string[] = [];
    const execution = promote(ids.prodA!).then((r) => {
      order.push('promotion');
      return r;
    });
    await held; // the execution holds the verification lock and is talking to GitHub
    const withdrawal = withdraw(ids.stagingA!, next.linkId).then((r) => {
      order.push('withdrawal');
      return r;
    });
    await new Promise((r) => setTimeout(r, 600));
    expect(order).toEqual([]); // the withdrawal waits for the promotion
    github.hold = null;
    release();
    const [e, w] = await Promise.all([execution, withdrawal]);
    expect(e.status).toBe(200);
    expect(w.status).toBe(201);
    expect(order).toEqual(['promotion', 'withdrawal']);
    expect((await approval(req.id)).status).toBe('executed');
    const prod = await getDeployment(ids.prodA!);
    expect(prod).toMatchObject({ status: 'in_progress', stagingCheckId: ids.checkA3 });
    // Recorded as promoted on evidence that held then; the trace now says it no longer holds.
    expect((await trace(ids.prodA!)).stagingEvidence).toMatchObject({ holds: false });
    await goLive(ids.prodA!);
  });

  it('a recovery rollback keeps its exact historical-production target under the policy', async () => {
    const rb = Deployment.parse(
      (
        await request({
          environment: 'production',
          rollsBackDeploymentId: ids.prodA,
          restoresDeploymentId: ids.prod0,
        }).expect(201)
      ).body,
    );
    expect(rb).toMatchObject({
      revision: R0,
      artifactDigest: dg('0'),
      stagingDeploymentId: null,
      restoresDeploymentId: ids.prod0,
    });
    expect((await trace(rb.id)).stagingEvidence).toMatchObject({
      kind: 'production',
      required: false,
    });
    await askApproval(rb.id);
    expect((await promote(rb.id)).status).toBe(200);
    expect((await getDeployment(rb.id)).status).toBe('in_progress');
  });

  it('another tenant sees none of it', async () => {
    await promoteVerified(ids.stagingA!, bob, bh).expect(404);
    await bob.at(native.publicUrl).get(`/v1/deployments/${ids.stagingA}/trace`, bh).expect(404);
    await migrated
      .get(bob)!
      .get(`/v1/applications/${p.commerceApp}/release-policy`, bh)
      .expect(404);
  });
});
