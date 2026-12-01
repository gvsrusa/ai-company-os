import { githubTransport } from '../support/github-transport.js';
import { compareTrace } from '../support/deployment-verification.js';
import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalPolicyList,
  ApprovalRequest,
  AssetGraph,
  Build,
  BuildList,
  BuildSyncResult,
  Deployment,
  DeploymentList,
  InvitationCreated,
} from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { closeRenderer } from '../reference-api/src/design/renderer.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * LIF-009, OPS-003, KNW-004 (ADR-0038): builds and their artifacts, GitHub Actions workflow runs
 * read for pull request heads (an honest `none` when GitHub has none), deployments bound to a
 * recorded artifact, production promotion only with an approved deployment.promote whose target
 * digest binds application + environment + revision + artifact digest, execution as a GitHub
 * Deployment (or recorded only for local git), provider refusals recorded, rollback, and the
 * trace from a deployed revision to pull request, task, tests, evidence and approved design.
 *
 * GitHub is a local stand-in for its REST API; the real adapter talks HTTP to it. Everything
 * else is real: PostgreSQL with RLS, Keycloak tokens, the design renderer.
 */
let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let rustDave: ApiClient;
let rustCarol: ApiClient;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let bp: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const HEAD = sha('1');
const MERGE = sha('2');
const LOCAL = sha('3');
const LOCAL_2 = sha('4');

/** GitHub stand-in for acme/orders: PR #1, check runs, workflow runs, deployments. */
const github = {
  server: undefined as Server | undefined,
  url: '',
  calls: [] as string[],
  runs: new Map<string, unknown[]>(),
  runsStatus: 0,
  deployStatus: 0,
  /** Answer the deployments lookup (GET) with this status instead. */
  listStatus: 0,
  /** Create the deployment but answer 503, as if the response were lost. */
  loseResponse: false,
  deployments: [] as { id: number; body: Record<string, unknown> }[],
  statuses: new Map<number, Record<string, unknown>[]>(),
};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const page = (title: string) =>
  `<!doctype html><html lang="en"><head><title>${title}</title><style>body{font-family:sans-serif;margin:2rem;color:#111;background:#fff}</style></head><body><main><h1>${title}</h1><p>Order export for operations.</p></main></body></html>`;
const getDeployment = async (id: string, as: ApiClient = alice) =>
  Deployment.parse((await as.get(`/v1/deployments/${id}`, h).expect(200)).body);
const approval = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body);
const recordBuild = async (
  repositoryId: string,
  revision: string,
  artifacts: { name: string; digest: string }[],
  as: ApiClient = alice,
) =>
  Build.parse(
    (
      await as
        .post(
          `/v1/applications/${p.commerceApp}/builds`,
          {
            repositoryId,
            revision,
            source: 'api',
            externalId: `pipeline-${randomUUID()}`,
            name: 'release',
            status: 'succeeded',
            url: 'https://ci.example/acme/orders/1',
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            finishedAt: new Date().toISOString(),
            artifacts: artifacts.map((a) => ({ ...a, kind: 'container' })),
          },
          h,
        )
        .expect(201)
    ).body,
  );
const requestDeployment = async (
  environment: string,
  revision: string,
  artifactDigest: string,
  extra: Record<string, unknown> = {},
) =>
  Deployment.parse(
    (
      await rustAlice
        .post(
          `/v1/applications/${p.commerceApp}/deployments`,
          { environment, revision, artifactDigest, ...extra },
          h,
        )
        .expect(201)
    ).body,
  );
const promote = async (id: string, as: ApiClient, status = 200) => {
  const cur = await getDeployment(id);
  return as
    .at(native.publicUrl)
    .post(`/v1/deployments/${id}/promote`, {}, ifm(cur.version))
    .expect(status);
};
const report = async (id: string, outcome: 'succeeded' | 'failed', extra = {}) => {
  const cur = await getDeployment(id);
  return Deployment.parse(
    (
      await rustAlice
        .post(`/v1/deployments/${id}/report`, { outcome, ...extra }, ifm(cur.version))
        .expect(200)
    ).body,
  );
};
const askApproval = async (deploymentId: string, as: ApiClient = dave) => {
  const r = await as.post(
    `/v1/companies/${p.company}/approval-requests`,
    { action: 'deployment.promote', target: { deploymentId }, reason: 'Release 1.4 is verified' },
    h,
  );
  if (r.status !== 201) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return ApprovalRequest.parse(r.body);
};
const approve = async (id: string, as: ApiClient = carol, status = 200) => {
  const cur = await approval(id);
  return as
    .post(
      `/v1/approval-requests/${id}/decisions`,
      { decision: 'approve', reason: 'checked' },
      ifm(cur.version),
    )
    .expect(status);
};

beforeAll(async () => {
  const serve: RequestListener = (req, res) => {
    const [path, query = ''] = (req.url ?? '').split('?') as [string, string?];
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      github.calls.push(`${req.method} ${path}`);
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const base = '/repos/acme/orders';
      if (req.method === 'GET' && path === base)
        return reply(200, {
          id: 99,
          name: 'orders',
          owner: { login: 'acme' },
          default_branch: 'main',
          private: true,
        });
      if (req.method === 'GET' && path === `${base}/git/ref/heads/main`)
        return reply(200, { object: { sha: MERGE } });
      if (req.method === 'GET' && path === `${base}/pulls/1`)
        return reply(200, {
          number: 1,
          html_url: 'https://github.com/acme/orders/pull/1',
          state: 'closed',
          merged_at: new Date().toISOString(),
          merge_commit_sha: MERGE,
          head: { ref: 'export', sha: HEAD },
          base: { ref: 'main' },
        });
      if (req.method === 'GET' && /\/commits\/[0-9a-f]{40}\/check-runs$/.test(path))
        return reply(200, {
          check_runs: [
            {
              name: 'unit-tests',
              status: 'completed',
              conclusion: 'success',
              html_url: 'https://github.com/acme/orders/runs/7',
            },
          ],
        });
      if (req.method === 'GET' && path === `${base}/actions/runs`) {
        if (github.runsStatus) return reply(github.runsStatus, { message: 'Server Error' });
        const head = new URLSearchParams(query).get('head_sha') ?? '';
        // Every run GitHub lists names its attempt (ADR-0085); these are first attempts.
        const runs = (github.runs.get(head) ?? []).map((r) => ({
          run_attempt: 1,
          ...(r as Record<string, unknown>),
        }));
        return reply(200, { total_count: runs.length, workflow_runs: runs });
      }
      if (req.method === 'POST' && path === `${base}/deployments`) {
        if (github.deployStatus)
          return reply(github.deployStatus, {
            message: `Conflict: Commit status checks failed (token test-only-token)`,
          });
        const body = JSON.parse(raw) as Record<string, unknown>;
        const id = 1000 + github.deployments.length;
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
        if (github.listStatus) return reply(github.listStatus, { message: 'lookup refused' });
        const q = new URLSearchParams(query);
        return reply(
          200,
          github.deployments
            .filter(
              (d) => d.body.ref === q.get('sha') && d.body.environment === q.get('environment'),
            )
            .map((d) => ({
              id: d.id,
              sha: d.body.ref,
              environment: d.body.environment,
              url: `https://api.github.com/repos/acme/orders/deployments/${d.id}`,
              created_at: new Date().toISOString(),
              payload: d.body.payload,
            }))
            .reverse(),
        );
      }
      const st = /^\/repos\/acme\/orders\/deployments\/(\d+)\/statuses$/.exec(path);
      if (st) {
        const id = Number(st[1]);
        const list = github.statuses.get(id) ?? [];
        if (req.method === 'GET') return reply(200, [...list].reverse());
        const body = JSON.parse(raw) as Record<string, unknown>;
        const s = {
          id: list.length + 1,
          state: body.state,
          description: body.description ?? null,
          environment_url: body.environment_url ?? null,
          log_url: body.log_url ?? null,
          created_at: new Date(Date.now() + list.length * 1000).toISOString(),
        };
        github.statuses.set(id, [...list, s]);
        return reply(201, s);
      }
      return reply(404, { message: 'Not Found' });
    });
  };
  github.server = createServer(serve);
  transport = await githubTransport(serve);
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
  const tenant = await createTenant(alice, 'releases-tenant');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  // DES-002: alice designs; carol (admin) approves.
  await alice
    .put(`/v1/tenants/${tenant}/members/${ids.alice}/design-roles`, { roles: ['product_designer'] })
    .expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'releases-other');
  bp = await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };

  // A GitHub connection (tenant-namespaced secret) and a verified repository bound to it.
  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  native = await startNative(db.runtimeUrl, transport.env);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  rustDave = client(native.publicUrl, 'dave@alpha.test');
  rustCarol = client(native.publicUrl, 'carol@alpha.test');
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
  // A local git repository of the same application (record-only deployments, no CI runs).
  ids.localRepo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','acme','orders-local','local_git','file:///srv/git/acme/orders-local',$4) RETURNING id`,
      [p.tenant, p.company, p.commerceApp, ids.alice],
    )
  ).rows[0]!.id;
  ids.analyticsRepo = (
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/repositories`,
        { url: 'https://github.com/acme/analytics' },
        h,
      )
      .expect(201)
  ).body.id;

  // The design the work implements: a brief, two rendered concepts, approved by another person.
  ids.brief = (
    await alice
      .post(
        `/v1/projects/${p.commerceProject}/design-briefs`,
        {
          title: 'Order export',
          problem: 'Operations cannot export orders',
          audience: 'Operations',
          journeys: ['Export last week'],
          acceptanceCriteria: ['CSV download works'],
        },
        h,
      )
      .expect(201)
  ).body.id;
  const concept = async (title: string) =>
    (
      await alice
        .post(
          `/v1/design-briefs/${ids.brief}/concepts`,
          { title, rationale: `${title} layout`, html: page(title) },
          h,
        )
        .expect(201)
    ).body.id as string;
  ids.conceptA = await concept('Wizard');
  ids.conceptB = await concept('Single form');
  await carol
    .post(
      `/v1/design-briefs/${ids.brief}/reviews`,
      { conceptId: ids.conceptB, decision: 'approved', notes: 'Clear and accessible' },
      { ...h, 'If-Match': '"1"' },
    )
    .expect(201);
  ids.task = (
    await alice
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        { title: 'Ship order export', repositoryId: ids.repo, designBriefId: ids.brief },
        h,
      )
      .expect(201)
  ).body.id;
  // Arrange: an earlier, finished agent run opened PR #1 for the task (superuser).
  const agent = await db.su.query<{ id: string }>(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'rel-agent','Rel','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
    [p.tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
  );
  const run = await db.su.query<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
    [ids.task, agent.rows[0]!.id, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
  );
  ids.pr = (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,1,'https://github.com/acme/orders/pull/1','export',$6,'main',$7,'open',now()) RETURNING id`,
      [p.tenant, p.company, ids.repo, ids.task, run.rows[0]!.id, HEAD, sha('f')],
    )
  ).rows[0]!.id;
  // The refresh reads the merged PR (merge commit) and its checks from GitHub: real evidence.
  const pr = (await alice.post(`/v1/pull-requests/${ids.pr}/refresh`, {}, h).expect(200)).body;
  expect(pr).toMatchObject({ state: 'merged', mergeCommitSha: MERGE, checksStatus: 'success' });
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await closeRenderer();
  await api?.close();
  await db?.drop();
  await new Promise((r) => github.server?.close(r));
  if (ids.secretVar) Reflect.deleteProperty(process.env, ids.secretVar);
});

describe('builds (LIF-009)', () => {
  it('records a finished build with its artifacts, idempotently, and relates them', async () => {
    const body = {
      repositoryId: ids.repo,
      revision: MERGE,
      externalId: 'pipeline-42',
      status: 'succeeded',
      startedAt: '2026-11-17T10:00:00Z',
      finishedAt: '2026-11-17T10:05:00Z',
      artifacts: [{ name: 'ghcr.io/acme/orders', digest: dg('a'), kind: 'container' }],
    };
    const key = { ...h, 'Idempotency-Key': `build-${randomUUID()}` };
    const first = Build.parse(
      (await rustAlice.post(`/v1/applications/${p.commerceApp}/builds`, body, key).expect(201))
        .body,
    );
    const replay = await alice.post(`/v1/applications/${p.commerceApp}/builds`, body, key);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.id);
    expect(first).toMatchObject({
      source: 'api',
      status: 'succeeded',
      revision: MERGE,
      artifacts: [{ name: 'ghcr.io/acme/orders', digest: dg('a'), kind: 'container' }],
    });
    ids.buildA = first.id;
    ids.artifactA = first.artifacts[0]!.id;
    // Same external id again: a conflict, not a second build.
    await rustAlice.post(`/v1/applications/${p.commerceApp}/builds`, body, h).expect(409);
    // Only a succeeded build has artifacts; a repository of another application is refused.
    await rustAlice
      .post(
        `/v1/applications/${p.commerceApp}/builds`,
        { ...body, externalId: 'x-1', status: 'failed' },
        h,
      )
      .expect(400);
    await rustAlice
      .post(
        `/v1/applications/${p.commerceApp}/builds`,
        { ...body, externalId: 'x-2', repositoryId: ids.analyticsRepo },
        h,
      )
      .expect(409);
    await rustAlice
      .post(`/v1/applications/${p.commerceApp}/builds`, { ...body, extra: true }, h)
      .expect(400);
    // KNW-004: application produces the artifact, built from the repository.
    const g = AssetGraph.parse(
      (
        await alice
          .get(`/v1/assets/artifact/${ids.artifactA}/graph?direction=down&depth=1`, h)
          .expect(200)
      ).body,
    );
    expect(g.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relation: 'built_from', toType: 'repository', toId: ids.repo }),
      ]),
    );
    const list = BuildList.parse(
      (await dave.get(`/v1/applications/${p.commerceApp}/builds`, h).expect(200)).body,
    );
    expect(list.items.map((b) => b.id)).toContain(first.id);
  });

  it('reads GitHub Actions runs for PR heads and records the real result, none included', async () => {
    const sync = async () =>
      BuildSyncResult.parse(
        (
          await alice
            .at(native.publicUrl)
            .post(`/v1/repositories/${ids.repo}/sync-builds`, {}, h)
            .expect(200)
        ).body,
      );
    // Billing-blocked or disabled Actions: GitHub has no runs, and the result says so.
    const none = await sync();
    expect(none).toMatchObject({ result: 'none', recorded: 0, updated: 0, builds: [] });
    expect(none.revisions.map((r) => [r.revision, r.runs]).sort()).toEqual(
      [
        [HEAD, 0],
        [MERGE, 0],
      ].sort(),
    );
    github.runs.set(HEAD, [
      {
        id: 501,
        name: 'ci',
        head_sha: HEAD,
        status: 'completed',
        conclusion: 'startup_failure',
        html_url: 'https://github.com/acme/orders/actions/runs/501',
        run_started_at: '2026-11-17T09:00:00Z',
        updated_at: '2026-11-17T09:00:05Z',
      },
      {
        id: 502,
        name: 'deploy-preview',
        head_sha: HEAD,
        status: 'in_progress',
        conclusion: null,
        run_started_at: '2026-11-17T09:01:00Z',
      },
    ]);
    const found = await sync();
    expect(found).toMatchObject({ result: 'runs_found', recorded: 2, updated: 0 });
    expect(
      found.builds.map((b) => [b.externalId, b.source, b.status, b.conclusion]).sort(),
    ).toEqual([
      ['501', 'github_actions', 'failed', 'startup_failure'],
      ['502', 'github_actions', 'in_progress', null],
    ]);
    // A later observation moves a running build forward; finished builds stay as recorded.
    github.runs.set(HEAD, [
      { id: 501, head_sha: HEAD, status: 'completed', conclusion: 'success' },
      {
        id: 502,
        name: 'deploy-preview',
        head_sha: HEAD,
        status: 'completed',
        conclusion: 'success',
        run_started_at: '2026-11-17T09:01:00Z',
        updated_at: '2026-11-17T09:03:00Z',
      },
    ]);
    const again = await sync();
    expect(again).toMatchObject({ recorded: 0, updated: 1 });
    expect(
      again.builds.map((b) => [b.externalId, b.status]).sort((a, b) => a[0]!.localeCompare(b[0]!)),
    ).toEqual([
      ['501', 'failed'],
      ['502', 'succeeded'],
    ]);
    // Provider failure is an error, never an empty result (NFR-010).
    github.runsStatus = 500;
    await alice
      .at(native.publicUrl)
      .post(`/v1/repositories/${ids.repo}/sync-builds`, {}, h)
      .expect(503);
    github.runsStatus = 0;
    // Local git has no workflow runs; members cannot sync; other tenants cannot see it.
    await alice
      .at(native.publicUrl)
      .post(`/v1/repositories/${ids.localRepo}/sync-builds`, {}, h)
      .expect(409);
    await dave
      .at(native.publicUrl)
      .post(`/v1/repositories/${ids.repo}/sync-builds`, {}, h)
      .expect(403);
    await bob
      .at(native.publicUrl)
      .post(`/v1/repositories/${ids.repo}/sync-builds`, {}, bh)
      .expect(404);
  });
});

describe('production promotion (OPS-003)', () => {
  it('is refused without an approved deployment.promote (409)', async () => {
    const d = await requestDeployment('production', MERGE, dg('a'));
    ids.prod = d.id;
    expect(d).toMatchObject({
      status: 'requested',
      requiresApproval: true,
      buildId: ids.buildA,
      artifactId: ids.artifactA,
      provider: null,
    });
    await dave.at(native.publicUrl).post(`/v1/deployments/${d.id}/promote`, {}, h).expect(428);
    await dave
      .at(native.publicUrl)
      .post(`/v1/deployments/${d.id}/promote`, {}, ifm(d.version + 1))
      .expect(412);
    const r = await promote(d.id, carol, 409);
    expect(r.body.detail).toMatch(/needs an approved deployment\.promote/);
    expect(r.body.code).toBe('approval_required');
    expect(github.deployments).toEqual([]);
    expect((await getDeployment(d.id)).status).toBe('requested');
    // A deployment must name an artifact a succeeded build of the application produced.
    await rustAlice
      .post(
        `/v1/applications/${p.commerceApp}/deployments`,
        { environment: 'production', revision: MERGE, artifactDigest: dg('9') },
        h,
      )
      .expect(409);
  });

  it('executes once approved by someone else, as a GitHub Deployment of exactly the revision', async () => {
    const req = await askApproval(ids.prod!);
    expect(req.target).toEqual({
      deploymentId: ids.prod,
      applicationId: p.commerceApp,
      environment: 'production',
      revision: MERGE,
      artifactDigest: dg('a'),
      // ADR-0087: the exact recorded artifact, its build and repository.
      artifactId: (await getDeployment(ids.prod!)).artifactId,
      buildId: (await getDeployment(ids.prod!)).buildId,
      repositoryId: (await getDeployment(ids.prod!)).repositoryId,
      replaces: null, // ADR-0084: a first launch
    });
    expect(req.title).toBe(
      `Promote ${MERGE.slice(0, 12)} (${'a'.repeat(12)}) to production, first launch`,
    );
    await approve(req.id, dave, 403); // the requester never approves their own request
    await approve(req.id);
    const promoted = Deployment.parse((await promote(ids.prod!, dave)).body);
    expect(promoted).toMatchObject({
      status: 'in_progress',
      provider: 'github',
      externalId: '1000',
      approvalRequestId: req.id,
    });
    expect(github.deployments).toEqual([
      {
        id: 1000,
        body: expect.objectContaining({
          ref: MERGE,
          environment: 'production',
          auto_merge: false,
          production_environment: true,
          payload: { aicosDeploymentId: ids.prod, artifactDigest: dg('a') },
        }),
      },
    ]);
    const done = await approval(req.id);
    expect(done.status).toBe('executed');
    expect(done.execution?.result).toMatchObject({ deploymentId: ids.prod, provider: 'github' });
    // Replays change nothing: the deployment is no longer requested.
    await promote(ids.prod!, dave, 409);
    expect(github.deployments).toHaveLength(1);

    // The status comes from GitHub: nothing yet, then the deploying pipeline's success.
    const pending = Deployment.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(`/v1/deployments/${ids.prod}/refresh`, {}, h)
          .expect(200)
      ).body,
    );
    expect(pending.status).toBe('in_progress');
    github.statuses.set(1000, [
      {
        id: 1,
        state: 'success',
        description: 'Rolled out',
        environment_url: 'https://orders.acme.example',
        log_url: null,
        created_at: new Date().toISOString(),
      },
    ]);
    const live = Deployment.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(`/v1/deployments/${ids.prod}/refresh`, {}, h)
          .expect(200)
      ).body,
    );
    expect(live).toMatchObject({
      status: 'succeeded',
      environmentUrl: 'https://orders.acme.example',
      statusDetail: 'GitHub reports success: Rolled out',
    });
    await alice.at(native.publicUrl).post(`/v1/deployments/${ids.prod}/refresh`, {}, h).expect(409);
  });

  it('a digest change after approval invalidates the approval', async () => {
    const rebuilt = await recordBuild(ids.repo, MERGE, [{ name: 'orders', digest: dg('b') }]);
    expect(rebuilt.artifacts[0]!.digest).toBe(dg('b'));
    const d = await requestDeployment('production', MERGE, dg('a'));
    ids.prodStale = d.id;
    const req = await askApproval(d.id);
    await approve(req.id);
    const changed = Deployment.parse(
      (
        await rustAlice
          .patch(
            `/v1/deployments/${d.id}`,
            { revision: MERGE, artifactDigest: dg('b') },
            ifm(d.version),
          )
          .expect(200)
      ).body,
    );
    expect(changed).toMatchObject({
      artifactDigest: dg('b'),
      artifactId: rebuilt.artifacts[0]!.id,
    });
    await rustAlice
      .patch(
        `/v1/deployments/${d.id}`,
        { revision: MERGE, artifactDigest: dg('a') },
        ifm(d.version),
      )
      .expect(412);
    const r = await promote(d.id, dave, 409);
    expect(r.body.detail).toMatch(/changed after approval/);
    expect((await approval(req.id)).status).toBe('failed');
    expect((await getDeployment(d.id)).status).toBe('requested');
    expect(github.deployments).toHaveLength(1);
    // The approval of the old digest no longer counts: a new request is needed.
    const r2 = await promote(d.id, dave, 409);
    expect(r2.body.detail).toMatch(/needs an approved deployment\.promote/);
  });

  it('says integration_not_connected when the GitHub connection is not active (409)', async () => {
    const d = await requestDeployment('development', MERGE, dg('a'));
    expect(d.requiresApproval).toBe(false);
    await db.su.query(`UPDATE connections SET status = 'failed' WHERE id = $1`, [ids.connection]);
    try {
      const r = await promote(d.id, dave, 409);
      expect(r.body.code).toBe('integration_not_connected');
      expect((await getDeployment(d.id)).status).toBe('requested');
    } finally {
      await db.su.query(`UPDATE connections SET status = 'active' WHERE id = $1`, [ids.connection]);
    }
  });

  it('records a provider refusal as a failed deployment, a transient error as no change', async () => {
    const d = await requestDeployment('development', MERGE, dg('b'));
    github.deployStatus = 503;
    await promote(d.id, dave, 503);
    expect((await getDeployment(d.id)).status).toBe('requested');
    github.deployStatus = 409;
    const r = await promote(d.id, dave, 409);
    github.deployStatus = 0;
    expect(r.body.detail).toMatch(/GitHub refused the deployment/);
    const failed = await getDeployment(d.id);
    expect(failed).toMatchObject({ status: 'failed', provider: 'github', externalId: null });
    expect(failed.statusDetail).toMatch(/GitHub refused the deployment/);
    expect(failed.statusDetail).not.toContain('test-only-token');
  });

  it('treats a failed lookup of existing deployments as transient, never as a failure', async () => {
    const d = await requestDeployment('development', MERGE, dg('b'));
    const before = github.deployments.length;
    for (const status of [422, 404, 500]) {
      github.listStatus = status;
      const r = await promote(d.id, dave, 503);
      expect(r.body.detail).toMatch(/could not list existing deployments/);
    }
    github.listStatus = 0;
    const cur = await getDeployment(d.id);
    expect(cur).toMatchObject({ status: 'requested', externalId: null });
    expect(github.deployments).toHaveLength(before);
    // Once the lookup works, the same deployment proceeds.
    expect(Deployment.parse((await promote(d.id, dave)).body).status).toBe('in_progress');
    await rustCarol
      .post(
        `/v1/deployments/${d.id}/abandon`,
        { reason: 'test cleanup' },
        ifm((await getDeployment(d.id)).version),
      )
      .expect(200);
  });

  it('reuses the GitHub deployment an earlier attempt created when retried', async () => {
    const d = await requestDeployment('development', MERGE, dg('b'));
    const before = github.deployments.length;
    github.loseResponse = true;
    await promote(d.id, dave, 503);
    github.loseResponse = false;
    expect((await getDeployment(d.id)).status).toBe('requested');
    expect(github.deployments).toHaveLength(before + 1);
    const lost = github.deployments.at(-1)!;
    const retried = Deployment.parse((await promote(d.id, dave)).body);
    expect(retried).toMatchObject({ status: 'in_progress', externalId: String(lost.id) });
    expect(retried.statusDetail).toMatch(/found \(created by an earlier attempt\)/);
    expect(github.deployments).toHaveLength(before + 1);
    ids.devStuck = d.id;
  });

  it('takes a GitHub deployment outcome only from GitHub, never from a report', async () => {
    for (const as of [dave, alice]) {
      const cur = await getDeployment(ids.devStuck!);
      const r = await as
        .post(`/v1/deployments/${ids.devStuck}/report`, { outcome: 'succeeded' }, ifm(cur.version))
        .expect(409);
      expect(r.body.detail).toMatch(/read from GitHub/);
    }
    const cur = await getDeployment(ids.devStuck!);
    expect(cur.status).toBe('in_progress');
    expect(github.statuses.has(Number(cur.externalId))).toBe(false);
  });

  it('frees a stuck environment only when an owner or admin abandons the promotion', async () => {
    const next = await requestDeployment('development', MERGE, dg('a'));
    const blocked = await promote(next.id, dave, 409);
    expect(blocked.body.detail).toMatch(/is in progress/);
    const cur = await getDeployment(ids.devStuck!);
    await rustDave
      .post(
        `/v1/deployments/${ids.devStuck}/abandon`,
        { reason: 'pipeline lost' },
        ifm(cur.version),
      )
      .expect(403);
    await rustCarol
      .post(`/v1/deployments/${ids.devStuck}/abandon`, {}, ifm(cur.version))
      .expect(400);
    const statusesBefore = [...github.statuses.values()].flat().length;
    const abandoned = Deployment.parse(
      (
        await rustCarol
          .post(
            `/v1/deployments/${ids.devStuck}/abandon`,
            { reason: 'pipeline lost the job' },
            ifm(cur.version),
          )
          .expect(200)
      ).body,
    );
    expect(abandoned).toMatchObject({
      status: 'failed',
      statusDetail: 'Abandoned: pipeline lost the job',
    });
    expect([...github.statuses.values()].flat()).toHaveLength(statusesBefore);
    const audit = await db.su.query(
      `SELECT event_metadata->>'reason' AS reason FROM audit_events WHERE resource_id = $1 AND action = 'deployment.abandoned'`,
      [ids.devStuck],
    );
    expect(audit.rows).toEqual([{ reason: 'pipeline lost the job' }]);
    await rustCarol
      .post(`/v1/deployments/${ids.devStuck}/abandon`, { reason: 'again' }, ifm(abandoned.version))
      .expect(409);
    // The environment is free again.
    expect(Deployment.parse((await promote(next.id, dave)).body).status).toBe('in_progress');
  });

  it('records production success on a platform-only deployment only from an owner or admin who did not ask', async () => {
    await recordBuild(ids.localRepo!, LOCAL, [{ name: 'orders-prod', digest: dg('e') }]);
    const d = await requestDeployment('production', LOCAL, dg('e'));
    const req = await askApproval(d.id, carol);
    await approve(req.id, alice);
    const promoted = Deployment.parse((await promote(d.id, carol)).body);
    expect(promoted).toMatchObject({ status: 'in_progress', provider: 'none' });
    const tryReport = (as: ApiClient, status: number) =>
      getDeployment(d.id).then((cur) =>
        as
          .post(`/v1/deployments/${d.id}/report`, { outcome: 'succeeded' }, ifm(cur.version))
          .expect(status),
      );
    await tryReport(dave, 403); // a member
    await tryReport(carol, 403); // the requester, although an admin
    const live = Deployment.parse((await tryReport(alice, 200)).body);
    expect(live.status).toBe('succeeded');
  });
});

describe('non-production promotion and rollback', () => {
  it('promotes without approval; a local git repository is recorded only', async () => {
    await recordBuild(ids.localRepo!, LOCAL, [{ name: 'orders', digest: dg('c') }]);
    await recordBuild(ids.localRepo!, LOCAL_2, [{ name: 'orders', digest: dg('d') }]);
    const first = await requestDeployment('staging', LOCAL, dg('c'));
    expect(first.requiresApproval).toBe(false);
    // An approval nobody needs is refused rather than left open.
    const ungated = await dave.post(
      `/v1/companies/${p.company}/approval-requests`,
      { action: 'deployment.promote', target: { deploymentId: first.id }, reason: 'x' },
      h,
    );
    expect(ungated.status).toBe(409);
    const promoted = Deployment.parse((await promote(first.id, dave)).body);
    expect(promoted).toMatchObject({
      status: 'in_progress',
      provider: 'none',
      externalId: null,
      approvalRequestId: null,
    });
    expect(promoted.statusDetail).toMatch(/Recorded in the platform only/);
    await alice.at(native.publicUrl).post(`/v1/deployments/${first.id}/refresh`, {}, h).expect(409);
    expect((await report(first.id, 'succeeded')).status).toBe('succeeded');
    ids.stagingFirst = first.id;

    const second = await requestDeployment('staging', LOCAL_2, dg('d'));
    await promote(second.id, dave);
    await report(second.id, 'succeeded', { environmentUrl: 'https://staging.acme.example' });
    ids.stagingSecond = second.id;
  });

  it('rolls back only through a later deployment of an earlier revision', async () => {
    await rustAlice
      .post(
        `/v1/applications/${p.commerceApp}/deployments`,
        {
          environment: 'staging',
          revision: LOCAL_2,
          artifactDigest: dg('d'),
          rollsBackDeploymentId: ids.stagingSecond,
        },
        h,
      )
      .expect(409);
    // Only the live deployment can be rolled back, to a revision deployed there before.
    const notLive = await rustAlice
      .post(
        `/v1/applications/${p.commerceApp}/deployments`,
        {
          environment: 'staging',
          revision: LOCAL_2,
          artifactDigest: dg('d'),
          rollsBackDeploymentId: ids.stagingFirst,
        },
        h,
      )
      .expect(409);
    expect(notLive.body.detail).toMatch(/Only the deployment live in staging/);
    await recordBuild(ids.localRepo!, sha('5'), [{ name: 'orders', digest: dg('5') }]);
    const never = await rustAlice
      .post(
        `/v1/applications/${p.commerceApp}/deployments`,
        {
          environment: 'staging',
          revision: sha('5'),
          artifactDigest: dg('5'),
          rollsBackDeploymentId: ids.stagingSecond,
        },
        h,
      )
      .expect(409);
    expect(never.body.detail).toMatch(/No earlier deployment of this application in staging ran/);
    const back = await requestDeployment('staging', LOCAL, dg('c'), {
      rollsBackDeploymentId: ids.stagingSecond,
    });
    // Revision and digest alone resolve to the exact earlier deployment it restores (ADR-0078).
    expect(back).toMatchObject({
      restoresDeploymentId: ids.stagingFirst,
      artifactId: (await getDeployment(ids.stagingFirst!)).artifactId,
    });
    await promote(back.id, dave);
    expect((await getDeployment(ids.stagingSecond!)).status).toBe('succeeded');
    await report(back.id, 'succeeded');
    expect((await getDeployment(ids.stagingSecond!)).status).toBe('rolled_back');
    const list = DeploymentList.parse(
      (
        await alice
          .get(`/v1/applications/${p.commerceApp}/deployments?environment=staging`, h)
          .expect(200)
      ).body,
    );
    expect(list.items.map((x) => x.status)).toEqual(['succeeded', 'rolled_back', 'succeeded']);
  });

  it('gates other environments when the approval policy says so', async () => {
    const path = `/v1/companies/${p.company}/approval-policies/deployment.promote`;
    const policy = { requiredApprovals: 1, approverRole: 'admin', expiresAfterHours: 24 };
    await rustAlice
      .put(
        `/v1/companies/${p.company}/approval-policies/pull_request.merge`,
        { ...policy, gatedEnvironments: ['production'] },
        ifm(0),
      )
      .expect(400);
    await rustAlice.put(path, { ...policy, gatedEnvironments: ['staging'] }, ifm(0)).expect(400);
    await rustAlice
      .put(path, { ...policy, gatedEnvironments: ['staging', 'production'] }, ifm(0))
      .expect(200);
    const list = ApprovalPolicyList.parse(
      (await rustAlice.get(`/v1/companies/${p.company}/approval-policies`, h).expect(200)).body,
    );
    expect(list.items.find((x) => x.action === 'deployment.promote')).toMatchObject({
      version: 1,
      gatedEnvironments: ['staging', 'production'],
    });
    const d = await requestDeployment('staging', LOCAL_2, dg('d'));
    expect(d.requiresApproval).toBe(true);
    await promote(d.id, dave, 409);
    const dev = await requestDeployment('development', LOCAL, dg('c'));
    expect(dev.requiresApproval).toBe(false);
  });
});

describe('trace from a deployed revision (LIF-009)', () => {
  it('returns deployment → artifact → repository → PR → task → tests/evidence → design', async () => {
    const t = await compareTrace(dave, native.publicUrl, ids.prod!, h);
    expect(t.deployment).toMatchObject({ id: ids.prod, status: 'succeeded', revision: MERGE });
    expect(t.artifact).toMatchObject({
      status: 'known',
      value: { id: ids.artifactA, digest: dg('a'), via: 'deployed_as', build: { id: ids.buildA } },
    });
    expect(t.repository).toEqual({
      status: 'known',
      value: { id: ids.repo, provider: 'github', ownerName: 'acme', repoName: 'orders' },
    });
    expect(t.pullRequests.status).toBe('known');
    if (t.pullRequests.status !== 'known') return;
    expect(t.pullRequests.value).toHaveLength(1);
    const pr = t.pullRequests.value[0]!;
    expect(pr).toMatchObject({
      id: ids.pr,
      number: 1,
      state: 'merged',
      headSha: HEAD,
      mergeCommitSha: MERGE,
      matchedBy: 'merge_commit_sha',
      checksStatus: 'success',
      task: { id: ids.task, title: 'Ship order export' },
    });
    // The checks ran on the PR head, not on the deployed merge commit: labelled, not dropped.
    expect(
      pr.task.tests.map((e) => [e.evidenceType, e.subjectId, e.revision, e.revisionMatch]),
    ).toEqual([['ci_check', ids.pr, HEAD, 'different_revision']]);
    expect(pr.task.design).toMatchObject({
      status: 'known',
      value: {
        briefId: ids.brief,
        status: 'approved',
        approvedConcept: { status: 'known', value: { id: ids.conceptB, title: 'Single form' } },
      },
    });
    // KNW-004: the deployment is a node of the asset graph.
    const g = AssetGraph.parse(
      (
        await alice
          .get(`/v1/assets/deployment/${ids.prod}/graph?direction=up&depth=2`, h)
          .expect(200)
      ).body,
    );
    expect(g.nodes.map((n) => n.type).sort()).toEqual(['application', 'artifact', 'deployment']);
  });

  it('marks links it cannot establish as unknown, never guessed', async () => {
    const requested = await compareTrace(alice, native.publicUrl, ids.prodStale!, h);
    expect(requested.artifact).toMatchObject({
      status: 'known',
      value: { via: 'deployment_record' },
    });
    const local = await compareTrace(alice, native.publicUrl, ids.stagingFirst!, h);
    expect(local.repository).toMatchObject({ status: 'known', value: { provider: 'local_git' } });
    expect(local.pullRequests).toEqual({
      status: 'unknown',
      reason: expect.stringMatching(/No tracked pull request of acme\/orders-local/),
    });
  });
});

describe('tenant isolation and roles', () => {
  it('answers 404 for another tenant on every id-bearing route', async () => {
    const d = await getDeployment(ids.prod!);
    const calls: [string, () => Promise<{ status: number }>][] = [
      ['get', () => bob.get(`/v1/deployments/${ids.prod}`, bh)],
      ['trace', () => bob.at(native.publicUrl).get(`/v1/deployments/${ids.prod}/trace`, bh)],
      [
        'patch',
        () =>
          bob.patch(
            `/v1/deployments/${ids.prod}`,
            { revision: MERGE, artifactDigest: dg('a') },
            { ...bh, 'If-Match': `"${d.version}"` },
          ),
      ],
      [
        'promote',
        () =>
          bob
            .at(native.publicUrl)
            .post(`/v1/deployments/${ids.prod}/promote`, {}, { ...bh, 'If-Match': '"1"' }),
      ],
      [
        'report',
        () =>
          bob.post(
            `/v1/deployments/${ids.prod}/report`,
            { outcome: 'failed' },
            { ...bh, 'If-Match': `"${d.version}"` },
          ),
      ],
      [
        'refresh',
        () => bob.at(native.publicUrl).post(`/v1/deployments/${ids.prod}/refresh`, {}, bh),
      ],
      ['builds', () => bob.get(`/v1/applications/${p.commerceApp}/builds`, bh)],
      ['deployments', () => bob.get(`/v1/applications/${p.commerceApp}/deployments`, bh)],
      [
        'record build',
        () =>
          bob.post(
            `/v1/applications/${p.commerceApp}/builds`,
            {
              repositoryId: ids.repo,
              revision: MERGE,
              status: 'failed',
              startedAt: '2026-11-17T10:00:00Z',
              finishedAt: '2026-11-17T10:01:00Z',
            },
            bh,
          ),
      ],
      [
        'request deployment',
        () =>
          bob.post(
            `/v1/applications/${p.commerceApp}/deployments`,
            { environment: 'staging', revision: MERGE, artifactDigest: dg('a') },
            bh,
          ),
      ],
      [
        'approval',
        () =>
          bob.post(
            `/v1/companies/${bp.company}/approval-requests`,
            { action: 'deployment.promote', target: { deploymentId: ids.prod }, reason: 'x' },
            bh,
          ),
      ],
      // No membership in the tenant at all.
      ['no membership', () => bob.get(`/v1/deployments/${ids.prod}`, h)],
    ];
    for (const [name, call] of calls) expect((await call()).status, name).toBe(404);
    expect((await getDeployment(ids.prod!)).version).toBe(d.version);
  });

  it('needs the right role for each write', async () => {
    const auditorless = await requestDeployment('development', LOCAL_2, dg('d'));
    // Members record and promote non-gated deployments; only integration managers sync CI.
    await dave
      .at(native.publicUrl)
      .post(`/v1/repositories/${ids.repo}/sync-builds`, {}, h)
      .expect(403);
    const audit = await db.su.query(
      `SELECT action, actor_type FROM audit_events WHERE resource_id = $1 ORDER BY created_at`,
      [auditorless.id],
    );
    expect(audit.rows).toEqual([{ action: 'deployment.requested', actor_type: 'human' }]);
  });

  it('refuses every write to an auditor', async () => {
    const daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
    const d = await requestDeployment('development', LOCAL_2, dg('d'));
    await db.su.query(
      `UPDATE memberships SET role = 'auditor' WHERE user_id = $1 AND tenant_id = $2`,
      [daveId, p.tenant],
    );
    try {
      const v = { ...h, 'If-Match': `"${d.version}"` };
      const writes: [string, () => Promise<{ status: number }>][] = [
        [
          'record build',
          () =>
            dave.post(
              `/v1/applications/${p.commerceApp}/builds`,
              {
                repositoryId: ids.repo,
                revision: MERGE,
                status: 'failed',
                startedAt: '2026-11-17T10:00:00Z',
                finishedAt: '2026-11-17T10:01:00Z',
              },
              h,
            ),
        ],
        [
          'sync',
          () => dave.at(native.publicUrl).post(`/v1/repositories/${ids.repo}/sync-builds`, {}, h),
        ],
        [
          'request deployment',
          () =>
            dave.post(
              `/v1/applications/${p.commerceApp}/deployments`,
              { environment: 'staging', revision: MERGE, artifactDigest: dg('a') },
              h,
            ),
        ],
        [
          'patch',
          () =>
            dave.patch(`/v1/deployments/${d.id}`, { revision: LOCAL, artifactDigest: dg('c') }, v),
        ],
        ['promote', () => dave.at(native.publicUrl).post(`/v1/deployments/${d.id}/promote`, {}, v)],
        ['report', () => dave.post(`/v1/deployments/${d.id}/report`, { outcome: 'failed' }, v)],
        ['abandon', () => dave.post(`/v1/deployments/${d.id}/abandon`, { reason: 'x' }, v)],
        ['refresh', () => dave.at(native.publicUrl).post(`/v1/deployments/${d.id}/refresh`, {}, h)],
        [
          'approval',
          () =>
            dave.post(
              `/v1/companies/${p.company}/approval-requests`,
              {
                action: 'deployment.promote',
                target: { deploymentId: ids.prodStale },
                reason: 'x',
              },
              h,
            ),
        ],
      ];
      for (const [name, call] of writes) expect((await call()).status, name).toBe(403);
      // Reads stay open to auditors.
      await dave.get(`/v1/deployments/${d.id}/trace`, h).expect(200);
    } finally {
      await db.su.query(
        `UPDATE memberships SET role = 'member' WHERE user_id = $1 AND tenant_id = $2`,
        [daveId, p.tenant],
      );
    }
    expect((await getDeployment(d.id)).version).toBe(d.version);
  });
});
