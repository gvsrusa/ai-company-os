import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  InvitationCreated,
  MergeCompletion,
  PullRequest,
  RepositoryCheckPolicy,
  RepositoryMergeMode,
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
 * ADR-0082: a destination-safe merge mode. With `external`, an approved merge is completed by a
 * person on GitHub; the platform issues zero merge writes and records the merge only once it
 * observes the pull request merged at the approved head into the approved destination. The mode
 * and its version are bound in the shared target (person's and agent's requests alike); a change
 * revokes open requests and fails any that escaped, before any GitHub call.
 *
 * GitHub is a local stand-in (pulls, check runs, merge) that records every call; everything
 * else is real: PostgreSQL with RLS, Keycloak tokens, the worker role.
 */
let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeAlice: ApiClient;
let alice: ApiClient; // owner (requests, executes, changes the mode)
let carol: ApiClient; // admin (approves)
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};

const ACTIONS = { id: 15368, slug: 'github-actions' };
interface Run {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app: { id: number; slug: string };
  started_at: string;
}
let runSeq = 5000;
let clock = Date.parse('2026-11-28T09:00:00Z');
const ci = (name: string, conclusion: string | null = 'success'): Run => {
  runSeq += 1;
  clock += 60_000;
  return {
    id: runSeq,
    name,
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
    app: ACTIONS,
    started_at: new Date(clock).toISOString(),
  };
};

interface Pr {
  head: string;
  base: string;
  state: 'open' | 'merged' | 'closed';
  mergedBy?: string;
}
const github = {
  server: undefined as Server | undefined,
  url: '',
  prs: new Map<number, Pr>(),
  checks: new Map<string, Run[]>(),
  /** Platform merge calls (PUT …/merge). Must stay empty in external mode. */
  merges: [] as number[],
  calls: [] as string[],
  /** Drop the connection of the next GET of these pull requests (a lost response). */
  drop: new Set<number>(),
};
const pullReads = (n: number) =>
  github.calls.filter((c) => c === `GET /repos/acme/orders/pulls/${n}`).length;
const callsFor = (n: number) => github.calls.filter((c) => c.includes(`/pulls/${n}`)).length;

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const [path] = (req.url ?? '').split('?') as [string];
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
        const runs = github.checks.get(cr[1]!) ?? [];
        return reply(200, {
          total_count: runs.length,
          check_runs: runs.map((r) => ({ ...r, head_sha: cr[1] })),
        });
      }
      const pr = /^\/repos\/acme\/orders\/pulls\/(\d+)(\/merge)?$/.exec(path);
      const n = Number(pr?.[1]);
      const cur = github.prs.get(n);
      if (!pr || !cur) return reply(404, { message: 'Not Found' });
      if (req.method === 'GET' && !pr[2]) {
        if (github.drop.delete(n)) return req.socket.destroy();
        return reply(200, {
          number: n,
          html_url: `https://github.com/acme/orders/pull/${n}`,
          state: cur.state === 'open' ? 'open' : 'closed',
          merged_at: cur.state === 'merged' ? '2026-11-28T10:00:00Z' : null,
          merge_commit_sha: cur.state === 'merged' ? 'c'.repeat(40) : 'e'.repeat(40),
          merged_by: cur.state === 'merged' && cur.mergedBy ? { login: cur.mergedBy } : null,
          head: { ref: `feature-${n}`, sha: cur.head },
          base: { ref: cur.base },
        });
      }
      if (req.method === 'PUT' && pr[2]) {
        const body = JSON.parse(raw) as { sha: string };
        if (body.sha !== cur.head) return reply(409, { message: 'Head branch was modified.' });
        cur.state = 'merged';
        github.merges.push(n);
        return reply(200, { sha: 'c'.repeat(40), merged: true, message: 'merged' });
      }
      return reply(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
  db = await createTestDatabase(process.env.R8A_MIGRATE_TO ?? 'latest');
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetch, github.url),
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'merge-mode');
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
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'merge-mode-other') };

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
       VALUES ($1,$2,'merge-mode-agent','Merger','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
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
const headOf = (n: number) => n.toString(16).padStart(40, 'a');
/** An open pull request with green CI, tracked and read once (a refresh). */
const openPr = async (runs: Run[] = [ci('integration'), ci('lint')]) => {
  prSeq += 1;
  const n = prSeq;
  const head = headOf(n);
  github.prs.set(n, { head, base: 'main', state: 'open' });
  github.checks.set(head, runs);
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
        'f'.repeat(40),
      ],
    )
  ).rows[0]!.id;
  PullRequest.parse((await alice.post(`/v1/pull-requests/${id}/refresh`, {}, h).expect(200)).body);
  return { id, n, head, gh: github.prs.get(n)! };
};

const modeUrl = () => `/v1/repositories/${ids.repo}/merge-mode`;
const mode = async (as: ApiClient = alice) =>
  RepositoryMergeMode.parse((await as.get(modeUrl(), h).expect(200)).body);
const setMode = async (m: 'direct' | 'external') =>
  RepositoryMergeMode.parse(
    (
      await nativeAlice
        .put(modeUrl(), { mode: m }, { ...h, 'If-Match': `"${(await mode()).version}"` })
        .expect(200)
    ).body,
  );
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const get = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body);
const decide = async (id: string) =>
  carol
    .at(native.publicUrl)
    .post(
      `/v1/approval-requests/${id}/decisions`,
      { decision: 'approve', reason: 'ok' },
      ifm((await get(id)).version),
    );
/** ADR-0116: the state changes recorded for one pull request, oldest first. */
const stateChanges = async (pr: string) =>
  (
    await db.su.query<Record<string, unknown>>(
      `SELECT from_state, to_state, via, provider_merged_by, provider_merge_commit_sha, actor_id
         FROM pull_request_state_changes WHERE pull_request_id = $1 ORDER BY created_at, id`,
      [pr],
    )
  ).rows;
const execute = async (id: string, version?: number) =>
  alice
    .at(native.publicUrl)
    .post(`/v1/approval-requests/${id}/execute`, {}, ifm(version ?? (await get(id)).version));
const completion = async (id: string, as: ApiClient = nativeAlice, headers = h) =>
  MergeCompletion.parse(
    (await as.get(`/v1/approval-requests/${id}/merge-completion`, headers).expect(200)).body,
  );

async function agentAsks(n: number): Promise<string> {
  const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 1 });
  try {
    const out = await withRunTx(wdb, { tenantId: p.tenant, runId: ids.run! }, (trx) =>
      requestPullRequestMerge(
        trx,
        { tenantId: p.tenant, runId: ids.run!, exp: 0 } as WorkEnvelope,
        { company_id: p.company, task_id: ids.task!, agent_id: ids.agent!, correlation_id: null },
        { pullRequestNumber: n, reason: 'Ready to ship.' },
      ),
    );
    return (out.data as { approvalRequestId: string }).approvalRequestId;
  } finally {
    await wdb.destroy();
  }
}
const humanAsks = async (prId: string) =>
  ApprovalRequest.parse(
    (
      await alice
        .at(native.publicUrl)
        .post(
          `/v1/companies/${p.company}/approval-requests`,
          { action: 'pull_request.merge', target: { pullRequestId: prId }, reason: 'Reviewed.' },
          h,
        )
        .expect(201)
    ).body,
  ).id;
type Path = 'person' | 'agent';
const PATHS: Path[] = ['person', 'agent'];
/** An approved request for `pr`, raised by a person (API) or an agent (worker, as its run). */
const approvedVia = async (path: Path, pr: { id: string; n: number }) => {
  const id = path === 'person' ? await humanAsks(pr.id) : await agentAsks(pr.n);
  const d = await decide(id);
  expect(d.status, JSON.stringify(d.body)).toBe(200);
  return id;
};
const evidenceOf = async (requestId: string) =>
  (
    await db.su.query<{ origin: string; summary: Record<string, unknown> }>(
      `SELECT origin, summary FROM evidence_records WHERE subject_type = 'approval_request' AND subject_id = $1`,
      [requestId],
    )
  ).rows;

describe('merge mode setting (ADR-0082)', () => {
  it('defaults to direct; owners and admins change it with If-Match; tenant-scoped and audited', async () => {
    const original = await dave.get(modeUrl(), h).expect(200);
    const rust = await client(native.publicUrl, 'dave@alpha.test').get(modeUrl(), h).expect(200);
    expect(rust.text).toBe(original.text);
    expect(rust.headers.etag).toBe(original.headers.etag);
    const d = RepositoryMergeMode.parse(rust.body);
    expect(d).toMatchObject({ mode: 'direct', version: 0, providerCiEnforcement: 'unknown' });
    const put = (body: unknown, headers = ifm(0), as: ApiClient = nativeAlice) =>
      as.put(modeUrl(), body, headers);
    await put({ mode: 'sometimes' }).expect(400);
    await put({ mode: 'external', extra: 1 }).expect(400);
    await put({ mode: 'external' }, ifm(0), dave).expect(403);
    await bob.get(modeUrl(), bh).expect(404);
    await put({ mode: 'external' }, { ...bh, 'If-Match': '"0"' }, bob).expect(404);
    expect((await put({ mode: 'external' }, h).expect(428)).body.code).toBe(
      'precondition_required',
    );
    await put({ mode: 'external' }, ifm(4)).expect(412);
    const stored = await put({ mode: 'external' }, ifm(0), carol).expect(200);
    expect(stored.headers.etag).toBe('"1"');
    expect(RepositoryMergeMode.parse(stored.body)).toMatchObject({
      mode: 'external',
      version: 1,
      updatedBy: ids.carol,
      invalidatedRequestIds: [],
    });
    // A second writer holding the old version loses.
    expect((await put({ mode: 'direct' }, ifm(0)).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    const audit = await db.su.query(
      `SELECT event_metadata FROM audit_events WHERE action = 'repository.merge_mode_updated' AND resource_id = $1`,
      [ids.repo],
    );
    expect(audit.rowCount).toBe(1);
    // Back to direct for the next test.
    expect((await setMode('direct')).version).toBe(2);
  });

  it('RLS: another tenant sees no mode; members cannot write; the worker reads only its run company', async () => {
    const other = await asRuntime(
      db.runtimeUrl,
      { userId: ids.bob!, tenantId: bh['X-Tenant-Id']! },
      (c) => c.query(`SELECT count(*)::int AS n FROM repository_merge_modes`),
    );
    expect(other.rows[0].n).toBe(0);
    const own = await asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: p.tenant }, (c) =>
      c.query(`SELECT count(*)::int AS n FROM repository_merge_modes`),
    );
    expect(own.rows[0].n).toBe(1);
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: p.tenant }, (c) =>
        c.query(`UPDATE repository_merge_modes SET updated_by = $1`, [randomUUID()]),
      ),
    ).rejects.toThrow(/row-level security/);
    const daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
    const asMember = await asRuntime(db.runtimeUrl, { userId: daveId, tenantId: p.tenant }, (c) =>
      c.query(`UPDATE repository_merge_modes SET mode = 'external', updated_by = $1`, [daveId]),
    );
    expect(asMember.rowCount).toBe(0);
    const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 1 });
    try {
      const mine = await withRunTx(wdb, { tenantId: p.tenant, runId: ids.run! }, (trx) =>
        trx.selectFrom('repository_merge_modes').select('repository_id').execute(),
      );
      expect(mine).toHaveLength(1);
      const foreign = await withRunTx(wdb, { tenantId: randomUUID(), runId: ids.run! }, (trx) =>
        trx.selectFrom('repository_merge_modes').select('repository_id').execute(),
      );
      expect(foreign).toHaveLength(0);
    } finally {
      await wdb.destroy();
    }
  });
});

describe('external completion: zero platform merge writes (ADR-0082)', () => {
  it('binds the mode identically on both request paths and shows what to complete on GitHub', async () => {
    const m = await setMode('external');
    const pr = await openPr();
    const human = await get(await humanAsks(pr.id));
    expect(human.target.mergeMode).toEqual({ mode: 'external', version: m.version });
    await expect(agentAsks(pr.n)).rejects.toThrow(/already open/);
    await alice
      .post(
        `/v1/approval-requests/${human.id}/revoke`,
        { reason: 'Agent asks.' },
        ifm(human.version),
      )
      .expect(200);
    const agentId = await agentAsks(pr.n);
    const agent = await get(agentId);
    expect(agent.target).toEqual(human.target);
    expect(agent.targetDigest).toBe(human.targetDigest);
    const path = `/v1/approval-requests/${agentId}/merge-completion`;
    const person = await dave.get(path, h).expect(200);
    const rust = await client(native.publicUrl, 'dave@alpha.test').get(path, h).expect(200);
    expect(rust.text).toBe(person.text);
    expect(rust.headers.etag).toBe(person.headers.etag);
    const c = MergeCompletion.parse(rust.body);
    expect(c).toMatchObject({
      mode: 'external',
      state: 'current',
      owner: 'acme',
      repo: 'orders',
      number: pr.n,
      headSha: pr.head,
      baseBranch: 'main',
      providerUrl: `https://github.com/acme/orders/pull/${pr.n}`,
      providerCiEnforcement: 'unknown',
    });
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/approval-requests/${agentId}/merge-completion`, bh)
      .expect(404);
  });

  for (const path of PATHS) {
    it(`${path}: open stays approved; merged on GitHub at the head and base is recorded once`, async () => {
      const pr = await openPr();
      const id = await approvedVia(path, pr);
      const open = await execute(id);
      expect(open.status).toBe(409);
      expect(open.body.code).toBe('external_merge_pending');
      expect((await get(id)).status).toBe('approved');
      // A person merges on GitHub.
      Object.assign(pr.gh, { state: 'merged', mergedBy: 'octo-dev' });
      const done = await execute(id);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      const r = ApprovalRequest.parse(done.body);
      expect(r.status).toBe('executed');
      expect(r.execution?.result).toMatchObject({
        merged: true,
        completedOn: 'github',
        headSha: pr.head,
        baseBranch: 'main',
        approvedBy: [ids.carol],
        github: {
          state: 'merged',
          headSha: pr.head,
          baseBranch: 'main',
          mergedBy: 'octo-dev',
          mergedAt: '2026-11-28T10:00:00Z',
          mergeCommitSha: 'c'.repeat(40),
        },
        providerCiEnforcement: 'unknown',
      });
      const ev = await evidenceOf(id);
      expect(ev).toHaveLength(1);
      expect(ev[0]!.origin).toBe('github:pulls/observed-merge');
      // ADR-0116: one observed change, the merger GitHub named apart from who executed.
      const merge = {
        from_state: 'open',
        to_state: 'merged',
        via: 'approved_merge',
        provider_merged_by: 'octo-dev',
        provider_merge_commit_sha: 'c'.repeat(40),
        actor_id: ids.alice,
      };
      expect(await stateChanges(pr.id)).toEqual([merge]);
      // A replay (the response was lost): the recorded result, no second observation.
      const reads = pullReads(pr.n);
      const again = await execute(id, r.version - 1);
      expect(again.status).toBe(200);
      expect(pullReads(pr.n)).toBe(reads);
      expect(await evidenceOf(id)).toHaveLength(1);
      expect(await stateChanges(pr.id)).toEqual([merge]);
      expect(github.merges).toEqual([]);
    });

    it(`${path}: a retarget at the same head is never completed (open or merged)`, async () => {
      const a = await openPr();
      const ida = await approvedVia(path, a);
      a.gh.base = 'release';
      const x = await execute(ida);
      expect(x.status).toBe(409);
      expect(x.body.detail).toContain('now targets release');
      expect((await get(ida)).status).toBe('failed');
      // Retargeted and merged on GitHub at exactly the approved head.
      const b = await openPr();
      const idb = await approvedVia(path, b);
      Object.assign(b.gh, { base: 'release', state: 'merged' });
      const y = await execute(idb);
      expect(y.status).toBe(409);
      expect(y.body.detail).toContain('merged on GitHub into release, not the approved main');
      expect((await get(idb)).status).toBe('failed');
      expect((await get(idb)).execution?.result ?? null).toBeNull();
      expect(github.merges).toEqual([]);
    });

    it(`${path}: merged at another head is never completed`, async () => {
      const pr = await openPr();
      const id = await approvedVia(path, pr);
      Object.assign(pr.gh, { head: 'd'.repeat(40), state: 'merged' });
      const x = await execute(id);
      expect(x.status).toBe(409);
      expect(x.body.detail).toContain('not the approved head');
      expect((await get(id)).status).toBe('failed');
      expect(await evidenceOf(id)).toHaveLength(0);
      expect(github.merges).toEqual([]);
    });

    it(`${path}: a closed, unmerged pull request stays distinguishable from a merge`, async () => {
      const pr = await openPr();
      const id = await approvedVia(path, pr);
      pr.gh.state = 'closed';
      const x = await execute(id);
      expect(x.status).toBe(409);
      expect(x.body.code).toBe('pull_request_closed_unmerged');
      const r = await get(id);
      expect(r.status).toBe('failed');
      expect(r.execution?.error).toContain('closed on GitHub without being merged');
      expect(r.execution?.result ?? null).toBeNull();
      const tracked = await db.su.query(`SELECT state FROM pull_requests WHERE id = $1`, [pr.id]);
      expect(tracked.rows[0].state).toBe('open');
      expect(github.merges).toEqual([]);
    });

    it(`${path}: a lost GitHub response leaves the request approved; the retry records one observation`, async () => {
      const pr = await openPr();
      const id = await approvedVia(path, pr);
      pr.gh.state = 'merged';
      github.drop.add(pr.n);
      const x = await execute(id);
      expect(x.status).toBe(503);
      expect((await get(id)).status).toBe('approved');
      expect(await evidenceOf(id)).toHaveLength(0);
      const done = await execute(id);
      expect(done.status).toBe(200);
      expect(await evidenceOf(id)).toHaveLength(1);
      expect(github.merges).toEqual([]);
    });
  }

  it('a rerun after the final read: no merge call; the observed checks are recorded as they were', async () => {
    // Require the integration check (observed on earlier reads), then approve while it is green.
    const pol = RepositoryCheckPolicy.parse(
      (await alice.get(`/v1/repositories/${ids.repo}/required-checks`, h).expect(200)).body,
    );
    await alice
      .put(
        `/v1/repositories/${ids.repo}/required-checks`,
        { requiredChecks: [{ name: 'integration', appId: String(ACTIONS.id) }] },
        ifm(pol.version),
      )
      .expect(200);
    for (const path of PATHS) {
      const x = await openPr();
      const id = await approvedVia(path, x);
      // A rerun starts (and fails) after approval; GitHub merges anyway (its rules are unknown).
      github.checks.get(x.head)!.push(ci('integration', 'failure'));
      x.gh.state = 'merged';
      const done = await execute(id);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(ApprovalRequest.parse(done.body).execution?.result).toMatchObject({
        completedOn: 'github',
        requiredChecksAtObservation: 'stale',
      });
    }
    expect(github.merges).toEqual([]);
    await alice
      .put(
        `/v1/repositories/${ids.repo}/required-checks`,
        { requiredChecks: [] },
        ifm(pol.version + 1),
      )
      .expect(200);
  });
});

describe('a mode change after approval invalidates the request (ADR-0082)', () => {
  for (const path of PATHS)
    it(`${path}: an outstanding direct-merge approval is revoked when the repository switches to external`, async () => {
      await setMode('direct');
      const pr = await openPr();
      const id = await approvedVia(path, pr);
      expect((await completion(id)).mode).toBe('direct');
      const m = await setMode('external');
      expect(m.invalidatedRequestIds).toContain(id);
      const r = await get(id);
      expect(r.status).toBe('revoked');
      expect(r.revocation?.by).toBe(ids.alice);
      expect(r.revocation?.reason).toContain('merge mode changed');
      const calls = callsFor(pr.n);
      expect((await execute(id)).status).toBe(409);
      expect(callsFor(pr.n)).toBe(calls);
      expect(github.merges).toEqual([]);
    });

  it('a request that escaped revocation fails at the decision and at execution, before any GitHub call', async () => {
    await setMode('external');
    // Bound to the current mode, then the mode row changes underneath (a change committed
    // between the build and the insert of a request).
    const a = await openPr();
    const pending = await humanAsks(a.id);
    const b = await openPr();
    const approvedId = await approvedVia('agent', b);
    await db.su.query(
      `UPDATE repository_merge_modes SET mode = 'direct', updated_by = $2 WHERE repository_id = $1`,
      [ids.repo, ids.alice],
    );
    const d = await decide(pending);
    expect(d.status).toBe(409);
    expect(d.body.code).toBe('merge_mode_changed');
    expect((await completion(pending)).state).toBe('stale');
    const calls = callsFor(b.n);
    const x = await execute(approvedId);
    expect(x.status).toBe(409);
    expect(x.body.code).toBe('merge_mode_changed');
    expect((await get(approvedId)).status).toBe('failed');
    expect(callsFor(b.n)).toBe(calls);
    expect(github.merges).toEqual([]);
  });

  it('direct mode still merges through the platform (unchanged behaviour)', async () => {
    const pr = await openPr();
    const id = await approvedVia('person', pr);
    const done = await execute(id);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(github.merges).toEqual([pr.n]);
    expect(ApprovalRequest.parse(done.body).execution?.result).toMatchObject({
      merged: true,
      alreadyMerged: false,
    });
    expect(await stateChanges(pr.id)).toMatchObject([
      { from_state: 'open', to_state: 'merged', via: 'approved_merge', actor_id: ids.alice },
    ]);
  });
});
