import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  InvitationCreated,
  PullRequest,
  RepositoryCheckPolicy,
  RequiredChecksState,
} from '@aicos/contracts';
import { createDb, withRunTx } from '@aicos/database';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import type { WorkEnvelope } from '@aicos/agent-runtime';
import { requestPullRequestMerge } from '../../apps/worker/src/approvals.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { pgUrl } from '../support/env.js';

/**
 * ADR-0079: required named CI checks per repository before merge, evaluated in the shared
 * merge-target builder for a person's (API) and an agent's (worker, as its run) request, bound
 * to the approval (policy version and digest, qualifying run ids), and re-evaluated at the
 * decision (stored read) and at execution (a fresh provider read before the merge call).
 *
 * GitHub is a local stand-in (pulls, check runs, merge) that records every call; everything
 * else is real: PostgreSQL with RLS, Keycloak tokens, the worker role.
 */
let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeAlice: ApiClient;
let alice: ApiClient; // owner (requests, executes)
let carol: ApiClient; // admin (approves)
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);

const ACTIONS = { id: 15368, slug: 'github-actions' };
const OTHER = { id: 777, slug: 'other-ci' };
interface Run {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app: { id: number; slug: string };
  started_at: string;
}
let runSeq = 1000;
let clock = Date.parse('2026-11-28T09:00:00Z');
/** A check run; each call is newer than the last (a rerun outranks earlier runs). */
const ci = (
  name: string,
  conclusion: string | null = 'success',
  app = ACTIONS,
  status = conclusion === null ? 'in_progress' : 'completed',
): Run => {
  runSeq += 1;
  clock += 60_000;
  return { id: runSeq, name, status, conclusion, app, started_at: new Date(clock).toISOString() };
};

const github = {
  server: undefined as Server | undefined,
  url: '',
  prs: new Map<number, { head: string; base: string; state: 'open' | 'merged' }>(),
  /** Check runs by commit; `total` overrides total_count (a listing short of its total). */
  checks: new Map<string, { runs: Run[]; total?: number }>(),
  merges: [] as number[],
  /** Every call, as "METHOD path". */
  calls: [] as string[],
};
const checkReads = (head: string) =>
  github.calls.filter((c) => c === `GET /repos/acme/orders/commits/${head}/check-runs`).length;
const prCalls = (n: number) =>
  github.calls.filter((c) => c.includes(`/repos/acme/orders/pulls/${n}`)).length;

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const [path, query = ''] = (req.url ?? '').split('?') as [string, string?];
    github.calls.push(`${req.method} ${path}`);
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const cr = /^\/repos\/acme\/orders\/commits\/([0-9a-f]{40})\/check-runs$/.exec(path);
      if (req.method === 'GET' && cr) {
        const c = github.checks.get(cr[1]!) ?? { runs: [] };
        const page = Number(new URLSearchParams(query).get('page') ?? '1');
        return reply(200, {
          total_count: c.total ?? c.runs.length,
          check_runs: (page === 1 ? c.runs : []).map((r) => ({ ...r, head_sha: cr[1] })),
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
          base: { ref: cur.base },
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
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetch, github.url),
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'required-checks');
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
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'required-checks-other') };

  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  native = await startNative(db.runtimeUrl, transport.env);
  nativeAlice = client(native.publicUrl, 'alice@alpha.test');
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
  ids.task = (
    await alice
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        { title: 'Ship order export', repositoryId: ids.repo },
        h,
      )
      .expect(201)
  ).body.id;
  ids.agent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'checks-agent','Merger','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [p.tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;
  ids.run = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'running' FROM tasks t WHERE t.id = $1 RETURNING id`,
      [ids.task, ids.agent, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
    )
  ).rows[0]!.id;
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  await new Promise((r) => github.server?.close(r));
  if (ids.secretVar) Reflect.deleteProperty(process.env, ids.secretVar);
});

let prSeq = 0;
/** An open pull request at `head` with `runs`, tracked and read once (a refresh). */
const prWith = async (head: string, runs: Run[], total?: number) => {
  prSeq += 1;
  const n = prSeq;
  github.prs.set(n, { head, base: 'main', state: 'open' });
  github.checks.set(head, { runs, ...(total === undefined ? {} : { total }) });
  const id = (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'main',$10,'open',now() - interval '1 minute') RETURNING id`,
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
  await refresh(id);
  return { id, n, head };
};
const refresh = async (id: string) =>
  PullRequest.parse((await alice.post(`/v1/pull-requests/${id}/refresh`, {}, h).expect(200)).body);
const policyUrl = () => `/v1/repositories/${ids.repo}/required-checks`;
const policy = async (as: ApiClient = alice) =>
  RepositoryCheckPolicy.parse((await as.get(policyUrl(), h).expect(200)).body);
const putPolicy = async (requiredChecks: { name: string; appId: string | null }[]) =>
  nativeAlice
    .put(policyUrl(), { requiredChecks }, { ...h, 'If-Match': `"${(await policy()).version}"` })
    .expect(200);
const ask = (prId: string) =>
  alice
    .at(native.publicUrl)
    .post(
      `/v1/companies/${p.company}/approval-requests`,
      { action: 'pull_request.merge', target: { pullRequestId: prId }, reason: 'Reviewed.' },
      h,
    );
const get = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body);
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const decide = async (id: string) =>
  carol
    .at(native.publicUrl)
    .post(
      `/v1/approval-requests/${id}/decisions`,
      { decision: 'approve', reason: 'ok' },
      ifm((await get(id)).version),
    );
const execute = async (id: string) =>
  alice
    .at(native.publicUrl)
    .post(`/v1/approval-requests/${id}/execute`, {}, ifm((await get(id)).version));
const state = async (id: string, as: ApiClient = alice, headers = h) => {
  const path = `/v1/approval-requests/${id}/required-checks`;
  const original = await as.get(path, headers).expect(200);
  const rust = await nativeAlice.get(path, headers).expect(200);
  expect(rust.text).toBe(original.text);
  expect(rust.headers.etag).toBe(original.headers.etag);
  return RequiredChecksState.parse(rust.body);
};
/** A pending request, approved by carol. */
const approved = async (prId: string) => {
  const r = ApprovalRequest.parse((await ask(prId).expect(201)).body);
  expect((await decide(r.id)).status).toBe(200);
  return r;
};

async function agentAsks(n: number) {
  const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 1 });
  try {
    return await withRunTx(wdb, { tenantId: p.tenant, runId: ids.run! }, (trx) =>
      requestPullRequestMerge(
        trx,
        { tenantId: p.tenant, runId: ids.run!, exp: 0 } as WorkEnvelope,
        { company_id: p.company, task_id: ids.task!, agent_id: ids.agent!, correlation_id: null },
        { pullRequestNumber: n, reason: 'Ready to ship.' },
      ),
    );
  } finally {
    await wdb.destroy();
  }
}
const requestsFor = async (prId: string) =>
  (
    await db.su.query<{ id: string; target: Record<string, unknown>; target_digest: string }>(
      `SELECT id, target, target_digest FROM approval_requests WHERE target->>'pullRequestId' = $1 ORDER BY created_at`,
      [prId],
    )
  ).rows;

/** The policy every case below runs under: integration (Actions) and lint (whoever runs it). */
const REQUIRED = [
  { name: 'integration', appId: String(ACTIONS.id) },
  { name: 'lint', appId: null },
];
/** A head whose required checks all passed, with unrelated CI around them. */
const green = () => [ci('lint'), ci('integration'), ci('e2e')];

describe('required-check policy (ADR-0079)', () => {
  it('is configured from observed checks, by owners and admins, versioned and tenant-scoped', async () => {
    const empty = await policy();
    expect(empty).toMatchObject({ requiredChecks: [], version: 0, observed: [] });
    // Observations come from tracked pull requests' reads, with the producing app.
    await prWith(sha('0'), [
      ci('lint'),
      ci('integration'),
      ci('build', 'success', ACTIONS),
      ci('build', 'success', OTHER),
    ]);
    const seen = await policy(dave);
    expect(await policy(nativeAlice)).toEqual(seen);
    expect(seen.observed.map((o) => `${o.name}/${o.appSlug}`)).toEqual([
      'build/github-actions',
      'build/other-ci',
      'integration/github-actions',
      'lint/github-actions',
    ]);
    const put = (body: unknown, headers = ifm(0), as: ApiClient = nativeAlice) =>
      as.put(policyUrl(), body, headers);
    // A name never observed, an unpinned colliding name, a duplicate, an extra field.
    const unobserved = await put({ requiredChecks: [{ name: 'deploy', appId: null }] }).expect(400);
    expect(unobserved.body.errors[0].path).toBe('requiredChecks.0');
    const collide = await put({ requiredChecks: [{ name: 'build', appId: null }] }).expect(400);
    expect(collide.body.errors[0]).toMatchObject({ path: 'requiredChecks.0.appId' });
    expect(collide.body.errors[0].message).toContain('github-actions, other-ci');
    await put({ requiredChecks: [{ name: 'lint', appId: '999' }] }).expect(400);
    await put({
      requiredChecks: [
        { name: 'lint', appId: null },
        { name: 'lint', appId: null },
      ],
    }).expect(400);
    await put({ requiredChecks: [], extra: 1 }).expect(400);
    // Wrong role, other tenant, no If-Match, stale version.
    await put({ requiredChecks: REQUIRED }, ifm(0), dave).expect(403);
    await bob.get(policyUrl(), bh).expect(404);
    await put({ requiredChecks: REQUIRED }, { ...bh, 'If-Match': '"0"' }, bob).expect(404);
    expect((await put({ requiredChecks: REQUIRED }, h).expect(428)).body.code).toBe(
      'precondition_required',
    );
    await put({ requiredChecks: REQUIRED }, ifm(3)).expect(412);
    for (const invalid of [
      null,
      { requiredChecks: [1, { name: '', appId: '0', typo: true }] },
      { requiredChecks: Array(26).fill({ name: 'test', appId: null }) },
    ]) {
      const headers = { ...ifm(0), 'X-Request-Id': randomUUID() };
      const [a, b] = await Promise.all([
        put(invalid, headers, alice),
        put(invalid, headers, nativeAlice),
      ]);
      expect(b.status).toBe(a.status);
      expect(b.body).toEqual(a.body);
    }
    const stored = await put({ requiredChecks: REQUIRED }).expect(200);
    expect(stored.headers.etag).toBe('"1"');
    expect(RepositoryCheckPolicy.parse(stored.body).requiredChecks).toEqual([
      { name: 'integration', appId: '15368', appSlug: 'github-actions' },
      { name: 'lint', appId: null, appSlug: 'github-actions' },
    ]);
    // A second writer holding the old version loses.
    expect((await put({ requiredChecks: [] }, ifm(0)).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    const audit = await db.su.query(
      `SELECT 1 FROM audit_events WHERE action = 'repository.required_checks_updated' AND resource_id = $1`,
      [ids.repo],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('RLS: another tenant sees no policy; the worker reads only its run company', async () => {
    const other = await asRuntime(
      db.runtimeUrl,
      { userId: ids.bob!, tenantId: bh['X-Tenant-Id']! },
      (c) => c.query(`SELECT count(*)::int AS n FROM repository_check_policies`),
    );
    expect(other.rows[0].n).toBe(0);
    const own = await asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: p.tenant }, (c) =>
      c.query(`SELECT count(*)::int AS n FROM repository_check_policies`),
    );
    expect(own.rows[0].n).toBe(1);
    // The runtime role cannot write as someone else, and members cannot write at all.
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: p.tenant }, (c) =>
        c.query(`UPDATE repository_check_policies SET updated_by = $1`, [randomUUID()]),
      ),
    ).rejects.toThrow(/row-level security/);
    const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 1 });
    try {
      const mine = await withRunTx(wdb, { tenantId: p.tenant, runId: ids.run! }, (trx) =>
        trx.selectFrom('repository_check_policies').select('repository_id').execute(),
      );
      expect(mine).toHaveLength(1);
      const foreign = await withRunTx(wdb, { tenantId: randomUUID(), runId: ids.run! }, (trx) =>
        trx.selectFrom('repository_check_policies').select('repository_id').execute(),
      );
      expect(foreign).toHaveLength(0);
    } finally {
      await wdb.destroy();
    }
  });
});

describe('required checks bind and gate both merge request paths (ADR-0079)', () => {
  it('all required checks passing: the same binding for people and agents, merged after a fresh read', async () => {
    const runs = green();
    const pr = await prWith(sha('1'), runs);
    const human = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    expect(human.target.contractEvidence).toBeUndefined();
    expect(human.target.requiredChecks).toEqual({
      policyVersion: 1,
      policyDigest: expect.stringMatching(/^sha256:/),
      runs: [
        { name: 'integration', appId: '15368', checkRunId: String(runs[1]!.id) },
        { name: 'lint', appId: null, checkRunId: String(runs[0]!.id) },
      ],
    });
    // The agent's request is the same target (same digest), so it collides with the open one.
    await expect(agentAsks(pr.n)).rejects.toThrow(/already open/);
    await alice
      .post(
        `/v1/approval-requests/${human.id}/revoke`,
        { reason: 'Agent asks.' },
        ifm(human.version),
      )
      .expect(200);
    await agentAsks(pr.n);
    const rows = await requestsFor(pr.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.target).toEqual(human.target);
    expect(rows[1]!.target_digest).toBe(human.targetDigest);

    expect((await decide(rows[1]!.id)).status).toBe(200);
    const shown = await state(rows[1]!.id);
    expect(shown).toMatchObject({ required: true, state: 'met', boundPolicyVersion: 1 });
    expect(shown.checks.map((c) => [c.name, c.result, c.boundCheckRunId === c.checkRunId])).toEqual(
      [
        ['integration', 'passed', true],
        ['lint', 'passed', true],
      ],
    );
    const reads = checkReads(pr.head);
    const done = await execute(rows[1]!.id);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(checkReads(pr.head)).toBe(reads + 1); // the fresh read before merging
    expect(github.merges).toEqual([pr.n]);
  });

  const refusedBoth = async (pr: { id: string; n: number }, pattern: RegExp) => {
    const r = await ask(pr.id).expect(409);
    expect(r.body.code).toBe('required_checks_unmet');
    expect(r.body.detail).toMatch(pattern);
    await expect(agentAsks(pr.n)).rejects.toThrow(/^required_checks_unmet: /);
    await expect(agentAsks(pr.n)).rejects.toThrow(pattern);
    expect(await requestsFor(pr.id)).toHaveLength(0);
    expect(github.merges).not.toContain(pr.n);
  };

  it('one required check missing while unrelated CI is green: refused on both paths', async () => {
    const pr = await prWith(sha('2'), [ci('lint'), ci('e2e'), ci('unit')]);
    expect((await refresh(pr.id)).checksStatus).toBe('success');
    await refusedBoth(pr, /"integration" \(github-actions\) did not run/);
  });

  it('a same-name check from another app does not satisfy a pinned requirement', async () => {
    const pr = await prWith(sha('3'), [ci('lint'), ci('integration', 'success', OTHER)]);
    await refusedBoth(pr, /"integration" \(github-actions\) did not run/);
  });

  it('a skipped required check is not a success', async () => {
    const pr = await prWith(sha('4'), [ci('lint'), ci('integration', 'skipped')]);
    await refusedBoth(pr, /"integration" \(github-actions\) did not pass \(skipped\)/);
  });

  it('a partial read of the head cannot establish success; at execution it leaves the request approved', async () => {
    // GitHub reports three runs and lists two: a truncated read.
    const pr = await prWith(sha('5'), green().slice(0, 2), 3);
    await refusedBoth(pr, /partial \(truncated\)/);
    // Complete now: requested and approved; then the listing turns partial at execution.
    github.checks.set(pr.head, { runs: github.checks.get(pr.head)!.runs });
    await refresh(pr.id);
    const r = await approved(pr.id);
    github.checks.get(pr.head)!.total = 3;
    const x = await execute(r.id);
    expect(x.status).toBe(409);
    expect(x.body.code).toBe('required_checks_unmet');
    expect((await get(r.id)).status).toBe('approved');
    expect(github.merges).not.toContain(pr.n);
    // A complete read again: executed.
    delete github.checks.get(pr.head)!.total;
    expect((await execute(r.id)).status).toBe(200);
    expect(github.merges).toContain(pr.n);
  });

  for (const [what, rerun] of [
    ['pending', () => ci('integration', null)],
    ['failed', () => ci('integration', 'failure')],
  ] as const)
    it(`a newer ${what} rerun after approval fails the execution without a merge call`, async () => {
      const pr = await prWith(sha(what === 'pending' ? '6' : '7'), green());
      const r = await approved(pr.id);
      github.checks.get(pr.head)!.runs.push(rerun());
      const x = await execute(r.id);
      expect(x.status).toBe(409);
      expect(x.body.code).toBe('required_checks_stale');
      expect(x.body.detail).toContain('A newer run of "integration"');
      const after = await get(r.id);
      expect(after.status).toBe('failed');
      expect(github.merges).not.toContain(pr.n);
    });

  it('a newer rerun seen by a refresh refuses the decision', async () => {
    const pr = await prWith(sha('8'), green());
    const r = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    github.checks.get(pr.head)!.runs.push(ci('lint', 'failure'));
    await refresh(pr.id);
    const d = await decide(r.id);
    expect(d.status).toBe(409);
    expect(d.body.code).toBe('required_checks_stale');
    const shown = await state(r.id);
    expect(shown.state).toBe('stale');
    expect(shown.staleReasons).toEqual(['run_changed']);
    expect(shown.checks.find((c) => c.name === 'lint')).toMatchObject({
      result: 'not_passed',
      conclusion: 'failure',
    });
  });

  it('a changed head refuses the decision and the execution, without a merge call', async () => {
    const pr = await prWith(sha('9'), green());
    const r = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    // Force-pushed, read again: the stored read is of another head.
    github.prs.get(pr.n)!.head = sha('d');
    github.checks.set(sha('d'), { runs: green() });
    await refresh(pr.id);
    const d = await decide(r.id);
    expect(d.status).toBe(409);
    expect(d.body.code).toBe('required_checks_stale');
    expect((await state(r.id)).staleReasons).toEqual(['head_changed']);
    // Approved before the push instead: execution compares the live head and stops.
    const pr2 = await prWith(sha('a'), green());
    const r2 = await approved(pr2.id);
    github.prs.get(pr2.n)!.head = sha('e');
    const x = await execute(r2.id);
    expect(x.status).toBe(409);
    expect(x.body.detail).toContain('head changed');
    expect(github.merges).not.toContain(pr2.n);
  });

  it('an edited policy after approval fails the execution before any GitHub call', async () => {
    const pr = await prWith(sha('b'), [...green(), ci('build', 'success', OTHER)]);
    const r = await approved(pr.id);
    await putPolicy([...REQUIRED, { name: 'e2e', appId: null }]);
    const calls = prCalls(pr.n);
    const reads = checkReads(pr.head);
    const x = await execute(r.id);
    expect(x.status).toBe(409);
    expect(x.body.code).toBe('required_checks_stale');
    expect(x.body.detail).toContain('changed after this request was raised');
    expect((await get(r.id)).status).toBe('failed');
    expect(prCalls(pr.n)).toBe(calls);
    expect(checkReads(pr.head)).toBe(reads);
    expect(github.merges).not.toContain(pr.n);
  });

  it('the approval state is tenant-scoped', async () => {
    const pr = await prWith(sha('c'), green());
    const r = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    await bob.get(`/v1/approval-requests/${r.id}/required-checks`, bh).expect(404);
    expect((await state(r.id, dave)).state).toBe('met');
  });

  it('an empty policy preserves current behaviour: no binding, no check read before merge', async () => {
    await putPolicy([]);
    const pr = await prWith('f'.repeat(39) + '1', [ci('lint', 'failure')]);
    const r = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    expect(r.target.requiredChecks).toBeUndefined();
    expect((await state(r.id)).state).toBe('not_required');
    expect((await decide(r.id)).status).toBe(200);
    const reads = checkReads(pr.head);
    expect((await execute(r.id)).status).toBe(200);
    expect(checkReads(pr.head)).toBe(reads);
    expect(github.merges).toContain(pr.n);
  });
});
