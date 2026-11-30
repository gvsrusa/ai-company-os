import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BuildList, BuildSyncResult } from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0085: GitHub Actions rerun attempts are kept in build history. Builds are keyed by
 * repository, run id and attempt; a rerun is a new build and the earlier attempt keeps its result,
 * timestamps and id. A build recorded before attempts were kept stays historical until GitHub's
 * evidence identifies its attempt. Runs are read page by page within a budget, and each inspected
 * revision says how completely it was read: only a complete empty read says there are no runs.
 * GitHub is a local stand-in for its REST API; PostgreSQL (RLS) and Keycloak are real.
 */
let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeAlice: ApiClient;
let alice: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
/** One revision per listing behaviour, each the head of a tracked pull request. */
const RERUN = sha('1');
const PAGED = sha('2');
const MALFORMED = sha('3');
const FORBIDDEN = sha('4');
const REPEATED = sha('5');
const EMPTY = sha('6');
const MISSING = sha('7');
const ALL = [RERUN, PAGED, MALFORMED, FORBIDDEN, REPEATED, EMPTY, MISSING];

type Run = Record<string, unknown>;
const run = (id: number, attempt: number, extra: Run = {}): Run => ({
  id,
  run_attempt: attempt,
  name: 'ci',
  head_sha: RERUN,
  status: 'completed',
  conclusion: 'success',
  html_url: `https://github.com/acme/orders/actions/runs/${id}`,
  ...extra,
});
const filler = (from: number, n: number, head: string) =>
  Array.from({ length: n }, (_, i) => run(from + i, 1, { head_sha: head, name: 'lint' }));
/**
 * What GitHub answers per revision and page: a list of runs (wrapped with total_count), a raw
 * body, or an HTTP status. `views` (per revision) are answered once each, in order, before the
 * standing answer — for out-of-order and concurrent reads.
 */
type Page = Run[] | { raw: unknown } | { status: number };
const github = {
  server: undefined as Server | undefined,
  url: '',
  pages: new Map<string, { pages: Page[]; total?: number }>(),
  views: new Map<string, Run[][]>(),
  requests: [] as string[],
};
const respond = (head: string, page: number): { status: number; body: unknown } => {
  const queued = github.views.get(head);
  if (page === 1 && queued?.length) {
    const v = queued.shift()!;
    return { status: 200, body: { total_count: v.length, workflow_runs: v } };
  }
  const cfg = github.pages.get(head) ?? { pages: [[]] };
  const pg = cfg.pages[page - 1] ?? [];
  if (Array.isArray(pg))
    return {
      status: 200,
      body: { total_count: cfg.total ?? pg.length, workflow_runs: pg },
    };
  if ('raw' in pg) return { status: 200, body: pg.raw };
  return { status: pg.status, body: { message: 'Forbidden' } };
};

const sync = async (status = 200) =>
  BuildSyncResult.parse(
    (
      await alice
        .at(native.publicUrl)
        .post(`/v1/repositories/${ids.repo}/sync-builds`, {}, h)
        .expect(status)
    ).body,
  );
const builds = async () =>
  BuildList.parse(
    await compareApiRead(nativeAlice, alice, `/v1/applications/${p.commerceApp}/builds`, h),
  );
const ofRun = async (runId: string) =>
  (await builds()).items
    .filter((b) => b.externalId === runId)
    .sort((a, b) => (a.runAttempt ?? 0) - (b.runAttempt ?? 0));
const revisionOf = (r: { revisions: { revision: string }[] }, head: string) =>
  r.revisions.find((x) => x.revision === head)!;
/** Every revision answers an empty, complete listing unless set otherwise. */
const quiet = () => {
  github.pages.clear();
  github.views.clear();
};

beforeAll(async () => {
  const serve: RequestListener = (req, res) => {
    const u = new URL(req.url ?? '', 'http://x');
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && u.pathname === '/repos/acme/orders')
      return reply(200, {
        id: 99,
        name: 'orders',
        owner: { login: 'acme' },
        default_branch: 'main',
        private: true,
      });
    if (req.method === 'GET' && u.pathname === '/repos/acme/orders/actions/runs') {
      const head = u.searchParams.get('head_sha') ?? '';
      const page = Number(u.searchParams.get('page') ?? 1);
      github.requests.push(`${head.slice(0, 1)}:${page}`);
      const r = respond(head, page);
      // A little latency so concurrent syncs overlap.
      setTimeout(() => reply(r.status, r.body), 20);
      return;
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
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'run-attempts');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'run-attempts-other');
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
  // Arrange: pull requests whose heads are the revisions a sync inspects (superuser).
  const agent = await db.su.query<{ id: string }>(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'ci-agent','CI','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
    [p.tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
  );
  for (const [i, head] of ALL.entries()) {
    const r = await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
      [ids.task, agent.rows[0]!.id, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
    );
    await db.su.query(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'main',$10,'open',now())`,
      [
        p.tenant,
        p.company,
        ids.repo,
        ids.task,
        r.rows[0]!.id,
        i + 1,
        `https://github.com/acme/orders/pull/${i + 1}`,
        `branch-${i + 1}`,
        head,
        sha('f'),
      ],
    );
  }
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  github.server?.close();
});

describe('GitHub Actions rerun attempts in build history (ADR-0085)', () => {
  it('only a complete empty read says no runs; a refused revision says it was not read', async () => {
    quiet();
    const none = await sync();
    expect(none.result).toBe('none');
    expect(none.revisions.map((r) => r.revision).sort()).toEqual([...ALL].sort());
    expect(none.revisions.every((r) => r.coverage === 'complete' && r.runs === 0)).toBe(true);
    expect(none.scope).toMatch(/20 most recently tracked pull requests/);
    // One revision's listing is malformed: absence is no longer established.
    github.pages.set(MALFORMED, { pages: [{ raw: { total_count: 2 } }] });
    github.pages.set(MISSING, { pages: [{ status: 404 }] });
    const partial = await sync();
    expect(partial.result).toBe('incomplete');
    expect(revisionOf(partial, MALFORMED)).toMatchObject({
      coverage: 'unavailable',
      runs: 0,
      reason: expect.stringMatching(/had no workflow_runs list/),
    });
    expect(revisionOf(partial, MISSING)).toMatchObject({
      coverage: 'unavailable',
      reason: expect.stringMatching(/GitHub refused to list workflow runs: GitHub returned 404/),
    });
    expect(revisionOf(partial, EMPTY)).toMatchObject({ coverage: 'complete', runs: 0 });
    // The Releases page reads what the last sync inspected.
    const list = await builds();
    expect(list.syncs).toHaveLength(1);
    expect(list.syncs[0]).toMatchObject({ id: partial.syncId, result: 'incomplete' });
    expect(list.syncScope).toMatch(/tracked pull requests/);
  });

  it('failure, then a successful rerun: two attempts, the first keeps its result and id', async () => {
    quiet();
    github.pages.set(RERUN, {
      pages: [
        [
          run(900, 1, {
            conclusion: 'failure',
            run_started_at: '2026-11-20T09:00:00Z',
            updated_at: '2026-11-20T09:04:00Z',
          }),
        ],
      ],
    });
    const first = await sync();
    expect(first).toMatchObject({ result: 'runs_found', recorded: 1 });
    const [a1] = await ofRun('900');
    expect(a1).toMatchObject({ runAttempt: 1, status: 'failed', conclusion: 'failure' });
    // GitHub lists only the latest attempt of a run: the rerun replaces it in the listing.
    github.pages.set(RERUN, {
      pages: [
        [
          run(900, 2, {
            run_started_at: '2026-11-20T10:00:00Z',
            updated_at: '2026-11-20T10:05:00Z',
          }),
        ],
      ],
    });
    const second = await sync();
    expect(second).toMatchObject({ recorded: 1, updated: 0 });
    const attempts = await ofRun('900');
    expect(attempts.map((b) => [b.runAttempt, b.status, b.startedAt, b.finishedAt])).toEqual([
      [1, 'failed', '2026-11-20T09:00:00.000Z', '2026-11-20T09:04:00.000Z'],
      [2, 'succeeded', '2026-11-20T10:00:00.000Z', '2026-11-20T10:05:00.000Z'],
    ]);
    expect(attempts[0]!.id).toBe(a1!.id);
    // No artifact is invented for a CI run.
    expect(attempts.every((b) => b.artifacts.length === 0)).toBe(true);
  });

  it('success, then a failed rerun at the same SHA and run id', async () => {
    quiet();
    github.pages.set(RERUN, { pages: [[run(901, 1)]] });
    await sync();
    github.pages.set(RERUN, { pages: [[run(901, 2, { conclusion: 'failure' })]] });
    await sync();
    expect((await ofRun('901')).map((b) => [b.runAttempt, b.status, b.revision])).toEqual([
      [1, 'succeeded', RERUN],
      [2, 'failed', RERUN],
    ]);
  });

  it('concurrent and out-of-order syncs converge: one build per attempt, never moved back', async () => {
    quiet();
    // Sync X sees the rerun finished; sync Y, racing it, sees the stale first attempt running.
    github.views.set(RERUN, [
      [run(902, 2, { conclusion: 'failure', run_started_at: '2026-11-21T10:00:00Z' })],
      [
        run(902, 1, {
          status: 'in_progress',
          conclusion: null,
          run_started_at: '2026-11-21T09:00:00Z',
        }),
      ],
    ]);
    const [x, y] = await Promise.all([sync(), sync()]);
    expect([x.result, y.result]).toEqual(['runs_found', 'runs_found']);
    // The same view read concurrently twice records one build, not two.
    github.views.set(RERUN, [
      [run(902, 3, { run_started_at: '2026-11-21T11:00:00Z' })],
      [run(902, 3, { run_started_at: '2026-11-21T11:00:00Z' })],
    ]);
    await Promise.all([sync(), sync()]);
    // A late, stale observation of attempt 1 completing moves it forward; one of attempt 3
    // running again does not move a finished attempt back.
    github.views.set(RERUN, [
      [run(902, 1, { conclusion: 'failure', run_started_at: '2026-11-21T09:00:00Z' })],
      [run(902, 3, { status: 'in_progress', conclusion: null })],
    ]);
    await sync();
    await sync();
    expect((await ofRun('902')).map((b) => [b.runAttempt, b.status])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
      [3, 'succeeded'],
    ]);
    const rows = await db.su.query(
      `SELECT run_attempt, count(*)::int AS n FROM builds WHERE external_id = '902' GROUP BY run_attempt`,
    );
    expect(rows.rows.every((r: { n: number }) => r.n === 1)).toBe(true);
  });

  it('a build recorded before attempts stays historical until GitHub identifies it', async () => {
    quiet();
    // Two runs recorded by the earlier sync (attempt unknown); one has an artifact attached.
    const legacy = async (runId: string, started: string | null) =>
      (
        await db.su.query<{ id: string }>(
          `INSERT INTO builds (tenant_id, company_id, application_id, repository_id, revision, source, external_id, name, status, conclusion, started_at, finished_at, recorded_by)
           VALUES ($1,$2,$3,$4,$5,'github_actions',$6,'ci','succeeded','success',$7,COALESCE($7::timestamptz, now()),$8) RETURNING id`,
          [p.tenant, p.company, p.commerceApp, ids.repo, RERUN, runId, started, ids.alice],
        )
      ).rows[0]!.id;
    ids.legacy903 = await legacy('903', '2026-11-22T09:00:00Z');
    ids.legacy904 = await legacy('904', null);
    ids.artifact = (
      await db.su.query<{ id: string }>(
        `INSERT INTO artifacts_built (tenant_id, company_id, build_id, name, digest, kind, created_by)
         VALUES ($1,$2,$3,'orders',$4,'container',$5) RETURNING id`,
        [p.tenant, p.company, ids.legacy903, `sha256:${'9'.repeat(64)}`, ids.alice],
      )
    ).rows[0]!.id;
    // GitHub reports a rerun of 903 (another start time): the old row is left as it was.
    github.pages.set(RERUN, {
      pages: [
        [
          run(903, 2, { conclusion: 'failure', run_started_at: '2026-11-22T10:00:00Z' }),
          run(904, 1, { run_started_at: '2026-11-22T08:00:00Z' }),
        ],
      ],
    });
    await sync();
    const after = await ofRun('903');
    expect(after.map((b) => [b.id === ids.legacy903, b.runAttempt, b.status])).toEqual([
      [true, null, 'succeeded'],
      [false, 2, 'failed'],
    ]);
    expect(after.find((b) => b.id === ids.legacy903)!.artifacts.map((a) => a.id)).toEqual([
      ids.artifact,
    ]);
    expect(after.find((b) => b.runAttempt === 2)!.artifacts).toEqual([]);
    // 904 had no start time and GitHub lists its first attempt: identified, same row.
    expect((await ofRun('904')).map((b) => [b.id, b.runAttempt])).toEqual([[ids.legacy904, 1]]);
    // A late read of 903's first attempt, with the old row's start time, identifies it.
    github.pages.set(RERUN, {
      pages: [[run(903, 1, { run_started_at: '2026-11-22T09:00:00Z' })]],
    });
    await sync();
    const identified = await ofRun('903');
    expect(identified.map((b) => [b.id === ids.legacy903, b.runAttempt])).toEqual([
      [true, 1],
      [false, 2],
    ]);
    expect(identified[0]!.artifacts.map((a) => a.id)).toEqual([ids.artifact]);
    // The attempt, once known, never changes (database guard).
    await expect(
      db.su.query(`UPDATE builds SET run_attempt = 5 WHERE id = $1`, [ids.legacy903]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('reads a run on page two; a repeated page or an inaccessible page is partial', async () => {
    quiet();
    github.pages.set(PAGED, {
      pages: [filler(10_000, 100, PAGED), [run(905, 1, { head_sha: PAGED })]],
      total: 101,
    });
    github.pages.set(REPEATED, {
      pages: [filler(20_000, 100, REPEATED), filler(20_000, 100, REPEATED)],
      total: 300,
    });
    github.pages.set(FORBIDDEN, {
      pages: [filler(30_000, 100, FORBIDDEN), { status: 403 }],
      total: 200,
    });
    const r = await sync();
    expect(revisionOf(r, PAGED)).toMatchObject({ coverage: 'complete', pages: 2, runs: 101 });
    // This sync stores 301 builds. The public list returns only the latest 100.
    const pageTwo = await db.su.query<{ id: string }>(
      `SELECT id FROM builds WHERE repository_id = $1 AND external_id = '905'`,
      [ids.repo],
    );
    expect(pageTwo.rows).toHaveLength(1);
    const build = await compareApiRead(nativeAlice, alice, `/v1/builds/${pageTwo.rows[0]!.id}`, h);
    expect(build).toMatchObject({ externalId: '905', runAttempt: 1, revision: PAGED });
    expect(revisionOf(r, REPEATED)).toMatchObject({
      coverage: 'partial',
      pages: 2,
      runs: 100,
      reason: expect.stringMatching(/appeared on two pages/),
    });
    expect(revisionOf(r, FORBIDDEN)).toMatchObject({
      coverage: 'partial',
      pages: 1,
      runs: 100,
      reason: expect.stringMatching(/page 2 could not be read: GitHub returned 403/),
    });
    expect(r.result).toBe('runs_found');
    // Recorded what was read, and nothing twice.
    const counted = await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM builds WHERE revision = $1`,
      [REPEATED],
    );
    expect(counted.rows[0]!.n).toBe(100);
  });

  it('another tenant cannot sync or read the history', async () => {
    await bob
      .at(native.publicUrl)
      .post(`/v1/repositories/${ids.repo}/sync-builds`, {}, bh)
      .expect(404);
    await bob.get(`/v1/applications/${p.commerceApp}/builds`, bh).expect(404);
    const rows = await db.su.query(`SELECT count(*)::int AS n FROM build_syncs`);
    expect((rows.rows[0] as { n: number }).n).toBeGreaterThan(0);
    // A build sync row is immutable.
    await expect(db.su.query(`UPDATE build_syncs SET recorded = 0`)).rejects.toThrow();
  });
});
