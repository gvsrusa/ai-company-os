import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, PullRequest } from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0071: CI evidence at the reviewed revision. Check runs are paged for the exact head within
 * a read budget; a read that could not cover every run is `incomplete` (or reports an observed
 * failure) and never green; evidence names the head and coverage and its digest covers the head;
 * a head that moves during the read is never credited with the old head's checks.
 *
 * GitHub is a local stand-in for its REST API (pulls and check runs); the real adapter talks
 * HTTP to it. Everything else is real: PostgreSQL with RLS, Keycloak tokens.
 */
let transport: Awaited<ReturnType<typeof githubTransport>>;
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);

type Page = { total_count: number; check_runs: unknown[] } | number;
/** GitHub stand-in: pull request heads by number; check-run pages by commit. */
const github = {
  server: undefined as Server | undefined,
  url: '',
  heads: new Map<number, string>(),
  pages: new Map<string, Page[]>(),
  /** Runs after a check-run page of the commit is served (simulates a push mid-read). */
  afterChecks: new Map<string, () => void>(),
  calls: [] as string[],
};
const runs = (from: number, n: number, conclusion = 'success') =>
  Array.from({ length: n }, (_, i) => ({
    id: from + i,
    name: `job-${from + i}`,
    status: 'completed',
    conclusion,
    html_url: `https://github.com/acme/orders/runs/${from + i}`,
  }));

const refresh = async (pr: string, as: ApiClient = alice) => {
  const result = await as
    .at(native.publicUrl)
    .post(`/v1/pull-requests/${pr}/refresh`, {}, h)
    .expect(200);
  const stored = await alice.get(`/v1/pull-requests/${pr}`, h).expect(200);
  expect(stored.body).toEqual(result.body);
  expect(stored.headers.etag).toBe(result.headers.etag);
  return PullRequest.parse(stored.body);
};
const ciEvidence = async (pr: string) =>
  (
    await db.su.query<{ summary: Record<string, unknown>; content_sha256: string; id: string }>(
      `SELECT id, summary, content_sha256 FROM evidence_records
        WHERE subject_id = $1 AND evidence_type = 'ci_check' ORDER BY created_at`,
      [pr],
    )
  ).rows;
const observations = async (pr: string) =>
  (
    await db.su.query<{
      evidence_id: string;
      head_sha: string;
      status: string;
      completeness: string;
      observed_runs: number;
      reported_total: number | null;
      check_run_ids: string[];
    }>(`SELECT * FROM ci_check_observations WHERE pull_request_id = $1 ORDER BY created_at`, [pr])
  ).rows;

let prNumber = 0;
const newPr = async (head: string) => {
  prNumber += 1;
  github.heads.set(prNumber, head);
  const id = (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,'open',now() - interval '1 minute') RETURNING id`,
      [
        p.tenant,
        p.company,
        ids.repo,
        ids.task,
        ids.run,
        prNumber,
        `https://github.com/acme/orders/pull/${prNumber}`,
        head,
        sha('f'),
      ],
    )
  ).rows[0]!.id;
  return { id, number: prNumber };
};

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const [path, query = ''] = (req.url ?? '').split('?') as [string, string?];
    github.calls.push(`${req.method} ${req.url}`);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const pull = /^\/repos\/acme\/orders\/pulls\/(\d+)$/.exec(path);
    if (req.method === 'GET' && pull) {
      const n = Number(pull[1]);
      const head = github.heads.get(n);
      if (!head) return reply(404, { message: 'Not Found' });
      return reply(200, {
        number: n,
        html_url: `https://github.com/acme/orders/pull/${n}`,
        state: 'open',
        head: { ref: 'work', sha: head },
        base: { ref: 'main' },
      });
    }
    const cr = /^\/repos\/acme\/orders\/commits\/([0-9a-f]{40})\/check-runs$/.exec(path);
    if (req.method === 'GET' && cr) {
      const commit = cr[1]!;
      const page = Number(new URLSearchParams(query).get('page') ?? '1');
      const pg = github.pages.get(commit)?.[page - 1] ?? { total_count: 0, check_runs: [] };
      github.afterChecks.get(commit)?.();
      if (typeof pg === 'number') return reply(pg, { message: 'Server Error' });
      return reply(200, {
        total_count: pg.total_count,
        check_runs: pg.check_runs.map((c) => ({ ...(c as object), head_sha: commit })),
      });
    }
    return reply(404, { message: 'Not Found' });
  });
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  db = await createTestDatabase();
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetch, github.url),
  });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'ci-coverage');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'ci-coverage-other') };

  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  native = await startNative(db.runtimeUrl, transport.env);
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
     VALUES ($1,$2,'ci-agent','CI','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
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
  await api?.close();
  await db?.drop();
  await new Promise((r) => github.server?.close(r));
  if (ids.secretVar) Reflect.deleteProperty(process.env, ids.secretVar);
});

describe('check runs paged for the exact head (ADR-0071)', () => {
  it('100 passing runs then a failure on page two: the failure is observed', async () => {
    const head = sha('1');
    github.pages.set(head, [
      { total_count: 101, check_runs: runs(1, 100) },
      { total_count: 101, check_runs: runs(101, 1, 'failure') },
    ]);
    const pr = await newPr(head);
    const r = await refresh(pr.id);
    expect(r).toMatchObject({
      headSha: head,
      checksStatus: 'failure',
      checksHeadSha: head,
      checksCompleteness: 'complete',
      checksTotal: 101,
    });
    expect(r.checks).toHaveLength(101);
    expect(r.checks[100]).toMatchObject({ id: '101', name: 'job-101', conclusion: 'failure' });
    const [ev, ...more] = await ciEvidence(pr.id);
    expect(more).toHaveLength(0);
    expect(ev!.summary).toMatchObject({
      status: 'failure',
      headSha: head,
      completeness: 'complete',
      observedRuns: 101,
      reportedTotal: 101,
    });
    const [obs] = await observations(pr.id);
    expect(obs).toMatchObject({
      evidence_id: ev!.id,
      head_sha: head,
      status: 'failure',
      completeness: 'complete',
      observed_runs: 101,
      reported_total: 101,
    });
    expect(obs!.check_run_ids).toHaveLength(101);
    expect(obs!.check_run_ids).toContain('101');
    // The GET endpoint returns the same read; a member may read it.
    const got = PullRequest.parse(
      (await dave.get(`/v1/pull-requests/${pr.id}`, h).expect(200)).body,
    );
    expect(got).toMatchObject({ checksStatus: 'failure', checksCompleteness: 'complete' });
  });

  it('identical summaries on different heads are separate evidence; a re-read is not', async () => {
    const a = sha('2');
    const b = sha('3');
    // The same runs (same ids, names and conclusions) at two heads.
    github.pages.set(a, [{ total_count: 1, check_runs: runs(500, 1) }]);
    github.pages.set(b, [{ total_count: 1, check_runs: runs(500, 1) }]);
    const pr = await newPr(a);
    expect(await refresh(pr.id)).toMatchObject({ checksStatus: 'success', checksHeadSha: a });
    github.heads.set(pr.number, b);
    expect(await refresh(pr.id)).toMatchObject({ checksStatus: 'success', checksHeadSha: b });
    await alice.post(`/v1/pull-requests/${pr.id}/refresh`, {}, h).expect(200);
    const ev = await ciEvidence(pr.id);
    expect(ev.map((e) => e.summary.headSha)).toEqual([a, b]);
    expect(new Set(ev.map((e) => e.content_sha256)).size).toBe(2);
    expect((await observations(pr.id)).map((o) => o.head_sha)).toEqual([a, b]);
  });

  it('a head that moves during the read is not credited with the old head’s checks', async () => {
    const old = sha('4');
    const moved = sha('5');
    github.pages.set(old, [{ total_count: 1, check_runs: runs(600, 1) }]);
    github.pages.set(moved, [{ total_count: 1, check_runs: runs(700, 1, 'failure') }]);
    const pr = await newPr(old);
    // A force-push lands while the old head's checks are being read.
    github.afterChecks.set(old, () => github.heads.set(pr.number, moved));
    const r = await refresh(pr.id);
    expect(r).toMatchObject({
      headSha: moved,
      checksHeadSha: moved,
      checksStatus: 'failure',
      checksCompleteness: 'complete',
    });
    expect(r.checks.map((c) => c.id)).toEqual(['700']);
    const ev = await ciEvidence(pr.id);
    expect(ev.map((e) => e.summary.headSha)).toEqual([moved]);
    expect(JSON.stringify(ev)).not.toContain(old);
  });

  it('a head that keeps moving gets no checks attributed at all', async () => {
    const heads = [sha('6'), sha('7'), sha('8'), sha('9')];
    const pr = await newPr(heads[0]!);
    for (const [i, x] of heads.entries()) {
      github.pages.set(x, [{ total_count: 1, check_runs: runs(800 + i, 1) }]);
      if (heads[i + 1]) github.afterChecks.set(x, () => github.heads.set(pr.number, heads[i + 1]!));
    }
    const r = await refresh(pr.id);
    expect(r.headSha).not.toBe(heads[0]);
    expect(r).toMatchObject({
      checksStatus: 'incomplete',
      checksCompleteness: 'unavailable',
      checksHeadSha: r.headSha,
      checks: [],
    });
    expect(await ciEvidence(pr.id)).toHaveLength(0);
  });

  it('a truncated listing is incomplete, never green, and records no evidence', async () => {
    const head = sha('a');
    // GitHub reports 150 runs but lists only 110 of them.
    github.pages.set(head, [
      { total_count: 150, check_runs: runs(1000, 100) },
      { total_count: 150, check_runs: runs(1100, 10) },
    ]);
    const pr = await newPr(head);
    const r = await refresh(pr.id);
    expect(r).toMatchObject({
      checksStatus: 'incomplete',
      checksCompleteness: 'truncated',
      checksTotal: 150,
      checksHeadSha: head,
    });
    expect(r.checks).toHaveLength(110);
    expect(await ciEvidence(pr.id)).toHaveLength(0);
  });

  it('an unavailable page is incomplete; a failure already seen is still reported', async () => {
    const head = sha('b');
    github.pages.set(head, [{ total_count: 120, check_runs: runs(2000, 100) }, 502]);
    const pr = await newPr(head);
    expect(await refresh(pr.id)).toMatchObject({
      checksStatus: 'incomplete',
      checksCompleteness: 'unavailable',
    });
    expect(await ciEvidence(pr.id)).toHaveLength(0);

    const failing = sha('c');
    github.pages.set(failing, [
      { total_count: 120, check_runs: [...runs(3000, 99), ...runs(3099, 1, 'failure')] },
      503,
    ]);
    github.heads.set(pr.number, failing);
    expect(await refresh(pr.id)).toMatchObject({
      checksStatus: 'failure',
      checksCompleteness: 'unavailable',
      checksHeadSha: failing,
    });
    const [ev] = await ciEvidence(pr.id);
    expect(ev!.summary).toMatchObject({
      status: 'failure',
      headSha: failing,
      completeness: 'unavailable',
      observedRuns: 100,
      reportedTotal: 120,
    });
    // The task Evidence tab reads the same coverage.
    // The task Evidence tab reads the same coverage (the arranged run is raw SQL, so only the
    // pull request part of the response is parsed).
    const te = (await alice.get(`/v1/tasks/${ids.task}/evidence`, h).expect(200)).body as {
      pullRequests: unknown[];
    };
    expect(
      te.pullRequests.map((x) => PullRequest.parse(x)).find((x) => x.id === pr.id),
    ).toMatchObject({
      checksStatus: 'failure',
      checksCompleteness: 'unavailable',
    });
  });

  it('the database refuses green without a complete read', async () => {
    const pr = await newPr(sha('d'));
    await expect(
      db.su.query(
        `UPDATE pull_requests SET checks_status = 'success', checks_completeness = 'truncated', checks_head_sha = head_sha WHERE id = $1`,
        [pr.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.su.query(
        `UPDATE pull_requests SET checks_status = 'neutral', checks_completeness = 'unavailable', checks_head_sha = head_sha WHERE id = $1`,
        [pr.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    const [ev] = await ciEvidence(
      (
        await db.su.query<{ id: string }>(
          `SELECT id FROM pull_requests WHERE number = 1 AND tenant_id = $1`,
          [p.tenant],
        )
      ).rows[0]!.id,
    );
    await expect(
      db.su.query(
        `INSERT INTO ci_check_observations (tenant_id, company_id, evidence_id, pull_request_id, head_sha, status, completeness, observed_runs, check_run_ids, content_sha256)
         VALUES ($1,$2,$3,$4,$5,'success','truncated',1,'{}',$6)`,
        [p.tenant, p.company, ev!.id, pr.id, sha('d'), `sha256:${'e'.repeat(64)}`],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    // Observations are immutable.
    await expect(
      db.su.query(`UPDATE ci_check_observations SET observed_runs = 0 WHERE evidence_id = $1`, [
        ev!.id,
      ]),
    ).rejects.toThrow(/immutable/);
  });
});

describe('isolation (ADR-0071)', () => {
  it('another tenant cannot read or refresh a pull request, nor see its observations', async () => {
    const head = sha('e');
    github.pages.set(head, [{ total_count: 1, check_runs: runs(9000, 1) }]);
    const pr = await newPr(head);
    await refresh(pr.id);
    await bob.get(`/v1/pull-requests/${pr.id}`, bh).expect(404);
    await bob.at(native.publicUrl).post(`/v1/pull-requests/${pr.id}/refresh`, {}, bh).expect(404);
    // Naming alice's tenant does not help a non-member.
    await bob.get(`/v1/pull-requests/${pr.id}`, h).expect(404);
    const bobId = (await bob.get('/v1/me').expect(200)).body.id as string;
    const seen = await asRuntime(
      db.runtimeUrl,
      { userId: bobId, tenantId: bh['X-Tenant-Id'] },
      (c) => c.query(`SELECT count(*)::int AS n FROM ci_check_observations`),
    );
    expect(seen.rows[0].n).toBe(0);
    const own = await asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: p.tenant }, (c) =>
      c.query(`SELECT count(*)::int AS n FROM ci_check_observations WHERE pull_request_id = $1`, [
        pr.id,
      ]),
    );
    expect(own.rows[0].n).toBe(1);
  });

  it('refreshing needs task.write; a non-member gets nothing', async () => {
    const pr = await newPr(sha('0'));
    await alice.get(`/v1/pull-requests/${randomUUID()}`, h).expect(404);
    // An auditor reads but cannot refresh.
    const carol = await api.as('carol@alpha.test');
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${p.tenant}/invitations`, { role: 'auditor' }).expect(201))
        .body,
    );
    await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
    await carol.get(`/v1/pull-requests/${pr.id}`, h).expect(200);
    await carol.at(native.publicUrl).post(`/v1/pull-requests/${pr.id}/refresh`, {}, h).expect(403);
  });
});
