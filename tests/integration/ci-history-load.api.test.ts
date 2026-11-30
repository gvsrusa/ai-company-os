import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BuildList, CiHistoryLoadList, CiHistoryLoadResult, Deployment } from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Load CI history of a recorded build or deployment (ADR-0091). GitHub lists only a run's latest
 * attempt; earlier attempts are read through the per-attempt lookup, within a request budget,
 * accepted only for exactly the asked repository, run, attempt and revision, and a missing one
 * stays a visible gap. GitHub is a local stand-in for its REST API; PostgreSQL (RLS) and
 * Keycloak are real.
 */
let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeAlice: ApiClient;
let alice: ApiClient; // owner
let dave: ApiClient; // member (no integration.manage)
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
/** Head of a tracked pull request (inside the 20-PR discovery window). */
const TRACKED = sha('1');
/** A release revision no tracked pull request names any more (outside the window). */
const OLD = sha('a');
/** Revisions for the budget, error and concurrency cases. */
const BUSY = sha('b');
const ODD = sha('c');
const RACE = sha('d');

type Run = Record<string, unknown>;
const run = (id: number, attempt: number, head: string, extra: Run = {}): Run => ({
  id,
  run_attempt: attempt,
  name: 'ci',
  head_sha: head,
  status: 'completed',
  conclusion: 'success',
  html_url: `https://github.com/acme/orders/actions/runs/${id}/attempts/${attempt}`,
  repository: { full_name: 'acme/orders' },
  ...extra,
});
/** Answer of the per-attempt lookup: a run object, or an HTTP status (with headers). */
type Answer = Run | { status: number; headers?: Record<string, string> };
const github = {
  server: undefined as Server | undefined,
  url: '',
  listings: new Map<string, Run[]>(),
  attempts: new Map<string, Answer>(),
  requests: [] as string[],
};

const load = async (path: string, status = 200, c: ApiClient = alice) =>
  (await c.at(native.publicUrl).post(path, {}, h).expect(status)).body;
const loadBuild = async (buildId: string) =>
  CiHistoryLoadResult.parse(await load(`/v1/builds/${buildId}/ci-history`));
const loadDeployment = async (deploymentId: string) =>
  CiHistoryLoadResult.parse(await load(`/v1/deployments/${deploymentId}/ci-history`));
const builds = async () =>
  BuildList.parse(
    await compareApiRead(nativeAlice, alice, `/v1/applications/${p.commerceApp}/builds`, h),
  );
const ofRun = async (runId: string) =>
  (await builds()).items
    .filter((b) => b.externalId === runId)
    .sort((a, b) => (a.runAttempt ?? 0) - (b.runAttempt ?? 0));
const outcome = (r: { attempts: { runId: string; attempt: number; outcome: string }[] }) =>
  r.attempts.map((a) => `${a.runId}:${a.attempt}:${a.outcome}`);
const lookups = () => github.requests.filter((r) => r.startsWith('attempt:'));

async function pullRequest(head: string, n: number) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
    [ids.task, ids.agent, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
  );
  await db.su.query(
    `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6::int,$7,$8,$9,'main',$10,'open',now(), now() + make_interval(secs => $6::int))`,
    [
      p.tenant,
      p.company,
      ids.repo,
      ids.task,
      r.rows[0]!.id,
      n,
      `https://github.com/acme/orders/pull/${n}`,
      `branch-${n}`,
      head,
      sha('f'),
    ],
  );
}

/** A build of the revision with an artifact, and a staging deployment of it (the release). */
async function release(revision: string, digestChar: string) {
  const b = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/builds`,
        {
          repositoryId: ids.repo,
          revision,
          source: 'api',
          status: 'succeeded',
          startedAt: '2026-11-20T08:00:00Z',
          finishedAt: '2026-11-20T08:10:00Z',
          artifacts: [
            { name: 'orders', digest: `sha256:${digestChar.repeat(64)}`, kind: 'container' },
          ],
        },
        h,
      )
      .expect(201)
  ).body as { id: string; artifacts: { id: string }[] };
  const d = Deployment.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/deployments`,
          {
            environment: 'staging',
            revision,
            artifactDigest: `sha256:${digestChar.repeat(64)}`,
          },
          h,
        )
        .expect(201)
    ).body,
  );
  return { build: b.id, artifact: b.artifacts[0]!.id, deployment: d };
}

beforeAll(async () => {
  const serve: RequestListener = (req, res) => {
    const u = new URL(req.url ?? '', 'http://x');
    const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && u.pathname === '/repos/acme/orders/actions/runs') {
      const head = u.searchParams.get('head_sha') ?? '';
      github.requests.push(`list:${head.slice(0, 1)}`);
      const runs = github.listings.get(head) ?? [];
      return setTimeout(() => reply(200, { total_count: runs.length, workflow_runs: runs }), 10);
    }
    const m = /^\/repos\/acme\/orders\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(u.pathname);
    if (req.method === 'GET' && m) {
      github.requests.push(`attempt:${m[1]}:${m[2]}`);
      const a = github.attempts.get(`${m[1]}:${m[2]}`);
      if (!a) return reply(404, { message: 'Not Found' });
      if ('status' in a && typeof a.status === 'number' && !('id' in a))
        return reply(a.status, { message: 'API rate limit exceeded' }, a.headers ?? {});
      return setTimeout(() => reply(200, a), 20);
    }
    return reply(404, { message: 'Not Found' });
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
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'ci-history');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const inv = (
    await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)
  ).body as { code: string };
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  const bobTenant = await createTenant(bob, 'ci-history-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  native = await startNative(db.runtimeUrl, transport.env);
  nativeAlice = client(native.publicUrl, 'alice@alpha.test');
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
       VALUES ($1,$2,'ci-agent','CI','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [p.tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;
  // The old release's pull request, then 20 newer ones: OLD falls outside the sync window.
  await pullRequest(OLD, 1);
  await pullRequest(TRACKED, 2);
  for (let n = 3; n <= 21; n += 1) await pullRequest(`${(n % 10).toString()}${'e'.repeat(39)}`, n);
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  github.server?.close();
});

describe('Load CI history (ADR-0091)', () => {
  it('attempt 3 observed first; attempts 1 (failed) and 2 (cancelled) are retrieved', async () => {
    const rel = await release(TRACKED, '7');
    github.listings.set(TRACKED, [
      run(700, 3, TRACKED, {
        run_started_at: '2026-11-20T12:00:00Z',
        updated_at: '2026-11-20T12:05:00Z',
      }),
    ]);
    const synced = (
      await alice
        .at(native.publicUrl)
        .post(`/v1/repositories/${ids.repo}/sync-builds`, {}, h)
        .expect(200)
    ).body as { recorded: number };
    expect(synced.recorded).toBe(1);
    const [third] = await ofRun('700');
    expect(third).toMatchObject({ runAttempt: 3, status: 'succeeded' });
    github.attempts.set(
      '700:1',
      run(700, 1, TRACKED, {
        conclusion: 'failure',
        run_started_at: '2026-11-20T10:00:00Z',
        updated_at: '2026-11-20T10:04:00Z',
      }),
    );
    github.attempts.set(
      '700:2',
      run(700, 2, TRACKED, {
        conclusion: 'cancelled',
        run_started_at: '2026-11-20T11:00:00Z',
        updated_at: '2026-11-20T11:01:00Z',
      }),
    );
    const r = await loadBuild(third!.id);
    expect(r).toMatchObject({
      result: 'complete',
      buildId: third!.id,
      deploymentId: null,
      revision: TRACKED,
      listing: { coverage: 'complete', runs: 1 },
      recorded: 2,
    });
    expect(outcome(r)).toEqual(['700:1:fetched', '700:2:fetched', '700:3:listed']);
    const attempts = await ofRun('700');
    expect(attempts.map((b) => [b.runAttempt, b.status, b.conclusion, b.artifacts.length])).toEqual(
      [
        [1, 'failed', 'failure', 0],
        [2, 'cancelled', 'cancelled', 0],
        [3, 'succeeded', 'success', 0],
      ],
    );
    expect(attempts[2]!.id).toBe(third!.id);
    // The deployment still references its original build and artifact.
    const d = Deployment.parse(
      (await alice.get(`/v1/deployments/${rel.deployment.id}`, h).expect(200)).body,
    );
    expect(d).toMatchObject({ buildId: rel.build, artifactId: rel.artifact });
    // Loading again needs no lookup: every attempt is recorded.
    const before = lookups().length;
    const again = await loadDeployment(rel.deployment.id);
    expect(again.result).toBe('complete');
    expect(outcome(again)).toEqual([
      '700:1:already_recorded',
      '700:2:already_recorded',
      '700:3:listed',
    ]);
    expect(lookups().length).toBe(before);
    // The latest load of each revision is listed for the Releases page.
    const list = CiHistoryLoadList.parse(
      await compareApiRead(nativeAlice, alice, `/v1/applications/${p.commerceApp}/ci-history`, h),
    );
    expect(list.items.find((x) => x.revision === TRACKED)!.id).toBe(again.id);
  });

  it('a release outside the 20-PR window; a 404 attempt stays a visible gap', async () => {
    const rel = await release(OLD, '8');
    github.listings.set(OLD, [run(800, 3, OLD, { conclusion: 'success' })]);
    // A sync does not inspect OLD at all.
    const synced = (
      await alice
        .at(native.publicUrl)
        .post(`/v1/repositories/${ids.repo}/sync-builds`, {}, h)
        .expect(200)
    ).body as { revisions: { revision: string }[] };
    expect(synced.revisions.map((x) => x.revision)).not.toContain(OLD);
    // Attempt 1 is gone from GitHub (404); attempt 2 is a failure.
    github.attempts.set('800:2', run(800, 2, OLD, { conclusion: 'failure' }));
    const r = await loadDeployment(rel.deployment.id);
    expect(r).toMatchObject({ result: 'gaps', deploymentId: rel.deployment.id, recorded: 2 });
    expect(outcome(r)).toEqual(['800:1:missing', '800:2:fetched', '800:3:listed']);
    expect(r.attempts[0]!.reason).toMatch(/no record of attempt 1 of run 800/);
    expect(r.attempts[0]!.buildId).toBeNull();
    // No result is inferred for the gap and no artifact is copied from another attempt.
    expect((await ofRun('800')).map((b) => [b.runAttempt, b.status, b.artifacts.length])).toEqual([
      [2, 'failed', 0],
      [3, 'succeeded', 0],
    ]);
    const d = Deployment.parse(
      (await alice.get(`/v1/deployments/${rel.deployment.id}`, h).expect(200)).body,
    );
    expect(d).toMatchObject({ buildId: rel.build, artifactId: rel.artifact });
  });

  it('wrong SHA, wrong attempt, wrong run and wrong repository are mismatches, never builds', async () => {
    const rel = await release(ODD, '9');
    github.listings.set(ODD, [run(900, 5, ODD)]);
    github.attempts.set('900:1', run(900, 1, sha('0')));
    github.attempts.set('900:2', run(900, 3, ODD));
    github.attempts.set('900:3', run(901, 3, ODD));
    github.attempts.set('900:4', run(900, 4, ODD, { repository: { full_name: 'evil/orders' } }));
    const r = await loadBuild(rel.build);
    expect(r.result).toBe('gaps');
    expect(outcome(r)).toEqual([
      '900:1:mismatch',
      '900:2:mismatch',
      '900:3:mismatch',
      '900:4:mismatch',
      '900:5:listed',
    ]);
    expect(r.attempts.map((a) => a.reason)).toEqual([
      expect.stringMatching(/ran on 0{40}, not c{40}/),
      expect.stringMatching(/attempt 3, not attempt 2/),
      expect.stringMatching(/run 901, not run 900/),
      expect.stringMatching(/belongs to evil\/orders/),
      null,
    ]);
    expect((await ofRun('900')).map((b) => b.runAttempt)).toEqual([5]);
    expect((await ofRun('901')).length).toBe(0);
  });

  it('a rate limit interrupts; the request budget is resumable; earlier gaps are retried last', async () => {
    const rel = await release(BUSY, '6');
    // 40 runs, each at attempt 2: 40 earlier attempts to look up, over a 30-request budget.
    github.listings.set(
      BUSY,
      Array.from({ length: 40 }, (_, i) => run(2000 + i, 2, BUSY)),
    );
    for (let i = 0; i < 40; i += 1)
      github.attempts.set(`${2000 + i}:1`, run(2000 + i, 1, BUSY, { conclusion: 'failure' }));
    // Attempt 1 of run 2003 is rate limited (403 with the limit spent): the load stops there.
    github.attempts.set('2003:1', {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0' },
    });
    const first = await loadBuild(rel.build);
    expect(first.result).toBe('interrupted');
    expect(first.attempts.filter((a) => a.outcome === 'fetched')).toHaveLength(3);
    const stopped = first.attempts.filter((a) => a.outcome === 'not_read');
    expect(stopped).toHaveLength(37);
    expect(stopped[0]!.reason).toMatch(/rate limit resets/);
    expect(first.requests).toBe(1 + 4);
    // The limit resets; the next load reads until its budget is spent.
    github.attempts.set('2003:1', run(2003, 1, BUSY, { conclusion: 'failure' }));
    const second = await loadBuild(rel.build);
    expect(second.result).toBe('budget_exhausted');
    expect(second.requests).toBe(30);
    expect(second.attempts.filter((a) => a.outcome === 'fetched')).toHaveLength(29);
    const left = second.attempts.filter((a) => a.outcome === 'not_read');
    expect(left).toHaveLength(8);
    expect(left[0]!.reason).toMatch(/budget of 30 GitHub requests/);
    // Resumed: the rest is read; nothing already recorded is requested again.
    const before = lookups().length;
    const third = await loadDeployment(rel.deployment.id);
    expect(third.result).toBe('complete');
    expect(lookups().length - before).toBe(8);
    const recorded = await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM builds WHERE revision = $1 AND source = 'github_actions'`,
      [BUSY],
    );
    expect(recorded.rows[0]!.n).toBe(80);
  });

  it('concurrent loads and a sync: one build per attempt; terminal rows and legacy artifact links survive', async () => {
    await pullRequest(RACE, 30);
    // A legacy row (attempt unknown) of run 950 with an artifact, and a terminal attempt 2.
    const legacy = (
      await db.su.query<{ id: string }>(
        `INSERT INTO builds (tenant_id, company_id, application_id, repository_id, revision, source, external_id, name, status, conclusion, started_at, finished_at, recorded_by)
         VALUES ($1,$2,$3,$4,$5,'github_actions','950','ci','succeeded','success','2026-11-23T09:00:00Z','2026-11-23T09:05:00Z',$6) RETURNING id`,
        [p.tenant, p.company, p.commerceApp, ids.repo, RACE, ids.alice],
      )
    ).rows[0]!.id;
    const artifact = (
      await db.su.query<{ id: string }>(
        `INSERT INTO artifacts_built (tenant_id, company_id, build_id, name, digest, kind, created_by)
         VALUES ($1,$2,$3,'orders',$4,'container',$5) RETURNING id`,
        [p.tenant, p.company, legacy, `sha256:${'5'.repeat(64)}`, ids.alice],
      )
    ).rows[0]!.id;
    const terminal = (
      await db.su.query<{ id: string; updated_at: Date }>(
        `INSERT INTO builds (tenant_id, company_id, application_id, repository_id, revision, source, external_id, run_attempt, name, status, conclusion, started_at, finished_at, recorded_by)
         VALUES ($1,$2,$3,$4,$5,'github_actions','950',2,'ci','failed','failure','2026-11-23T10:00:00Z','2026-11-23T10:02:00Z',$6) RETURNING id, updated_at`,
        [p.tenant, p.company, p.commerceApp, ids.repo, RACE, ids.alice],
      )
    ).rows[0]!;
    // GitHub: attempt 3 is listed; 1 (same start time as the legacy row) and 2 (now claiming
    // success, a rewrite the terminal row must not take) answer the lookup.
    github.listings.set(RACE, [run(950, 3, RACE, { run_started_at: '2026-11-23T11:00:00Z' })]);
    github.attempts.set('950:1', run(950, 1, RACE, { run_started_at: '2026-11-23T09:00:00Z' }));
    github.attempts.set('950:2', run(950, 2, RACE, { conclusion: 'success' }));
    const [a, b, s] = await Promise.all([
      alice.at(native.publicUrl).post(`/v1/builds/${legacy}/ci-history`, {}, h),
      alice.post(`/v1/builds/${terminal.id}/ci-history`, {}, h),
      alice.at(native.publicUrl).post(`/v1/repositories/${ids.repo}/sync-builds`, {}, h),
    ]);
    expect([a.status, b.status, s.status]).toEqual([200, 200, 200]);
    const rows = await db.su.query<{ run_attempt: number | null; n: number }>(
      `SELECT run_attempt, count(*)::int AS n FROM builds WHERE external_id = '950' GROUP BY run_attempt ORDER BY run_attempt`,
    );
    expect(rows.rows).toEqual([
      { run_attempt: 1, n: 1 },
      { run_attempt: 2, n: 1 },
      { run_attempt: 3, n: 1 },
    ]);
    const after = await ofRun('950');
    // The legacy row was identified as attempt 1 (same row, same artifact link).
    expect(after[0]).toMatchObject({ id: legacy, runAttempt: 1, status: 'succeeded' });
    expect(after[0]!.artifacts.map((x) => x.id)).toEqual([artifact]);
    // The terminal attempt 2 kept its result.
    expect(after[1]).toMatchObject({ id: terminal.id, status: 'failed', conclusion: 'failure' });
    expect(after[2]!.artifacts).toEqual([]);
    // A load row is immutable.
    await expect(db.su.query(`UPDATE ci_history_loads SET recorded = 0`)).rejects.toThrow();
  });

  it('refuses another tenant, a member without integration.manage, and an unconnected repository', async () => {
    const [b] = await ofRun('700');
    await bob.at(native.publicUrl).post(`/v1/builds/${b!.id}/ci-history`, {}, bh).expect(404);
    await bob.at(native.publicUrl).post(`/v1/builds/${b!.id}/ci-history`, {}, h).expect(404);
    await bob.get(`/v1/applications/${p.commerceApp}/ci-history`, bh).expect(404);
    await load(`/v1/builds/${b!.id}/ci-history`, 403, dave);
    // Members read the history loads.
    await dave.get(`/v1/applications/${p.commerceApp}/ci-history`, h).expect(200);
    await load(`/v1/builds/${randomUUID()}/ci-history`, 404);
    await load(`/v1/builds/not-a-uuid/ci-history`, 400);
    // Another tenant never sees the load rows (RLS).
    const n = await db.su.query<{ n: number }>(`SELECT count(*)::int AS n FROM ci_history_loads`);
    expect(n.rows[0]!.n).toBeGreaterThan(0);
    await db.su.query(`UPDATE repositories SET connection_id = NULL WHERE id = $1`, [ids.repo]);
    try {
      const r = await load(`/v1/builds/${b!.id}/ci-history`, 409);
      expect(r.code).toBe('integration_not_connected');
    } finally {
      await db.su.query(`UPDATE repositories SET connection_id = $2 WHERE id = $1`, [
        ids.repo,
        ids.connection,
      ]);
    }
  });
});
