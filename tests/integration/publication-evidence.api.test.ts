import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskEvidence } from '@aicos/contracts';
import {
  InvitationCreated,
  ReviewQuestion,
  RunPublicationCheck,
  RunPublicationChecks,
  TaskPublicationEvidence,
} from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { githubTransport } from '../support/github-transport.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { git, gitRoot, type GitRoot } from '../support/git.js';

/**
 * ADR-0170: "Attach verified PR to task". A run's publication reached GitHub but the worker lost
 * the answer (ADR-0167 verified it). Attaching compares GitHub again and commits one task
 * evidence record with provenance back to that observation. GitHub is the ADR-0167 stand-in
 * backed by a REAL git repository; PostgreSQL with RLS and Keycloak tokens are real.
 *
 * - Attach twice (and twice at once): one record, cited in review through a review question.
 * - Between display and attachment: head moved, retargeted, closed, incomplete tree, access
 *   revoked (GitHub 401, connection revoked, the person demoted): zero new evidence each.
 * - Racing an ordinary pull request record: neither path creates a second publication.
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
  /** Every read answers 401 (the token lost access). */
  deny: false,
  /** Tree listings say the provider truncated them. */
  truncate: false,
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
    if (github.deny) return reply(401, { message: 'Bad credentials' });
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
        return reply(200, { sha: t[1], tree, truncated: github.truncate });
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
        { title: 'Export orders', repositoryId: ids.repo, reviewerUserId: ids.alice },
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

const attachPath = (runId: string, checkId: string) =>
  `/v1/agent-runs/${runId}/publication-checks/${checkId}/task-evidence`;
const attach = (runId: string, c: RunPublicationCheck, who: ApiClient = alice) =>
  who.at(native.publicUrl).post(
    attachPath(runId, c.id),
    {
      pullRequestNumber: c.observed.pullRequest?.number ?? 1,
      headSha: c.observed.pullRequest?.headSha ?? '0'.repeat(40),
    },
    h,
  );
type RunPublicationCheck = ReturnType<typeof RunPublicationCheck.parse>;
/** The arranged runs carry no limits, so the body is read without parsing its runs. */
type TaskEvidenceBody = Pick<ReturnType<typeof TaskEvidence.parse>, 'evidence' | 'pullRequests'>;

/** Everything an attachment could leave behind, for the task and run. */
async function trace(runId: string) {
  const [r] = await q<{ ev: number; links: number; checks: number; prs: number; opened: number }>(
    `SELECT (SELECT count(*)::int FROM evidence_records WHERE subject_type = 'task' AND subject_id = $2
               AND evidence_type = 'publication_observation' AND summary->>'runId' = $1::text) AS ev,
            (SELECT count(*)::int FROM task_publication_evidence WHERE run_id = $1::uuid) AS links,
            (SELECT count(*)::int FROM run_publication_checks WHERE run_id = $1::uuid) AS checks,
            (SELECT count(*)::int FROM pull_requests WHERE run_id = $1::uuid) AS prs,
            (SELECT count(*)::int FROM run_events WHERE run_id = $1::uuid AND type = 'PR_OPENED') AS opened`,
    [runId, ids.task],
  );
  return r;
}

/** A lost publication: GitHub has the run's exact commit and an open pull request at it. */
async function recovered(number: number) {
  const run = await failedRun();
  const head = commitOn(baseSha, RUN_FILES, run.branch);
  const pull: Pull = { number, head: run.branch, headSha: head, base: 'main', state: 'open' };
  github.pulls.push(pull);
  const c = await check(run.runId, dave);
  expect(c.outcome).toBe('verified');
  return { ...run, head, pull, c };
}

describe('attach a recovered pull request to its task (ADR-0170)', () => {
  it('attaches once: a fresh comparison, one task evidence record; a repeat returns it; it is cited in review', async () => {
    const { runId, head, c } = await recovered(51);
    github.requests = [];
    const r = await attach(runId, c, dave);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const a = TaskPublicationEvidence.parse(r.body);
    expect(a).toMatchObject({
      taskId: ids.task,
      runId,
      attemptSeq: 4,
      repository: 'acme/orders',
      pullRequest: { number: 51, url: 'https://github.com/acme/orders/pull/51' },
      headSha: head,
      baseSha,
      treeSha: git(dir, 'rev-parse', `${head}^{tree}`),
      selectedCheckId: c.id,
      attachedBy: ids.dave,
    });
    expect(a.observationCheckId).not.toBe(c.id);
    expect(Date.parse(a.observedAt)).toBeGreaterThanOrEqual(Date.parse(c.checkedAt));
    // GitHub was read again, never written.
    expect(github.requests.length).toBeGreaterThan(0);
    expect(mutations()).toEqual([]);
    // Twice, and twice at once: the one record.
    const again = await attach(runId, c, alice);
    expect(again.status).toBe(200);
    expect(TaskPublicationEvidence.parse(again.body).id).toBe(a.id);
    const both = await Promise.all([attach(runId, c), attach(runId, c, dave)]);
    expect(both.map((x) => x.status)).toEqual([200, 200]);
    expect(await trace(runId)).toEqual({ ev: 1, links: 1, checks: 2, prs: 0, opened: 0 });
    // The run's outcome and history are untouched: not its recorded publication.
    await untouched(runId, EVENTS);
    // The evidence record, with provenance back to the observation.
    const te = (await alice.get(`/v1/tasks/${ids.task}/evidence`, h).expect(200))
      .body as TaskEvidenceBody;
    const ev = te.evidence.filter((e) => e.evidenceType === 'publication_observation');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      id: a.evidenceId,
      subjectType: 'task',
      subjectId: ids.task,
      origin: 'github',
      artifactUri: 'https://github.com/acme/orders/pull/51',
      observedAt: a.observedAt,
      summary: {
        observation: 'verified_pull_request',
        repository: 'acme/orders',
        pullRequest: { number: 51 },
        headSha: head,
        runId,
        attemptSeq: 4,
        selectedCheckId: c.id,
        observationCheckId: a.observationCheckId,
      },
    });
    expect(te.pullRequests.filter((x) => x.runId === runId)).toEqual([]);
    // Listed with the run's checks; the latest (fresh) observation offers no second attachment.
    const l = await list(runId, carol);
    expect(l.attachments).toEqual([a]);
    expect(l.checks[0]?.id).toBe(a.observationCheckId);
    // Cited in review: the reviewer asks a teammate about exactly this record.
    for (const s of ['ready', 'running', 'in_review'])
      await q(`UPDATE tasks SET state = $2 WHERE id = $1`, [ids.task, s]);
    await q(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id, created_at)
       VALUES ($1, $2, $3, 'running', 'in_review', 'agent', gen_random_uuid(), 'run completed unverified', gen_random_uuid(), clock_timestamp())`,
      [tenant, p.company, ids.task],
    );
    const [rt] = await q<{ id: string }>(
      `SELECT task_review_transition(tenant_id, id) AS id FROM tasks WHERE id = $1`,
      [ids.task],
    );
    const asked = await alice
      .post(
        `/v1/tasks/${ids.task}/review-questions`,
        {
          reviewTransitionId: rt?.id,
          assigneeUserId: ids.dave,
          evidenceId: a.evidenceId,
          question: 'Is PR 51 the code this run tested?',
        },
        h,
      )
      .expect(201);
    expect(ReviewQuestion.parse(asked.body).cited).toMatchObject({
      type: 'evidence',
      id: a.evidenceId,
      evidenceType: 'publication_observation',
    });
    await q(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [ids.task]);
  });

  it('GitHub changed between display and attachment: zero new evidence for each', async () => {
    const cases: [string, (x: Awaited<ReturnType<typeof recovered>>) => void, string][] = [
      [
        'head moved',
        (x) => {
          x.pull.headSha = commitOn(
            x.head,
            { 'src/export.ts': 'export const rows = 7;\n' },
            x.branch,
          );
        },
        'branch_other_parent',
      ],
      ['retargeted', (x) => void (x.pull.base = 'release'), 'pull_request_retargeted'],
      ['closed', (x) => void (x.pull.state = 'closed'), 'pull_request_closed'],
      ['incomplete tree', () => void (github.truncate = true), 'incomplete_response'],
      ['token revoked', () => void (github.deny = true), 'provider_unavailable'],
    ];
    let n = 60;
    for (const [name, change, reason] of cases) {
      const x = await recovered(n++);
      const before = await trace(x.runId);
      change(x);
      let r;
      try {
        r = await attach(x.runId, x.c);
      } finally {
        github.truncate = false;
        github.deny = false;
      }
      expect(r.status, name).toBe(409);
      expect(r.body, name).toMatchObject({ code: 'publication_evidence_unavailable' });
      expect(r.body.detail, name).toContain(reason.replace(/_/g, ' '));
      expect(r.body.detail, name).toContain('Nothing was attached.');
      expect(await trace(x.runId), name).toEqual(before);
    }
    // The pull request and head shown are not the check's: 412 before any provider read.
    const x = await recovered(70);
    github.requests = [];
    const stale = await alice
      .at(native.publicUrl)
      .post(attachPath(x.runId, x.c.id), { pullRequestNumber: 70, headSha: 'f'.repeat(40) }, h)
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    expect(github.requests).toEqual([]);
    // A check that is not verified cannot be attached.
    const y = await failedRun();
    commitOn(baseSha, RUN_FILES, y.branch);
    const unverified = await check(y.runId);
    const nv = await attach(y.runId, unverified);
    expect(nv.status).toBe(409);
    expect(nv.body).toMatchObject({ code: 'publication_evidence_unavailable' });
    expect(nv.body.detail).toMatch(/Only a verified check/);
    expect((await trace(y.runId)).ev).toBe(0);
  });

  it('access revoked between display and attachment: connection, role, tenant', async () => {
    const x = await recovered(80);
    const before = await trace(x.runId);
    await q(
      // The connection lost its access (a failed verification) after the check was shown.
      `UPDATE connections SET status = 'failed' WHERE id = $1`,
      [ids.connection],
    );
    try {
      const r = await attach(x.runId, x.c).expect(409);
      expect(r.body.detail).toMatch(/no GitHub repository with an active connection/);
    } finally {
      await q(`UPDATE connections SET status = 'active' WHERE id = $1`, [ids.connection]);
    }
    // An auditor reads checks but cannot write task evidence; another tenant finds nothing.
    await attach(x.runId, x.c, carol).expect(403);
    await bob
      .at(native.publicUrl)
      .post(attachPath(x.runId, x.c.id), { pullRequestNumber: 80, headSha: x.head }, bh)
      .expect(404);
    await alice
      .at(native.publicUrl)
      .post(attachPath(x.runId, randomUUID()), { pullRequestNumber: 80, headSha: x.head }, h)
      .expect(404);
    // The member demoted to auditor after seeing the check.
    await q(`UPDATE memberships SET role = 'auditor' WHERE user_id = $1 AND tenant_id = $2`, [
      ids.dave,
      tenant,
    ]);
    try {
      await attach(x.runId, x.c, dave).expect(403);
    } finally {
      await q(`UPDATE memberships SET role = 'member' WHERE user_id = $1 AND tenant_id = $2`, [
        ids.dave,
        tenant,
      ]);
    }
    expect(await trace(x.runId)).toEqual(before);
    // Unknown body fields are refused.
    await alice
      .at(native.publicUrl)
      .post(attachPath(x.runId, x.c.id), { pullRequestNumber: 80, headSha: x.head, extra: 1 }, h)
      .expect(400);
    // The link is immutable and invisible without a tenant context.
    expect((await attach(x.runId, x.c)).status).toBe(201);
    const rt = new pg.Client({ connectionString: db.runtimeUrl });
    await rt.connect();
    try {
      await expect(
        rt.query(`UPDATE task_publication_evidence SET head_sha = head_sha`),
      ).rejects.toThrow(/permission denied/);
      expect((await rt.query(`SELECT * FROM task_publication_evidence`)).rows).toEqual([]);
    } finally {
      await rt.end();
    }
    await expect(
      q(`DELETE FROM task_publication_evidence WHERE run_id = $1`, [x.runId]),
    ).rejects.toThrow(/immutable/);
  });

  it('races an ordinary pull request record: neither path makes a second publication', async () => {
    const recordPr = (c: pg.Client, x: Awaited<ReturnType<typeof recovered>>) =>
      c.query(
        `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'main',$10,'open',now())`,
        [
          tenant,
          p.company,
          ids.repo,
          ids.task,
          x.runId,
          x.pull.number,
          `https://github.com/acme/orders/pull/${x.pull.number}`,
          x.branch,
          x.head,
          baseSha,
        ],
      );
    // 1. The pull request is being recorded (uncommitted) when the attachment reaches the link.
    const x = await recovered(90);
    const worker = new pg.Client({ connectionString: db.superUrl });
    await worker.connect();
    try {
      await worker.query('BEGIN');
      await recordPr(worker, x);
      const pending = attach(x.runId, x.c).then((r) => r);
      let waited = false;
      // The attachment waits for the pull request record (the task row or the run's lock).
      for (let i = 0; i < 100; i++) {
        const [w] = await q<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`,
        );
        if ((w?.n ?? 0) > 0) {
          waited = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(waited).toBe(true);
      await worker.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('publication_evidence_unavailable');
      expect(r.body.detail).toMatch(/recorded its pull request/);
    } finally {
      await worker.end();
    }
    expect(await trace(x.runId)).toMatchObject({ ev: 0, links: 0, prs: 1 });
    // Afterwards the run is no longer checkable or attachable.
    expect((await list(x.runId)).refusal?.code).toBe('pull_request_recorded');
    expect((await attach(x.runId, x.c)).status).toBe(409);

    // 2. Attached first, then the ordinary record: still exactly one publication.
    const y = await recovered(91);
    expect((await attach(y.runId, y.c)).status).toBe(201);
    await recordPr(db.su, y);
    expect(await trace(y.runId)).toMatchObject({ ev: 1, links: 1, prs: 1, opened: 0 });
    const te = (await alice.get(`/v1/tasks/${ids.task}/evidence`, h).expect(200))
      .body as TaskEvidenceBody;
    expect(te.pullRequests.filter((pr) => pr.runId === y.runId)).toHaveLength(1);
    // The attachment stays an observation, listed beside the now-recorded run.
    expect((await list(y.runId)).attachments).toHaveLength(1);
  });
});
