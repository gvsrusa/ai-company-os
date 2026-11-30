import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  ChangeProposal,
  ChangeSimulation,
  ContractEvidence,
  InvitationCreated,
  PullRequestImpactCheck,
  PullRequestImpactCheckLatest,
} from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0066: a pull request impact check compares the candidate with the latest published
 * version AND with every distinct version an active registered consumer pins, within a bounded
 * budget; per-version results are recorded (migration 0052) and bound into merge evidence.
 *
 * GitHub is a local stand-in for its REST API (contents, pulls, merge). Everything else is real:
 * PostgreSQL with RLS, Keycloak tokens, the catalog's contract diff and registered consumers.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const versions: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const SPEC = 'specs/payments.json';

const github = {
  server: undefined as Server | undefined,
  url: '',
  files: new Map<string, string>(),
  prs: new Map<number, { head: string; state: 'open' | 'merged' }>(),
  merges: [] as number[],
};

type Doc = { info: { version: string }; paths: Record<string, unknown> };
/** v1: the orders fixture (two operations). */
const v1 = (): Doc => ordersV1() as Doc;
/** v2: one operation removed (breaking versus v1), plus `extra` added operations. */
const v2 = (extra = 0, version = '2.0.0'): Doc => {
  const d = v1();
  d.info.version = version;
  delete d.paths['/orders/{orderId}'];
  for (let n = 1; n <= extra; n++)
    d.paths[`/health/${n}`] = {
      get: { operationId: `health${n}`, responses: { '200': { description: 'OK' } } },
    };
  return d;
};

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const [path, query = ''] = (req.url ?? '').split('?') as [string, string?];
    const q = new URLSearchParams(query);
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && path === `/repos/acme/orders/contents/${SPEC}`) {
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
      const pr = /^\/repos\/acme\/orders\/pulls\/(\d+)(\/merge)?$/.exec(path);
      const n = Number(pr?.[1]);
      const cur = github.prs.get(n);
      if (!pr || !cur) return reply(404, { message: 'Not Found' });
      if (req.method === 'GET' && !pr[2])
        return reply(200, {
          number: n,
          html_url: `https://github.com/acme/orders/pull/${n}`,
          state: cur.state === 'open' ? 'open' : 'closed',
          merged_at: cur.state === 'merged' ? new Date().toISOString() : null,
          head: { ref: `feature-${n}`, sha: cur.head },
          base: { ref: 'main' },
        });
      if (req.method === 'PUT' && pr[2]) {
        const body = JSON.parse(raw) as { sha: string };
        if (body.sha !== cur.head) return reply(409, { message: 'Head branch was modified.' });
        cur.state = 'merged';
        github.merges.push(n);
        return reply(200, { sha: sha('c'), merged: true, message: 'merged' });
      }
      return reply(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetch, github.url),
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'impact-versions');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'impact-versions-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };

  // The checked interface: Payments on Commerce API, v1 published to staging and production.
  ids.iface = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/interfaces`,
        { slug: 'payments', name: 'Payments API' },
        h,
      )
      .expect(201)
  ).body.id;
  versions['1.0.0'] = (
    await alice
      .post(
        `/v1/interfaces/${ids.iface}/versions`,
        {
          semanticVersion: '1.0.0',
          environments: ['staging', 'production'],
          requiredScopes: [],
          contract: v1(),
        },
        h,
      )
      .expect(201)
  ).body.id;
  // Analytics runs v1 in production.
  await alice
    .post(
      `/v1/applications/${p.analyticsApp}/dependencies`,
      { interfaceVersionId: versions['1.0.0'], environment: 'production' },
      h,
    )
    .expect(201);
  // v2 removes an operation: a breaking change, proposed by carol and approved by alice.
  const proposal = ChangeProposal.parse(
    (
      await carol
        .post(
          `/v1/interfaces/${ids.iface}/change-proposals`,
          { semanticVersion: '2.0.0', contract: v2() },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice
    .post(
      `/v1/change-proposals/${proposal.id}/decision`,
      { decision: 'approved', reason: 'Analytics migrates later.' },
      { ...h, 'If-Match': `"${proposal.version}"` },
    )
    .expect(200);
  versions['2.0.0'] = (
    await alice
      .post(
        `/v1/interfaces/${ids.iface}/versions`,
        {
          semanticVersion: '2.0.0',
          environments: ['staging', 'production'],
          requiredScopes: [],
          contract: v2(),
          changeProposalId: proposal.id,
        },
        h,
      )
      .expect(201)
  ).body.id;

  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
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
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', default_branch = 'main', observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection],
  );
  await alice
    .patch(`/v1/interfaces/${ids.iface}`, { sourceRepositoryId: ids.repo, sourcePath: SPEC }, h)
    .expect(200);
  await alice
    .put(
      `/v1/repositories/${ids.repo}/merge-policy`,
      { requireContractEvidence: true },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  ids.task = (
    await alice
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        { title: 'Ship payments', repositoryId: ids.repo },
        h,
      )
      .expect(201)
  ).body.id;
  const agent = await db.su.query<{ id: string }>(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'versions-agent','Versions','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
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
  await api?.close();
  await db?.drop();
  await new Promise((r) => github.server?.close(r));
  if (ids.secretVar) Reflect.deleteProperty(process.env, ids.secretVar);
});

const openPr = async (n: number, head: string, contract: unknown) => {
  github.prs.set(n, { head, state: 'open' });
  github.files.set(`${head}:${SPEC}`, JSON.stringify(contract));
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'main',$10,'open',now()) RETURNING id`,
      [
        p.tenant,
        p.company,
        ids.repo,
        ids.task,
        ids.run,
        n,
        `https://github.com/acme/orders/pull/${n}`,
        `feature-${n}`,
        head,
        sha('f'),
      ],
    )
  ).rows[0]!.id;
};
const check = async (prId: string, head: string) =>
  PullRequestImpactCheck.parse(
    (
      await alice
        .post(`/v1/pull-requests/${prId}/impact-checks`, { expectedHeadSha: head }, h)
        .expect(201)
    ).body,
  );
const ask = (prId: string) =>
  alice.post(
    `/v1/companies/${p.company}/approval-requests`,
    { action: 'pull_request.merge', target: { pullRequestId: prId }, reason: 'Reviewed.' },
    h,
  );
const get = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body);
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const evidence = async (prId: string) =>
  ContractEvidence.parse(
    (await alice.get(`/v1/pull-requests/${prId}/contract-evidence`, h).expect(200)).body,
  );
const pin = (version: string, environment: string) =>
  alice
    .post(
      `/v1/applications/${p.analyticsApp}/dependencies`,
      { interfaceVersionId: versions[version], environment },
      h,
    )
    .expect(201);
const publish = async (semver: string, contract: unknown) => {
  versions[semver] = (
    await alice
      .post(
        `/v1/interfaces/${ids.iface}/versions`,
        { semanticVersion: semver, environments: ['staging', 'production'], contract },
        h,
      )
      .expect(201)
  ).body.id;
};

describe('impact checks against every pinned version (ADR-0066)', () => {
  it('a candidate compatible with v2 but breaking a production v1 consumer is breaking, with that consumer listed', async () => {
    // A change simulation reports the same per-version comparison.
    const sim = ChangeSimulation.parse(
      (
        await alice
          .post(`/v1/interfaces/${ids.iface}/change-simulations`, { contract: v2(1, '2.1.0') }, h)
          .expect(200)
      ).body,
    );
    expect(sim.compatibility).toBe('compatible'); // versus the latest only
    expect(sim.worstAcrossVersions).toBe('breaking');

    const prId = await openPr(1, sha('1'), v2(1, '2.1.0'));
    const c = await check(prId, sha('1'));
    expect(c).toMatchObject({
      status: 'complete',
      compatibility: 'breaking',
      environments: ['production'],
      stale: false,
    });
    const i = c.interfaces[0]!;
    expect(i.baselineSemanticVersion).toBe('2.0.0');
    expect(i.compatibility).toBe('breaking');
    expect(i.versions).toHaveLength(2);
    expect(i.versions![0]).toMatchObject({
      versionId: versions['2.0.0'],
      latest: true,
      compatibility: 'compatible',
      reason: null,
      consumers: [],
    });
    expect(i.versions![1]).toMatchObject({
      versionId: versions['1.0.0'],
      semanticVersion: '1.0.0',
      latest: false,
      compatibility: 'breaking',
      reason: null,
      consumers: [
        {
          consumerApplicationId: p.analyticsApp,
          consumerName: 'Analytics Service',
          environment: 'production',
        },
      ],
    });
    expect(i.versions![1]!.digest).toMatch(/^sha256:/);
    expect(i.versions![1]!.findings.some((f) => f.severity === 'breaking')).toBe(true);
    // Not clean: a protected merge needs an exception for this exact check.
    expect(await evidence(prId)).toMatchObject({
      state: 'exception_required',
      check: {
        id: c.id,
        versions: [{ latest: true }, { interfaceName: 'Payments API', compatibility: 'breaking' }],
      },
    });
    // Another tenant sees neither the check nor the evidence.
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/pull-requests/${prId}/impact-checks/latest`, bh)
      .expect(404);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/pull-requests/${prId}/contract-evidence`, bh)
      .expect(404);
    await bob
      .post(`/v1/pull-requests/${prId}/impact-checks`, { expectedHeadSha: sha('1') }, bh)
      .expect(404);
    await bob
      .post(`/v1/interfaces/${ids.iface}/change-simulations`, { contract: v2(1, '2.1.0') }, bh)
      .expect(404);
  });

  it('a consumer that changes its pin after approval makes the bound evidence stale', async () => {
    const prId = await openPr(2, sha('2'), v2(1, '2.1.0'));
    const c = await check(prId, sha('2'));
    expect(c.compatibility).toBe('breaking');
    await alice
      .post(
        `/v1/pull-requests/${prId}/impact-checks/${c.id}/exception`,
        { reason: 'Analytics moves to v2 before release.' },
        h,
      )
      .expect(201);
    const req = ApprovalRequest.parse((await ask(prId).expect(201)).body);
    expect(req.target.contractEvidence).toMatchObject({ checkId: c.id });
    await carol
      .post(
        `/v1/approval-requests/${req.id}/decisions`,
        { decision: 'approve', reason: 'ok' },
        ifm((await get(req.id)).version),
      )
      .expect(200);
    // Analytics moves its production pin from v1 to v2.
    await db.su.query(
      `UPDATE dependency_edges SET retired_at = now() WHERE consumer_application_id = $1 AND interface_version_id = $2`,
      [p.analyticsApp, versions['1.0.0']],
    );
    await pin('2.0.0', 'production');
    const bound = ContractEvidence.parse(
      (await alice.get(`/v1/approval-requests/${req.id}/contract-evidence`, h).expect(200)).body,
    );
    expect(bound.state).toBe('stale');
    expect(bound.staleReasons).toEqual(
      expect.arrayContaining(['consumers_changed', 'versions_changed']),
    );
    const x = await alice
      .post(`/v1/approval-requests/${req.id}/execute`, {}, ifm((await get(req.id)).version))
      .expect(409);
    expect(x.body.code).toBe('contract_evidence_stale');
    expect(x.body.detail).toContain('versions changed');
    expect((await get(req.id)).status).toBe('failed');
    expect(github.merges).not.toContain(2);
    // A fresh check now compares only v2, which the candidate keeps: clean.
    const fresh = await check(prId, sha('2'));
    expect(fresh).toMatchObject({ status: 'complete', compatibility: 'compatible' });
    expect(fresh.interfaces[0]!.versions).toEqual([
      expect.objectContaining({
        versionId: versions['2.0.0'],
        latest: true,
        compatibility: 'compatible',
        consumers: [expect.objectContaining({ environment: 'production' })],
      }),
    ]);
  });

  it('a check recorded without per-version results requires a fresh check for a protected merge', async () => {
    const prId = await openPr(3, sha('3'), v2(1, '2.1.0'));
    const fresh = await check(prId, sha('3'));
    // The same check as recorded before migration 0052 (no per-version results).
    await db.su.query(
      `INSERT INTO pull_request_impact_checks (tenant_id, company_id, pull_request_id, application_id, head_sha, status, compatibility, results, environments, coverage_note, requested_by, created_at)
       SELECT tenant_id, company_id, pull_request_id, application_id, head_sha, status, compatibility, results, environments, coverage_note, requested_by, now()
         FROM pull_request_impact_checks WHERE id = $1`,
      [fresh.id],
    );
    const latest = PullRequestImpactCheckLatest.parse(
      await compareApiRead(
        client(native.publicUrl, 'alice@alpha.test'),
        alice,
        `/v1/pull-requests/${prId}/impact-checks/latest`,
        h,
      ),
    );
    expect(latest.check).toMatchObject({ stale: true, staleReasons: ['versions_not_checked'] });
    expect(latest.check!.interfaces[0]!.versions).toBeNull();
    expect(await evidence(prId)).toMatchObject({
      state: 'stale',
      staleReasons: ['versions_not_checked'],
      check: { versions: null },
    });
    const r = await ask(prId).expect(409);
    expect(r.body.code).toBe('contract_evidence_stale');
    expect(r.body.detail).toContain('versions not checked');
    await check(prId, sha('3'));
    await ask(prId).expect(201);
  });

  it('when the comparison budget is used up, the remaining versions are unknown, never compatible', async () => {
    // Four more versions, each adding an operation (compatible), all pinned in staging.
    for (let n = 1; n <= 4; n++) await publish(`2.${n}.0`, v2(n, `2.${n}.0`));
    await publish('2.5.0', v2(5, '2.5.0'));
    for (let n = 1; n <= 4; n++) await pin(`2.${n}.0`, 'staging');
    // Pinned (not latest): 2.0.0 (production), 2.4.0, 2.3.0, 2.2.0, 2.1.0 (staging). At most
    // four are compared; the production pin goes first, then the newest.
    const prId = await openPr(4, sha('4'), v2(5, '2.6.0'));
    const c = await check(prId, sha('4'));
    expect(c).toMatchObject({ status: 'partial', compatibility: 'unknown' });
    const vs = c.interfaces[0]!.versions!;
    expect(vs.map((v) => v.semanticVersion)).toEqual([
      '2.5.0',
      '2.0.0',
      '2.4.0',
      '2.3.0',
      '2.2.0',
      '2.1.0',
    ]);
    expect(vs.slice(0, 5).every((v) => v.compatibility === 'compatible' && !v.reason)).toBe(true);
    expect(vs[5]).toMatchObject({
      compatibility: 'unknown',
      reason: 'comparison_limit',
      consumers: [expect.objectContaining({ environment: 'staging' })],
    });
    expect(c.environments).toEqual(['staging']);
    expect(await evidence(prId)).toMatchObject({ state: 'exception_required' });
  });
});
