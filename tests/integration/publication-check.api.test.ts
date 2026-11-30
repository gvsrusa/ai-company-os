import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, RunPublicationCheck, RunPublicationChecks } from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { githubTransport } from '../support/github-transport.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { git, gitRoot, type GitRoot } from '../support/git.js';

/**
 * ADR-0167: "Check publication on GitHub" for a terminal run whose publication was authorized
 * but recorded no pull request. GitHub is a local stand-in for its REST API backed by a REAL git
 * repository (refs, commits and trees are real git objects; pull requests are kept in memory);
 * the real GitHub adapter talks HTTP to it, so the expected tree the API derives locally from the
 * pinned base and the run's verified artifacts is checked against git's own hashing. Everything
 * else is real: PostgreSQL with RLS, Keycloak tokens. Every request the stand-in receives is
 * recorded: a check must make zero provider mutations and never synthesize a run success.
 */
let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let repo: GitRoot;
let dir = '';
let baseSha = '';
const ids: Record<string, string> = {};
const sha = (b: string | Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

interface Pull {
  number: number;
  head: string;
  headSha: string;
  base: string;
  state: 'open' | 'closed';
}
const github = {
  server: undefined as Server | undefined,
  url: '',
  pulls: [] as Pull[],
  requests: [] as { method: string; path: string }[],
  /** Reads of these paths never answer in time (the adapter's fetch times out). */
  timeout: false,
};

/** Real git plumbing: a commit of `parent` with `files` written, on `branch` (force-moved). */
function commitOn(parent: string, files: Record<string, string>, branch: string): string {
  const index = `${dir}/.git/index-${randomUUID()}`;
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const run = (args: string[], input?: string) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-C', dir, ...args],
      {
        env,
        encoding: 'utf8',
        ...(input === undefined ? {} : { input }),
      },
    ).trim();
  run(['read-tree', parent]);
  for (const [path, content] of Object.entries(files)) {
    const blob = run(['hash-object', '-w', '--stdin'], content);
    run(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
  }
  const tree = run(['write-tree']);
  const commit = run(['commit-tree', tree, '-p', parent, '-m', 'run']);
  run(['update-ref', `refs/heads/${branch}`, commit]);
  return commit;
}

function serveGitHub() {
  return createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    github.requests.push({ method: req.method ?? '', path: u.pathname });
    const reply = (status: number, b: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    if (req.method !== 'GET') return reply(405, { message: 'stand-in is read-only' });
    const p0 = '/repos/acme/orders';
    try {
      if (u.pathname.startsWith(`${p0}/git/ref/heads/`)) {
        const branch = decodeURIComponent(u.pathname.slice(`${p0}/git/ref/heads/`.length));
        let s: string;
        try {
          s = git(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
        } catch {
          return reply(404, { message: 'Not Found' });
        }
        return reply(200, { ref: `refs/heads/${branch}`, object: { sha: s, type: 'commit' } });
      }
      const c = new RegExp(`^${p0}/git/commits/([0-9a-f]{40})$`).exec(u.pathname);
      if (c) {
        const raw = git(dir, 'cat-file', '-p', c[1]!);
        const tree = /^tree ([0-9a-f]{40})$/m.exec(raw)?.[1];
        const parents = [...raw.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((m) => ({ sha: m[1] }));
        return reply(200, { sha: c[1], tree: { sha: tree }, parents });
      }
      const t = new RegExp(`^${p0}/git/trees/([0-9a-f]{40})$`).exec(u.pathname);
      if (t) {
        const tree = git(dir, 'ls-tree', '-r', '-t', t[1]!)
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [meta, path] = l.split('\t') as [string, string];
            const [mode, type, s] = meta.split(' ');
            return { path, mode: type === 'tree' ? '040000' : mode, type, sha: s };
          });
        return reply(200, { sha: t[1], tree, truncated: false });
      }
      if (u.pathname === `${p0}/pulls`) {
        const head = (u.searchParams.get('head') ?? '').replace(/^acme:/, '');
        return reply(
          200,
          github.pulls
            .filter((x) => x.head === head)
            .map((x) => ({
              number: x.number,
              html_url: `https://github.com/acme/orders/pull/${x.number}`,
              state: x.state,
              merged_at: null,
              head: { ref: x.head, sha: x.headSha, repo: { full_name: 'acme/orders' } },
              base: { ref: x.base },
            })),
        );
      }
    } catch {
      return reply(500, { message: 'stand-in failure' });
    }
    return reply(404, { message: 'Not Found' });
  });
}

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;

/** Inserts as the platform would have recorded them (triggers off: only arranged history). */
async function arranged(statements: [string, unknown[]][]) {
  await db.su.query('BEGIN');
  try {
    await db.su.query('SET LOCAL session_replication_role = replica');
    for (const [text, values] of statements) await db.su.query(text, values);
    await db.su.query('COMMIT');
  } catch (e) {
    await db.su.query('ROLLBACK');
    throw e;
  }
}

const RUN_FILES = { 'src/export.ts': 'export const rows = 2;\n', 'docs/new/notes.md': '# n\n' };

/**
 * A terminal run whose publication was authorized (seq 4) but never recorded: a prepared
 * workspace on `baseSha`, two verified writes and RUN_FAILED. No pull request row or event.
 */
async function failedRun(opts: { state?: string; authorize?: boolean } = {}) {
  const runId = randomUUID();
  const statements: [string, unknown[]][] = [
    [
      `INSERT INTO agent_runs (id, tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT $2, t.tenant_id, t.company_id, t.project_id, t.id, $3, 1, $4, 'test', 'scripted', 'x', $5, '{}', '{}', $6, $7,
              CASE WHEN $7 = 'failed' THEN 'failed' END, CASE WHEN $7 = 'failed' THEN now() END
         FROM tasks t WHERE t.id = $1`,
      [ids.task, runId, ids.agent, sha('i'), `wf-${runId}`, ids.alice, opts.state ?? 'failed'],
    ],
    [
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,1,'WORKSPACE_PREPARED',$4)`,
      [
        tenant,
        p.company,
        runId,
        JSON.stringify({ baseSha, defaultBranch: 'main', branch: `aicos/run-${runId}` }),
      ],
    ],
  ];
  let seq = 2;
  for (const [path, content] of Object.entries(RUN_FILES)) {
    const art = randomUUID();
    statements.push(
      [
        `INSERT INTO artifacts (id, tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
         VALUES ($1,$2,$3,'file_content','text/plain; charset=utf-8',$4,$5,$6,$7)`,
        [
          art,
          tenant,
          p.company,
          sha(content),
          Buffer.byteLength(content),
          Buffer.from(content),
          runId,
        ],
      ],
      [
        `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,'TOOL_SUCCEEDED',$5)`,
        [
          tenant,
          p.company,
          runId,
          seq++,
          JSON.stringify({ tool: 'workspace_write', path, sha256: sha(content), artifactId: art }),
        ],
      ],
    );
  }
  if (opts.authorize !== false)
    statements.push([
      `INSERT INTO run_effect_authorizations (tenant_id, company_id, run_id, seq, kind, name) VALUES ($1,$2,$3,4,'publication','pull_request')`,
      [tenant, p.company, runId],
    ]);
  if ((opts.state ?? 'failed') === 'failed')
    statements.push([
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,6,'RUN_FAILED',$4)`,
      [tenant, p.company, runId, JSON.stringify({ error: 'the publication lease ran out' })],
    ]);
  await arranged(statements);
  return { runId, branch: `aicos/run-${runId}` };
}

const list = async (runId: string, c: ApiClient = alice, hh = h) =>
  RunPublicationChecks.parse(
    await compareApiRead(
      c.at(native.publicUrl),
      c,
      `/v1/agent-runs/${runId}/publication-checks`,
      hh,
    ),
  );
async function check(runId: string, c: ApiClient = alice) {
  const r = await c.at(native.publicUrl).post(`/v1/agent-runs/${runId}/publication-checks`, {}, h);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return RunPublicationCheck.parse(r.body);
}
/** Everything that would show a synthesized success: unchanged run, no PR, no new events. */
async function untouched(runId: string, events: number) {
  const [run] = await q<{ state: string; outcome: string | null }>(
    `SELECT state, outcome FROM agent_runs WHERE id = $1`,
    [runId],
  );
  expect(run).toEqual({ state: 'failed', outcome: 'failed' });
  expect(await q(`SELECT 1 FROM pull_requests WHERE run_id = $1`, [runId])).toEqual([]);
  const ev = await q<{ n: number; opened: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE type IN ('PR_OPENED','RUN_COMPLETED'))::int AS opened FROM run_events WHERE run_id = $1`,
    [runId],
  );
  expect(ev[0]).toEqual({ n: events, opened: 0 });
}
const mutations = () => github.requests.filter((r) => r.method !== 'GET');
const EVENTS = 4; // WORKSPACE_PREPARED, two writes, RUN_FAILED

beforeAll(async () => {
  repo = gitRoot();
  repo.create('acme', 'orders', {
    'README.md': '# orders\n',
    'src/export.ts': 'export const rows = 1;\n',
    'src/util/fmt.ts': 'export const f = 1;\n',
  });
  dir = `${repo.root}/acme/orders`;
  baseSha = git(dir, 'rev-parse', 'main');
  github.server = serveGitHub();
  transport = await githubTransport((req, res) => {
    if (!github.timeout) github.server!.emit('request', req, res);
  });
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
  const timingFetch: typeof fetch = (input, init) =>
    github.timeout
      ? Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
      : fetch(input, init);
  db = await createTestDatabase();
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, timingFetch, github.url),
    env: { RECONCILIATION_SCHEDULER: 'false' },
  });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'publication-check');
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'publication-check-other') };
  ids.tokenVar = `${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ids.tokenVar] = 'test-only-token-publication-check';
  ids.connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: `env:${ids.tokenVar}` },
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
  await q(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [ids.connection],
  );
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection],
  );
  ids.task = (
    await alice
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        { title: 'Export orders', repositoryId: ids.repo },
        h,
      )
      .expect(201)
  ).body.id;
  ids.agent = (
    await q<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'pub-check','Devi','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, sha('a'), ids.alice],
    )
  )[0]!.id;
  native = await startNative(db.runtimeUrl, transport.env);
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  await new Promise((r) => github.server?.close(r));
  repo?.remove();
  if (ids.tokenVar) Reflect.deleteProperty(process.env, ids.tokenVar);
});

describe('check publication on GitHub (ADR-0167)', () => {
  it('a pull request GitHub accepted whose answer was lost: verified, with the exact link, and nothing about the run changes', async () => {
    const { runId, branch } = await failedRun();
    const head = commitOn(baseSha, RUN_FILES, branch);
    github.pulls.push({ number: 41, head: branch, headSha: head, base: 'main', state: 'open' });
    const before = await list(runId);
    expect(before).toMatchObject({ checkable: true, refusal: null, checks: [], checkCount: 0 });
    expect(before.attempt?.seq).toBe(4);
    github.requests = [];
    const c = await check(runId, dave);
    expect(c).toMatchObject({
      outcome: 'verified',
      effect: 'verified',
      attemptSeq: 4,
      branch,
      expected: { baseSha, baseBranch: 'main', treeSha: git(dir, 'rev-parse', `${head}^{tree}`) },
      observed: { branchSha: head, parents: [baseSha], pullRequests: 1 },
      comparison: { parent: 'match', tree: 'match', head: 'match', target: 'match' },
      pullRequest: { number: 41, url: 'https://github.com/acme/orders/pull/41' },
      checkedBy: ids.dave,
      detail: null,
    });
    expect(Date.parse(c.checkedAt)).toBeGreaterThanOrEqual(Date.parse(c.startedAt));
    expect(mutations()).toEqual([]);
    expect(github.requests.length).toBeGreaterThan(0);
    await untouched(runId, EVENTS);
    // Still checkable (no pull request recorded); the observation is listed.
    expect(await list(runId)).toMatchObject({ checkable: true, checkCount: 1, checks: [c] });
  });

  it('a branch without a pull request; then the branch moves: both dated observations are kept', async () => {
    const { runId, branch } = await failedRun();
    commitOn(baseSha, RUN_FILES, branch);
    github.requests = [];
    const first = await check(runId);
    expect(first).toMatchObject({
      outcome: 'branch_without_pull_request',
      effect: 'unresolved',
      comparison: { parent: 'match', tree: 'match', head: 'unknown', target: 'unknown' },
      observed: { pullRequest: null, pullRequests: 0 },
      pullRequest: null,
    });
    // Someone force-pushes other content on the branch.
    const moved = commitOn(baseSha, { 'src/export.ts': 'export const rows = 99;\n' }, branch);
    const second = await check(runId);
    expect(second).toMatchObject({
      outcome: 'branch_other_tree',
      effect: 'mismatch',
      observed: { branchSha: moved },
      comparison: { parent: 'match', tree: 'mismatch' },
      pullRequest: null,
    });
    expect(mutations()).toEqual([]);
    const l = await list(runId);
    expect(l.checks.map((x) => x.id)).toEqual([second.id, first.id]);
    expect(Date.parse(second.checkedAt)).toBeGreaterThanOrEqual(Date.parse(first.checkedAt));
    expect(l.checks[1]).toEqual(first);
    await untouched(runId, EVENTS);
  });

  it('a force-pushed head behind an open pull request is a mismatch, never a link', async () => {
    const { runId, branch } = await failedRun();
    const pushed = commitOn(
      commitOn(baseSha, RUN_FILES, branch),
      { 'src/export.ts': 'export const rows = 3;\n' },
      branch,
    );
    github.pulls.push({ number: 42, head: branch, headSha: pushed, base: 'main', state: 'open' });
    const c = await check(runId);
    // The pushed commit's parent is the run's commit, not the pinned base.
    expect(c).toMatchObject({
      outcome: 'branch_other_parent',
      effect: 'mismatch',
      comparison: { parent: 'mismatch', tree: 'mismatch', head: 'match', target: 'match' },
      observed: { branchSha: pushed, pullRequest: { number: 42, headSha: pushed } },
      pullRequest: null,
    });
    await untouched(runId, EVENTS);
  });

  it('a pull request whose head moved away from the verified branch commit', async () => {
    const { runId, branch } = await failedRun();
    commitOn(baseSha, RUN_FILES, branch);
    github.pulls.push({
      number: 43,
      head: branch,
      headSha: 'e'.repeat(40),
      base: 'main',
      state: 'open',
    });
    expect(await check(runId)).toMatchObject({
      outcome: 'pull_request_head_moved',
      comparison: { parent: 'match', tree: 'match', head: 'mismatch', target: 'match' },
      pullRequest: null,
    });
  });

  it('a different base: the branch on another parent, and a pull request against another branch', async () => {
    const other = await failedRun();
    const moved = commitOn(baseSha, { 'CHANGELOG.md': 'x\n' }, `elsewhere-${randomUUID()}`);
    commitOn(moved, RUN_FILES, other.branch);
    expect(await check(other.runId)).toMatchObject({
      outcome: 'branch_other_parent',
      comparison: { parent: 'mismatch' },
      pullRequest: null,
    });
    const retargeted = await failedRun();
    const head = commitOn(baseSha, RUN_FILES, retargeted.branch);
    github.pulls.push({
      number: 44,
      head: retargeted.branch,
      headSha: head,
      base: 'release',
      state: 'open',
    });
    expect(await check(retargeted.runId)).toMatchObject({
      outcome: 'pull_request_retargeted',
      comparison: { parent: 'match', tree: 'match', head: 'match', target: 'mismatch' },
      observed: { pullRequest: { number: 44, baseBranch: 'release' } },
      pullRequest: null,
    });
  });

  it('a provider timeout and a missing branch leave the effect unresolved', async () => {
    const { runId, branch } = await failedRun();
    github.timeout = true;
    let c;
    try {
      c = await check(runId);
    } finally {
      github.timeout = false;
    }
    expect(c).toMatchObject({
      outcome: 'provider_unavailable',
      effect: 'unresolved',
      detail: 'GitHub unreachable (TimeoutError)',
      observed: { branchSha: null, pullRequest: null, pullRequests: null },
      pullRequest: null,
    });
    // Nothing on GitHub yet: no branch is not proof that nothing was ever pushed.
    expect(await check(runId)).toMatchObject({
      outcome: 'branch_missing',
      effect: 'unresolved',
      observed: { branchSha: null, pullRequests: 0 },
    });
    commitOn(baseSha, RUN_FILES, branch);
    expect((await check(runId)).outcome).toBe('branch_without_pull_request');
    expect((await list(runId)).checks.map((x) => x.outcome)).toEqual([
      'branch_without_pull_request',
      'branch_missing',
      'provider_unavailable',
    ]);
    await untouched(runId, EVENTS);
  }, 60_000);

  it('refuses runs that cannot be checked, before any provider read', async () => {
    github.requests = [];
    const running = await failedRun({ state: 'running' });
    const notPublished = await failedRun({ authorize: false });
    const recorded = await failedRun();
    await q(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,45,'https://github.com/acme/orders/pull/45',$6,$7,'main',$8,'open',now())`,
      [
        tenant,
        p.company,
        ids.repo,
        ids.task,
        recorded.runId,
        recorded.branch,
        'c'.repeat(40),
        baseSha,
      ],
    );
    for (const [run, code] of [
      [running.runId, 'not_terminal'],
      [notPublished.runId, 'no_publication'],
      [recorded.runId, 'pull_request_recorded'],
    ] as const) {
      expect((await list(run)).refusal?.code).toBe(code);
      const r = await alice
        .at(native.publicUrl)
        .post(`/v1/agent-runs/${run}/publication-checks`, {}, h)
        .expect(409);
      expect(r.body).toMatchObject({ code: 'publication_check_unavailable', status: 409 });
      expect(r.body.detail).toBe((await list(run)).refusal?.message);
    }
    expect(github.requests).toEqual([]);
  });

  it('roles and tenants: an auditor reads but cannot check; another tenant sees nothing; rows are immutable', async () => {
    const { runId, branch } = await failedRun();
    commitOn(baseSha, RUN_FILES, branch);
    await check(runId);
    expect((await list(runId, carol)).checkCount).toBe(1);
    const denied = await carol
      .at(native.publicUrl)
      .post(`/v1/agent-runs/${runId}/publication-checks`, {}, h)
      .expect(403);
    expect(denied.body.code).toBe('forbidden');
    await bob
      .at(native.publicUrl)
      .get(`/v1/agent-runs/${runId}/publication-checks`, bh)
      .expect(404);
    await bob
      .at(native.publicUrl)
      .post(`/v1/agent-runs/${runId}/publication-checks`, {}, bh)
      .expect(404);
    await alice
      .at(native.publicUrl)
      .get(`/v1/agent-runs/${randomUUID()}/publication-checks`, h)
      .expect(404);
    expect((await list(runId)).checkCount).toBe(1);

    const rt = new pg.Client({ connectionString: db.runtimeUrl });
    await rt.connect();
    try {
      await expect(
        rt.query(`UPDATE run_publication_checks SET outcome = 'verified'`),
      ).rejects.toThrow(/permission denied/);
      await expect(rt.query(`DELETE FROM run_publication_checks`)).rejects.toThrow(
        /permission denied/,
      );
      // Without a tenant context nothing is visible.
      expect((await rt.query(`SELECT * FROM run_publication_checks`)).rows).toEqual([]);
    } finally {
      await rt.end();
    }
    await expect(
      q(`UPDATE run_publication_checks SET detail = 'x' WHERE run_id = $1`, [runId]),
    ).rejects.toThrow();
  });
});
