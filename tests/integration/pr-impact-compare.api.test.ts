import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Build,
  Deployment,
  DeploymentComparison,
  InvitationCreated,
  PullRequestImpactCheck,
  PullRequestImpactCheckLatest,
} from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { githubTransport } from '../support/github-transport.js';
import { gitRoot, type GitRoot } from '../support/git.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Pull request impact checks (ADR-0060) and "what's in this release" (deployment compare).
 *
 * GitHub is a local stand-in for its REST API (contents and compare); the real adapter talks
 * HTTP to it. Everything else is real: PostgreSQL with RLS, Keycloak tokens, the catalog's
 * contract diff and its registered consumers.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let local: GitRoot;
let alice: ApiClient; // owner
let dave: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let bp: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const SPEC = 'specs/orders.json';

const breaking = () => {
  const c = ordersV1() as { paths: Record<string, unknown> };
  delete c.paths['/orders/{orderId}'];
  return c;
};

/** GitHub stand-in for acme/orders: files by revision, and compares by "base...head". */
const github = {
  server: undefined as Server | undefined,
  url: '',
  files: new Map<string, string>(),
  compares: new Map<string, { status: number; body?: Record<string, unknown>; total?: number }>(),
};

const fileAt = (ref: string, json: unknown) =>
  github.files.set(`${ref}:${SPEC}`, JSON.stringify(json));

beforeAll(async () => {
  const serve: RequestListener = (req, res) => {
    const [path, query = ''] = (req.url ?? '').split('?') as [string, string?];
    const q = new URLSearchParams(query);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const base = '/repos/acme/orders';
    if (req.method === 'GET' && path === `${base}/contents/specs/orders.json`) {
      const content = github.files.get(`${q.get('ref')}:${SPEC}`);
      if (content === undefined) return reply(404, { message: 'Not Found' });
      return reply(200, {
        type: 'file',
        size: Buffer.byteLength(content),
        sha: sha('b'),
        encoding: 'base64',
        content: Buffer.from(content).toString('base64'),
      });
    }
    const cmp = /^\/repos\/acme\/orders\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path);
    if (req.method === 'GET' && cmp) {
      const c = github.compares.get(`${cmp[1]}...${cmp[2]}`);
      if (!c) return reply(404, { message: 'Not Found' });
      if (c.status !== 200) return reply(c.status, { message: 'Server Error' });
      if (c.total) {
        // A long range: GitHub pages its commits (per_page/page).
        const per = Number(q.get('per_page') ?? 250);
        const page = Number(q.get('page') ?? 1);
        const all = Array.from({ length: c.total }, (_, i) => ({
          sha: (i + 1).toString(16).padStart(40, 'c'),
        }));
        return reply(200, {
          ...c.body,
          total_commits: c.total,
          commits: all.slice((page - 1) * per, page * per),
        });
      }
      return reply(200, c.body);
    }
    return reply(404, { message: 'Not Found' });
  };
  github.server = createServer(serve);
  transport = await githubTransport(serve);
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  local = gitRoot();
  const gitEnv = { ALLOW_LOCAL_GIT_REPOSITORIES: 'true', LOCAL_GIT_ROOT: local.root };
  api = await startApi(db, {
    env: gitEnv,
    github: (token) => new GitHubRepositoryService(token, fetch, github.url),
  });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'pr-impact-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'pr-impact-other');
  bp = await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  // A registered consumer: Analytics depends on Orders 1.0.0 in staging.
  await alice
    .post(
      `/v1/applications/${p.analyticsApp}/dependencies`,
      { interfaceVersionId: p.ordersV1, environment: 'staging' },
      h,
    )
    .expect(201);

  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  ids.secretVar = ref.slice(4);
  native = await startNative(db.runtimeUrl, { ...transport.env, ...gitEnv });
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
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', default_branch = 'main', observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection],
  );
  ids.analyticsRepo = (
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/repositories`,
        { url: 'https://github.com/acme/analytics' },
        h,
      )
      .expect(201)
  ).body.id;
  await alice
    .patch(
      `/v1/interfaces/${p.ordersInterface}`,
      { sourceRepositoryId: ids.repo, sourcePath: SPEC },
      h,
    )
    .expect(200);

  ids.task = (
    await alice
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        { title: 'Ship order export', repositoryId: ids.repo },
        h,
      )
      .expect(201)
  ).body.id;
  const agent = await db.su.query<{ id: string }>(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'impact-agent','Impact','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
    [p.tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
  );
  ids.run = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
      [ids.task, agent.rows[0]!.id, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
    )
  ).rows[0]!.id;
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  local?.remove();
  await api?.close();
  await db?.drop();
  await new Promise((r) => github.server?.close(r));
  if (ids.secretVar) Reflect.deleteProperty(process.env, ids.secretVar);
});

/** A tracked pull request of acme/orders (arranged as the superuser, as an agent run would). */
const pullRequest = async (
  number: number,
  head: string,
  extra: { state?: string; merge?: string | null } = {},
) =>
  (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, merge_commit_sha, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'feature',$8,'main',$9,$10,$11,now()) RETURNING id`,
      [
        p.tenant,
        p.company,
        ids.repo,
        ids.task,
        ids.run,
        number,
        `https://github.com/acme/orders/pull/${number}`,
        head,
        sha('f'),
        extra.state ?? 'open',
        extra.merge ?? null,
      ],
    )
  ).rows[0]!.id;

describe('pull request impact checks (ADR-0060)', () => {
  const run = (prId: string, head: string, as: ApiClient = alice, headers = h) =>
    as.post(`/v1/pull-requests/${prId}/impact-checks`, { expectedHeadSha: head }, headers);
  const latest = async (prId: string) =>
    PullRequestImpactCheckLatest.parse(
      await compareApiRead(
        client(native.publicUrl, 'alice@alpha.test'),
        alice,
        `/v1/pull-requests/${prId}/impact-checks/latest`,
        h,
      ),
    );

  it('reports compatible with the registered consumers, and nothing before a check', async () => {
    ids.pr = await pullRequest(1, sha('1'));
    expect(await latest(ids.pr)).toEqual({ pullRequestId: ids.pr, headSha: sha('1'), check: null });
    fileAt(sha('1'), ordersV1());
    const c = PullRequestImpactCheck.parse((await run(ids.pr, sha('1')).expect(201)).body);
    expect(c).toMatchObject({
      headSha: sha('1'),
      status: 'complete',
      compatibility: 'compatible',
      environments: [],
      stale: false,
      staleReasons: [],
    });
    expect(c.interfaces).toHaveLength(1);
    expect(c.interfaces[0]).toMatchObject({
      interfaceId: p.ordersInterface,
      sourcePath: SPEC,
      baselineVersionId: p.ordersV1,
      baselineSemanticVersion: '1.0.0',
      compatibility: 'compatible',
      reason: null,
      blobSha: sha('b'),
      consumers: [
        {
          consumerApplicationId: p.analyticsApp,
          consumerName: 'Analytics Service',
          environment: 'staging',
          semanticVersion: '1.0.0',
        },
      ],
    });
    expect(c.interfaces[0]!.baselineDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(c.interfaces[0]!.candidateDigest).toBe(c.interfaces[0]!.baselineDigest);
    expect(c.coverageNote).toMatch(/Only registered consumers are known/);
    expect((await latest(ids.pr)).check?.id).toBe(c.id);
    const audit = await db.su.query(
      `SELECT action FROM audit_events WHERE resource_id = $1 AND action = 'pull_request.impact_checked'`,
      [ids.pr],
    );
    expect(audit.rows).toHaveLength(1);
  });

  it('reports breaking with the consumers and environments it reaches', async () => {
    await db.su.query(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [ids.pr, sha('2')]);
    fileAt(sha('2'), breaking());
    const c = PullRequestImpactCheck.parse((await run(ids.pr, sha('2')).expect(201)).body);
    expect(c).toMatchObject({
      status: 'complete',
      compatibility: 'breaking',
      environments: ['staging'],
      stale: false,
    });
    expect(c.interfaces[0]!.compatibility).toBe('breaking');
    expect(c.interfaces[0]!.findings.some((f) => f.severity === 'breaking')).toBe(true);
    expect(c.interfaces[0]!.consumers.map((x) => x.consumerName)).toEqual(['Analytics Service']);
  });

  it('a missing (deleted) spec is unknown, never compatible', async () => {
    await db.su.query(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [ids.pr, sha('3')]);
    const c = PullRequestImpactCheck.parse((await run(ids.pr, sha('3')).expect(201)).body);
    expect(c).toMatchObject({
      status: 'partial',
      compatibility: 'unknown',
      environments: ['staging'],
    });
    expect(c.interfaces[0]).toMatchObject({
      compatibility: 'unknown',
      reason: 'missing',
      candidateDigest: null,
      // ADR-0063: the baseline published when checked, so a later publish makes it stale.
      baselineVersionId: p.ordersV1,
      consumers: [{ consumerApplicationId: p.analyticsApp }],
    });
    // Unparseable content is unknown too.
    await db.su.query(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [ids.pr, sha('4')]);
    github.files.set(`${sha('4')}:${SPEC}`, '{ not json');
    const u = PullRequestImpactCheck.parse((await run(ids.pr, sha('4')).expect(201)).body);
    expect(u.interfaces[0]).toMatchObject({ compatibility: 'unknown', reason: 'unparseable' });
  });

  it('is stale after the head changes or a new baseline is published; refuses a stale head', async () => {
    fileAt(sha('5'), ordersV1());
    await db.su.query(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [ids.pr, sha('5')]);
    const first = await run(ids.pr!, sha('5'));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    await db.su.query(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [ids.pr, sha('6')]);
    const l = await latest(ids.pr);
    expect(l.headSha).toBe(sha('6'));
    expect(l.check).toMatchObject({
      headSha: sha('5'),
      stale: true,
      staleReasons: ['head_changed'],
    });
    const refused = await run(ids.pr, sha('5')).expect(412);
    expect(refused.body.code).toBe('precondition_failed');

    fileAt(sha('6'), ordersV1());
    PullRequestImpactCheck.parse((await run(ids.pr, sha('6')).expect(201)).body);
    const v11 = ordersV1() as { info: { version: string }; paths: Record<string, unknown> };
    v11.info.version = '1.1.0';
    v11.paths['/health'] = {
      get: { operationId: 'health', responses: { '200': { description: 'OK' } } },
    };
    await alice
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: '1.1.0', environments: ['staging'], contract: v11 },
        h,
      )
      .expect(201);
    expect((await latest(ids.pr)).check).toMatchObject({
      stale: true,
      staleReasons: ['baseline_changed'],
    });
  });

  it('is not found for another tenant and refused to an auditor', async () => {
    await run(ids.pr!, sha('6'), bob, bh).expect(404);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/pull-requests/${ids.pr}/impact-checks/latest`, bh)
      .expect(404);
    await run(ids.pr!, sha('6'), bob).expect(404); // no membership in the tenant
    const forbidden = await run(ids.pr!, sha('6'), dave).expect(403);
    expect(forbidden.body.code).toBe('forbidden');
    await dave.get(`/v1/pull-requests/${ids.pr}/impact-checks/latest`, h).expect(200);
    await alice
      .post(`/v1/pull-requests/${ids.pr}/impact-checks`, { expectedHeadSha: 'abc' }, h)
      .expect(400);
    await alice
      .post(`/v1/pull-requests/${ids.pr}/impact-checks`, { expectedHeadSha: sha('6'), extra: 1 }, h)
      .expect(400);
    // RLS: the row is invisible to the other tenant even by id.
    const rows = await db.su.query(
      `SELECT count(*)::int AS n FROM pull_request_impact_checks WHERE pull_request_id = $1`,
      [ids.pr],
    );
    expect(rows.rows[0].n).toBeGreaterThan(0);
  });
});

describe("what's in this release (deployment compare)", () => {
  const deploy = async (app: string, repo: string, revision: string, digest: string) => {
    Build.parse(
      (
        await alice
          .post(
            `/v1/applications/${app}/builds`,
            {
              repositoryId: repo,
              revision,
              source: 'api',
              externalId: `pipeline-${randomUUID()}`,
              name: 'release',
              status: 'succeeded',
              url: 'https://ci.example/acme/orders/1',
              startedAt: new Date(Date.now() - 60_000).toISOString(),
              finishedAt: new Date().toISOString(),
              artifacts: [{ name: 'orders', digest, kind: 'container' }],
            },
            h,
          )
          .expect(201)
      ).body,
    );
    return Deployment.parse(
      (
        await alice
          .post(
            `/v1/applications/${app}/deployments`,
            { environment: 'staging', revision, artifactDigest: digest },
            h,
          )
          .expect(201)
      ).body,
    );
  };
  const compare = async (id: string, base?: string) =>
    DeploymentComparison.parse(
      await compareApiRead(
        client(native.publicUrl, 'alice@alpha.test'),
        alice,
        `/v1/deployments/${id}/compare${base ? `?baseDeploymentId=${base}` : ''}`,
        h,
      ),
    );
  const ahead = (commits: string[], extra: Record<string, unknown> = {}) => ({
    status: 200,
    body: {
      status: 'ahead',
      ahead_by: commits.length,
      behind_by: 0,
      total_commits: commits.length,
      merge_base_commit: { sha: sha('a') },
      commits: commits.map((s) => ({ sha: s })),
      ...extra,
    },
  });

  it('says so when there is no live deployment to compare with', async () => {
    const first = await deploy(p.commerceApp, ids.repo!, sha('a'), dg('a'));
    ids.live = first.id;
    const c = await compare(first.id);
    expect(c).toMatchObject({
      base: null,
      baseSelection: 'environment_live',
      coverage: { noBase: true },
    });
    expect(c.range.status).toBe('unknown');
    expect(c.pullRequests.status).toBe('unknown');
    // Arrange: it went live (outcome recorded).
    await db.su.query(
      `UPDATE deployments SET status = 'approved', provider = 'none', promoted_by = requested_by, started_at = now() WHERE id = $1`,
      [first.id],
    );
    await db.su.query(`UPDATE deployments SET status = 'in_progress' WHERE id = $1`, [first.id]);
    await db.su.query(
      `UPDATE deployments SET status = 'succeeded', finished_at = now() WHERE id = $1`,
      [first.id],
    );
  });

  it('lists exactly the pull requests whose head or merge commit is in the range', async () => {
    const merged = await pullRequest(10, sha('d'), { state: 'merged', merge: sha('7') });
    const byHead = await pullRequest(11, sha('8'));
    await pullRequest(12, sha('e'), { state: 'merged', merge: sha('9') }); // outside the range
    const head = await deploy(p.commerceApp, ids.repo!, sha('8'), dg('8'));
    ids.candidate = head.id;
    github.compares.set(`${sha('a')}...${sha('8')}`, ahead([sha('7'), sha('8')]));
    const c = await compare(head.id);
    expect(c.base).toMatchObject({ deploymentId: ids.live, revision: sha('a') });
    expect(c.range).toEqual({
      status: 'known',
      value: {
        status: 'ahead',
        aheadBy: 2,
        behindBy: 0,
        mergeBaseSha: sha('a'),
        commits: [sha('7'), sha('8')],
      },
    });
    expect(c.coverage).toEqual({
      divergentHistory: false,
      truncated: false,
      providerUnavailable: false,
      noBase: false,
      differentRepositories: false,
    });
    expect(c.pullRequests.status).toBe('known');
    const prs = c.pullRequests.status === 'known' ? c.pullRequests.value : [];
    expect(prs.map((x) => [x.id, x.matchedBy])).toEqual([
      [merged, 'merge_commit_sha'],
      [byHead, 'head_sha'],
    ]);
    expect(prs[0]!.task).toMatchObject({ id: ids.task, title: 'Ship order export' });
    // The same, with the base named explicitly.
    expect((await compare(head.id, ids.live)).baseSelection).toBe('explicit');
  });

  it('flags a truncated range', async () => {
    const head = await deploy(p.commerceApp, ids.repo!, sha('b'), dg('b'));
    github.compares.set(`${sha('a')}...${sha('b')}`, {
      status: 200,
      total: 300,
      body: { status: 'ahead', ahead_by: 300, behind_by: 0, merge_base_commit: { sha: sha('a') } },
    });
    const c = await compare(head.id);
    expect(c.coverage.truncated).toBe(true);
    expect(c.range.status === 'known' && c.range.value.commits).toHaveLength(250);
  });

  it('compares exact commits in a local repository and identifies a missing revision', async () => {
    const owner = 'acme';
    const name = 'local-orders';
    const first = local.create(owner, name, { 'orders.txt': 'first' });
    const second = local.commit(owner, name, { 'orders.txt': 'second' });
    const repo = (
      await db.su.query<{ id: string }>(
        `INSERT INTO repositories (tenant_id,company_id,application_id,provider,owner_name,repo_name,source_system,source_uri,created_by)
       VALUES ($1,$2,$3,'local_git',$4,$5,'local_git',$6,$7) RETURNING id`,
        [p.tenant, p.company, p.commerceApp, owner, name, local.url(owner, name), ids.alice],
      )
    ).rows[0]!.id;
    const base = await deploy(p.commerceApp, repo, first, dg('2'));
    const head = await deploy(p.commerceApp, repo, second, dg('3'));
    expect((await compare(head.id, base.id)).range).toEqual({
      status: 'known',
      value: {
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        mergeBaseSha: first,
        commits: [second],
      },
    });
    const absent = await deploy(p.commerceApp, repo, sha('4'), dg('4'));
    expect((await compare(absent.id, base.id)).range).toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('does not know one of the two revisions'),
    });
    expect((await compare(head.id, ids.live)).coverage.differentRepositories).toBe(true);
  });

  it('flags divergent history', async () => {
    const head = await deploy(p.commerceApp, ids.repo!, sha('c'), dg('c'));
    github.compares.set(
      `${sha('a')}...${sha('c')}`,
      ahead([sha('c')], { status: 'diverged', behind_by: 2, ahead_by: 1 }),
    );
    const c = await compare(head.id);
    expect(c.coverage.divergentHistory).toBe(true);
    expect(c.range).toMatchObject({ status: 'known', value: { status: 'diverged', behindBy: 2 } });
  });

  it('a provider failure is unavailable, not an empty range', async () => {
    const head = await deploy(p.commerceApp, ids.repo!, sha('0'), dg('0'));
    github.compares.set(`${sha('a')}...${sha('0')}`, { status: 502 });
    const c = await compare(head.id);
    expect(c.coverage.providerUnavailable).toBe(true);
    expect(c.range.status).toBe('unknown');
    expect(c.pullRequests.status).toBe('unknown');
  });

  it('refuses a cross-application comparison and hides other tenants', async () => {
    const other = await deploy(p.analyticsApp, ids.analyticsRepo!, sha('f'), dg('f'));
    const rust = client(native.publicUrl, 'alice@alpha.test');
    const outsider = client(native.publicUrl, 'bob@beta.test');
    const r = await rust
      .get(`/v1/deployments/${ids.candidate}/compare?baseDeploymentId=${other.id}`, h)
      .expect(422);
    expect(r.body.code).toBe('not_comparable');
    await bob.get(`/v1/deployments/${ids.candidate}/compare`, bh).expect(404);
    await bob.get(`/v1/deployments/${ids.candidate}/compare`, h).expect(404);
    await outsider.get(`/v1/deployments/${ids.candidate}/compare`, bh).expect(404);
    await outsider.get(`/v1/deployments/${ids.candidate}/compare`, h).expect(404);
    const theirs = await rust
      .get(`/v1/deployments/${ids.candidate}/compare?baseDeploymentId=${randomUUID()}`, h)
      .expect(404);
    expect(theirs.body.code).toBe('not_found');
    await rust.get(`/v1/deployments/${ids.candidate}/compare?baseDeploymentId=nope`, h).expect(400);
    expect(bp.company).toBeTruthy();
  });
});
